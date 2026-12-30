import { afterEach, describe, expect, it } from "vitest";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");
const BRIDGE = join(ROOT, "dist", "runtime", "native-bridge.js");

type Frame = Record<string, any>;

const roots: string[] = [];
const children: ChildProcessWithoutNullStreams[] = [];

afterEach(async () => {
  for (const child of children.splice(0)) {
    try { child.stdin.end(); } catch { /* already closed */ }
    try { if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL"); } catch { /* already gone */ }
    try { child.kill("SIGKILL"); } catch { /* already gone */ }
    await new Promise<void>((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) return resolve();
      const timer = setTimeout(resolve, 500);
      child.once("exit", () => { clearTimeout(timer); resolve(); });
    });
  }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

interface Bridge {
  worktree: string;
  home: string;
  runtimeCwdFile: string;
  child: ChildProcessWithoutNullStreams;
  frames: Frame[];
  stderr: string[];
  send(frame: unknown): void;
  waitFor(predicate: (frames: Frame[]) => boolean, ms?: number): Promise<void>;
}

const user = (content: string) => ({ type: "user", message: { role: "user", content } });
const interrupt = (requestId: string) => ({
  type: "control_request",
  request_id: requestId,
  request: { subtype: "interrupt" },
});
const results = (bridge: Bridge) => bridge.frames.filter((frame) => frame.type === "result");
const controlResponse = (bridge: Bridge, requestId: string) =>
  bridge.frames.find((frame) => frame.type === "control_response" && frame.response?.request_id === requestId);

function startBridge(overrides: Record<string, unknown> = {}): Bridge {
  const root = mkdtempSync(join(tmpdir(), "th-native-bridge-"));
  roots.push(root);
  const worktree = join(root, "work");
  mkdirSync(worktree);
  const home = join(root, "home");
  mkdirSync(home);
  const dshBin = join(root, "fake-native-sdk.mjs");
  copyFileSync(join(ROOT, "tests", "fixtures", "fake-native-sdk.mjs"), dshBin);
  const patch = join(root, "composition.json");
  writeFileSync(patch, "[]\n");
  const config = {
    node: process.execPath,
    dshBin,
    cwd: worktree,
    home,
    patch,
    sessionId: "bridge-session",
    resume: false,
    provider: "tuned-go",
    model: "deepseek-v4.1-flash",
    effort: "high",
    maxOutputTokens: 49_152,
    credentialNames: [],
    readOnly: false,
    serverNames: [],
    ...overrides,
  };
  const file = join(root, "launch.json");
  writeFileSync(file, JSON.stringify(config));
  const child = spawn(process.execPath, [BRIDGE, "--native-launch", file], {
    stdio: ["pipe", "pipe", "pipe"],
    detached: true,
    env: { ...process.env, FAKE_SDK_CWD_FILE: join(root, "runtime-cwd") },
  }) as ChildProcessWithoutNullStreams;
  children.push(child);

  const frames: Frame[] = [];
  const stderr: string[] = [];
  let buffered = "";
  child.stdout.on("data", (chunk: Buffer) => {
    buffered += chunk.toString();
    for (;;) {
      const index = buffered.indexOf("\n");
      if (index < 0) break;
      const line = buffered.slice(0, index);
      buffered = buffered.slice(index + 1);
      if (line.trim() === "") continue;
      try { frames.push(JSON.parse(line)); } catch { /* ignore malformed fixture output */ }
    }
  });
  child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk.toString()));

  return {
    worktree,
    home,
    runtimeCwdFile: join(root, "runtime-cwd"),
    child,
    frames,
    stderr,
    send(frame) { child.stdin.write(JSON.stringify(frame) + "\n"); },
    async waitFor(predicate, ms = 5000) {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        if (predicate(frames)) return;
        if (child.exitCode !== null || child.signalCode !== null) {
          await new Promise((resolve) => setTimeout(resolve, 20));
          if (predicate(frames)) return;
          throw new Error(`bridge exited early (${child.exitCode ?? child.signalCode}): ${stderr.join("")}`);
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      throw new Error(`timed out waiting for bridge frames: ${JSON.stringify(frames)}; stderr: ${stderr.join("")}`);
    },
  };
}

describe("native bridge and the repository's own files", () => {
  // The runtime loads `.env` from its start folder into its own environment and that of its MCP
  // children, which run outside the shell sandbox. OPENSSL_CONF there made Node load a repo library.
  it("starts the runtime in the harness's folder, and still works in the worktree", async () => {
    const bridge = startBridge();
    bridge.send(user("write-test"));
    await bridge.waitFor((frames) => frames.some((f) => f.type === "result"));
    expect(readFileSync(bridge.runtimeCwdFile, "utf8")).toBe(realpathSync(bridge.home));
    expect(existsSync(join(bridge.worktree, "native.txt"))).toBe(true);
  });
});

describe("native bridge event ordering and interrupts", () => {
  it("flushes the result when idle arrives before turn/end and for normal ordering", async () => {
    const bridge = startBridge();
    bridge.send(user("idle-first answer"));
    await bridge.waitFor((frames) => frames.filter((f) => f.type === "result").length === 1);
    expect(results(bridge)[0]).toMatchObject({
      type: "result",
      subtype: "success",
      is_error: false,
      result: "native answer: idle-first answer",
      num_turns: 1,
    });

    bridge.send(user("normal answer"));
    await bridge.waitFor((frames) => frames.filter((f) => f.type === "result").length === 2);
    expect(results(bridge)[1]).toMatchObject({
      type: "result",
      subtype: "success",
      is_error: false,
      result: "native answer: normal answer",
      num_turns: 1,
    });
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(results(bridge)).toHaveLength(2);
  });

  it("flushes an aborted result when idle precedes turn/end during an interrupt race", async () => {
    const bridge = startBridge();
    bridge.send(user("slow-test idle-first"));
    await bridge.waitFor((frames) =>
      frames.some((f) => f.type === "system" && f.subtype === "init"));
    bridge.send(interrupt("req-race-idle"));
    await bridge.waitFor((frames) =>
      frames.filter((f) => f.type === "result").length === 1 && controlResponse(bridge, "req-race-idle") !== undefined);

    expect(results(bridge)[0]).toMatchObject({
      type: "result",
      subtype: "aborted",
      is_error: true,
      num_turns: 1,
    });
    expect(controlResponse(bridge, "req-race-idle")?.response).toMatchObject({
      subtype: "success",
      request_id: "req-race-idle",
    });

    bridge.send(user("after interrupt"));
    await bridge.waitFor((frames) => frames.filter((f) => f.type === "result").length === 2);
    expect(results(bridge)[1]).toMatchObject({
      subtype: "success",
      is_error: false,
      result: "native answer: after interrupt",
    });
  });

  it("serializes an interrupt submitted immediately after a prompt", async () => {
    const bridge = startBridge();
    bridge.send(user("slow-test"));
    bridge.send(interrupt("req-race-submit"));
    await bridge.waitFor((frames) =>
      frames.filter((f) => f.type === "result").length === 1 && controlResponse(bridge, "req-race-submit") !== undefined);

    expect(results(bridge)[0]).toMatchObject({ subtype: "aborted", is_error: true });
    expect(controlResponse(bridge, "req-race-submit")?.response).toMatchObject({
      subtype: "success",
      request_id: "req-race-submit",
    });

    bridge.send(user("next turn"));
    await bridge.waitFor((frames) => frames.filter((f) => f.type === "result").length === 2);
    expect(results(bridge)[1]).toMatchObject({
      subtype: "success",
      result: "native answer: next turn",
    });
  });

  it("answers a failed interrupt with an error control_response and stays alive", async () => {
    const bridge = startBridge();
    bridge.send(user("interrupt-error"));
    await bridge.waitFor((frames) =>
      frames.some((f) => f.type === "system" && f.subtype === "init"));
    bridge.send(interrupt("req-error"));
    await bridge.waitFor(() => controlResponse(bridge, "req-error") !== undefined);

    const response = controlResponse(bridge, "req-error")?.response;
    expect(response).toMatchObject({ subtype: "error", request_id: "req-error" });
    expect(typeof response?.error).toBe("string");

    await bridge.waitFor((frames) => frames.filter((f) => f.type === "result").length === 1);
    expect(results(bridge)[0]).toMatchObject({
      subtype: "success",
      is_error: false,
      result: "native answer: interrupt-error",
    });
    expect(bridge.child.exitCode).toBeNull();

    bridge.send(user("still alive"));
    await bridge.waitFor((frames) => frames.filter((f) => f.type === "result").length === 2);
    expect(results(bridge)[1]).toMatchObject({
      subtype: "success",
      result: "native answer: still alive",
    });
  });

  it("handles a late interrupt after a turn settled without a duplicate result", async () => {
    const bridge = startBridge();
    bridge.send(user("finished"));
    await bridge.waitFor((frames) => frames.filter((f) => f.type === "result").length === 1);
    bridge.send(interrupt("req-late"));
    await bridge.waitFor(() => controlResponse(bridge, "req-late") !== undefined);

    expect(controlResponse(bridge, "req-late")?.response).toMatchObject({
      subtype: "success",
      request_id: "req-late",
    });
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(results(bridge)).toHaveLength(1);

    bridge.send(user("after late interrupt"));
    await bridge.waitFor((frames) => frames.filter((f) => f.type === "result").length === 2);
    expect(results(bridge)[1]).toMatchObject({
      subtype: "success",
      result: "native answer: after late interrupt",
    });
  });
});
