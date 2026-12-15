import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { JobManager, readJob, type Job } from "../src/jobs.js";
import { cleanCmd } from "../src/cli.js";
import { createWorktree } from "../src/git.js";

const ENV_KEYS = ["HARNESS_HOME", "OPENCODE_API_KEY", "HARNESS_CLAUDE_BIN"];
const saved: Record<string, string | undefined> = {};
const dirs: string[] = [];
const repos: string[] = [];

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
  const d = mkdtempSync(join(tmpdir(), "th-lazy-"));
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
  return r;
}

function writeConfig(r: string, maxParallel = 3, extra = ""): void {
  mkdirSync(join(r, ".harness"), { recursive: true });
  writeFileSync(
    join(r, ".harness", "config.yaml"),
    `maxParallel: ${maxParallel}
roles:
  coder: { profile: go }
profiles:
  go: { backend: opencode-go, model: m1 }
${extra}`,
  );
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

function stubLog(repo: string): string[] {
  try {
    return readFileSync(join(dirname(repo), "stub-runner.log"), "utf8").split("\n").filter(Boolean);
  } catch {
    return [];
  }
}

function stubStarted(repo: string, jobId: string): boolean {
  return stubLog(repo).some((p) => basename(p) === jobId);
}

function branchExists(r: string, branch: string): boolean {
  try {
    git(r, "show-ref", "--verify", "--quiet", `refs/heads/${branch}`);
    return true;
  } catch {
    return false;
  }
}

function writeJob(
  r: string,
  id: string,
  opts: {
    state: Job["state"]; dependsOn?: string[]; dependsOnMode?: Job["dependsOnMode"];
    pid?: number; startedAt?: string;
  },
): Job {
  const dir = join(r, ".harness", "jobs", id);
  const job: Job = {
    id, role: "coder", profileName: "go", task: "t",
    baseRef: git(r, "rev-parse", "HEAD").trim(),
    branch: `harness/${id}`,
    worktree: join(r, ".harness", "worktrees", id),
    state: opts.state,
    createdAt: new Date().toISOString(),
    ...(opts.dependsOn ? { dependsOn: opts.dependsOn } : {}),
    ...(opts.dependsOnMode ? { dependsOnMode: opts.dependsOnMode } : {}),
    ...(opts.pid !== undefined ? { pid: opts.pid } : {}),
    ...(opts.startedAt ? { startedAt: opts.startedAt } : {}),
  };
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "job.json"), JSON.stringify(job, null, 2) + "\n");
  return job;
}

