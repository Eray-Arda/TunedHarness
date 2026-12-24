import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { JobManager } from "../src/jobs.js";
import { NATIVE_VERSION } from "../src/runtime/native-launch.js";
import { listMessages } from "../src/messages.js";
import { removeTree } from "./remove-tree.js";

const ROOT = resolve(import.meta.dirname, "..");
const ENV = ["HARNESS_HOME", "HARNESS_DSH_NODE", "HARNESS_DSH_BIN", "OPENCODE_API_KEY",
  "HARNESS_CLAUDE_BIN", "FAKE_MODE", "FAKE_SIDE_DIR"] as const;
const saved = new Map<string, string | undefined>();
let directory: string;
let repo: string;
let manager: JobManager;
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
function config(nativeModel = "deepseek-v4.1-flash"): void {
  writeFileSync(join(repo, ".harness", "config.yaml"), `maxParallel: 2
roles:
  native: { profile: native }
  legacy: { profile: legacy }
profiles:
  native: { runtime: deepseek-harness, backend: opencode-go, model: ${nativeModel} }
  legacy: { backend: opencode-go, model: deepseek-v4.1-flash }
helper:
  web: false
  timeoutMinutes: 1
  stallMinutes: 1
`);
}

beforeEach(() => {
  for (const name of ENV) saved.set(name, process.env[name]);
  directory = realpathSync(mkdtempSync(join(tmpdir(), "th-native-e2e-")));
  repo = join(directory, "repo");
  mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.name", "Test");
  git(repo, "config", "user.email", "test@example.com");
  git(repo, "config", "commit.gpgsign", "false");
  writeFileSync(join(repo, ".gitignore"), ".harness/\n");
  writeFileSync(join(repo, "base.txt"), "base\n");
  git(repo, "add", "-A"); git(repo, "commit", "-qm", "base");
  mkdirSync(join(repo, ".harness"));
  config();
  const lib = join(directory, "dsh", "lib");
  mkdirSync(lib, { recursive: true });
  const dsh = join(lib, "bin.mjs");
  copyFileSync(join(ROOT, "tests", "fixtures", "fake-native-sdk.mjs"), dsh);
  writeFileSync(join(directory, "dsh", "package.json"), JSON.stringify({ version: NATIVE_VERSION }));
  const node = join(directory, "node");
  writeFileSync(node, `#!/bin/sh
if [ "$1" = "--version" ]; then echo v24.22.3; exit 0; fi
exec "${process.execPath}" "$@"
`, { mode: 0o700 });
  process.env.HARNESS_HOME = join(directory, "home");
  process.env.HARNESS_DSH_NODE = node;
  process.env.HARNESS_DSH_BIN = dsh;
  process.env.OPENCODE_API_KEY = "synthetic-go-token";
  process.env.HARNESS_CLAUDE_BIN = join(ROOT, "tests", "fixtures", "fake-claude.mjs");
  process.env.FAKE_MODE = "noop";
  process.env.FAKE_SIDE_DIR = join(directory, "side");
  manager = new JobManager(repo, { runnerPath: join(ROOT, "dist", "runner.js"), pollMs: 50 });
});

afterEach(async () => {
  for (const job of manager.status()) {
    if (job.state === "running" || job.state === "queued") manager.cancel(job.id);
    for (const pid of [job.pid, job.helperPid]) {
      if (pid) try { process.kill(-pid, "SIGKILL"); } catch { /* already exited */ }
    }
  }
  await new Promise(resolve => setTimeout(resolve, 100));
  removeTree(directory);
  for (const [name, value] of saved) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

describe("mixed native runtime orchestration", { timeout: 40_000 }, () => {
  it("runs a native coder, resumes its session, and lands a dependent legacy job", async () => {
    const native = await manager.dispatch({ role: "native", task: "write-test" });
    const first = (await manager.wait([native.jobId], 20)).jobs[0];
    expect(first.state, first.error).toBe("done");
    expect(first.runtime).toBe("deepseek-harness");
    expect(first.tokens).toEqual({ input: 11, output: 4, cacheRead: 2 });
    expect(first.costUsd).toBeUndefined();
    expect(first.sessionId).toBeTruthy();
    await manager.followUp(first.id, "remember the session", "max");
    const resumed = (await manager.wait([first.id], 20)).jobs[0];
    expect(resumed.state, resumed.error).toBe("done");
    expect(resumed.sessionId).toBe(first.sessionId);
    expect(resumed.summary).toContain("remember");
    const legacy = await manager.dispatch({ role: "legacy", task: "review", dependsOn: [first.id] });
    const dependent = (await manager.wait([legacy.jobId], 20)).jobs[0];
    expect(dependent.state, dependent.error).toBe("done");
    expect(manager.result(dependent.id).inheritedCommits).toHaveLength(1);
    expect(await manager.merge(dependent.id, "merge")).toMatchObject({ ok: true, merged: true });
    expect(readFileSync(join(repo, "native.txt"), "utf8")).toBe("native\n");
  });
  it("interrupts and delivers a live message in its original native session", async () => {
    const native = await manager.dispatch({ role: "native", task: "slow-test" });
    const deadline = Date.now() + 10_000;
    while (!manager.status(native.jobId)[0].sessionId && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    const originalId = manager.status(native.jobId)[0].sessionId;
    expect(originalId).toBeTruthy();
    const sent = await manager.message(native.jobId, "orchestrator", "finish immediately", { interrupt: true });
    expect(sent.ok).toBe(true);
    const finished = (await manager.wait([native.jobId], 20)).jobs[0];
    expect(finished.state, finished.error).toBe("done");
    expect(finished.sessionId).toBe(originalId);
    expect(finished.summary).toContain("finish immediately");
    expect(listMessages(join(repo, ".harness", "jobs", native.jobId))).toEqual(
      expect.arrayContaining([expect.objectContaining({ state: "delivered" })]));
  });
  it("refuses a resume after switching the saved model", async () => {
    const native = await manager.dispatch({ role: "native", task: "initial" });
    const finished = (await manager.wait([native.jobId], 20)).jobs[0];
    expect(finished.state, finished.error).toBe("done");
    config("different-model");
    await expect(manager.followUp(native.jobId, "retry")).rejects.toMatchObject({ code: "RUNTIME_BINDING_MISMATCH" });
  });
});
