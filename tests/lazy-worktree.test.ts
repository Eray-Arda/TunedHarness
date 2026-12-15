import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import {
  existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { JobManager, readJob, type Job } from "../src/jobs.js";
import { cleanCmd } from "../src/cli.js";

const ENV_KEYS = ["HARNESS_HOME", "OPENCODE_API_KEY", "HARNESS_CLAUDE_BIN"];
const saved: Record<string, string | undefined> = {};
const dirs: string[] = [];

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function makeRepo(): string {
  const d = mkdtempSync(join(tmpdir(), "th-lazy-"));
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

function writeConfig(r: string, maxParallel = 3): void {
  mkdirSync(join(r, ".harness"), { recursive: true });
  writeFileSync(
    join(r, ".harness", "config.yaml"),
    `maxParallel: ${maxParallel}
roles:
  coder: { profile: go }
profiles:
  go: { backend: opencode-go, model: m1 }
`,
  );
}

/** A no-op runner script outside the repo, so tick() never starts a real helper. */
function writeStubRunner(repo: string): string {
  const file = join(dirname(repo), "stub-runner.mjs");
  writeFileSync(file, "process.exit(0);\n");
  return file;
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
  opts: { state: Job["state"]; dependsOn?: string[]; pid?: number; startedAt?: string },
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

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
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
  });

  it("starting a dependent creates its worktree from baseRef", () => {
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
    const lines: string[] = [];
    await cleanCmd(repo, { done: true }, (s) => { lines.push(s); });
    expect(existsSync(join(repo, ".harness", "jobs", job.id))).toBe(false);
    expect(lines.join("\n")).toContain(`Removed ${job.id} (cancelled): job dir`);
  });

  it("a dependent failing on a failed or cancelled dependency leaves no worktree or branch and does not throw", () => {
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
      let diff: ReturnType<JobManager["diff"]> | undefined;
      expect(() => { diff = m.diff(job.id); }).not.toThrow();
      expect(diff!.files).toEqual([]);
      expect(diff!.patch).toBe("");
      expect(diff!.totalChars).toBe(0);
      expect(diff!.baseRef).toBe(job.baseRef);
    }
  });
});
