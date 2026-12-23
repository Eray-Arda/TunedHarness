import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { JobManager, patchJob, readJob, type Job } from "../src/jobs.js";
import { compactJob } from "../src/mcp.js";
import { createWorktree, headSha, mergeMainHead, parentCount } from "../src/git.js";
import { removeTree } from "./remove-tree.js";

const ROOT = resolve(import.meta.dirname, "..");
const RUNNER = join(ROOT, "dist", "runner.js");
const FAKE = join(ROOT, "tests", "fixtures", "fake-claude.mjs");
const TOKEN = "sk-dummy-token-VALUE-12345";

let tmpDirs: string[] = [];
let repos: string[] = [];
let managers: JobManager[] = [];
const saved: Record<string, string | undefined> = {};
const ENV_KEYS = ["FAKE_SIDE_DIR", "HARNESS_HOME", "HARNESS_CLAUDE_BIN", "OPENCODE_API_KEY", "FAKE_MODE", "FAKE_SLEEP_SEC"];

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

function makeRepo(maxParallel = 3): string {
  const d = mkdtempSync(join(tmpdir(), "th-merged-"));
  tmpDirs.push(d);
  const repo = join(d, "my repo");
  mkdirSync(repo);
  const r = realpathSync(repo);
  repos.push(r);
  git(r, "init", "-q", "-b", "main");
  git(r, "config", "user.name", "T");
  git(r, "config", "user.email", "t@example.com");
  git(r, "config", "commit.gpgsign", "false");
  writeFileSync(join(r, ".gitignore"), ".harness/\n");
  writeFileSync(join(r, "shared.txt"), "base\n");
  mkdirSync(join(r, ".harness"));
  writeFileSync(
    join(r, ".harness", "config.yaml"),
    `maxParallel: ${maxParallel}
roles:
  coder: { profile: go }
profiles:
  go: { backend: opencode-go, model: m1 }
`,
  );
  git(r, "add", "-A");
  git(r, "commit", "-q", "-m", "init");
  return r;
}

function mgr(repo: string): JobManager {
  const m = new JobManager(repo, { runnerPath: RUNNER, pollMs: 50 });
  managers.push(m);
  return m;
}

function newJobRecord(r: string, id: string, state: Job["state"], opts: {
  dependsOn?: string[]; dependsOnMode?: "done" | "merged";
} = {}): Job {
  const branch = `harness/${id}`;
  const wt = join(r, ".harness", "worktrees", id);
  const dir = join(r, ".harness", "jobs", id);
  mkdirSync(dir, { recursive: true });
  mkdirSync(join(r, ".harness", "worktrees"), { recursive: true });
  const now = new Date().toISOString();
  const baseRef = headSha(r);
  git(r, "worktree", "add", "-q", "-b", branch, wt, "HEAD");
  const job: Job = {
    id, role: "coder", profileName: "go", task: "t", baseRef, branch, worktree: wt, state,
    createdAt: now,
    ...(state === "running" ? { startedAt: now } : {}),
    ...(opts.dependsOn ? { dependsOn: opts.dependsOn } : {}),
    ...(opts.dependsOnMode ? { dependsOnMode: opts.dependsOnMode } : {}),
  };
  writeFileSync(join(dir, "job.json"), JSON.stringify(job, null, 2) + "\n");
  return job;
}

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

async function until(cond: () => boolean, ms = 5000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (cond()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return cond();
}

beforeEach(() => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  const home = mkdtempSync(join(tmpdir(), "th-merged-home-"));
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
  for (const repo of repos) {
    const jobsRoot = join(repo, ".harness", "jobs");
    if (!existsSync(jobsRoot)) continue;
    for (const name of readdirSync(jobsRoot)) {
      try {
        const job = readJob(join(jobsRoot, name));
        if (job.pid) pids.push(job.pid);
      } catch { /* ignore */ }
    }
  }
  for (const pid of pids) { try { process.kill(-pid, "SIGKILL"); } catch { /* gone */ } }
  await until(() => pids.every((p) => !alive(p)), 3000);
  managers = [];
  repos = [];
  while (tmpDirs.length) removeTree(tmpDirs.pop()!);
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
  }
});

