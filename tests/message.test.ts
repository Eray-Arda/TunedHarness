import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { JobManager, jobsDir, readJob, type Job } from "../src/jobs.js";
import { addMessage, listMessages, setMessageState } from "../src/messages.js";

const ENV_KEYS = ["HARNESS_HOME", "OPENCODE_API_KEY", "HARNESS_CLAUDE_BIN", "HARNESS_NO_TICK"];
const saved: Record<string, string | undefined> = {};
const dirs: string[] = [];
const repos: string[] = [];

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

async function until(cond: () => boolean, ms = 3000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (cond()) return true;
    await sleep(20);
  }
  return cond();
}

function makeRepo(): string {
  const d = mkdtempSync(join(tmpdir(), "th-message-"));
  dirs.push(d);
  const repo = join(d, "repo");
  mkdirSync(repo);
  const r = realpathSync(repo);
  repos.push(r);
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

/** A no-op runner script outside the repo that records the job dir it was spawned for. */
function writeStubRunner(repo: string): string {
  const file = join(dirname(repo), "stub-runner.mjs");
  const log = join(dirname(repo), "stub-runner.log");
  writeFileSync(
    file,
    `import { appendFileSync } from "node:fs";\n` +
      `appendFileSync(${JSON.stringify(log)}, process.argv[2] + "\\n");\n` +
      `process.exit(0);\n`,
  );
  return file;
}

function stubStarted(repo: string, jobId: string): boolean {
  try {
    const lines = readFileSync(join(dirname(repo), "stub-runner.log"), "utf8").split("\n").filter(Boolean);
    return lines.some((p) => basename(p) === jobId);
  } catch {
    return false;
  }
}

function jobDir(repo: string, id: string): string {
  return join(repo, ".harness", "jobs", id);
}

/** A finished job with a real clean worktree on its own branch. */
function writeDoneJob(repo: string, id: string, over: Partial<Job> = {}): Job {
  const branch = `harness/${id}`;
  const worktree = join(repo, ".harness", "worktrees", id);
  mkdirSync(join(repo, ".harness", "worktrees"), { recursive: true });
  git(repo, "worktree", "add", "-q", "-b", branch, worktree, "HEAD");
  const old = new Date(Date.now() - 2 * 60 * 60_000).toISOString();
  const job: Job = {
    id, role: "coder", profileName: "go", task: "first",
    baseRef: git(repo, "rev-parse", "HEAD").trim(),
    branch, worktree, state: "done",
    createdAt: old, startedAt: old, endedAt: old,
    sessionId: `fake-session-${id}`,
    lastActivityAt: old,
    ...over,
  };
  const dir = jobDir(repo, id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "job.json"), JSON.stringify(job, null, 2) + "\n");
  return job;
}

function writeQueuedJob(repo: string, id: string): Job {
  const job = writeDoneJob(repo, id, { state: "queued" });
  const { startedAt: _s, endedAt: _e, sessionId: _sid, ...rest } = job;
  writeFileSync(join(jobDir(repo, id), "job.json"), JSON.stringify(rest, null, 2) + "\n");
  return rest as Job;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

beforeEach(() => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  const home = mkdtempSync(join(tmpdir(), "th-message-home-"));
  dirs.push(home);
  process.env.HARNESS_HOME = home;
  process.env.OPENCODE_API_KEY = "sk-dummy-token-VALUE-12345";
  delete process.env.HARNESS_CLAUDE_BIN;
  delete process.env.HARNESS_NO_TICK;
});

afterEach(async () => {
  const pids = new Set<number>();
  for (const repo of repos) {
    const root = join(repo, ".harness", "jobs");
    let names: string[] = [];
    try { names = readdirSync(root); } catch { /* none */ }
    for (const name of names) {
      if (name.startsWith(".")) continue;
      try {
        const j = readJob(join(root, name));
        if (j.pid !== undefined && j.pid !== process.pid) pids.add(j.pid);
      } catch { /* ignore */ }
    }
  }
  for (const pid of pids) {
    try { process.kill(-pid, "SIGKILL"); } catch {
      try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
    }
  }
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline && [...pids].some(pidAlive)) await sleep(20);
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
  repos.length = 0;
});

