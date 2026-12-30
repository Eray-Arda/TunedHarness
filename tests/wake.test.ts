import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { JobManager, patchJob, readJob, type Job } from "../src/jobs.js";
import { createServer } from "../src/mcp.js";
import { codexThread, wakeText } from "../src/wake.js";
import { wakeHook } from "../src/wake-hook.js";
import { removeTree } from "./remove-tree.js";

const ROOT = resolve(import.meta.dirname, "..");
const THREAD = "01a2c847-458f-7be0-8808-cea6854d883b";
const OTHER = "01a2c849-0954-7263-a1d9-3cc8b0dd5883";
const ENV_KEYS = ["HARNESS_HOME", "HARNESS_CLAUDE_BIN", "OPENCODE_API_KEY", "FAKE_MODE", "FAKE_SLEEP_SEC", "FAKE_SIDE_DIR", "PATH", "HARNESS_WORKTREE"];
const saved: Record<string, string | undefined> = {};
const dirs: string[] = [];
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const HEAD = "[TunedHarness] Automatic message, not from the user.\n";

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });
const jobDir = (repo: string, id: string) => join(repo, ".harness", "jobs", id);
const codexMeta = (threadId = THREAD, turn: Record<string, unknown> = {}) => ({
  threadId, "x-codex-turn-metadata": { thread_source: "user", turn_trigger: "user", ...turn },
});

async function until(cond: () => boolean, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("condition not met in time");
    await sleep(20);
  }
}

function tmp(name: string): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), name)));
  dirs.push(d);
  return d;
}

function makeRepo(): string {
  const r = join(tmp("th-wake-"), "my repo");
  mkdirSync(join(r, ".harness"), { recursive: true });
  git(r, "init", "-q", "-b", "main");
  git(r, "config", "user.name", "T");
  git(r, "config", "user.email", "t@example.com");
  git(r, "config", "commit.gpgsign", "false");
  writeFileSync(join(r, ".gitignore"), ".harness/\n");
  writeFileSync(join(r, ".harness", "config.yaml"),
    "roles:\n  coder: { profile: go }\nprofiles:\n  go: { backend: opencode-go, model: m1 }\n");
  git(r, "add", "-A");
  git(r, "commit", "-q", "-m", "init");
  return r;
}

function writeJob(repo: string, id: string, over: Partial<Job> = {}): Job {
  const job: Job = {
    id, role: "coder", profileName: "go", task: "t", baseRef: git(repo, "rev-parse", "HEAD").trim(),
    branch: `harness/${id}`, worktree: join(repo, ".harness", "worktrees", id),
    state: "running", pid: process.pid, createdAt: new Date().toISOString(), ...over,
  };
  mkdirSync(jobDir(repo, id), { recursive: true });
  writeFileSync(join(jobDir(repo, id), "job.json"), JSON.stringify(job));
  return job;
}

/** Puts a `codex` on PATH that records its arguments, one JSON-ish block per call. */
function fakeCodex(): () => string[][] {
  const d = tmp("th-wake-codex-");
  const log = join(d, "calls");
  writeFileSync(join(d, "codex"),
    `#!/usr/bin/env node\nrequire("fs").appendFileSync(${JSON.stringify(log)}, JSON.stringify([...process.argv.slice(2), "token=" + (process.env.OPENCODE_API_KEY ?? "")]) + "\\n");\n`);
  chmodSync(join(d, "codex"), 0o755);
  process.env.PATH = `${d}:${process.env.PATH}`;
  return () => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [];
}

beforeEach(() => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  const home = tmp("th-wake-home-");
  process.env.HARNESS_HOME = home;
  process.env.HARNESS_CLAUDE_BIN = join(ROOT, "tests", "fixtures", "fake-claude.mjs");
  process.env.OPENCODE_API_KEY = "sk-dummy";
  process.env.FAKE_SIDE_DIR = join(home, "side");
  process.env.FAKE_MODE = "ok";
  delete process.env.HARNESS_WORKTREE;
});

