import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { JobManager, decideEarlyReturn, readJob, stallReferenceTime, type Job } from "../src/jobs.js";

const ENV_KEYS = ["HARNESS_HOME", "OPENCODE_API_KEY", "HARNESS_CLAUDE_BIN"];
const saved: Record<string, string | undefined> = {};
const dirs: string[] = [];
const repos: string[] = [];

const STALL_MS = 15 * 60_000;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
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
  const d = mkdtempSync(join(tmpdir(), "th-followup-reset-"));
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

/** A finished job with a real clean worktree on its own branch, as followUp requires. */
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
  const dir = join(repo, ".harness", "jobs", id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "job.json"), JSON.stringify(job, null, 2) + "\n");
  return job;
}

beforeEach(() => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  const home = mkdtempSync(join(tmpdir(), "th-followup-reset-home-"));
  dirs.push(home);
  process.env.HARNESS_HOME = home;
  process.env.OPENCODE_API_KEY = "sk-dummy-token-VALUE-12345";
  delete process.env.HARNESS_CLAUDE_BIN;
});

afterEach(async () => {
  // Stop any stub runner still alive and wait for it to exit before removing temp dirs.
  const pids = new Set<number>();
  for (const repo of repos) {
    const jobsRoot = join(repo, ".harness", "jobs");
    let names: string[] = [];
    try { names = readdirSync(jobsRoot); } catch { continue; }
    for (const name of names) {
      try {
        const j = readJob(join(jobsRoot, name));
        if (j.pid !== undefined && j.pid !== process.pid) pids.add(j.pid);
      } catch { /* ignore */ }
    }
  }
  for (const pid of pids) {
    try { process.kill(-pid, "SIGKILL"); } catch {
      try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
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

describe("JobManager.followUp resets lastActivityAt", { timeout: 15_000 }, () => {
  it("clears an old lastActivityAt so the resumed job does not look stalled", async () => {
    const repo = makeRepo();
    const id = "fu-old-activity";
    const fixture = writeDoneJob(repo, id);

    // Premise: the carried-over stale activity timestamp would look stalled on a running job.
    const asRunning: Job = { ...fixture, state: "running" };
    expect(decideEarlyReturn([asRunning], Date.now(), STALL_MS, true).stalled).toEqual([id]);

    const m = new JobManager(repo, { runnerPath: writeStubRunner(repo), pollMs: 20 });
    const res = await m.followUp(id, "second task");
    expect(res.jobId).toBe(id);
    expect(["running", "queued"]).toContain(res.state);

    const job = readJob(join(repo, ".harness", "jobs", id));
    // (a) the old activity timestamp is cleared rather than carried into the new run
    expect(job.lastActivityAt).toBeUndefined();
    expect(job.state === "running" || job.state === "queued").toBe(true);
    expect(job.followUp).toBe(true);
    expect(job.runCount).toBe(2);
    expect(job.task).toBe("second task");
    expect(job.taskHistory).toEqual(["first"]);
    expect(job.startedAt).toBeTruthy();
    expect(Date.parse(job.startedAt!)).toBeGreaterThan(Date.parse(fixture.startedAt!));
    expect(existsSync(job.worktree)).toBe(true);

    // (b) the stall logic uses the new run's start and does not report it as stalled
    expect(stallReferenceTime(job)).toBe(Date.parse(job.startedAt!));
    expect(decideEarlyReturn([job], Date.now(), STALL_MS, true)).toEqual({
      anyFailed: false, stalled: [],
    });

    expect(await until(() => stubStarted(repo, id))).toBe(true);
  });

  it("resets lastActivityAt even when it is older than the previous run's startedAt", async () => {
    const repo = makeRepo();
    const id = "fu-stale-vs-start";
    const startedAt = new Date(Date.now() - 60 * 60_000).toISOString();
    const lastActivityAt = new Date(Date.now() - 3 * 60 * 60_000).toISOString();
    const fixture = writeDoneJob(repo, id, { startedAt, lastActivityAt });
    expect(stallReferenceTime(fixture)).toBe(Date.parse(startedAt));

    const m = new JobManager(repo, { runnerPath: writeStubRunner(repo), pollMs: 20 });
    await m.followUp(id, "again");

    const job = readJob(join(repo, ".harness", "jobs", id));
    expect(job.lastActivityAt).toBeUndefined();
    expect(job.followUp).toBe(true);
    expect(["running", "queued"]).toContain(job.state);
    expect(decideEarlyReturn([job], Date.now(), STALL_MS, true).stalled).toEqual([]);
    expect(await until(() => stubStarted(repo, id))).toBe(true);
  });
});
