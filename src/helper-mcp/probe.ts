import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  getDefaultEnvironment,
  StdioClientTransport,
} from "@modelcontextprotocol/sdk/client/stdio.js";
import type { Readable } from "node:stream";
import { redactEnvValues } from "./redact.js";

const DEFAULT_TIMEOUT_MS = 60_000;
const STDERR_TAIL_LIMIT = 2000;
const CLOSE_WAIT_MS = 300;
const TERM_WAIT_MS = 200;
const KILL_WAIT_MS = 300;
const STDERR_DRAIN_MS = 250;

export type ProbeResult =
  | { ok: true; tools: { name: string; description?: string }[]; ms: number }
  | {
      ok: false;
      stage: "missing-keys" | "spawn" | "initialize" | "listTools" | "timeout";
      message: string;
      stderrTail: string;
      missing?: string[];
    };

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** The child gets the SDK's default environment plus only the env names the server lists. */
function buildChildEnv(entry: { env?: string[] }, env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = { ...getDefaultEnvironment() };
  for (const name of entry.env ?? []) {
    const value = env[name];
    if (value !== undefined && value !== "") out[name] = value;
  }
  return out;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function waitGone(pid: number, ms: number): Promise<void> {
  const deadline = Date.now() + ms;
  while (isAlive(pid) && Date.now() < deadline) await sleep(20);
}

async function bounded(promise: Promise<void>, ms: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      promise,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function drainStderr(stream: Readable | null, ms: number): Promise<void> {
  if (!stream || stream.readableEnded || stream.destroyed) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const done = () => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      stream.removeListener("end", done);
      stream.removeListener("close", done);
      resolve();
    };
    timer = setTimeout(done, ms);
    stream.once("end", done);
    stream.once("close", done);
  });
}

function looksLikeSpawnError(e: unknown): boolean {
  const code = (e as NodeJS.ErrnoException | null)?.code;
  if (code === "ENOENT" || code === "EACCES" || code === "ENOTDIR" || code === "EINVAL") return true;
  return /\bspawn\b.*(ENOENT|EACCES|ENOTDIR|EINVAL)|Failed to spawn/i.test(errorText(e));
}

/** Remove any configured key values from every user-visible probe field. */
export function redactProbeResult(
  result: ProbeResult,
  entry: { env?: string[] },
  env: NodeJS.ProcessEnv,
): ProbeResult {
  if (result.ok) {
    return {
      ...result,
      tools: result.tools.map((tool) => {
        const name = redactEnvValues(tool.name, entry, env);
        return tool.description === undefined
          ? { name }
          : { name, description: redactEnvValues(tool.description, entry, env) };
      }),
    };
  }
  return {
    ...result,
    message: redactEnvValues(result.message, entry, env),
    stderrTail: redactEnvValues(result.stderrTail, entry, env),
  };
}