describe("JobManager.message", { timeout: 25_000 }, () => {
  it("saves to a running job without waiting for the merge lock", async () => {
    const repo = makeRepo();
    const id = "run-lock-free";
    writeDoneJob(repo, id, { state: "running" });
    const jobsRoot = jobsDir(repo);
    const lockFile = join(jobsRoot, ".merge.lock");
    writeFileSync(lockFile, String(process.pid));
    try {
      const m = new JobManager(repo, { runnerPath: writeStubRunner(repo), pollMs: 20 });
      const res = await m.message(id, "orchestrator", "hello while running");
      expect(res).toMatchObject({ ok: true, delivery: "queued", state: "running" });
      const msgs = listMessages(jobDir(repo, id));
      expect(msgs).toHaveLength(1);
      expect(msgs[0]).toMatchObject({ from: "orchestrator", text: "hello while running", state: "queued" });
    } finally {
      rmSync(lockFile, { force: true });
    }
  });

  it("restarts a done job: queued or running, followUp, runCount 2, task unchanged", async () => {
    const repo = makeRepo();
    const id = "done-restart";
    writeDoneJob(repo, id);
    const runner = writeStubRunner(repo);
    const m = new JobManager(repo, { runnerPath: runner, pollMs: 20 });
    const res = await m.message(id, "user", "more please");
    expect(res.ok).toBe(true);
    if (res.ok) expect(["restarted", "waiting_for_slot"]).toContain(res.delivery);
    const job = readJob(jobDir(repo, id));
    expect(["queued", "running"]).toContain(job.state);
    expect(job.followUp).toBe(true);
    expect(job.messageRestart).toBe(true);
    expect(job.runCount).toBe(2);
    expect(job.task).toBe("first");
    expect(job.taskHistory).toBeUndefined();
    expect(job.lastActivityAt).toBeUndefined();
    expect(listMessages(jobDir(repo, id))[0].state).toBe("queued");
    expect(await until(() => stubStarted(repo, id))).toBe(true);
  });

  it("commits a stopped job's dirty files before restarting", async () => {
    const repo = makeRepo();
    const id = "stopped-dirty";
    const fixture = writeDoneJob(repo, id, { state: "cancelled" });
    writeFileSync(join(fixture.worktree, "leftover.txt"), "half finished work\n");
    const m = new JobManager(repo, { runnerPath: writeStubRunner(repo), pollMs: 20 });
    const res = await m.message(id, "user", "continue");
    expect(res.ok).toBe(true);
    const subject = git(fixture.worktree, "log", "-1", "--format=%s").trim();
    expect(subject).toBe("harness: uncommitted changes from helper");
    expect(git(fixture.worktree, "status", "--porcelain").trim()).toBe("");
    expect(existsSync(join(fixture.worktree, "leftover.txt"))).toBe(true);
    const job = readJob(jobDir(repo, id));
    expect(job.runCount).toBe(2);
    expect(job.followUp).toBe(true);
    expect(job.messageRestart).toBe(true);
    expect(await until(() => stubStarted(repo, id))).toBe(true);
  });

  it("keeps the message when the old helper is still alive", async () => {
    const repo = makeRepo();
    const id = "still-alive";
    writeDoneJob(repo, id, { state: "cancelled", helperPid: process.pid });
    const m = new JobManager(repo, { runnerPath: writeStubRunner(repo), pollMs: 20 });
    const res = await m.message(id, "user", "wait for me");
    expect(res).toMatchObject({ ok: false, reason: "STILL_STOPPING", kept: true });
    expect(listMessages(jobDir(repo, id))).toHaveLength(1);
    expect(listMessages(jobDir(repo, id))[0].state).toBe("queued");
    expect(readJob(jobDir(repo, id)).state).toBe("cancelled");
  });

  it("refuses a merged job and a never-started one, storing nothing", async () => {
    const repo = makeRepo();
    const m = new JobManager(repo, { runnerPath: writeStubRunner(repo), pollMs: 20 });
    const mergedId = "merged-job";
    writeDoneJob(repo, mergedId, { state: "merged" });
    const mergedRes = await m.message(mergedId, "user", "hello");
    expect(mergedRes).toMatchObject({ ok: false, reason: "MERGED", kept: false });
    expect(listMessages(jobDir(repo, mergedId))).toEqual([]);

    const neverId = "never-job";
    mkdirSync(jobDir(repo, neverId), { recursive: true });
    const never: Job = {
      id: neverId, role: "coder", profileName: "go", task: "t",
      baseRef: "HEAD", branch: `harness/${neverId}`,
      worktree: join(repo, ".harness", "worktrees", neverId),
      state: "failed", createdAt: new Date().toISOString(),
    };
    writeFileSync(join(jobDir(repo, neverId), "job.json"), JSON.stringify(never));
    const neverRes = await m.message(neverId, "user", "hello");
    expect(neverRes).toMatchObject({ ok: false, reason: "NEVER_STARTED", kept: false });
    expect(listMessages(jobDir(repo, neverId))).toEqual([]);
  });

  it("leaves a restart queued when keys are missing and does not fail it", async () => {
    const repo = makeRepo();
    const id = "missing-keys";
    writeDoneJob(repo, id);
    delete process.env.OPENCODE_API_KEY;
    const m = new JobManager(repo, { runnerPath: writeStubRunner(repo), pollMs: 20 });
    const res = await m.message(id, "user", "later");
    expect(res).toMatchObject({
      ok: true, delivery: "waiting_for_keys", state: "queued", missing: ["OPENCODE_API_KEY"],
    });
    const job = readJob(jobDir(repo, id));
    expect(job.state).toBe("queued");
    expect(job.messageRestart).toBe(true);
    expect(job.followUp).toBe(true);
    expect(job.error).toBeUndefined();
    expect(stubStarted(repo, id)).toBe(false);
  });

  it("startOnly leaves other queued jobs alone", async () => {
    const repo = makeRepo();
    const targetId = "start-target";
    const otherId = "start-other";
    writeDoneJob(repo, targetId);
    writeQueuedJob(repo, otherId);
    const m = new JobManager(repo, { runnerPath: writeStubRunner(repo), pollMs: 20 });
    const res = await m.message(targetId, "user", "go", { startOnly: true });
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.delivery).toBe("restarted");
    expect(await until(() => stubStarted(repo, targetId))).toBe(true);
    await sleep(150);
    expect(readJob(jobDir(repo, otherId)).state).toBe("queued");
    expect(stubStarted(repo, otherId)).toBe(false);
  });

  it("followUp accepts a cancelled job", async () => {
    const repo = makeRepo();
    const id = "follow-cancel";
    writeDoneJob(repo, id, { state: "cancelled" });
    const m = new JobManager(repo, { runnerPath: writeStubRunner(repo), pollMs: 20 });
    const res = await m.followUp(id, "again");
    expect(res.jobId).toBe(id);
    expect(["queued", "running"]).toContain(res.state);
    const job = readJob(jobDir(repo, id));
    expect(job.followUp).toBe(true);
    expect(job.messageRestart).toBeUndefined();
    expect(job.runCount).toBe(2);
    expect(job.task).toBe("again");
    expect(job.taskHistory).toEqual(["first"]);
    expect(await until(() => stubStarted(repo, id))).toBe(true);
  });

  it("refuses to merge a done job with a pending message", async () => {
    const repo = makeRepo();
    const id = "done-pending";
    writeDoneJob(repo, id);
    addMessage(jobDir(repo, id), "user", "do this first");
    const m = new JobManager(repo, { runnerPath: writeStubRunner(repo), pollMs: 20 });
    const r = await m.merge(id, "merge");
    expect(r).toMatchObject({ ok: false, reason: "UNDELIVERED_MESSAGE" });
    if (!r.ok) expect(r.hint).toContain("followUp delivers it");
    const dry = await m.merge(id, "merge", { dryRun: true });
    expect(dry).toMatchObject({ ok: false, reason: "UNDELIVERED_MESSAGE" });
    expect(readJob(jobDir(repo, id)).state).toBe("done");
    expect(listMessages(jobDir(repo, id))[0].state).toBe("queued");
  });

  it("refuses to merge a done job with sent or unconfirmed messages, but allows confirmed ones", async () => {
    const repo = makeRepo();
    const m = new JobManager(repo, { runnerPath: writeStubRunner(repo), pollMs: 20 });
    for (const state of ["sent", "unconfirmed"] as const) {
      const id = `done-${state}`;
      writeDoneJob(repo, id);
      const msg = addMessage(jobDir(repo, id), "user", "retry me");
      expect(setMessageState(jobDir(repo, id), msg.id, "sent")).toBe(true);
      if (state === "unconfirmed") {
        expect(setMessageState(jobDir(repo, id), msg.id, "unconfirmed")).toBe(true);
      }
      for (const dryRun of [false, true]) {
        const r = await m.merge(id, "merge", { dryRun });
        expect(r).toMatchObject({ ok: false, reason: "UNDELIVERED_MESSAGE" });
      }
      expect(readJob(jobDir(repo, id)).state).toBe("done");
      expect(listMessages(jobDir(repo, id))[0].state).toBe(state);
    }
    const deliveredId = "done-delivered";
    writeDoneJob(repo, deliveredId);
    const dm = addMessage(jobDir(repo, deliveredId), "user", "confirmed");
    expect(setMessageState(jobDir(repo, deliveredId), dm.id, "sent")).toBe(true);
    expect(setMessageState(jobDir(repo, deliveredId), dm.id, "delivered")).toBe(true);
    expect(await m.merge(deliveredId, "merge")).toMatchObject({ ok: true, merged: true, noChanges: true });
  });

  it("closeContained skips jobs with sent or unconfirmed messages and closes confirmed ones", async () => {
    const repo = makeRepo();
    const addCommit = (job: Job, file: string) => {
      writeFileSync(join(job.worktree, file), `${file}\n`);
      git(job.worktree, "add", file);
      git(job.worktree, "commit", "-q", "-m", `work ${file}`);
    };
    const confirmed = writeDoneJob(repo, "contained-confirmed");
    addCommit(confirmed, "confirmed.txt");
    const sent = writeDoneJob(repo, "contained-sent");
    git(sent.worktree, "merge", "--ff-only", confirmed.branch);
    addCommit(sent, "sent.txt");
    const unconfirmed = writeDoneJob(repo, "contained-unconfirmed");
    git(unconfirmed.worktree, "merge", "--ff-only", sent.branch);
    addCommit(unconfirmed, "unconfirmed.txt");
    const top = writeDoneJob(repo, "contained-top");
    git(top.worktree, "merge", "--ff-only", unconfirmed.branch);
    addCommit(top, "top.txt");

    const confirmedMsg = addMessage(jobDir(repo, confirmed.id), "user", "confirmed");
    setMessageState(jobDir(repo, confirmed.id), confirmedMsg.id, "sent");
    setMessageState(jobDir(repo, confirmed.id), confirmedMsg.id, "delivered");
    const sentMsg = addMessage(jobDir(repo, sent.id), "user", "sent but unconfirmed");
    setMessageState(jobDir(repo, sent.id), sentMsg.id, "sent");
    const unconfirmedMsg = addMessage(jobDir(repo, unconfirmed.id), "user", "unconfirmed");
    setMessageState(jobDir(repo, unconfirmed.id), unconfirmedMsg.id, "sent");
    setMessageState(jobDir(repo, unconfirmed.id), unconfirmedMsg.id, "unconfirmed");

    const m = new JobManager(repo, { runnerPath: writeStubRunner(repo), pollMs: 20 });
    const res = await m.merge(top.id, "merge");
    expect(res).toMatchObject({ ok: true, merged: true, alsoMerged: [confirmed.id] });
    expect(readJob(jobDir(repo, confirmed.id)).state).toBe("merged");
    expect(readJob(jobDir(repo, sent.id)).state).toBe("done");
    expect(readJob(jobDir(repo, unconfirmed.id)).state).toBe("done");
    expect(listMessages(jobDir(repo, sent.id))[0].state).toBe("sent");
    expect(listMessages(jobDir(repo, unconfirmed.id))[0].state).toBe("unconfirmed");
  });
});