beforeEach(() => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  const home = mkdtempSync(join(tmpdir(), "th-lazy-home-"));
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

describe("lazy worktrees for dependent jobs", () => {
  it("non-dependent jobs still get their worktree and branch at dispatch", async () => {
    const repo = makeRepo();
    writeConfig(repo);
    const m = new JobManager(repo, { runnerPath: writeStubRunner(repo), pollMs: 20 });
    const res = await m.dispatch({ role: "coder", task: "a" });
    expect(res.state).toBe("running");
    const job = readJob(join(repo, ".harness", "jobs", res.jobId));
    expect(job.branch).toBe(`harness/${res.jobId}`);
    expect(existsSync(job.worktree)).toBe(true);
    expect(branchExists(repo, job.branch)).toBe(true);
    expect(await until(() => stubStarted(repo, res.jobId))).toBe(true);
  });

  it("a blocked dependent records its branch and worktree path but creates neither at dispatch", async () => {
    const repo = makeRepo();
    writeConfig(repo);
    const m = new JobManager(repo, { runnerPath: writeStubRunner(repo), pollMs: 20 });
    const dep = writeJob(repo, "dep-running", { state: "running", pid: process.pid, startedAt: new Date().toISOString() });
    const res = await m.dispatch({ role: "coder", task: "b", dependsOn: [dep.id] });
    expect(res.state).toBe("queued");
    expect(res.blockedBy).toEqual([dep.id]);
    const job = readJob(join(repo, ".harness", "jobs", res.jobId));
    expect(job.branch).toBe(`harness/${res.jobId}`);
    expect(job.worktree).toBe(join(repo, ".harness", "worktrees", res.jobId));
    expect(existsSync(job.worktree)).toBe(false);
    expect(branchExists(repo, job.branch)).toBe(false);
    // A tick while still blocked does not create it either.
    const s = m.status(res.jobId)[0];
    expect(s.state).toBe("queued");
    expect(existsSync(s.worktree)).toBe(false);
    expect(stubStarted(repo, res.jobId)).toBe(false);
  });

  it("starting a dependent creates its worktree from baseRef", async () => {
    const repo = makeRepo();
    writeConfig(repo);
    const m = new JobManager(repo, { runnerPath: writeStubRunner(repo), pollMs: 20 });
    const dep = writeJob(repo, "dep-done", { state: "done" });
    const job = writeJob(repo, "job-start", { state: "queued", dependsOn: [dep.id] });
    expect(existsSync(job.worktree)).toBe(false);
    expect(branchExists(repo, job.branch)).toBe(false);
    m.tick();
    const after = readJob(join(repo, ".harness", "jobs", job.id));
    expect(after.state).toBe("running");
    expect(after.startedAt).toBeTruthy();
    expect(existsSync(after.worktree)).toBe(true);
    expect(branchExists(repo, after.branch)).toBe(true);
    expect(git(repo, "rev-parse", after.branch).trim()).toBe(job.baseRef);
    expect(await until(() => stubStarted(repo, job.id))).toBe(true);
  });

  it("proceeds when a registered worktree on the expected branch already exists", async () => {
    const repo = makeRepo();
    writeConfig(repo);
    const m = new JobManager(repo, { runnerPath: writeStubRunner(repo), pollMs: 20 });
    const dep = writeJob(repo, "dep-done", { state: "done" });
    const job = writeJob(repo, "job-pre", { state: "queued", dependsOn: [dep.id] });
    const wt = createWorktree(repo, job.id, job.baseRef);
    expect(wt.path).toBe(job.worktree);
    m.tick();
    const after = readJob(join(repo, ".harness", "jobs", job.id));
    expect(after.state).toBe("running");
    expect(existsSync(after.worktree)).toBe(true);
    expect(await until(() => stubStarted(repo, job.id))).toBe(true);
  });

  it("fails a dependent when its planned worktree path exists but is not a registered git worktree", () => {
    const repo = makeRepo();
    writeConfig(repo);
    const m = new JobManager(repo, { runnerPath: writeStubRunner(repo), pollMs: 20 });
    const dep = writeJob(repo, "dep-done", { state: "done" });
    const job = writeJob(repo, "job-stray", { state: "queued", dependsOn: [dep.id] });
    mkdirSync(job.worktree, { recursive: true });
    writeFileSync(join(job.worktree, "stray.txt"), "stray\n");
    m.tick();
    const after = readJob(join(repo, ".harness", "jobs", job.id));
    expect(after.state).toBe("failed");
    expect(after.error).toBe(
      `worktree path ${job.worktree} exists but is not a registered git worktree; remove it and re-dispatch`,
    );
    expect(after.pid).toBeUndefined();
    expect(after.startedAt).toBeUndefined();
    expect(branchExists(repo, job.branch)).toBe(false);
    expect(existsSync(job.worktree)).toBe(true);
    expect(stubStarted(repo, job.id)).toBe(false);
  });

  it("a dependent whose worktree creation fails is failed without taking a slot, notifies, and other ready jobs still start", async () => {
    const repo = makeRepo();
    const marker = join(dirname(repo), "notify.log");
    writeConfig(repo, 1, `notify:\n  command: 'touch "${marker}"'\n  on: [failed]\n`);
    const m = new JobManager(repo, { runnerPath: writeStubRunner(repo), pollMs: 20 });
    const dep = writeJob(repo, "dep-done", { state: "done" });
    const bad = writeJob(repo, "a-branch-exists", { state: "queued", dependsOn: [dep.id] });
    const good = writeJob(repo, "b-ok", { state: "queued", dependsOn: [dep.id] });
    // Branch already exists without a worktree: createWorktree fails with WORKTREE_FAILED.
    git(repo, "branch", bad.branch);
    m.tick();
    const badAfter = readJob(join(repo, ".harness", "jobs", bad.id));
    expect(badAfter.state).toBe("failed");
    expect(badAfter.error).toMatch(/Could not create worktree/);
    expect(badAfter.startedAt).toBeUndefined();
    expect(existsSync(bad.worktree)).toBe(false);
    const goodAfter = readJob(join(repo, ".harness", "jobs", good.id));
    expect(goodAfter.state).toBe("running");
    expect(existsSync(goodAfter.worktree)).toBe(true);
    expect(branchExists(repo, goodAfter.branch)).toBe(true);
    expect(await until(() => stubStarted(repo, good.id))).toBe(true);
    expect(stubStarted(repo, bad.id)).toBe(false);
    expect(await until(() => existsSync(marker))).toBe(true);
  });

  it("dispatch returns the error when an immediately startable dependent fails worktree creation", async () => {
    const repo = makeRepo();
    writeConfig(repo);
    const m = new JobManager(repo, { runnerPath: writeStubRunner(repo), pollMs: 20 });
    const dep = writeJob(repo, "dep-done", { state: "done" });
    // A regular file where the worktrees directory should be makes createWorktree fail.
    rmSync(join(repo, ".harness", "worktrees"), { recursive: true, force: true });
    writeFileSync(join(repo, ".harness", "worktrees"), "blocked\n");
    const res = await m.dispatch({ role: "coder", task: "b", dependsOn: [dep.id] });
    expect(res.state).toBe("failed");
    expect(typeof res.error).toBe("string");
    expect(res.error!.length).toBeGreaterThan(0);
    expect(res.blockedBy).toBeUndefined();
    const job = readJob(join(repo, ".harness", "jobs", res.jobId));
    expect(job.state).toBe("failed");
    expect(job.error).toBe(res.error);
    expect(job.startedAt).toBeUndefined();
    expect(branchExists(repo, job.branch)).toBe(false);
    expect(stubStarted(repo, res.jobId)).toBe(false);
  });

  it("cancel of a queued blocked dependent works without a worktree, and clean removes its job dir", async () => {
    const repo = makeRepo();
    const m = new JobManager(repo);
    const dep = writeJob(repo, "dep-run", { state: "running", pid: process.pid, startedAt: new Date().toISOString() });
    const job = writeJob(repo, "job-blocked", { state: "queued", dependsOn: [dep.id] });
    expect(() => m.status(job.id)).not.toThrow();
    expect(() => m.result(job.id)).not.toThrow();
    expect(m.result(job.id).commits).toEqual([]);
    expect(() => m.diff(job.id)).not.toThrow();
    expect(m.diff(job.id)).toMatchObject({ files: [], patch: "", totalChars: 0, branch: job.branch });
    const cancelled = m.cancel(job.id);
    expect(cancelled.state).toBe("cancelled");
    expect(existsSync(job.worktree)).toBe(false);
    expect(branchExists(repo, job.branch)).toBe(false);
    await cleanCmd(repo, { done: true }, () => {});
    expect(existsSync(join(repo, ".harness", "jobs", job.id))).toBe(false);
    expect(existsSync(job.worktree)).toBe(false);
    expect(branchExists(repo, job.branch)).toBe(false);
  });

  it("diff and result of a queued dependent in merged mode are empty and do not throw", () => {
    const repo = makeRepo();
    const m = new JobManager(repo);
    const dep = writeJob(repo, "dep-done", { state: "done" });
    const job = writeJob(repo, "job-merged-wait", {
      state: "queued", dependsOn: [dep.id], dependsOnMode: "merged",
    });
    expect(m.status(job.id)[0].state).toBe("queued");
    const d = m.diff(job.id);
    expect(d.files).toEqual([]);
    expect(d.patch).toBe("");
    expect(d.truncated).toBe(false);
    expect(d.totalChars).toBe(0);
    expect(d.hint).toMatch(/not started/i);
    expect(d.baseRef).toBe(job.baseRef);
    const r = m.result(job.id);
    expect(r.job.state).toBe("queued");
    expect(r.commits).toEqual([]);
    expect(r.diffStat).toBe("");
    expect(r.diffCommand).toBe("");
    expect(r.noChanges).toBeUndefined();
    expect(existsSync(job.worktree)).toBe(false);
    expect(branchExists(repo, job.branch)).toBe(false);
  });

  it("a dependent failing on a failed or cancelled dependency leaves no worktree or branch", () => {
    for (const state of ["failed", "cancelled"] as const) {
      const repo = makeRepo();
      const m = new JobManager(repo);
      const dep = writeJob(repo, `dep-${state}`, { state });
      const job = writeJob(repo, `job-${state}`, { state: "queued", dependsOn: [dep.id] });
      expect(() => m.status(job.id)).not.toThrow();
      const after = m.status(job.id)[0];
      expect(after.state).toBe("failed");
      expect(after.error).toBe(`dependency ${dep.id} ${state}`);
      expect(after.startedAt).toBeUndefined();
      expect(existsSync(job.worktree)).toBe(false);
      expect(branchExists(repo, job.branch)).toBe(false);
      let res: ReturnType<JobManager["result"]> | undefined;
      expect(() => { res = m.result(job.id); }).not.toThrow();
      expect(res!.commits).toEqual([]);
      expect(res!.diffStat).toBe("");
      expect(res!.noChanges).toBeUndefined();
      expect(res!.diffCommand).toBe("");
      expect(() => m.diff(job.id)).toThrowError(expect.objectContaining({ code: "NO_BRANCH" }));
    }
  });

  it("followUp on a never-started failed dependent says to dispatch a new job instead", async () => {
    const repo = makeRepo();
    writeConfig(repo);
    const m = new JobManager(repo);
    const dep = writeJob(repo, "dep-bad", { state: "failed" });
    const job = writeJob(repo, "job-never", { state: "queued", dependsOn: [dep.id] });
    expect(m.status(job.id)[0].state).toBe("failed");
    const err = await m.followUp(job.id, "again").then(
      () => undefined,
      (e: unknown) => e as { code?: string; message?: string },
    );
    expect(err).toMatchObject({ code: "NO_SESSION" });
    expect(err?.message).toMatch(/never started/i);
    expect(err?.message).toMatch(/no branch exists/i);
    expect(err?.message).toMatch(/dispatch a NEW job/i);
    expect(err?.message).toMatch(/same task and dependsOn/i);
    expect(err?.message).toMatch(/not a baseRef of/i);
    expect(err?.message).toContain(`harness/${job.id}`);
  });
});
