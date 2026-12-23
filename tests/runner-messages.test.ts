import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { JobManager, type Job } from "../src/jobs.js";
import { addMessage, listMessages, setMessageState } from "../src/messages.js";
import { removeTree } from "./remove-tree.js";

const ROOT = resolve(import.meta.dirname, "..");
const RUNNER = join(ROOT, "dist", "runner.js");
const FAKE = join(ROOT, "tests", "fixtures", "fake-claude.mjs");
const TOKEN = "sk-dummy-token-VALUE-12345";

let tmpDirs: string[] = [];
let managers: JobManager[] = [];
const saved: Record<string, string | undefined> = {};
const ENV_KEYS = [
  "FAKE_SIDE_DIR", "FAKE_MODE", "FAKE_WAIT_MS", "FAKE_TURN1_MS", "FAKE_SLEEP_SEC",
  "HARNESS_HOME", "HARNESS_CLAUDE_BIN", "OPENCODE_API_KEY",
];

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

function makeRepo(): string {
  const d = mkdtempSync(join(tmpdir(), "th-runner-messages-"));
  tmpDirs.push(d);
  const repo = join(d, "repo");
  mkdirSync(repo);
  const r = realpathSync(repo);
  git(r, "init", "-q", "-b", "main");
  git(r, "config", "user.name", "T");
  git(r, "config", "user.email", "t@example.com");
  git(r, "config", "commit.gpgsign", "false");
  writeFileSync(join(r, ".gitignore"), ".harness/\n");
  writeFileSync(join(r, "a.txt"), "base\n");
  git(r, "add", "-A");
  git(r, "commit", "-q", "-m", "init");
  mkdirSync(join(r, ".harness"), { recursive: true });
  writeFileSync(
    join(r, ".harness", "config.yaml"),
    `maxParallel: 3
roles:
  coder: { profile: go }
profiles:
  go: { backend: opencode-go, model: m1 }
`,
  );
  return r;
}

function mgr(repo: string): JobManager {
  const m = new JobManager(repo, { runnerPath: RUNNER, pollMs: 100 });
  managers.push(m);
  return m;
}

function side(job: Job, f: string): string {
  return join(process.env.FAKE_SIDE_DIR!, job.id, f);
}

function jobDir(repo: string, id: string): string {
  return join(repo, ".harness", "jobs", id);
}

/** A queued first-run job with its own worktree, as dispatch leaves a job waiting for a slot. */
function writeQueuedJob(repo: string, id: string, task: string): Job {
  const branch = `harness/${id}`;
  const worktree = join(repo, ".harness", "worktrees", id);
  mkdirSync(join(repo, ".harness", "worktrees"), { recursive: true });
  git(repo, "worktree", "add", "-q", "-b", branch, worktree, "HEAD");
  const job: Job = {
    id, role: "coder", profileName: "go", task, baseRef: git(repo, "rev-parse", "HEAD").trim(),
    branch, worktree, state: "queued", runCount: 1, createdAt: new Date().toISOString(),
  };
  const dir = join(repo, ".harness", "jobs", id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "job.json"), JSON.stringify(job, null, 2) + "\n");
  return job;
}

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

async function until(cond: () => boolean, ms = 8000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (cond()) return true;
    await new Promise((r) => setTimeout(r, 20));
  }
  return cond();
}

beforeEach(() => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  const home = mkdtempSync(join(tmpdir(), "th-runner-messages-home-"));
  tmpDirs.push(home);
  process.env.HARNESS_HOME = home;
  process.env.HARNESS_CLAUDE_BIN = FAKE;
  process.env.OPENCODE_API_KEY = TOKEN;
  process.env.FAKE_SIDE_DIR = join(home, "side");
  process.env.FAKE_MODE = "ok";
  process.env.FAKE_SLEEP_SEC = "20";
});

afterEach(async () => {
  const pids: number[] = [];
  for (const m of managers) {
    try {
      for (const j of m.status()) {
        if (j.pid) pids.push(j.pid);
        if (j.helperPid) pids.push(j.helperPid);
      }
    } catch { /* ignore */ }
  }
  for (const pid of pids) {
    try { process.kill(-pid, "SIGKILL"); } catch {
      try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
    }
  }
  await until(() => pids.every((p) => !alive(p)), 3000);
  managers = [];
  while (tmpDirs.length) removeTree(tmpDirs.pop()!);
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
  }
});