async function runProbeServer(
  entry: { command: string; args?: string[]; env?: string[] },
  env: NodeJS.ProcessEnv,
  opts?: { timeoutMs?: number },
): Promise<ProbeResult> {
  const startedAt = Date.now();
  const timeoutMs = opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  const missing: string[] = [];
  for (const name of entry.env ?? []) {
    if (!env[name] && !missing.includes(name)) missing.push(name);
  }
  if (missing.length > 0) {
    return {
      ok: false,
      stage: "missing-keys",
      message: `Missing environment variable${missing.length === 1 ? "" : "s"}: ${missing.join(", ")}`,
      stderrTail: "",
      missing,
    };
  }

  const transport = new StdioClientTransport({
    command: entry.command,
    args: entry.args ?? [],
    env: buildChildEnv(entry, env),
    stderr: "pipe",
  });
  const client = new Client({ name: "harness-mcp-probe", version: "0.1.0" });

  let stderrTail = "";
  const appendStderr = (chunk: Buffer | string) => {
    stderrTail += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    if (stderrTail.length > STDERR_TAIL_LIMIT) stderrTail = stderrTail.slice(-STDERR_TAIL_LIMIT);
  };
  let stderr: Readable | null = null;
  let stderrAttached = false;
  const attachStderr = () => {
    if (stderrAttached) return;
    const stream = transport.stderr as unknown as Readable | null;
    if (!stream) return;
    stderrAttached = true;
    stderr = stream;
    stream.on("data", (chunk: Buffer | string) => appendStderr(chunk));
    stream.on("error", () => { /* ignore stderr stream errors */ });
  };
  // With stderr: "pipe" the SDK exposes its stream as soon as the transport exists.
  attachStderr();

  let pid: number | null = null;
  let phase: "spawn" | "initialize" | "listTools" = "spawn";
  let startFailed = false;
  let probeFinished = false;
  let transportError: Error | undefined;

  transport.onerror = (error: Error) => {
    transportError = error;
    if (probeFinished) return;
    // A broken protocol stream (for example junk on stdout) would otherwise leave the
    // initialize request pending until the timeout; closing rejects it now.
    void transport.close().catch(() => undefined);
  };

  const originalStart = transport.start.bind(transport);
  transport.start = async () => {
    let starting: Promise<void>;
    try {
      starting = originalStart();
    } catch (e) {
      startFailed = true;
      throw e;
    }
    attachStderr();
    pid = transport.pid ?? null;
    try {
      await starting;
    } catch (e) {
      startFailed = true;
      throw e;
    }
    attachStderr();
    if (pid === null) pid = transport.pid ?? null;
    phase = "initialize";
  };

  let cleanupPromise: Promise<void> | undefined;
  const cleanup = (): Promise<void> => {
    if (!cleanupPromise) {
      cleanupPromise = (async () => {
        const closeWork = (async () => {
          try {
            await client.close();
          } catch { /* ignore */ }
          try {
            await transport.close();
          } catch { /* ignore */ }
        })();
        await bounded(closeWork, CLOSE_WAIT_MS);
        if (pid !== null) {
          if (isAlive(pid)) {
            try {
              process.kill(pid, "SIGTERM");
            } catch { /* ignore */ }
            await waitGone(pid, TERM_WAIT_MS);
          }
          if (isAlive(pid)) {
            try {
              process.kill(pid, "SIGKILL");
            } catch { /* ignore */ }
            await waitGone(pid, KILL_WAIT_MS);
          }
        }
      })();
    }
    return cleanupPromise;
  };

  const attempt: Promise<ProbeResult> = (async () => {
    try {
      await client.connect(transport);
      attachStderr();
      if (pid === null) pid = transport.pid ?? null;
      phase = "listTools";
      const tools: { name: string; description?: string }[] = [];
      let cursor: string | undefined;
      do {
        const listed = await client.listTools(cursor === undefined ? undefined : { cursor });
        for (const tool of listed.tools) {
          tools.push(
            tool.description === undefined
              ? { name: tool.name }
              : { name: tool.name, description: tool.description },
          );
        }
        cursor = listed.nextCursor;
      } while (cursor);
      return { ok: true, tools, ms: Date.now() - startedAt };
    } catch (e) {
      let stage: "spawn" | "initialize" | "listTools";
      if (
        startFailed ||
        looksLikeSpawnError(e) ||
        looksLikeSpawnError(transportError)
      ) {
        stage = "spawn";
      } else if (phase === "listTools") {
        stage = "listTools";
      } else {
        stage = "initialize";
      }
      // A dead child's stderr may still be in flight (its last words are the useful part).
      if (stage !== "listTools" && (pid !== null || stderrTail.length > 0)) {
        await drainStderr(stderr, STDERR_DRAIN_MS);
      }
      const detail = transportError ?? e;
      const message =
        stage === "spawn"
          ? `Failed to spawn server: ${errorText(detail)}`
          : stage === "initialize"
            ? `Server failed to initialize: ${errorText(detail)}`
            : `Failed to list tools: ${errorText(detail)}`;
      return { ok: false, stage, message, stderrTail };
    } finally {
      probeFinished = true;
      await cleanup();
    }
  })();
  // A timeout can return before `attempt` settles; never leave its rejection unhandled.
  void attempt.catch(() => undefined);

  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<{ timedOut: true }>((resolve) => {
    timer = setTimeout(() => {
      probeFinished = true;
      resolve({ timedOut: true });
    }, timeoutMs);
  });
  const outcome = await Promise.race([attempt, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
  if ("timedOut" in outcome) {
    await cleanup();
    await drainStderr(stderr, 100);
    return {
      ok: false,
      stage: "timeout",
      message: `Probe timed out after ${timeoutMs} ms`,
      stderrTail,
    };
  }
  return outcome;
}

export async function probeServer(
  entry: { command: string; args?: string[]; env?: string[] },
  env: NodeJS.ProcessEnv,
  opts?: { timeoutMs?: number },
): Promise<ProbeResult> {
  try {
    return redactProbeResult(await runProbeServer(entry, env, opts), entry, env);
  } catch (e) {
    return redactProbeResult(
      {
        ok: false,
        stage: "spawn",
        message: `Failed to spawn server: ${errorText(e)}`,
        stderrTail: "",
      },
      entry,
      env,
    );
  }
}
