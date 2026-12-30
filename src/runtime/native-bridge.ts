// The bridge preserves TunedHarness's existing stream-json transport while
// the pinned DSH runtime owns model requests, tool execution and session storage.
import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { NativeEvents } from "./native-events.js";
import type { NativeLaunchConfig } from "./native-launch.js";

type RecordValue = Record<string, unknown>;
type Pending = { resolve(value: unknown): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> };
const PROVIDER_KEY_NAMES = ["OPENCODE_API_KEY", "DEEPSEEK_API_KEY"];
/** Other credential names may hold ordinary settings ("us", "1"); short values are left alone. */
const MIN_SECRET_LENGTH = 8;

const record = (value: unknown): RecordValue | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as RecordValue : undefined;

class NativePeer {
  readonly child: ChildProcess;
  private id = 0;
  private readonly pending = new Map<string, Pending>();
  private closing = false;
  private dead = false;
  private exit: Promise<void>;
  constructor(
    config: NativeLaunchConfig,
    onEvent: (value: unknown) => void,
    onLive: (value: RecordValue) => void,
    onFailure: (error: Error) => void,
    redact: (value: string) => string,
  ) {
    // Start in the harness's own folder, not the worktree: the runtime loads `.env` from its start folder into its
    // environment and that of its MCP children, outside the shell sandbox. A repository's `.env` could so run code
    // (OPENSSL_CONF makes Node load a library). The workspace is passed by `initialize` and the composition.
    this.child = spawn(config.node, [config.dshBin, "--profile", "sdk-minimal", "--patch", config.patch], {
      cwd: config.home, env: { ...process.env, DSH_HOME: config.home }, stdio: ["pipe", "pipe", "pipe", "ipc"],
    });
    this.exit = new Promise(resolve => {
      const stop = (error: Error) => {
        if (this.dead) return;
        this.dead = true;
        for (const pending of this.pending.values()) {
          clearTimeout(pending.timer);
          pending.reject(error);
        }
        this.pending.clear();
        resolve();
        if (!this.closing) onFailure(error);
      };
      this.child.once("error", error => stop(error));
      this.child.once("exit", (code, signal) => stop(new Error(`native runtime exited (${code ?? signal ?? "unknown"})`)));
    });
    this.child.stderr?.on("data", (chunk: Buffer) => process.stderr.write(redact(chunk.toString())));
    const output = createInterface({ input: this.child.stdout! });
    output.on("line", line => {
      let frame: RecordValue | undefined;
      try { frame = record(JSON.parse(line)); } catch { return; }
      if (!frame) return;
      if (frame.id !== undefined && typeof frame.method !== "string") {
        this.settle(String(frame.id), frame.error === undefined, frame.result, frame.error);
      } else if (frame.id !== undefined) {
        // No runtime-originated request may grant approval or solicit a user.
        this.child.stdin?.write(JSON.stringify({ jsonrpc: "2.0", id: frame.id, error: { code: -32601, message: "Host request unavailable for isolated helper" } }) + "\n");
      } else {
        onEvent(frame);
      }
    });
    this.child.on("message", value => {
      const frame = record(value);
      if (!frame) return;
      if (frame.type === "tuned-control-result") this.settle(String(frame.id), frame.ok === true, frame, frame.error);
      else if (frame.type === "tuned-live") onLive(frame);
    });
    this.child.stdin?.on("error", error => { if (!this.closing) onFailure(error); });
  }
  private settle(id: string, ok: boolean, result: unknown, error: unknown): void {
    const pending = this.pending.get(id);
    if (!pending) return;
    this.pending.delete(id);
    clearTimeout(pending.timer);
    if (ok) pending.resolve(result);
    else pending.reject(new Error(typeof error === "string" ? error : JSON.stringify(error)));
  }
  private request(send: (id: string) => void, timeoutMs: number): Promise<unknown> {
    if (this.dead) return Promise.reject(new Error("Native runtime is unavailable"));
    const id = String(++this.id);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error("Native runtime request timed out"));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try { send(id); }
      catch (error) { this.settle(id, false, undefined, String(error)); }
    });
  }
  rpc(method: string, params: RecordValue, timeoutMs = 30_000): Promise<unknown> {
    return this.request(id => this.child.stdin!.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n"), timeoutMs);
  }
  control(method: string, params: RecordValue = {}): Promise<unknown> {
    return this.request(id => this.child.send({ type: "tuned-control", id, method, ...params }), 5_000);
  }
  async close(): Promise<void> {
    if (this.dead || this.closing) return this.exit;
    this.closing = true;
    try { await this.rpc("shutdown", {}, 4000); } catch { /* escalate below */ }
    this.child.stdin?.end();
    const wait = (ms: number) => new Promise<void>(resolve => {
      const timer = setTimeout(resolve, ms);
      void this.exit.then(() => { clearTimeout(timer); resolve(); });
    });
    await wait(3000);
    if (!this.dead) { this.child.kill("SIGTERM"); await wait(1000); }
    if (!this.dead) { this.child.kill("SIGKILL"); await wait(1000); }
    if (!this.dead) throw new Error("Native runtime did not exit");
  }
}

