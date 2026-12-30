import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { Readable } from "node:stream";
import { ProbeStdioTransport } from "./probe-transport.js";
import { redactEnvValues } from "./redact.js";
import { VERSION } from "../version.js";

const DEFAULT_TIMEOUT_MS = 60_000;
const STDERR_TAIL_LIMIT = 2000;
const CLOSE_WAIT_MS = 300;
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

/**
 * The last STDERR_TAIL_LIMIT characters of `raw`, redacted BEFORE cutting. When `raw` itself was
 * cut from a longer stream its head may be the end of a key, which exact matching cannot find.
 */
function redactedTail(
  raw: string,
  truncated: boolean,
  entry: { env?: string[] },
  env: NodeJS.ProcessEnv,
): string {
  let text = redactEnvValues(raw, entry, env);
  if (truncated) {
    let partial = 0;
    for (const name of entry.env ?? []) {
      const value = env[name] ?? "";
      for (let k = value.length - 1; k > partial; k--) {
        if (text.startsWith(value.slice(-k))) partial = k;
      }
    }
    text = text.slice(partial);
  }
  return text.slice(-STDERR_TAIL_LIMIT);
}

/**
 * One probe run. `opts.signal` (optional; the settings screen passes one) ends the probe early:
 * the child process is terminated and every timer is cleared, so an abandoned probe neither keeps
 * the process alive nor runs to its timeout. Callers that pass no signal behave exactly as before.
 */
async function runProbeServer(
  entry: { command: string; args?: string[]; env?: string[] },
  env: NodeJS.ProcessEnv,
  opts?: { timeoutMs?: number; cwd?: string; signal?: AbortSignal },
): Promise<ProbeResult> {
  const startedAt = Date.now();
  const timeoutMs = opts?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const signal = opts?.signal;
  const abortedResult = (stderr: string): ProbeResult => ({
    ok: false,
    stage: "timeout",
    message: "Probe aborted",
    stderrTail: stderr,
  });

  if (signal?.aborted) return abortedResult("");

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

  const transport = new ProbeStdioTransport({
    command: entry.command,
    args: entry.args ?? [],
    env: buildChildEnv(entry, env),
    cwd: opts?.cwd,
  });
  const client = new Client({ name: "harness-mcp-probe", version: VERSION });

  // Keep enough beyond the tail that the longest key is still whole when redacted.
  const keep = STDERR_TAIL_LIMIT + Math.max(0, ...(entry.env ?? []).map((name) => env[name]?.length ?? 0));
  let stderrRaw = "";
  let stderrCut = false;
  const appendStderr = (chunk: Buffer | string) => {
    stderrRaw += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    if (stderrRaw.length > keep) {
      stderrRaw = stderrRaw.slice(-keep);
      stderrCut = true;
    }
  };
  const stderrTail = () => redactedTail(stderrRaw, stderrCut, entry, env);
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
  // The probe transport exposes its stderr stream as soon as it is constructed.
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
        // Closing the client normally closes the transport too; bound that protocol
        // close, then always close the transport so the whole process group is terminated
        // even if the client close stalls or never started.
        const closeWork = (async () => {
          try {
            await client.close();
          } catch { /* ignore */ }
        })();
        await bounded(closeWork, CLOSE_WAIT_MS);
        try {
          await transport.close();
        } catch { /* ignore */ }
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
      if (stage !== "listTools" && (pid !== null || stderrRaw.length > 0)) {
        await drainStderr(stderr, STDERR_DRAIN_MS);
      }
      const detail = transportError ?? e;
      const message =
        stage === "spawn"
          ? `Failed to spawn server: ${errorText(detail)}`
          : stage === "initialize"
            ? `Server failed to initialize: ${errorText(detail)}`
            : `Failed to list tools: ${errorText(detail)}`;
      return { ok: false, stage, message, stderrTail: stderrTail() };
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
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<{ aborted: true }>((resolve) => {
    if (signal?.aborted) {
      probeFinished = true;
      resolve({ aborted: true });
      return;
    }
    onAbort = () => {
      probeFinished = true;
      resolve({ aborted: true });
    };
    if (signal !== undefined) signal.addEventListener("abort", onAbort, { once: true });
  });
  const outcome = await Promise.race([attempt, timeout, aborted]).finally(() => {
    // The abort ends the probe: clear the timeout timer and detach the listener.
    if (timer !== undefined) clearTimeout(timer);
    if (signal !== undefined && onAbort !== undefined) signal.removeEventListener("abort", onAbort);
  });
  if ("timedOut" in outcome) {
    await cleanup();
    await drainStderr(stderr, 100);
    return {
      ok: false,
      stage: "timeout",
      message: `Probe timed out after ${timeoutMs} ms`,
      stderrTail: stderrTail(),
    };
  }
  if ("aborted" in outcome) {
    // End the child process and its streams, then report the abort; nothing keeps running.
    await cleanup();
    await drainStderr(stderr, 100);
    return abortedResult(stderrTail());
  }
  return outcome;
}

/**
 * Probe one MCP server: start it, initialize, list its tools and stop it. `opts.signal` is
 * optional; when it aborts, the child process is ended and the probe settles immediately instead
 * of running to its timeout. Callers that pass no signal behave exactly as before.
 */
export async function probeServer(
  entry: { command: string; args?: string[]; env?: string[] },
  env: NodeJS.ProcessEnv,
  opts?: { timeoutMs?: number; cwd?: string; signal?: AbortSignal },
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
