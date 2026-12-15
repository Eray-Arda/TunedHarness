import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { execFileSync } from "node:child_process";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, realpathSync, utimesSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JobManager, jobsDir, mergeLockGiveUpMs, TEARDOWN_TIMEOUT_MS, type Job } from "../src/jobs.js";
import { cleanCmd } from "../src/cli.js";
import { createServer } from "../src/mcp.js";

const saved: Record<string, string | undefined> = {};
const ENV_KEYS = ["MARKER_FILE", "HARNESS_HOME"];
const dirs: string[] = [];

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

function makeRepo(): string {
  const d = mkdtempSync(join(tmpdir(), "th-prune-"));
  dirs.push(d);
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
  return r;
}

function writeConfig(r: string, extra = ""): void {
  mkdirSync(join(r, ".harness"), { recursive: true });
  writeFileSync(
    join(r, ".harness", "config.yaml"),
    `maxParallel: 3
roles:
  coder: { profile: go }
profiles:
  go: { backend: opencode-go, model: m1 }
` + extra,
  );
}

function fakeJob(
  r: string,
  id: string,
  state: Job["state"],
  opts: { endedAt?: string; dirty?: boolean; worktree?: boolean; dependsOn?: string[] } = {},
): { dir: string; wt: string; branch: string; job: Job } {
  const branch = `harness/${id}`;
  const wt = join(r, ".harness", "worktrees", id);
  const dir = join(r, ".harness", "jobs", id);
  mkdirSync(dir, { recursive: true });
  if (opts.worktree !== false) {
    mkdirSync(join(r, ".harness", "worktrees"), { recursive: true });
    git(r, "worktree", "add", "-q", "-b", branch, wt, "HEAD");
    if (opts.dirty) writeFileSync(join(wt, "dirty.txt"), "uncommitted\n");
  } else {
    git(r, "branch", branch);
  }
  const job: Job = {
    id, role: "coder", profileName: "go", task: "t", baseRef: "HEAD", branch, worktree: wt, state,
    createdAt: new Date().toISOString(),
    ...(opts.endedAt ? { endedAt: opts.endedAt } : {}),
    ...(opts.dependsOn ? { dependsOn: opts.dependsOn } : {}),
  };
  writeFileSync(join(dir, "job.json"), JSON.stringify(job, null, 2) + "\n");
  return { dir, wt, branch, job };
}

function doneJobWithCommit(r: string, id: string) {
  const f = fakeJob(r, id, "done");
  writeFileSync(join(f.wt, `file-${id}.txt`), "work\n");
  git(f.wt, "add", "-A");
  git(f.wt, "commit", "-q", "-m", `work ${id}`);
  return f;
}

function deadPid(): number {
  return Number(execFileSync(process.execPath, ["-e", "console.log(process.pid)"], { encoding: "utf8" }).trim());
}

const branches = (r: string): string[] =>
  git(r, "for-each-ref", "--format=%(refname:short)", "refs/heads/harness/")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);

beforeEach(() => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  const home = mkdtempSync(join(tmpdir(), "th-prune-home-"));
  dirs.push(home);
  process.env.HARNESS_HOME = home;
  process.env.MARKER_FILE = join(home, "marker.log");
});

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