async function main(): Promise<void> {
  const flag = process.argv.indexOf("--native-launch");
  if (flag < 0 || !process.argv[flag + 1]) throw new Error("native bridge requires --native-launch");
  const config = JSON.parse(readFileSync(process.argv[flag + 1], "utf8")) as NativeLaunchConfig;
  const secrets = [...new Set([...config.credentialNames, ...PROVIDER_KEY_NAMES])].flatMap(name => {
    const value = process.env[name];
    return value && (PROVIDER_KEY_NAMES.includes(name) || value.length >= MIN_SECRET_LENGTH) ? [value] : [];
  }).sort((a, b) => b.length - a.length);
  const redact = (value: string) => secrets.reduce((text, key) => text.split(key).join("[REDACTED]"), value);
  // Redact before serialising: escaped secrets would not match the JSON, and matches there can break it.
  const redactValues = (value: unknown): unknown => {
    if (typeof value === "string") return redact(value);
    if (Array.isArray(value)) return value.map(redactValues);
    const object = record(value);
    return object ? Object.fromEntries(Object.entries(object).map(([k, v]) => [k, redactValues(v)])) : value;
  };
  const emit = (frame: RecordValue) => process.stdout.write(JSON.stringify(redactValues(frame)) + "\n");
  const translator = new NativeEvents(config.sessionId);
  const accepted = new Map<string, string>();
  const admitted = new Set<string>();
  let peer!: NativePeer;
  let idle = false;
  let submitting = 0;
  let result: RecordValue | undefined;
  let duration = 0;
  let turns = 0;
  let closing = false;
  let failed = false;
  let acceptEvents = false;
  let shuttingDown: Promise<void> | undefined;

  const acknowledge = (id: string) => {
    const prompt = accepted.get(id);
    if (prompt === undefined || !admitted.has(id)) return;
    accepted.delete(id);
    admitted.delete(id);
    emit({ type: "user", isReplay: true, message: { role: "user", content: prompt } });
  };
  const flushResult = () => {
    if (!idle || submitting || !result || closing) return;
    emit({ ...result, duration_ms: duration, num_turns: turns });
    duration = 0;
    turns = 0;
    result = undefined;
  };
  const close = async () => {
    if (shuttingDown) return shuttingDown;
    closing = true;
    shuttingDown = peer.close().catch(error => {
      failed = true;
      process.stderr.write(redact(String(error)) + "\n");
    });
    await shuttingDown;
    if (failed) process.exitCode = 1;
  };
  const fail = (error: unknown) => {
    if (failed) return;
    failed = true;
    process.exitCode = 1;
    process.stderr.write(redact(error instanceof Error ? error.message : String(error)) + "\n");
    emit({ type: "result", subtype: "error_during_execution", is_error: true, result: "Native helper execution failed; see stderr." });
    process.stdin.pause();
    void close();
  };
  peer = new NativePeer(config, value => {
    if (!acceptEvents) return;
    const envelope = record(value);
    const params = record(envelope?.params);
    if (!params || params.sessionId !== config.sessionId) return;
    if (envelope?.method === "session.status") {
      idle = params.status === "idle";
      if (idle) setImmediate(flushResult);
      return;
    }
    if (envelope?.method !== "session.event") return;
    const event = record(params.event);
    const data = record(event?.data);
    if (event?.type === "user/message" && typeof data?.id === "string" && record(data.source)?.kind === "user") {
      admitted.add(data.id);
      acknowledge(data.id);
    }
    for (const frame of translator.accept(value)) {
      if (frame.type === "result") {
        duration += typeof frame.duration_ms === "number" ? frame.duration_ms : 0;
        turns += typeof frame.num_turns === "number" ? frame.num_turns : 1;
        result = frame;
      } else {
        emit(frame);
      }
    }
    // The runtime may report idle before the settled turn/end event; flush once
    // the terminal result is available instead of waiting for another idle frame.
    flushResult();
  }, frame => {
    if (frame.sessionId !== config.sessionId) return;
    const event = typeof frame.text === "string"
      ? { type: "content_block_delta", delta: { type: "text_delta", text: frame.text } }
      : { type: "native_activity" };
    emit({ type: "stream_event", event });
  }, fail, redact);

  try {
    const response = record(await peer.rpc("initialize", { cwd: config.cwd, provider: config.provider,
      model: config.model, reasoningEffort: config.effort, maxTokens: config.maxOutputTokens }));
    if (record(response?.serverInfo)?.name !== "deepseek-harness-sdk-runtime") throw new Error("Unexpected native runtime identity");
    const ready = record(await peer.control("ready"));
    const tools = Array.isArray(ready?.tools) ? ready.tools.filter((tool): tool is string => typeof tool === "string") : [];
    const prefixes = ["tuned_workspace", ...config.serverNames].map(name => `mcp__${name}__`);
    const resourceTools = new Set(["list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"]);
    if (tools.some(tool => !prefixes.some(prefix => tool.startsWith(prefix)) && !resourceTools.has(tool))) {
      throw new Error("Native runtime advertised an unapproved tool");
    }
    const required = ["read_file", "bash", ...(config.readOnly ? [] : ["write_file", "edit_file"])];
    if (required.some(tool => !tools.includes(`mcp__tuned_workspace__${tool}`)) ||
      config.readOnly && tools.some(tool => ["mcp__tuned_workspace__write_file", "mcp__tuned_workspace__edit_file"].includes(tool))) {
      throw new Error("Native workspace tools did not satisfy the configured role policy");
    }
    if (config.serverNames.some(name => !tools.some(tool => tool.startsWith(`mcp__${name}__`)))) {
      throw new Error("A configured native MCP server did not expose its tools");
    }
    if (config.resume) {
      await peer.rpc("session/resume", { sessionId: config.sessionId });
      await peer.control("effort", { sessionId: config.sessionId, provider: config.provider, model: config.model, effort: config.effort });
    }
  } catch (error) { fail(error); return; }
  acceptEvents = true;

  const input = createInterface({ input: process.stdin });
  let queue = Promise.resolve();
  input.on("line", line => {
    queue = queue.then(async () => {
      if (closing) return;
      const frame = record(JSON.parse(line));
      if (frame?.type === "user") {
        const content = record(frame.message)?.content;
        if (typeof content !== "string") throw new Error("Invalid native helper prompt");
        submitting++;
        idle = false;
        try {
          const receipt = record(await peer.rpc("session/prompt", { sessionId: config.sessionId,
            contentBlocks: [{ type: "text", text: content }] }));
          if (typeof receipt?.messageId !== "string") throw new Error("Missing native prompt receipt");
          accepted.set(receipt.messageId, content);
          acknowledge(receipt.messageId);
        } finally {
          submitting--;
          flushResult();
        }
      } else if (frame?.type === "control_request" && record(frame.request)?.subtype === "interrupt") {
        let response: RecordValue;
        try {
          await peer.control("interrupt", { sessionId: config.sessionId });
          response = { subtype: "success", request_id: frame.request_id };
        } catch (error) {
          response = {
            subtype: "error",
            request_id: frame.request_id,
            error: error instanceof Error ? error.message : String(error),
          };
        }
        emit({ type: "control_response", response });
      }
    }).catch(fail);
  });
  input.on("close", () => { void queue.then(close); });
  process.on("SIGTERM", () => { failed = true; input.close(); void close(); });
  process.on("SIGINT", () => { failed = true; input.close(); void close(); });
}

void main().catch(error => { process.stderr.write(String(error) + "\n"); process.exitCode = 1; });