afterEach(() => {
  while (dirs.length) removeTree(dirs.pop()!);
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

describe("wakeText", () => {
  it("names the job and the next step for each ending", () => {
    expect(wakeText({ id: "j1", state: "done" })).toBe(`${HEAD}Job j1 is done. Next: call \`result\`.`);
    expect(wakeText({ id: "j1", state: "failed" })).toBe(`${HEAD}Job j1 failed. Next: call \`result\`.`);
    expect(wakeText({ id: "j1", state: "cancelled", cancelledBy: "user" }))
      .toBe(`${HEAD}Job j1 was stopped by the user. Next: call \`status\`.`);
  });

  it("names jobs that wait for the merge", () => {
    expect(wakeText({ id: "j1", state: "done" }, ["j2", "j3"]))
      .toBe(`${HEAD}Job j1 is done. Next: call \`result\`.\nWaiting for you to merge j1: j2, j3.`);
  });

  it("says nothing for unfinished or merged jobs and the orchestrator's own cancel", () => {
    for (const state of ["queued", "running", "merged", "cancelled"] as const) {
      expect(wakeText({ id: "j1", state })).toBeUndefined();
    }
  });
});

describe("codexThread", () => {
  it("returns the calling session's id", () => {
    expect(codexThread(codexMeta())).toBe(THREAD);
  });

  it("ignores codex exec, sub-agents, other hosts and ids that are not UUIDs", () => {
    expect(codexThread(codexMeta(THREAD, { turn_trigger: "exec" }))).toBeUndefined();
    expect(codexThread(codexMeta(THREAD, { thread_source: "subagent" }))).toBeUndefined();
    expect(codexThread({ threadId: THREAD })).toBeUndefined();
    expect(codexThread(codexMeta("--resume"))).toBeUndefined();
    expect(codexThread(undefined)).toBeUndefined();
    expect(codexThread("x")).toBeUndefined();
  });
});

describe("waking Codex when a job ends", { timeout: 30_000 }, () => {
  it("queues one message for the job's session, without secrets", async () => {
    const calls = fakeCodex();
    const repo = makeRepo();
    writeJob(repo, "dead-dep", { state: "failed" });
    writeJob(repo, "j1", { state: "queued", dependsOn: ["dead-dep"], codexThread: THREAD });
    const m = new JobManager(repo);
    m.tick();
    m.tick();
    await until(() => calls().length > 0);
    await sleep(200);
    expect(calls()).toEqual([
      ["queue", "--thread", THREAD, "--message", `${HEAD}Job j1 failed. Next: call \`result\`.`, "token="],
    ]);
  });

  it("does nothing for a job without a session, and survives a missing codex", async () => {
    const calls = fakeCodex();
    const repo = makeRepo();
    writeJob(repo, "dead-dep", { state: "failed" });
    writeJob(repo, "j1", { state: "queued", dependsOn: ["dead-dep"] });
    new JobManager(repo).tick();
    await sleep(200);
    expect(calls()).toEqual([]);
    process.env.PATH = "/usr/bin:/bin";
    writeJob(repo, "j2", { state: "queued", dependsOn: ["dead-dep"], codexThread: THREAD });
    new JobManager(repo).tick();
    await sleep(100);
    expect(readJob(jobDir(repo, "j2")).state).toBe("failed");
  });

  it("wakes for a stop by the user but not for the orchestrator's cancel", async () => {
    const calls = fakeCodex();
    const repo = makeRepo();
    writeJob(repo, "mine", { state: "queued", codexThread: THREAD });
    writeJob(repo, "theirs", { state: "queued", codexThread: THREAD });
    const m = new JobManager(repo);
    m.cancel("mine");
    m.cancel("theirs", "user");
    await until(() => calls().length > 0);
    await sleep(200);
    expect(calls().map((c) => c[4])).toEqual([`${HEAD}Job theirs was stopped by the user. Next: call \`status\`.`]);
  });
});

describe("the MCP server", { timeout: 40_000 }, () => {
  async function connect(repo: string, heartbeatMs?: number) {
    const server = createServer(repo, { runnerPath: join(ROOT, "dist", "runner.js"), pollMs: 50, ...(heartbeatMs ? { heartbeatMs } : {}) });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "0" });
    await Promise.all([server.connect(a), client.connect(b)]);
    return async (name: string, args: Record<string, unknown>, meta?: Record<string, unknown>) => {
      const r = await client.callTool({ name, arguments: args, ...(meta ? { _meta: meta } : {}) }) as { content: { text: string }[] };
      return JSON.parse(r.content[0].text);
    };
  }

  it("remembers the Codex session and the finished helper wakes it, again after a followUp", async () => {
    const calls = fakeCodex();
    const repo = makeRepo();
    const call = await connect(repo);
    const d = await call("dispatch", { role: "coder", task: "make a file" }, codexMeta());
    expect(d.wake).toBe(true);
    await until(() => calls().length === 1, 20_000);
    expect(calls()[0].slice(0, 5)).toEqual(
      ["queue", "--thread", THREAD, "--message", `${HEAD}Job ${d.jobId} is done. Next: call \`result\`.`]);

    const f = await call("followUp", { jobId: d.jobId, task: "more" }, codexMeta(OTHER));
    expect(f.wake).toBe(true);
    await until(() => calls().length === 2, 20_000);
    expect(calls()[1][2]).toBe(OTHER);

    const m = await call("message", { jobId: d.jobId, text: "one more thing" }, codexMeta());
    expect(m).toMatchObject({ restarted: true, wake: true });
    await until(() => calls().length === 3, 20_000);

    // A followUp from another host must not wake the old Codex session.
    const g = await call("followUp", { jobId: d.jobId, task: "again" });
    expect(g.wake).toBeUndefined();
    await until(() => readJob(jobDir(repo, d.jobId)).state === "done", 20_000);
    await sleep(300);
    expect(calls()).toHaveLength(3);
  });

  it("does not promise a wake-up when the job ended before its session was stored", async () => {
    const calls = fakeCodex();
    const repo = makeRepo();
    const call = await connect(repo);
    const original = JobManager.prototype.dispatch;
    JobManager.prototype.dispatch = async function (this: JobManager, a) {
      const r = await original.call(this, a);
      await until(() => readJob(jobDir(repo, r.jobId)).state === "done", 20_000);
      return r;
    };
    try {
      const d = await call("dispatch", { role: "coder", task: "make a file" }, codexMeta());
      expect(d.jobId).toBeTruthy();
      expect(d.wake).toBeUndefined();
      expect(calls()).toEqual([]);
    } finally {
      JobManager.prototype.dispatch = original;
    }
  });

  it("notices a crashed runner without another tool call", async () => {
    process.env.FAKE_MODE = "sleep";
    process.env.FAKE_SLEEP_SEC = "20";
    const repo = makeRepo();
    const call = await connect(repo, 100);
    const d = await call("dispatch", { role: "coder", task: "slow" });
    await until(() => readJob(jobDir(repo, d.jobId)).helperPid !== undefined);
    process.kill(readJob(jobDir(repo, d.jobId)).pid!, "SIGKILL");
    await until(() => readJob(jobDir(repo, d.jobId)).state === "failed");
    expect(readJob(jobDir(repo, d.jobId)).error).toBe("helper process vanished");
  });
});