describe("dependsOnMode validation and storage", () => {
  it("rejects dependsOnMode without dependsOn", async () => {
    const repo = makeRepo();
    const m = mgr(repo);
    await expect(m.dispatch({ role: "coder", task: "b", dependsOnMode: "merged" }))
      .rejects.toMatchObject({ code: "BAD_ARGS", message: expect.stringMatching(/dependsOn/) });
    await expect(m.dispatch({ role: "coder", task: "b", dependsOn: [], dependsOnMode: "merged" }))
      .rejects.toMatchObject({ code: "BAD_ARGS" });
    await expect(m.dispatch({ role: "coder", task: "b", dependsOnMode: "done" }))
      .rejects.toMatchObject({ code: "BAD_ARGS" });
    // Rejected dispatches leave no worktree or job behind.
    expect(existsSync(join(repo, ".harness", "worktrees")) ? readdirSync(join(repo, ".harness", "worktrees")).length : 0).toBe(0);
    expect(existsSync(join(repo, ".harness", "jobs")) ? readdirSync(join(repo, ".harness", "jobs")).length : 0).toBe(0);
  });

  it("rejects an unknown dependsOnMode value", async () => {
    const repo = makeRepo();
    const dep = newJobRecord(repo, "dep-run", "running");
    const m = mgr(repo);
    await expect(m.dispatch({
      role: "coder", task: "b", dependsOn: [dep.id], dependsOnMode: "later" as unknown as "merged",
    })).rejects.toMatchObject({ code: "BAD_ARGS" });
    expect(existsSync(join(repo, ".harness", "jobs", "dep-run"))).toBe(true);
    expect(readdirSync(join(repo, ".harness", "jobs"))).toEqual(["dep-run"]);
  });

  it("stores merged mode on the job, omits the default, and shows it in compactJob", async () => {
    const repo = makeRepo();
    const dep = newJobRecord(repo, "dep-run", "running");
    const m = mgr(repo);
    const merged = await m.dispatch({ role: "coder", task: "b", dependsOn: [dep.id], dependsOnMode: "merged" });
    expect(merged.state).toBe("queued");
    expect(merged.blockedBy).toEqual([dep.id]);
    expect(merged.queuePosition).toBeUndefined();
    const jb = readJob(join(repo, ".harness", "jobs", merged.jobId));
    expect(jb.dependsOnMode).toBe("merged");
    expect(compactJob(jb, m.blockedBy(jb))).toMatchObject({ dependsOnMode: "merged", blockedBy: [dep.id] });

    const def = await m.dispatch({ role: "coder", task: "c", dependsOn: [dep.id] });
    const jc = readJob(join(repo, ".harness", "jobs", def.jobId));
    expect("dependsOnMode" in jc).toBe(false);
    expect(JSON.parse(JSON.stringify(compactJob(jc, m.blockedBy(jc))))).not.toHaveProperty("dependsOnMode");
  });
});

describe("dependsOnMode 'merged' scheduling", () => {
  it("blocks while the dependency is done, unblocks once merged; default mode is unchanged", () => {
    const repo = makeRepo();
    const m = mgr(repo);
    const dep = newJobRecord(repo, "dep-done", "done");
    const mergedJob = newJobRecord(repo, "job-merged", "queued", {
      dependsOn: [dep.id], dependsOnMode: "merged",
    });
    expect(m.blockedBy(mergedJob)).toEqual([dep.id]);
    expect(m.queuePositions().has(mergedJob.id)).toBe(false);

    const defaultJob = newJobRecord(repo, "job-default", "queued", { dependsOn: [dep.id] });
    expect(m.blockedBy(defaultJob)).toEqual([]);
    expect(m.queuePositions().has(defaultJob.id)).toBe(true);

    patchJob(join(repo, ".harness", "jobs", dep.id), () => ({ state: "merged" }));
    expect(m.blockedBy(mergedJob)).toEqual([]);
    expect(m.queuePositions().has(mergedJob.id)).toBe(true);
  });

  it("still blocks while the dependency is running or queued", () => {
    const repo = makeRepo();
    const m = mgr(repo);
    for (const state of ["running", "queued"] as const) {
      const dep = newJobRecord(repo, `dep-${state}`, state);
      const job = newJobRecord(repo, `job-${state}`, "queued", {
        dependsOn: [dep.id], dependsOnMode: "merged",
      });
      expect(m.blockedBy(job)).toEqual([dep.id]);
      if (state === "queued") {
        // A queued dependency that is not merged is still blocking, never satisfying.
        expect(m.blockedBy(job)).toContain(dep.id);
      }
    }
  });

  it("fails the dependent when a dependency fails or is cancelled", () => {
    for (const state of ["failed", "cancelled"] as const) {
      const repo = makeRepo();
      const m = mgr(repo);
      const dep = newJobRecord(repo, `dep-${state}`, state);
      const job = newJobRecord(repo, "job-waiting", "queued", {
        dependsOn: [dep.id], dependsOnMode: "merged",
      });
      m.tick();
      const after = m.status(job.id)[0];
      expect(after.state).toBe("failed");
      expect(after.error).toBe(`dependency ${dep.id} ${state}`);
      expect(after.pid).toBeUndefined();
    }
  });
});