describe("runner messages", { timeout: 30_000 }, () => {
  it("gives a message sent right after a stop to the restarted run, not the dying helper", async () => {
    process.env.FAKE_MODE = "ignore-term";
    const repo = makeRepo();
    const m = mgr(repo);
    const { jobId } = await m.dispatch({ role: "coder", task: "slow task" });
    const job = () => m.status(jobId)[0];
    expect(await until(() => job().sessionId !== undefined && job().lastActivity !== "helper started")).toBe(true);
    m.cancel(jobId);
    process.env.FAKE_MODE = "ok";
    const r = await m.message(jobId, "user", "change of plan");
    expect(r.ok).toBe(true);
    expect(await until(() => job().state === "done", 15_000)).toBe(true);
    expect(readFileSync(side(job(), "prompt.txt"), "utf8")).toContain("change of plan");
    expect(listMessages(jobDir(repo, jobId)).map((x) => x.state)).toEqual(["delivered"]);
  });

  it("delivers a message sent while running", async () => {
    process.env.FAKE_MODE = "chat";
    const repo = makeRepo();
    const m = mgr(repo);
    const { jobId } = await m.dispatch({ role: "coder", task: "chat task" });
    const dir = jobDir(repo, jobId);
    const started = m.status(jobId)[0];
    // Wait until the runner built the initial prompt and the helper is in its first turn.
    expect(await until(() => existsSync(side(started, "prompt.txt")) && m.status(jobId)[0].state === "running")).toBe(true);
    addMessage(dir, "user", "also check X");
    const w = await m.wait([jobId], 20);
    expect(w.jobs[0].state).toBe("done");
    expect(listMessages(dir)[0].state).toBe("delivered");
    const stdinLines = readFileSync(side(w.jobs[0], "stdin.jsonl"), "utf8").trim().split("\n");
    expect(stdinLines.length).toBeGreaterThanOrEqual(2);
    expect(stdinLines[1]).toContain("also check X");
  });

  it("keeps the helper open for a message that arrives after the turn", async () => {
    process.env.FAKE_MODE = "late-chat";
    const repo = makeRepo();
    const m = mgr(repo);
    const { jobId } = await m.dispatch({ role: "coder", task: "late task" });
    const dir = jobDir(repo, jobId);
    const started = m.status(jobId)[0];
    expect(await until(() => existsSync(side(started, "prompt.txt")))).toBe(true);
    addMessage(dir, "user", "after the turn");
    const w = await m.wait([jobId], 20);
    expect(w.jobs[0].state).toBe("done");
    // The second turn's result wins over the first turn's summary.
    expect(w.jobs[0].summary).toContain("out-1");
    expect(listMessages(dir)[0].state).toBe("delivered");
  });

  it("adds up turns and durations across turns, takes tokens and cost from the last result", async () => {
    process.env.FAKE_MODE = "late-chat";
    const repo = makeRepo();
    const m = mgr(repo);
    const { jobId } = await m.dispatch({ role: "coder", task: "late totals" });
    const dir = jobDir(repo, jobId);
    const started = m.status(jobId)[0];
    expect(await until(() => existsSync(side(started, "prompt.txt")))).toBe(true);
    addMessage(dir, "user", "more");
    const job = (await m.wait([jobId], 20)).jobs[0];
    expect(job.state).toBe("done");
    expect(job.numTurns).toBe(3);
    expect(job.durationMs).toBe(300);
    expect(job.tokens).toEqual({ input: 150, output: 30, cacheRead: 10 });
    expect(job.costUsd).toBeCloseTo(0.02);
    expect(job.summary).toContain("out-1");
  });

  it("puts messages queued before the start after the task", async () => {
    process.env.FAKE_MODE = "ok";
    const repo = makeRepo();
    const m = mgr(repo);
    const queued = writeQueuedJob(repo, "20260101-000000-beef", "second-job-task-marker");
    const dir = jobDir(repo, queued.id);
    addMessage(dir, "user", "early-note-marker");
    m.tick();
    const job = (await m.wait([queued.id], 20)).jobs[0];
    expect(job.state).toBe("done");
    const prompt = readFileSync(side(job, "prompt.txt"), "utf8");
    expect(prompt).toContain("[harness-message");
    const taskAt = prompt.indexOf("second-job-task-marker");
    const noteAt = prompt.indexOf("early-note-marker");
    expect(taskAt).toBeGreaterThan(-1);
    expect(noteAt).toBeGreaterThan(taskAt);
    expect(listMessages(dir)[0].state).toBe("delivered");
  });

  it("puts waiting messages before the follow-up instruction", async () => {
    process.env.FAKE_MODE = "ok";
    const repo = makeRepo();
    const m = mgr(repo);
    const { jobId } = await m.dispatch({ role: "coder", task: "first task" });
    await m.wait([jobId], 20);
    const dir = jobDir(repo, jobId);
    addMessage(dir, "user", "waiting-note-marker");
    await m.followUp(jobId, "followup-instruction-xyz");
    const job = (await m.wait([jobId], 20)).jobs[0];
    expect(job.state).toBe("done");
    const prompt = readFileSync(side(job, "prompt.txt"), "utf8");
    expect(prompt).toContain("[harness-message");
    const noteAt = prompt.indexOf("waiting-note-marker");
    const instructionAt = prompt.indexOf("followup-instruction-xyz");
    expect(noteAt).toBeGreaterThan(-1);
    expect(instructionAt).toBeGreaterThan(noteAt);
    expect(listMessages(dir)[0].state).toBe("delivered");
  });

  it("retries sent and unconfirmed messages on follow-up without resending delivered ones", async () => {
    process.env.FAKE_MODE = "ok";
    const repo = makeRepo();
    const m = mgr(repo);
    const { jobId } = await m.dispatch({ role: "coder", task: "first task" });
    await m.wait([jobId], 20);
    const dir = jobDir(repo, jobId);
    const already = addMessage(dir, "user", "already-confirmed-marker");
    setMessageState(dir, already.id, "sent");
    setMessageState(dir, already.id, "delivered");
    const confirmedAt = listMessages(dir).find((x) => x.id === already.id)!.deliveredAt;
    const sent = addMessage(dir, "user", "sent-retry-marker");
    setMessageState(dir, sent.id, "sent");
    const unconf = addMessage(dir, "user", "unconfirmed-retry-marker");
    setMessageState(dir, unconf.id, "sent");
    setMessageState(dir, unconf.id, "unconfirmed");

    await m.followUp(jobId, "followup-after-retry");
    const job = (await m.wait([jobId], 20)).jobs[0];
    expect(job.state).toBe("done");
    const prompt = readFileSync(side(job, "prompt.txt"), "utf8");
    expect(prompt).toContain("sent-retry-marker");
    expect(prompt).toContain("unconfirmed-retry-marker");
    expect(prompt).toContain("followup-after-retry");
    expect(prompt).not.toContain("already-confirmed-marker");
    const msgs = listMessages(dir);
    expect(msgs.map((x) => x.state)).toEqual(["delivered", "delivered", "delivered"]);
    expect(msgs.find((x) => x.id === already.id)!.deliveredAt).toBe(confirmedAt);
  });

  it("retries an unconfirmed message on a message restart", async () => {
    process.env.FAKE_MODE = "ok";
    const repo = makeRepo();
    const m = mgr(repo);
    const { jobId } = await m.dispatch({ role: "coder", task: "first task" });
    await m.wait([jobId], 20);
    const dir = jobDir(repo, jobId);
    const old = addMessage(dir, "user", "unconfirmed-restart-marker");
    setMessageState(dir, old.id, "sent");
    setMessageState(dir, old.id, "unconfirmed");

    const res = await m.message(jobId, "user", "new-restart-marker");
    expect(res.ok).toBe(true);
    const job = (await m.wait([jobId], 20)).jobs[0];
    expect(job.state).toBe("done");
    const prompt = readFileSync(side(job, "prompt.txt"), "utf8");
    expect(prompt).toContain("unconfirmed-restart-marker");
    expect(prompt).toContain("new-restart-marker");
    expect(listMessages(dir).map((x) => x.state)).toEqual(["delivered", "delivered"]);
  });

  it("marks a follow-up run in the stream", async () => {
    process.env.FAKE_MODE = "ok";
    const repo = makeRepo();
    const m = mgr(repo);
    const { jobId } = await m.dispatch({ role: "coder", task: "first task" });
    await m.wait([jobId], 20);
    await m.followUp(jobId, "again");
    const job = (await m.wait([jobId], 20)).jobs[0];
    expect(job.state).toBe("done");
    const raw = readFileSync(join(jobDir(repo, jobId), "stream.jsonl"), "utf8");
    const events = raw.trim().split("\n").map((line) => JSON.parse(line));
    const marker = events.find((ev) => ev?.type === "harness" && ev?.subtype === "run");
    expect(marker).toBeDefined();
    expect(marker.run).toBe(2);
    expect(marker.instruction).toBe("again");
  });
});