describe("wakeHook (Claude Code)", { timeout: 20_000 }, () => {
  const input = (repo: string, tool: string, args: object, reply: unknown) => JSON.stringify({
    cwd: repo, tool_name: `mcp__harness__${tool}`, tool_input: args,
    tool_response: [{ type: "text", text: JSON.stringify(reply) }],
  });
  const fast = { env: {}, pollMs: 20 };

  it("waits through a requeue and reports the final state only", async () => {
    const repo = makeRepo();
    writeJob(repo, "j1");
    let settled = false;
    const p = wakeHook(input(repo, "dispatch", {}, { jobId: "j1", state: "running" }), fast)
      .then((r) => { settled = true; return r; });
    await sleep(80);
    patchJob(jobDir(repo, "j1"), () => ({ state: "queued" }));
    await sleep(80);
    expect(settled).toBe(false);
    writeJob(repo, "next", { state: "queued", dependsOn: ["j1"], dependsOnMode: "merged" });
    patchJob(jobDir(repo, "j1"), () => ({ state: "done" }));
    expect(await p).toBe(`${HEAD}Job j1 is done. Next: call \`result\`.\nWaiting for you to merge j1: next.`);
    expect(readJob(jobDir(repo, "next")).state).toBe("queued");
  });

  it("watches a restarted job but not a message to a job that is already watched", async () => {
    const repo = makeRepo();
    writeJob(repo, "j1", { state: "failed" });
    const msg = (delivery: string, over: object = { restarted: true }) =>
      input(repo, "message", { jobId: "j1" }, { ok: true, delivery, ...over });
    for (const d of ["restarted", "waiting_for_slot", "waiting_for_keys"]) {
      expect(await wakeHook(msg(d), fast)).toContain("Job j1 failed.");
    }
    for (const d of ["queued", "with_task", "interrupting", "waiting_for_keys"]) {
      expect(await wakeHook(msg(d, {}), fast)).toBeUndefined();
    }
    expect(await wakeHook(msg("restarted", { ok: false }), fast)).toBeUndefined();
  });

  it("a message to a job that already waits for a key is not a restart", async () => {
    delete process.env.OPENCODE_API_KEY;
    const repo = makeRepo();
    writeJob(repo, "j1", { state: "queued" });
    const r = await new JobManager(repo).message("j1", "orchestrator", "hello");
    expect(r).toMatchObject({ ok: true, delivery: "waiting_for_keys" });
    expect(r).not.toHaveProperty("restarted");
  });

  it("does nothing for odd input, unknown jobs, a failed dispatch and helper worktrees", async () => {
    const repo = makeRepo();
    writeJob(repo, "j1", { state: "done" });
    for (const bad of ["", "{", "null", "[]", "{}", input(repo, "dispatch", {}, { code: "BAD" }),
      input(repo, "dispatch", {}, { jobId: "../j1" }), input(repo, "dispatch", {}, { jobId: "nope" }),
      input(repo, "dispatch", {}, { jobId: "j1", state: "failed" }), input(repo, "status", {}, { jobId: "j1" })]) {
      expect(await wakeHook(bad, fast)).toBeUndefined();
    }
    expect(await wakeHook(input(repo, "dispatch", {}, { jobId: "j1", state: "running" }),
      { ...fast, env: { HARNESS_WORKTREE: "/x" } })).toBeUndefined();
  });

  it("finds the job from the project folder when the session moved elsewhere", async () => {
    const repo = makeRepo();
    writeJob(repo, "j1", { state: "done" });
    expect(await wakeHook(input(tmp("th-wake-else-"), "dispatch", {}, { jobId: "j1", state: "running" }),
      { ...fast, env: { CLAUDE_PROJECT_DIR: repo } })).toContain("Job j1 is done.");
  });

  it("stops when the session is gone, when the job is removed, and says so after the time limit", async () => {
    const repo = makeRepo();
    writeJob(repo, "j1");
    const start = input(repo, "dispatch", {}, { jobId: "j1", state: "running" });
    expect(await wakeHook(start, { ...fast, alive: () => false })).toBeUndefined();
    expect(await wakeHook(start, { ...fast, maxMs: 60 }))
      .toBe(`${HEAD}Job j1 is still not finished and is no longer being watched. Next: call \`status\`.`);
    const p = wakeHook(start, fast);
    await sleep(60);
    removeTree(jobDir(repo, "j1"));
    expect(await p).toBeUndefined();
  });

  it("as a program exits 2 with the text on stderr, or 0 silently", async () => {
    const repo = makeRepo();
    writeJob(repo, "j1", { state: "done" });
    const run = (stdin: string) => new Promise<{ code: number | null; err: string; out: string }>((res) => {
      const c = spawn(process.execPath, [join(ROOT, "dist", "wake-hook.js")], { cwd: repo });
      let err = "", out = "";
      c.stderr.on("data", (d) => { err += d; });
      c.stdout.on("data", (d) => { out += d; });
      c.on("close", (code) => res({ code, err, out }));
      c.stdin.end(stdin);
    });
    const [hit, miss] = await Promise.all([
      run(input(repo, "dispatch", {}, { jobId: "j1", state: "running" })), run("not json"),
    ]);
    expect(hit).toEqual({ code: 2, err: `${HEAD}Job j1 is done. Next: call \`result\`.\n`, out: "" });
    expect(miss).toEqual({ code: 0, err: "", out: "" });
  });
});
