import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { PassThrough, type Readable } from "node:stream";
import { ReadBuffer, serializeMessage } from "@modelcontextprotocol/sdk/shared/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";

const TERM_WAIT_MS = 200;
const KILL_WAIT_MS = 300;
const POLL_MS = 20;
const TASKKILL_TIMEOUT_MS = 1500;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function errnoCode(e: unknown): string | undefined {
  return (e as NodeJS.ErrnoException | null)?.code;
}

function isPidAlive(pid: number): boolean {
  if (pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return errnoCode(e) === "EPERM";
  }
}

export interface ProbeStdioTransportOptions {
  command: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  maxBufferSize?: number;
}

/**
 * Minimal stdio MCP client transport for probing a configured server.
 *
 * Unlike the SDK transport it starts the child in its own process group (and session on
 * POSIX) so shell/npm wrappers cannot leave long-lived grandchildren behind, and close()
 * terminates that whole group with a bounded TERM -> KILL escalation.
 */
export class ProbeStdioTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: Transport["onmessage"];
  sessionId?: string;

  private readonly _options: ProbeStdioTransportOptions;
  private readonly _stderrStream = new PassThrough();
  private _child: ChildProcess | null = null;
  private _pid: number | null = null;
  private _started = false;
  private _closed = false;
  private _closeNotified = false;
  private readonly _readBuffer: ReadBuffer;
  private _closePromise?: Promise<void>;

  constructor(options: ProbeStdioTransportOptions) {
    this._options = options;
    this._readBuffer =
      options.maxBufferSize === undefined
        ? new ReadBuffer()
        : new ReadBuffer({ maxBufferSize: options.maxBufferSize });
    this._stderrStream.on("error", () => {
      /* stderr stream errors are best-effort */
    });
  }

  get stderr(): Readable {
    return this._stderrStream;
  }

  get pid(): number | null {
    return this._pid;
  }

  async start(): Promise<void> {
    if (this._closed) throw new Error("Probe transport is closed");
    if (this._started) throw new Error("Probe transport already started");
    this._started = true;
    const args = this._options.args ?? [];
    // detached puts the child in its own process group on POSIX (pgid == pid) and its
    // own process group/console on Windows, so tree termination never reaches the
    // harness process group.
    const child = spawn(this._options.command, args, {
      env: this._options.env,
      cwd: this._options.cwd,
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
      detached: true,
      windowsHide: true,
    });
    this._child = child;
    this._pid = typeof child.pid === "number" && child.pid > 0 ? child.pid : null;

    if (child.stdout) {
      child.stdout.on("data", (chunk: Buffer | string) => {
        if (this._closed) return;
        const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
        try {
          this._readBuffer.append(buf);
        } catch (e) {
          this._readBuffer.clear();
          this.onerror?.(new Error(`ReadBuffer error: ${errorText(e)}`));
          return;
        }
        this.processReadBuffer();
      });
      child.stdout.on("error", (error: Error) => {
        if (!this._closed) this.onerror?.(error);
      });
    }
    if (child.stderr) {
      child.stderr.on("error", () => {
        /* ignore stderr stream errors */
      });
      child.stderr.pipe(this._stderrStream);
    }
    if (child.stdin) {
      child.stdin.on("error", (error: Error) => {
        if (!this._closed) this.onerror?.(error);
      });
    }

    child.on("close", () => {
      this.notifyClose();
    });

    return new Promise<void>((resolve, reject) => {
      let spawned = false;
      child.on("error", (error: Error) => {
        if (!spawned) reject(error);
        if (!this._closed) this.onerror?.(error);
      });
      child.on("spawn", () => {
        spawned = true;
        resolve();
      });
    });
  }

  async send(message: JSONRPCMessage): Promise<void> {
    const stdin = this._child?.stdin;
    if (this._closed || !stdin || stdin.destroyed || !stdin.writable) {
      throw new Error("Not connected");
    }
    await new Promise<void>((resolve, reject) => {
      stdin.write(serializeMessage(message), (error) => {
        if (error) reject(error);
        else resolve();
      });
    });
  }

  /**
   * Stop the server and every process left in its process group. Bounded: at most
   * TERM_WAIT_MS after SIGTERM, then SIGKILL with KILL_WAIT_MS before giving up.
   */
  close(): Promise<void> {
    if (!this._closePromise) {
      this._closed = true;
      this._closePromise = this.terminateTree();
    }
    return this._closePromise;
  }

  /** Invoke onclose at most once, even when the child never emits its own close event. */
  private notifyClose(): void {
    if (this._closeNotified) return;
    this._closeNotified = true;
    const callback = this.onclose;
    this.onclose = undefined;
    try {
      callback?.();
    } catch {
      /* ignore callback errors */
    }
  }

  /**
   * Detach the parent's pipe ends and process handle so an escaped descendant cannot keep
   * the runner's event loop alive after bounded termination.
   */
  private releaseChildHandles(): void {
    const child = this._child;
    this._child = null;
    if (child) {
      for (const stream of [child.stdin, child.stdout, child.stderr]) {
        try {
          stream?.destroy();
        } catch {
          /* ignore */
        }
      }
      try {
        child.unref();
      } catch {
        /* ignore */
      }
    }
    try {
      this._stderrStream.end();
    } catch {
      /* ignore */
    }
  }

  private processReadBuffer(): void {
    while (!this._closed) {
      try {
        const message = this._readBuffer.readMessage();
        if (message === null) break;
        this.onmessage?.(message);
      } catch (e) {
        this.onerror?.(new Error(`ReadBuffer error: ${errorText(e)}`));
      }
    }
  }

  /**
   * The process-group id to signal, or null when it is unsafe/unsupported. Never return
   * a non-positive value - process.kill(-0) / process.kill(-1) would signal our own or
   * every process. Also never target our own pid/pgrp.
   */
  private groupId(): number | null {
    if (process.platform === "win32") return null;
    const pgid = this._pid;
    if (pgid === null || pgid <= 1 || pgid === process.pid) return null;
    return pgid;
  }

  private isTreeAlive(): boolean {
    const pid = this._pid;
    if (pid === null || pid <= 1 || pid === process.pid) return false;
    if (process.platform === "win32") return isPidAlive(pid);
    const pgid = this.groupId();
    if (pgid !== null) {
      try {
        process.kill(-pgid, 0);
        return true;
      } catch (e) {
        if (errnoCode(e) === "EPERM") return true;
        // No process remains in the group; fall back to the direct pid check below.
      }
    }
    return isPidAlive(pid);
  }

  private signalTree(signal: NodeJS.Signals): void {
    const pid = this._pid;
    if (pid === null || pid <= 1 || pid === process.pid) return;
    if (process.platform === "win32") {
      this.signalTreeWindows(pid, signal);
      return;
    }
    const pgid = this.groupId();
    if (pgid !== null) {
      try {
        process.kill(-pgid, signal);
        return;
      } catch {
        // ESRCH: the group is already gone. EPERM/other: fall back to the direct child in
        // case it somehow ended up outside the expected group.
      }
    }
    try {
      process.kill(pid, signal);
    } catch {
      /* ignore ESRCH/EPERM */
    }
  }

  private signalTreeWindows(pid: number, signal: NodeJS.Signals): void {
    // Windows has no POSIX group signal. The TERM step asks taskkill to close the tree
    // without /F (rarely effective for console servers, which then hit the forced step);
    // the KILL step force-terminates the whole tree while the leader is still present,
    // because taskkill can only walk the parent chain while the parent pid exists.
    this.taskkill(pid, signal === "SIGKILL");
  }

  private taskkill(pid: number, force: boolean): void {
    const args = ["/pid", String(pid), "/T"];
    if (force) args.push("/F");
    let failed = false;
    try {
      // spawnSync reports a missing taskkill via result.error instead of throwing.
      const result = spawnSync("taskkill", args, {
        stdio: "ignore",
        windowsHide: true,
        timeout: TASKKILL_TIMEOUT_MS,
      });
      failed = Boolean(result.error) || result.status !== 0;
    } catch {
      failed = true;
    }
    if (failed && force) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        /* ignore */
      }
    }
  }

  private async waitTreeGone(ms: number): Promise<void> {
    const deadline = Date.now() + ms;
    while (this.isTreeAlive() && Date.now() < deadline) await sleep(POLL_MS);
  }

  private async terminateTree(): Promise<void> {
    try {
      const child = this._child;
      // Let a well-behaved stdio server observe EOF and exit gracefully before signals.
      try {
        child?.stdin?.end();
      } catch {
        /* ignore */
      }
      if (!this.isTreeAlive()) return;
      this.signalTree("SIGTERM");
      await this.waitTreeGone(TERM_WAIT_MS);
      // On Windows liveness only sees the leader; always run the forced tree kill after
      // the TERM wait in case the leader is gone but descendants remain.
      if (process.platform === "win32" || this.isTreeAlive()) {
        this.signalTree("SIGKILL");
        await this.waitTreeGone(KILL_WAIT_MS);
      }
    } finally {
      this._readBuffer.clear();
      this.releaseChildHandles();
      this.notifyClose();
    }
  }
}