describe("worktree.teardown", () => {
  it("runs once inside the worktree before merge removes it", async () => {
    const r = makeRepo();
    writeConfig(r, `worktree:\n  teardown: 'echo "$(pwd -P)" >> "$MARKER_FILE"'\n`);
    const f = doneJobWithCommit(r, "j-tear");
    const m = new JobManager(r);
    const res = await m.merge("j-tear", "merge");
    expect(res.ok).toBe(true);
    expect(existsSync(f.wt)).toBe(false);
    expect(m.status("j-tear")[0].state).toBe("merged");
    expect(readFileSync(process.env.MARKER_FILE!, "utf8").trim().split("\n")).toEqual([f.wt]);
  });

  it("a failing teardown is logged and never blocks the merge or removal", async () => {
    const r = makeRepo();
    writeConfig(r, `worktree:\n  teardown: 'echo teardown-boom >&2; exit 7'\n`);
    const f = doneJobWithCommit(r, "j-failtear");
    const m = new JobManager(r);
    const res = await m.merge("j-failtear", "merge");
    expect(res.ok).toBe(true);
    expect(existsSync(f.wt)).toBe(false);
    expect(m.status("j-failtear")[0].state).toBe("merged");
    const log = readFileSync(join(f.dir, "teardown.log"), "utf8");
    expect(log).toContain("teardown-boom");
    expect(log).toContain("7");
  });

  it("clean runs teardown before removing a worktree", async () => {
    const r = makeRepo();
    writeConfig(r, `worktree:\n  teardown: 'echo "$(pwd -P)" >> "$MARKER_FILE"'\n`);
    const f = fakeJob(r, "j-clean", "failed", { endedAt: new Date().toISOString() });
    const lines: string[] = [];
    await cleanCmd(r, { done: true }, (s) => lines.push(s));
    expect(lines.join("\n")).toContain("Removed j-clean");
    expect(existsSync(f.wt)).toBe(false);
    expect(readFileSync(process.env.MARKER_FILE!, "utf8").trim().split("\n")).toEqual([f.wt]);
  });

  it("is not run for throwaway verify-* worktrees", async () => {
    const r = makeRepo();
    writeConfig(r, `worktree:\n  teardown: 'echo ran >> "$MARKER_FILE"'\n`);
    const wt = join(r, ".harness", "worktrees", "verify-j1");
    mkdirSync(wt, { recursive: true });
    writeFileSync(join(wt, "a.txt"), "verify\n");
    const summary = await new JobManager(r).pruneStale();
    expect(summary.removedVerifyWorktrees).toContain("verify-j1");
    expect(existsSync(wt)).toBe(false);
    expect(existsSync(process.env.MARKER_FILE!)).toBe(false);
  });
});

describe("worktree.retainDays", () => {
  it("removes only old merged/cancelled/failed jobs and is idempotent", async () => {
    const r = makeRepo();
    writeConfig(r, "worktree:\n  retainDays: 1\n");
    const old = new Date(Date.now() - 3 * 86400_000).toISOString();
    const recent = new Date(Date.now() - 60_000).toISOString();
    const om = fakeJob(r, "j-om", "merged", { endedAt: old });
    const oc = fakeJob(r, "j-oc", "cancelled", { endedAt: old });
    const of = fakeJob(r, "j-of", "failed", { endedAt: old });
    const ofd = fakeJob(r, "j-ofd", "failed", { endedAt: old, dirty: true });
    const od = fakeJob(r, "j-od", "done", { endedAt: old });
    const orun = fakeJob(r, "j-orun", "running", { endedAt: old });
    const oq = fakeJob(r, "j-oq", "queued", { endedAt: old });
    const rm = fakeJob(r, "j-rm", "merged", { endedAt: recent });
    const summary = await new JobManager(r).pruneStale();
    expect([...summary.removedJobs].sort()).toEqual(["j-oc", "j-of", "j-om"]);
    for (const f of [om, oc, of]) {
      expect(existsSync(f.wt)).toBe(false);
      expect(existsSync(f.dir)).toBe(false);
      expect(branches(r)).not.toContain(`harness/${f.job.id}`);
    }
    for (const f of [ofd, od, orun, oq, rm]) {
      expect(existsSync(f.dir)).toBe(true);
      expect(existsSync(f.wt)).toBe(true);
      expect(branches(r)).toContain(`harness/${f.job.id}`);
    }
    const again = await new JobManager(r).pruneStale();
    expect(again).toEqual({ removedJobs: [], prunedWorktrees: 0, removedLocks: [], removedVerifyWorktrees: [] });
  });

  it("when unset deletes nothing", async () => {
    const r = makeRepo();
    writeConfig(r);
    const old = new Date(Date.now() - 365 * 86400_000).toISOString();
    const f = fakeJob(r, "j-old", "merged", { endedAt: old });
    const summary = await new JobManager(r).pruneStale();
    expect(summary.removedJobs).toEqual([]);
    expect(existsSync(f.wt)).toBe(true);
    expect(existsSync(f.dir)).toBe(true);
    expect(branches(r)).toContain("harness/j-old");
  });

  it("keeps a cancelled job whose worktree has uncommitted changes", async () => {
    const r = makeRepo();
    writeConfig(r, "worktree:\n  retainDays: 1\n");
    const old = new Date(Date.now() - 3 * 86400_000).toISOString();
    const f = fakeJob(r, "j-cancel-dirty", "cancelled", { endedAt: old, dirty: true });
    const summary = await new JobManager(r).pruneStale();
    expect(summary.removedJobs).toEqual([]);
    expect(existsSync(f.wt)).toBe(true);
    expect(existsSync(f.dir)).toBe(true);
    expect(branches(r)).toContain("harness/j-cancel-dirty");
  });

  it("skips the whole retainDays step while a live merge lock is held", async () => {
    const r = makeRepo();
    writeConfig(r, "worktree:\n  retainDays: 1\n");
    const old = new Date(Date.now() - 3 * 86400_000).toISOString();
    const f = fakeJob(r, "j-old", "merged", { endedAt: old });
    const lock = join(jobsDir(r), ".merge.lock");
    mkdirSync(jobsDir(r), { recursive: true });
    writeFileSync(lock, String(process.pid));
    const m = new JobManager(r);
    const first = await m.pruneStale();
    expect(first.removedJobs).toEqual([]);
    expect(existsSync(f.wt)).toBe(true);
    expect(existsSync(f.dir)).toBe(true);
    expect(branches(r)).toContain("harness/j-old");
    rmSync(lock);
    const second = await m.pruneStale();
    expect(second.removedJobs).toEqual(["j-old"]);
    expect(existsSync(f.wt)).toBe(false);
    expect(existsSync(f.dir)).toBe(false);
    expect(branches(r)).not.toContain("harness/j-old");
  });

  it("runs retainDays teardown under the merge lock, not a per-job lock", async () => {
    const r = makeRepo();
    writeConfig(
      r,
      "worktree:\n  retainDays: 1\n  teardown: '" +
        "if [ -f ../../../.harness/jobs/.merge.lock ]; then echo merge >> \"$MARKER_FILE\"; else echo no-merge >> \"$MARKER_FILE\"; fi; " +
        "if [ -f ../../../.harness/jobs/j-old/.lock ]; then echo job-lock >> \"$MARKER_FILE\"; fi'\n",
    );
    const old = new Date(Date.now() - 3 * 86400_000).toISOString();
    const f = fakeJob(r, "j-old", "merged", { endedAt: old });
    const summary = await new JobManager(r).pruneStale();
    expect(summary.removedJobs).toEqual(["j-old"]);
    expect(existsSync(f.dir)).toBe(false);
    expect(readFileSync(process.env.MARKER_FILE!, "utf8").trim().split("\n")).toEqual(["merge"]);
  });

  it("keeps old merged jobs still referenced by queued or running dependents", async () => {
    const r = makeRepo();
    writeConfig(r, "worktree:\n  retainDays: 1\n");
    const old = new Date(Date.now() - 3 * 86400_000).toISOString();
    const byQueued = fakeJob(r, "j-by-queued", "merged", { endedAt: old });
    const byRunning = fakeJob(r, "j-by-running", "merged", { endedAt: old });
    const unreferenced = fakeJob(r, "j-unreferenced", "merged", { endedAt: old });
    fakeJob(r, "j-queued", "queued", { dependsOn: ["j-by-queued"] });
    fakeJob(r, "j-running", "running", { dependsOn: ["j-by-running"] });
    const summary = await new JobManager(r).pruneStale();
    expect(summary.removedJobs).toEqual(["j-unreferenced"]);
    for (const f of [byQueued, byRunning]) {
      expect(existsSync(f.wt)).toBe(true);
      expect(existsSync(f.dir)).toBe(true);
      expect(branches(r)).toContain(`harness/${f.job.id}`);
    }
    expect(existsSync(unreferenced.wt)).toBe(false);
    expect(existsSync(unreferenced.dir)).toBe(false);
  });
});