describe("mergeMainHead", () => {
  it("fast-forwards a worktree branch with no commits of its own", () => {
    const repo = makeRepo();
    const wt = createWorktree(repo, "ff", "HEAD");
    const before = git(wt.path, "rev-parse", "HEAD").trim();
    writeFileSync(join(repo, "main.txt"), "main\n");
    git(repo, "add", "main.txt");
    git(repo, "commit", "-q", "-m", "main adds main.txt");
    const mainHead = headSha(repo);

    mergeMainHead(wt.path, mainHead);
    expect(git(wt.path, "rev-parse", "HEAD").trim()).toBe(mainHead);
    expect(git(wt.path, "rev-parse", "HEAD~1").trim()).toBe(before);
    expect(readFileSync(join(wt.path, "main.txt"), "utf8")).toBe("main\n");
    expect(git(wt.path, "rev-list", "--count", "HEAD").trim()).toBe("2");
  });

  it("merges the current main HEAD into a diverged worktree branch", () => {
    const repo = makeRepo();
    const wt = createWorktree(repo, "diverged", "HEAD");
    writeFileSync(join(wt.path, "own.txt"), "own\n");
    git(wt.path, "add", "own.txt");
    git(wt.path, "commit", "-q", "-m", "own work");
    const own = git(wt.path, "rev-parse", "HEAD").trim();

    writeFileSync(join(repo, "main.txt"), "main\n");
    git(repo, "add", "main.txt");
    git(repo, "commit", "-q", "-m", "main work");
    const mainHead = headSha(repo);

    mergeMainHead(wt.path, mainHead);
    const mergedHead = git(wt.path, "rev-parse", "HEAD").trim();
    expect(mergedHead).not.toBe(mainHead);
    expect(mergedHead).not.toBe(own);
    expect(readFileSync(join(wt.path, "own.txt"), "utf8")).toBe("own\n");
    expect(readFileSync(join(wt.path, "main.txt"), "utf8")).toBe("main\n");
    expect(parentCount(repo, mergedHead)).toBe(2);
    // Main itself is untouched.
    expect(headSha(repo)).toBe(mainHead);
  });

  it("does nothing when the branch already contains the main HEAD", () => {
    const repo = makeRepo();
    const wt = createWorktree(repo, "uptodate", "HEAD");
    const before = git(wt.path, "rev-parse", "HEAD").trim();
    mergeMainHead(wt.path, headSha(repo));
    expect(git(wt.path, "rev-parse", "HEAD").trim()).toBe(before);
  });

  it("aborts on conflict, names the files and leaves the worktree clean", () => {
    const repo = makeRepo();
    const wt = createWorktree(repo, "conflict", "HEAD");
    writeFileSync(join(wt.path, "shared.txt"), "theirs\n");
    git(wt.path, "add", "shared.txt");
    git(wt.path, "commit", "-q", "-m", "theirs");
    const wtHead = git(wt.path, "rev-parse", "HEAD").trim();

    writeFileSync(join(repo, "shared.txt"), "ours\n");
    git(repo, "add", "shared.txt");
    git(repo, "commit", "-q", "-m", "ours");
    const mainHead = headSha(repo);

    expect(() => mergeMainHead(wt.path, mainHead)).toThrow(/main HEAD .*conflicts in shared\.txt/);
    expect(git(wt.path, "rev-parse", "HEAD").trim()).toBe(wtHead);
    expect(git(wt.path, "status", "--porcelain").trim()).toBe("");
    expect(existsSync(join(wt.path, ".git"))).toBe(true);
    expect(readFileSync(join(wt.path, "shared.txt"), "utf8")).toBe("theirs\n");
  });
});

describe("dependsOnMode 'merged' through the runner", { timeout: 30_000 }, () => {
  it("waits for the dependency to be merged, then starts from the current main HEAD", async () => {
    const repo = makeRepo();
    const m = mgr(repo);
    const a = (await m.dispatch({ role: "coder", task: "a" })).jobId;
    expect((await m.wait([a], 20)).jobs[0].state).toBe("done");

    const d = await m.dispatch({ role: "coder", task: "b", dependsOn: [a], dependsOnMode: "merged" });
    expect(d.state).toBe("queued");
    expect(d.blockedBy).toEqual([a]);
    expect(d.queuePosition).toBeUndefined();
    const sb = m.status(d.jobId)[0];
    expect(compactJob(sb, m.blockedBy(sb))).toMatchObject({
      dependsOnMode: "merged", blockedBy: [a],
    });

    expect((await m.merge(a, "merge")).ok).toBe(true);
    const mainHead = headSha(repo);
    const wb = await m.wait([d.jobId], 20);
    expect(wb.timedOut).toBe(false);
    const jb = wb.jobs[0];
    expect(jb.state).toBe("done");
    expect(jb.ownBase).toBe(mainHead);
    // fake-claude numbers its output file after the files already present: out-2 proves out-1 was there.
    expect(existsSync(join(jb.worktree, "out-1.txt"))).toBe(true);
    expect(existsSync(join(jb.worktree, "out-2.txt"))).toBe(true);

    const r = m.result(d.jobId);
    expect(r.commits).toHaveLength(1);
    expect(r.commits[0]).toContain(`fake work ${d.jobId}`);
    expect(r.inheritedCommits?.join("\n")).toContain(`fake work ${a}`);
    expect(r.diffStat).toContain("out-2.txt");
    expect(r.diffStat).not.toContain("out-1.txt");
    const diff = m.diff(d.jobId);
    expect(diff.inheritedFrom).toEqual([a]);
    expect(diff.files).toEqual(["A\tout-2.txt"]);

    const mr = await m.merge(d.jobId, "merge");
    expect(mr).toMatchObject({ ok: true, merged: true });
    expect((mr as { alsoMerged?: string[] }).alsoMerged).toBeUndefined();
    expect(m.status(d.jobId)[0].state).toBe("merged");
    expect(existsSync(join(repo, "out-2.txt"))).toBe(true);
  });

  it("works after a squash merge and when the dependency is already merged", async () => {
    const repo = makeRepo();
    const m = mgr(repo);
    const a = (await m.dispatch({ role: "coder", task: "a" })).jobId;
    expect((await m.wait([a], 20)).jobs[0].state).toBe("done");
    expect((await m.merge(a, "squash")).ok).toBe(true);

    const b = await m.dispatch({ role: "coder", task: "b", dependsOn: [a], dependsOnMode: "merged" });
    const jb = (await m.wait([b.jobId], 20)).jobs[0];
    expect(jb.state).toBe("done");
    expect(existsSync(join(jb.worktree, "out-1.txt"))).toBe(true);
    // The base equals the main HEAD it branched from, so there are no inherited commits to list.
    expect(jb.ownBase).toBe(jb.baseRef);
    const r = m.result(b.jobId);
    expect(r.commits).toHaveLength(1);
    expect(r.inheritedCommits).toBeUndefined();
    expect(m.diff(b.jobId).inheritedFrom).toEqual([a]);
    expect(m.diff(b.jobId).files).toEqual(["A\tout-2.txt"]);

    const mr = await m.merge(b.jobId, "merge");
    expect(mr.ok).toBe(true);
    expect((mr as { alsoMerged?: string[] }).alsoMerged).toBeUndefined();
    expect(m.status(b.jobId)[0].state).toBe("merged");
  });

  it("fails with the conflicting files when main HEAD conflicts with the branch", async () => {
    const repo = makeRepo();
    const m = mgr(repo);
    const a = (await m.dispatch({ role: "coder", task: "a" })).jobId;
    expect((await m.wait([a], 20)).jobs[0].state).toBe("done");

    const b = await m.dispatch({ role: "coder", task: "b", dependsOn: [a], dependsOnMode: "merged" });
    const jb = m.status(b.jobId)[0];
    expect(jb.state).toBe("queued");
    // The dependent has no worktree while queued; create it (as start would) to give its branch a
    // commit that conflicts with a later main change.
    createWorktree(repo, b.jobId, jb.baseRef);
    writeFileSync(join(jb.worktree, "shared.txt"), "dependent branch\n");
    git(jb.worktree, "add", "shared.txt");
    git(jb.worktree, "commit", "-q", "-m", "dependent branch edits shared");
    writeFileSync(join(repo, "shared.txt"), "main line\n");
    git(repo, "add", "shared.txt");
    git(repo, "commit", "-q", "-m", "main edits shared");
    expect((await m.merge(a, "merge")).ok).toBe(true);

    const wb = await m.wait([b.jobId], 20);
    expect(wb.timedOut).toBe(false);
    const failed = wb.jobs[0];
    expect(failed.state).toBe("failed");
    expect(failed.error).toMatch(/conflict/i);
    expect(failed.error).toContain("shared.txt");
    expect(failed.error).toContain("main HEAD");
    expect(failed.ownBase).toBeUndefined();
    expect(git(failed.worktree, "status", "--porcelain").trim()).toBe("");
    expect(existsSync(join(process.env.FAKE_SIDE_DIR!, b.jobId, "prompt.txt"))).toBe(false);
  });
});