describe("mergeLockGiveUpMs", () => {
  it("adds a teardown allowance only when worktree.teardown is configured", () => {
    expect(mergeLockGiveUpMs({})).toBe(90_000);
    expect(mergeLockGiveUpMs({ worktree: {} })).toBe(90_000);
    expect(mergeLockGiveUpMs({ worktree: { teardown: "true" } })).toBe(90_000 + TEARDOWN_TIMEOUT_MS * 3);
    expect(mergeLockGiveUpMs({ verify: { timeoutMinutes: 10 } })).toBe(720_000);
    expect(mergeLockGiveUpMs({ verify: { timeoutMinutes: 10 }, worktree: { teardown: "true" } }))
      .toBe(720_000 + TEARDOWN_TIMEOUT_MS * 3);
  });
});

describe("mcp startup prune", () => {
  it("defers pruneStale until after createServer returns", async () => {
    const r = makeRepo();
    writeConfig(r);
    const spy = vi.spyOn(JobManager.prototype, "pruneStale");
    try {
      createServer(r);
      expect(spy).not.toHaveBeenCalled();
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("pruneStale", () => {
  it("removes dead-owner locks and stale/temp files but keeps live locks and fresh tmp files", async () => {
    const r = makeRepo();
    writeConfig(r);
    const base = jobsDir(r);
    mkdirSync(join(base, "j-live"), { recursive: true });
    const deadLock = join(base, "j-live", ".lock");
    writeFileSync(deadLock, String(deadPid()));
    const liveLock = join(base, ".lock");
    writeFileSync(liveLock, String(process.pid));
    const old = new Date(Date.now() - 2 * 3600_000);
    utimesSync(liveLock, old, old);
    const oldStale = join(base, "j-live", ".lock.stale.123.abcd");
    writeFileSync(oldStale, "x");
    utimesSync(oldStale, old, old);
    const freshStale = join(base, "j-live", ".lock.stale.456.ef01");
    writeFileSync(freshStale, "x");
    const oldTmp = join(base, "j-live", "job.json.123.abc.tmp");
    writeFileSync(oldTmp, "x");
    utimesSync(oldTmp, old, old);
    const freshTmp = join(base, "j-live", "job.json.456.def.tmp");
    writeFileSync(freshTmp, "x");
    const summary = await new JobManager(r).pruneStale();
    expect(summary.removedLocks).toContain("j-live/.lock");
    expect(summary.removedLocks).toContain("j-live/.lock.stale.123.abcd");
    expect(summary.removedLocks).not.toContain("j-live/.lock.stale.456.ef01");
    expect(summary.removedLocks).toContain("j-live/job.json.123.abc.tmp");
    expect(existsSync(deadLock)).toBe(false);
    expect(existsSync(oldStale)).toBe(false);
    expect(existsSync(freshStale)).toBe(true);
    expect(existsSync(oldTmp)).toBe(false);
    expect(existsSync(freshTmp)).toBe(true);
    expect(existsSync(liveLock)).toBe(true);
    expect(readFileSync(liveLock, "utf8")).toBe(String(process.pid));
  });

  it("skips verify-* cleanup while a live merge holds the merge lock", async () => {
    const r = makeRepo();
    writeConfig(r);
    const base = jobsDir(r);
    mkdirSync(base, { recursive: true });
    const lock = join(base, ".merge.lock");
    writeFileSync(lock, String(process.pid));
    const wt = join(r, ".harness", "worktrees", "verify-j1");
    mkdirSync(wt, { recursive: true });
    const m = new JobManager(r);
    const first = await m.pruneStale();
    expect(first.removedVerifyWorktrees).toEqual([]);
    expect(existsSync(wt)).toBe(true);
    expect(existsSync(lock)).toBe(true);
    rmSync(lock);
    const second = await m.pruneStale();
    expect(second.removedVerifyWorktrees).toEqual(["verify-j1"]);
    expect(existsSync(wt)).toBe(false);
  });

  it("removes leftover verify-* worktrees and prunes stale git worktree metadata", async () => {
    const r = makeRepo();
    writeConfig(r);
    mkdirSync(join(r, ".harness", "worktrees"), { recursive: true });
    const verifyWt = join(r, ".harness", "worktrees", "verify-j2");
    git(r, "worktree", "add", "-q", "--detach", verifyWt, "HEAD");
    const keep = join(r, ".harness", "worktrees", "j-keep");
    mkdirSync(keep, { recursive: true });
    const gone = join(r, ".harness", "worktrees", "j-gone");
    git(r, "worktree", "add", "-q", "-b", "harness/j-gone", gone, "HEAD");
    rmSync(gone, { recursive: true, force: true });
    const summary = await new JobManager(r).pruneStale();
    expect(summary.removedVerifyWorktrees).toEqual(["verify-j2"]);
    expect(existsSync(verifyWt)).toBe(false);
    expect(existsSync(keep)).toBe(true);
    expect(git(r, "worktree", "list")).not.toContain("verify-j2");
    expect(git(r, "worktree", "list")).not.toContain("j-gone");
    expect(summary.prunedWorktrees).toBeGreaterThanOrEqual(1);
  });

  it("clean --stale runs pruneStale and prints a summary", async () => {
    const r = makeRepo();
    writeConfig(r, "worktree:\n  retainDays: 1\n");
    const old = new Date(Date.now() - 3 * 86400_000).toISOString();
    const f = fakeJob(r, "j-stale", "merged", { endedAt: old });
    const lock = join(jobsDir(r), "dead.lock");
    mkdirSync(jobsDir(r), { recursive: true });
    writeFileSync(lock, String(deadPid()));
    const lines: string[] = [];
    await cleanCmd(r, { stale: true }, (s) => lines.push(s));
    expect(lines.join("\n")).toContain("j-stale");
    expect(existsSync(f.dir)).toBe(false);
    expect(existsSync(f.wt)).toBe(false);
    expect(existsSync(lock)).toBe(false);
  });
});
