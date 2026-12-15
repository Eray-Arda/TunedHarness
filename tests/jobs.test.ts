import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import {
  mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, rmSync, realpathSync, chmodSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";
import { JobManager, patchJob, type Job } from "../src/jobs.js";

const ROOT = resolve(import.meta.dirname, "..");
const RUNNER = join(ROOT, "dist", "runner.js");
const FAKE = join(ROOT, "tests", "fixtures", "fake-claude.mjs");
const TOKEN = "sk-dummy-token-VALUE-12345";

let tmpDirs: string[] = [];
let managers: JobManager[] = [];
const saved: Record<string, string | undefined> = {};
const ENV_KEYS = ["FAKE_SIDE_DIR", "HARNESS_HOME", "HARNESS_CLAUDE_BIN", "OPENCODE_API_KEY", "FAKE_MODE", "FAKE_SLEEP_SEC"];

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

function makeRepo(maxParallel = 3): string {
  const d = mkdtempSync(join(tmpdir(), "th-jobs-"));
  tmpDirs.push(d);
  const repo = join(d, "my repo");
  mkdirSync(repo);
  const r = realpathSync(repo);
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
  const m = new JobManager(repo, { runnerPath: RUNNER, pollMs: 100 });
  managers.push(m);
  return m;
}

function side(job: Job, f: string): string {
  return join(process.env.FAKE_SIDE_DIR!, job.id, f);
}
function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}
function noChangeJob(repo: string, id: string): Job {
  const branch = `harness/${id}`;
  const worktree = join(repo, ".harness", "worktrees", id);
  mkdirSync(join(repo, ".harness", "worktrees"), { recursive: true });
  git(repo, "worktree", "add", "-q", "-b", branch, worktree, "HEAD");
  const job: Job = {
    id, role: "coder", profileName: "go", task: "nothing", baseRef: git(repo, "rev-parse", "HEAD").trim(),
    branch, worktree, state: "done", createdAt: new Date().toISOString(),
    startedAt: new Date().toISOString(), endedAt: new Date().toISOString(),
  };
  const dir = join(repo, ".harness", "jobs", id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "job.json"), JSON.stringify(job));
  return job;
}

async function until(cond: () => boolean, ms = 8000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (cond()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return cond();
}

beforeEach(() => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  const home = mkdtempSync(join(tmpdir(), "th-home-"));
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
      for (const j of m.status()) if (j.pid) pids.push(j.pid);
    } catch { /* ignore */ }
  }
  for (const pid of pids) { try { process.kill(-pid, "SIGKILL"); } catch { /* gone */ } }
  await until(() => pids.every((p) => !alive(p)), 3000);
  managers = [];
  while (tmpDirs.length) rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
  }
});

describe("JobManager", { timeout: 30_000 }, () => {
  it("dispatch -> wait -> result -> merge", async () => {
    const repo = makeRepo();
    const m = mgr(repo);
    const { jobId } = await m.dispatch({ role: "coder", task: "make a file" });
    expect(jobId).toMatch(/^\d{8}-\d{6}-[0-9a-f]{4}$/);
    const w = await m.wait([jobId], 20);
    expect(w.timedOut).toBe(false);
    expect(w.jobs[0].state).toBe("done");
    const res = m.result(jobId);
    expect(res.diffStat).toMatch(/out-/);
    expect(res.job.summary).toBeTruthy();
    expect(res.job.costUsd).toBeCloseTo(0.0123);
    expect(res.job.tokens).toEqual({ input: 100, output: 20, cacheRead: 7 });
    expect(res.job.numTurns).toBe(2);
    expect(res.job.durationMs).toBe(123);
    expect(res.job.sessionId).toBe(`fake-session-${jobId}`);
    expect(res.job.branch).toBe(`harness/${jobId}`);

    const mr = await m.merge(jobId, "merge");
    expect(mr.ok).toBe(true);
    expect(existsSync(join(repo, "out-1.txt"))).toBe(true);
    expect(existsSync(res.job.worktree)).toBe(false);
    expect(m.status(jobId)[0].state).toBe("merged");
    expect(git(repo, "branch", "--list", `harness/${jobId}`)).toContain(jobId);
  });

  it("maxParallel 1 queues the second job", async () => {
    process.env.FAKE_MODE = "sleep";
    const repo = makeRepo(1);
    const m = mgr(repo);
    const a = await m.dispatch({ role: "coder", task: "a" });
    const b = await m.dispatch({ role: "coder", task: "b" });
    expect(a.state).toBe("running");
    expect(b.state).toBe("queued");
    expect(m.status(b.jobId)[0].state).toBe("queued");
    m.cancel(a.jobId);
    m.tick();
    expect(m.status(b.jobId)[0].state).toBe("running");
  });

  it("cancel kills the process group and keeps the worktree", async () => {
    process.env.FAKE_MODE = "sleep";
    const repo = makeRepo();
    const m = mgr(repo);
    const { jobId } = await m.dispatch({ role: "coder", task: "z" });
    const job = m.status(jobId)[0];
    expect(job.pid).toBeTruthy();
    const helperPidFile = side(job, "helper.pid");
    expect(await until(() => existsSync(helperPidFile))).toBe(true);
    const helperPid = Number(readFileSync(helperPidFile, "utf8"));
    const c = m.cancel(jobId);
    expect(c.state).toBe("cancelled");
    expect(await until(() => !alive(job.pid!) && !alive(helperPid))).toBe(true);
    expect(existsSync(job.worktree)).toBe(true);
    expect(m.status(jobId)[0].state).toBe("cancelled");
  });

  it("cancel still kills the helper when `ps` cannot be run", async () => {
    process.env.FAKE_MODE = "sleep";
    const m = mgr(makeRepo());
    const { jobId } = await m.dispatch({ role: "coder", task: "z" });
    const job = m.status(jobId)[0];
    expect(await until(() => existsSync(side(job, "helper.pid")))).toBe(true);
    const path = process.env.PATH;
    process.env.PATH = "";
    try {
      m.cancel(jobId);
    } finally {
      process.env.PATH = path;
    }
    expect(await until(() => !alive(job.pid!))).toBe(true);
  });

  it("a vanished runner does not leave its helper running", async () => {
    process.env.FAKE_MODE = "sleep";
    const m = mgr(makeRepo());
    const { jobId } = await m.dispatch({ role: "coder", task: "z" });
    const job = m.status(jobId)[0];
    expect(await until(() => existsSync(side(job, "helper.pid")))).toBe(true);
    const helperPid = Number(readFileSync(side(job, "helper.pid"), "utf8"));
    expect(await until(() => m.status(jobId)[0].helperPid === helperPid)).toBe(true);
    process.kill(job.pid!, "SIGKILL"); // the runner only: SIGKILL gives it no chance to stop the helper
    expect(await until(() => !alive(job.pid!))).toBe(true);
    expect(alive(helperPid)).toBe(true);
    const after = await until(() => m.status(jobId)[0].state === "failed");
    expect(after).toBe(true);
    expect(m.status(jobId)[0].error).toContain("helper process vanished");
    expect(await until(() => !alive(helperPid), 5000)).toBe(true);
  });

  it("a vanished runner's helperPid that was recycled by another process is left alone", async () => {
    process.env.FAKE_MODE = "sleep";
    const repo = makeRepo();
    const m = mgr(repo);
    const { jobId } = await m.dispatch({ role: "coder", task: "z" });
    const job = m.status(jobId)[0];
    expect(await until(() => existsSync(side(job, "helper.pid")))).toBe(true);
    const realHelper = Number(readFileSync(side(job, "helper.pid"), "utf8"));
    const other = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
    other.unref();
    patchJob(join(repo, ".harness", "jobs", jobId), () => ({ helperPid: other.pid }));
    process.kill(job.pid!, "SIGKILL");
    expect(await until(() => m.status(jobId)[0].state === "failed")).toBe(true);
    await new Promise((r) => setTimeout(r, 300));
    expect(alive(other.pid!)).toBe(true);
    try { process.kill(other.pid!, "SIGKILL"); } catch { /* gone */ }
    try { process.kill(-realHelper, "SIGKILL"); } catch { /* gone */ }
  });

  it("cancel does not kill a pid that is not a runner", async () => {
    process.env.FAKE_MODE = "sleep";
    const repo = makeRepo();
    const m = mgr(repo);
    const { jobId } = await m.dispatch({ role: "coder", task: "z" });
    const job = m.status(jobId)[0];
    const real = job.pid!;
    const other = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
    other.unref();
    patchJob(join(repo, ".harness", "jobs", jobId), () => ({ pid: other.pid }));
    const c = m.cancel(jobId);
    expect(c.state).toBe("cancelled");
    await new Promise((r) => setTimeout(r, 300));
    expect(alive(other.pid!)).toBe(true);
    try { process.kill(other.pid!, "SIGKILL"); } catch { /* gone */ }
    try { process.kill(-real, "SIGKILL"); } catch { /* gone */ }
  });

  it("runner ticks on finish: queued job starts without any manager call", async () => {
    const repo = makeRepo(1);
    const m = mgr(repo);
    const a = await m.dispatch({ role: "coder", task: "a" });
    const b = await m.dispatch({ role: "coder", task: "b" });
    expect(b.state).toBe("queued");
    const read = (id: string): Job =>
      JSON.parse(readFileSync(join(repo, ".harness", "jobs", id, "job.json"), "utf8"));
    expect(await until(() => ["running", "done"].includes(read(b.jobId).state), 15000)).toBe(true);
    expect(await until(() => read(b.jobId).state === "done", 15000)).toBe(true);
    expect(read(a.jobId).state).toBe("done");
  });

  it("linked-path excludes are not duplicated across runs", async () => {
    const repo = makeRepo();
    writeFileSync(join(repo, ".harness", "config.yaml"),
      `maxParallel: 3
roles:
  coder: { profile: go }
profiles:
  go: { backend: opencode-go, model: m1 }
worktree:
  link: [node_modules]
`);
    mkdirSync(join(repo, "node_modules"));
    const m = mgr(repo);
    const a = await m.dispatch({ role: "coder", task: "a" });
    await m.wait([a.jobId], 20);
    const b = await m.dispatch({ role: "coder", task: "b" });
    await m.wait([b.jobId], 20);
    const ex = readFileSync(join(repo, ".git", "info", "exclude"), "utf8");
    expect(ex.split("\n").filter((l) => l === "/node_modules")).toHaveLength(1);
  });

  it("failed helper -> failed with exitCode 3", async () => {
    process.env.FAKE_MODE = "fail";
    const m = mgr(makeRepo());
    const { jobId } = await m.dispatch({ role: "coder", task: "x" });
    const w = await m.wait([jobId], 20);
    expect(w.jobs[0].state).toBe("failed");
    expect(w.jobs[0].exitCode).toBe(3);
  });

  it("conflicting merges: second is CONFLICT and main tree stays clean", async () => {
    process.env.FAKE_MODE = "conflict";
    const repo = makeRepo();
    const m = mgr(repo);
    const a = await m.dispatch({ role: "coder", task: "a" });
    const b = await m.dispatch({ role: "coder", task: "b" });
    await m.wait([a.jobId, b.jobId], 20);
    expect((await m.merge(a.jobId, "merge")).ok).toBe(true);
    const r = await m.merge(b.jobId, "merge");
    expect(r).toMatchObject({ ok: false, reason: "CONFLICT" });
    expect((r as { conflicts?: string[] }).conflicts).toContain("shared.txt");
    expect(git(repo, "status", "--porcelain", "--", ".", ":(exclude).harness").trim()).toBe("");
    expect(m.status(b.jobId)[0].state).toBe("done");
  });

  it("merging a follow-up job also closes the job it was built on", async () => {
    const repo = makeRepo();
    const m = mgr(repo);
    const first = (await m.dispatch({ role: "coder", task: "x" })).jobId;
    await m.wait([first], 20);
    const second = (await m.dispatch({ role: "coder", task: "y", baseRef: `harness/${first}` })).jobId;
    await m.wait([second], 20);
    expect(await m.merge(second, "merge")).toMatchObject({ ok: true, alsoMerged: [first] });
    expect(m.status(first)[0].state).toBe("merged");
  });

  it("dirty main tree -> DIRTY", async () => {
    const repo = makeRepo();
    const m = mgr(repo);
    const { jobId } = await m.dispatch({ role: "coder", task: "x" });
    await m.wait([jobId], 20);
    writeFileSync(join(repo, "shared.txt"), "uncommitted");
    expect(await m.merge(jobId, "merge")).toMatchObject({ ok: false, reason: "DIRTY", files: ["shared.txt"] });
  });

  it("merge of a non-done job -> NOT_DONE", async () => {
    process.env.FAKE_MODE = "sleep";
    const m = mgr(makeRepo());
    const { jobId } = await m.dispatch({ role: "coder", task: "x" });
    expect(await m.merge(jobId, "squash")).toMatchObject({ ok: false, reason: "NOT_DONE" });
  });

  it("a new JobManager sees existing jobs", async () => {
    const repo = makeRepo();
    const { jobId } = await mgr(repo).dispatch({ role: "coder", task: "x" });
    expect(mgr(repo).status().map((j) => j.id)).toContain(jobId);
  });

  it("vanished pid -> failed", () => {
    const repo = makeRepo();
    const id = "20260101-000000-abcd";
    const dir = join(repo, ".harness", "jobs", id);
    mkdirSync(dir, { recursive: true });
    const dead = execFileSync(process.execPath, ["-e", "console.log(process.pid)"], { encoding: "utf8" }).trim();
    const job: Job = {
      id, role: "coder", profileName: "go", task: "t", baseRef: "HEAD", branch: `harness/${id}`,
      worktree: join(repo, ".harness", "worktrees", id), state: "running", pid: Number(dead),
      createdAt: new Date().toISOString(), startedAt: new Date().toISOString(),
    };
    writeFileSync(join(dir, "job.json"), JSON.stringify(job));
    const got = mgr(repo).status(id)[0];
    expect(got.state).toBe("failed");
    expect(got.error).toMatch(/vanished/);
  });

  it("task text reaches the helper verbatim and nothing is executed", async () => {
    const repo = makeRepo();
    const m = mgr(repo);
    const task = 'say "hi"\nline2 $(touch pwned) `touch pwned2` ; touch pwned3';
    const { jobId } = await m.dispatch({ role: "coder", task });
    await m.wait([jobId], 20);
    const job = m.status(jobId)[0];
    expect(readFileSync(side(job, "prompt.txt"), "utf8")).toContain(task);
    for (const f of ["pwned", "pwned2", "pwned3"]) {
      expect(existsSync(join(repo, f))).toBe(false);
      expect(existsSync(join(job.worktree, f))).toBe(false);
      expect(existsSync(join(process.cwd(), f))).toBe(false);
    }
  });

  it("missing OPENCODE_API_KEY -> MISSING_TOKEN, nothing left behind", async () => {
    delete process.env.OPENCODE_API_KEY;
    const repo = makeRepo();
    const m = mgr(repo);
    await expect(m.dispatch({ role: "coder", task: "x" })).rejects.toMatchObject({ code: "MISSING_TOKEN" });
    expect(git(repo, "branch", "--list", "harness/*").trim()).toBe("");
    const wts = join(repo, ".harness", "worktrees");
    expect(!existsSync(wts) || readdirSync(wts).length === 0).toBe(true);
    expect(m.status()).toEqual([]);
  });

  it("unknown role names the role and lists configured roles", async () => {
    const m = mgr(makeRepo());
    await expect(m.dispatch({ role: "nope", task: "x" })).rejects.toThrow(/nope.*coder/s);
  });

  it("setup failure marks the job failed with the error", async () => {
    const repo = makeRepo();
    const cfg = join(repo, ".harness", "config.yaml");
    writeFileSync(cfg, readFileSync(cfg, "utf8") + "worktree:\n  setup: 'echo boom >&2; exit 4'\n");
    const m = mgr(repo);
    const { jobId } = await m.dispatch({ role: "coder", task: "x" });
    const w = await m.wait([jobId], 20);
    expect(w.jobs[0].state).toBe("failed");
    expect(w.jobs[0].error).toMatch(/setup/);
  });

  it("no token value is ever written under the job dir or HARNESS_HOME", async () => {
    const repo = makeRepo();
    const m = mgr(repo);
    const { jobId } = await m.dispatch({ role: "coder", task: "x" });
    await m.wait([jobId], 20);
    const scan = (dir: string) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, e.name);
        if (e.isDirectory()) scan(p);
        else expect(readFileSync(p, "utf8"), p).not.toContain(TOKEN);
      }
    };
    scan(join(repo, ".harness", "jobs"));
    scan(process.env.HARNESS_HOME!);
  });

  it("uncommitted helper edits are auto-committed and merge", async () => {
    process.env.FAKE_MODE = "uncommitted";
    const repo = makeRepo();
    const m = mgr(repo);
    const { jobId } = await m.dispatch({ role: "coder", task: "x" });
    const w = await m.wait([jobId], 20);
    expect(w.jobs[0].state).toBe("done");
    const res = m.result(jobId);
    expect(res.diffStat).toMatch(/edit\.txt/);
    expect(git(res.job.worktree, "status", "--porcelain").trim()).toBe("");
    expect(git(res.job.worktree, "log", "-1", "--format=%s").trim()).toBe("harness: uncommitted changes from helper");
    expect((await m.merge(jobId, "merge")).ok).toBe(true);
    expect(existsSync(join(repo, "edit.txt"))).toBe(true);
  });

  it("auto-commit works without a git identity", async () => {
    process.env.FAKE_MODE = "uncommitted";
    const repo = makeRepo();
    git(repo, "config", "--unset", "user.name");
    git(repo, "config", "--unset", "user.email");
    const env = { ...process.env };
    process.env.GIT_CONFIG_GLOBAL = "/dev/null";
    process.env.GIT_CONFIG_NOSYSTEM = "1";
    try {
      const m = mgr(repo);
      const { jobId } = await m.dispatch({ role: "coder", task: "x" });
      const w = await m.wait([jobId], 20);
      expect(w.jobs[0].state).toBe("done");
      expect(git(w.jobs[0].worktree, "log", "-1", "--format=%an").trim()).toBe("harness");
    } finally {
      delete process.env.GIT_CONFIG_GLOBAL;
      delete process.env.GIT_CONFIG_NOSYSTEM;
      void env;
    }
  });

  it("merge refuses a dirty job worktree and removes nothing", async () => {
    const repo = makeRepo();
    const m = mgr(repo);
    const { jobId } = await m.dispatch({ role: "coder", task: "x" });
    await m.wait([jobId], 20);
    const job = m.status(jobId)[0];
    writeFileSync(join(job.worktree, "late.txt"), "late work");
    expect(await m.merge(jobId, "merge")).toMatchObject({ ok: false, reason: "WORKTREE_DIRTY" });
    expect(readFileSync(join(job.worktree, "late.txt"), "utf8")).toBe("late work");
    expect(m.status(jobId)[0].state).toBe("done");
  });

  it("wait times out on a long job", async () => {
    process.env.FAKE_MODE = "sleep";
    const m = mgr(makeRepo());
    const { jobId } = await m.dispatch({ role: "coder", task: "x" });
    const w = await m.wait([jobId], 1);
    expect(w.timedOut).toBe(true);
    expect(w.jobs[0].state).toBe("running");
  });

  it("result lists the branch's commits and they remain after merge", async () => {
    const repo = makeRepo();
    const m = mgr(repo);
    const { jobId } = await m.dispatch({ role: "coder", task: "make a file" });
    await m.wait([jobId], 20);
    const res = m.result(jobId);
    expect(res.commits.length).toBeGreaterThan(0);
    expect(res.commits[0]).toMatch(/fake work/);
    expect(res.noChanges).toBeUndefined();
    await m.merge(jobId, "merge");
    const after = m.result(jobId);
    expect(after.commits).toEqual(res.commits);
  });

  it("result reports noChanges for a finished job with no commits", () => {
    const repo = makeRepo();
    const m = mgr(repo);
    const job = noChangeJob(repo, "20260101-000000-beef");
    const res = m.result(job.id);
    expect(res.commits).toEqual([]);
    expect(res.noChanges).toBe(true);
    expect(res.diffStat).toBe("");
  });

  it("merge of a no-change job creates no commit and removes the worktree", async () => {
    const repo = makeRepo();
    const m = mgr(repo);
    const head = git(repo, "rev-parse", "HEAD").trim();
    const job = noChangeJob(repo, "20260101-000000-cafe");
    const mr = await m.merge(job.id, "merge");
    expect(mr).toMatchObject({ ok: true, commit: head, noChanges: true });
    expect(git(repo, "rev-parse", "HEAD").trim()).toBe(head);
    expect(existsSync(job.worktree)).toBe(false);
    expect(m.status(job.id)[0].state).toBe("merged");

    const squashJob = noChangeJob(repo, "20260101-000000-f00d");
    const sq = await m.merge(squashJob.id, "squash");
    expect(sq).toMatchObject({ ok: true, commit: head, noChanges: true });
    expect(git(repo, "rev-parse", "HEAD").trim()).toBe(head);
  });

  it("merge of a done job whose branch was deleted fails without removing its worktree", async () => {
    const repo = makeRepo();
    const m = mgr(repo);
    const job = noChangeJob(repo, "20260101-000000-dead");
    git(job.worktree, "checkout", "--detach", "-q");
    git(repo, "branch", "-D", job.branch);
    await expect(m.merge(job.id, "merge")).rejects.toThrow();
    expect(existsSync(job.worktree)).toBe(true);
    expect(m.status(job.id)[0].state).toBe("done");
  });

  it("conflict refusal includes a hint for resolving via a follow-up job", async () => {
    process.env.FAKE_MODE = "conflict";
    const repo = makeRepo();
    const m = mgr(repo);
    const a = await m.dispatch({ role: "coder", task: "a" });
    const b = await m.dispatch({ role: "coder", task: "b" });
    await m.wait([a.jobId, b.jobId], 20);
    expect((await m.merge(a.jobId, "merge")).ok).toBe(true);
    const head = git(repo, "rev-parse", "HEAD").trim();
    const r = (await m.merge(b.jobId, "merge")) as {
      ok: false; reason: string; conflicts: string[]; hint: string;
    };
    expect(r).toMatchObject({ ok: false, reason: "CONFLICT" });
    expect(r.conflicts).toContain("shared.txt");
    expect(r.hint).toContain(`harness/${b.jobId}`);
    expect(r.hint).toMatch(/baseRef/);
    expect(r.hint).toContain(`git merge ${head}`);
    expect(r.hint).toMatch(/tests/i);
    expect(r.hint).toMatch(/commit/i);
  });

  function setTimeoutMinutes(repo: string, minutes: number): void {
    const cfg = join(repo, ".harness", "config.yaml");
    writeFileSync(cfg, readFileSync(cfg, "utf8") + `helper:\n  timeoutMinutes: ${minutes}\n`);
  }

  it("a helper that does not start in bypassPermissions fails fast", async () => {
    process.env.FAKE_MODE = "default-mode";
    const m = mgr(makeRepo());
    const { jobId } = await m.dispatch({ role: "coder", task: "x" });
    const job = (await m.wait([jobId], 20)).jobs[0];
    expect(job.state).toBe("failed");
    expect(job.error).toContain("permission mode 'default'");
  });

  it("records how many tool calls were denied", async () => {
    process.env.FAKE_MODE = "denied";
    const m = mgr(makeRepo());
    const { jobId } = await m.dispatch({ role: "coder", task: "x" });
    const job = (await m.wait([jobId], 20)).jobs[0];
    expect(job.permissionDenials).toBe(2);
  });

  it("result event with is_error marks the job failed even on exit 0, and commits leftovers", async () => {
    process.env.FAKE_MODE = "error-result";
    const repo = makeRepo();
    const m = mgr(repo);
    const { jobId } = await m.dispatch({ role: "coder", task: "x" });
    const w = await m.wait([jobId], 20);
    const job = w.jobs[0];
    expect(job.state).toBe("failed");
    expect(job.exitCode).toBe(0);
    expect(job.error).toContain("error_during_execution");
    expect(job.error).toContain("something broke after exit");
    expect(job.error).toContain("error result stderr");
    expect(job.tokens).toEqual({ input: 100, output: 20, cacheRead: 7 });
    expect(git(job.worktree, "status", "--porcelain").trim()).toBe("");
    expect(git(job.worktree, "log", "-1", "--format=%s").trim()).toBe("harness: uncommitted changes from helper");
    expect(existsSync(join(job.worktree, "leftover.txt"))).toBe(true);
  });

  it("failed helper error includes result subtype/text and last 10 stderr lines, and commits leftovers", async () => {
    process.env.FAKE_MODE = "fail-detail";
    const repo = makeRepo();
    const m = mgr(repo);
    const { jobId } = await m.dispatch({ role: "coder", task: "x" });
    const w = await m.wait([jobId], 20);
    const job = w.jobs[0];
    expect(job.state).toBe("failed");
    expect(job.exitCode).toBe(3);
    expect(job.error).toContain("helper exited with code 3");
    expect(job.error).toContain("error_max_turns");
    expect(job.error).toContain("ran out of turns halfway through");
    expect(job.error).toContain("stderr line 15");
    expect(job.error).not.toContain("stderr line 5");
    expect(git(job.worktree, "status", "--porcelain").trim()).toBe("");
    expect(existsSync(join(job.worktree, "partial.txt"))).toBe(true);
  });

  it("failed helper error is capped at 2000 characters", async () => {
    process.env.FAKE_MODE = "fail-huge";
    const repo = makeRepo();
    const m = mgr(repo);
    const { jobId } = await m.dispatch({ role: "coder", task: "x" });
    const w = await m.wait([jobId], 20);
    const job = w.jobs[0];
    expect(job.state).toBe("failed");
    expect(job.error!.length).toBeLessThanOrEqual(2000);
    expect(job.error).toContain("helper exited with code 1");
  });

  it("commit failure while cleaning up a failed helper does not replace the original error", async () => {
    process.env.FAKE_MODE = "fail-detail";
    const repo = makeRepo();
    const hook = join(repo, ".git", "hooks", "pre-commit");
    writeFileSync(hook, "#!/bin/sh\nexit 1\n");
    chmodSync(hook, 0o755);
    const m = mgr(repo);
    const { jobId } = await m.dispatch({ role: "coder", task: "x" });
    const w = await m.wait([jobId], 20);
    const job = w.jobs[0];
    expect(job.state).toBe("failed");
    expect(job.error).toContain("helper exited with code 3");
    expect(job.error).not.toContain("could not commit");
    expect(existsSync(join(job.worktree, "partial.txt"))).toBe(true);
  });

  it("helper is killed after timeoutMinutes and leftovers are committed", async () => {
    process.env.FAKE_MODE = "sleep-dirty";
    const repo = makeRepo();
    setTimeoutMinutes(repo, 0.02);
    const m = mgr(repo);
    const { jobId } = await m.dispatch({ role: "coder", task: "x" });
    const job0 = m.status(jobId)[0];
    const w = await m.wait([jobId], 20);
    const job = w.jobs[0];
    expect(job.state).toBe("failed");
    expect(job.error).toContain("helper timed out after 0.02 minutes");
    expect(await until(() => !alive(job0.pid!), 5000)).toBe(true);
    expect(git(job.worktree, "status", "--porcelain").trim()).toBe("");
    expect(git(job.worktree, "log", "-1", "--format=%s").trim()).toBe("harness: uncommitted changes from helper");
    expect(existsSync(join(job.worktree, "partial-timeout.txt"))).toBe(true);
  });

  it("SIGKILLs a helper that ignores SIGTERM 5 s after the timeout", async () => {
    process.env.FAKE_MODE = "ignore-term";
    const repo = makeRepo();
    setTimeoutMinutes(repo, 0.02);
    const m = mgr(repo);
    const { jobId } = await m.dispatch({ role: "coder", task: "x" });
    const job0 = m.status(jobId)[0];
    const helperPidFile = side(job0, "helper.pid");
    expect(await until(() => existsSync(helperPidFile))).toBe(true);
    const helperPid = Number(readFileSync(helperPidFile, "utf8"));
    const w = await m.wait([jobId], 20);
    expect(w.jobs[0].state).toBe("failed");
    expect(w.jobs[0].error).toContain("helper timed out after 0.02 minutes");
    expect(await until(() => !alive(helperPid), 3000)).toBe(true);
    expect(existsSync(join(w.jobs[0].worktree, "partial-kill.txt"))).toBe(true);
  }, 25_000);

  function setStallMinutes(repo: string, minutes: number): void {
    const cfg = join(repo, ".harness", "config.yaml");
    writeFileSync(cfg, readFileSync(cfg, "utf8") + `helper:\n  stallMinutes: ${minutes}\n`);
  }

  it("fails a helper that goes silent after stallMinutes, long before the timeout", async () => {
    process.env.FAKE_MODE = "stall";
    const repo = makeRepo();
    setStallMinutes(repo, 0.02);
    const m = mgr(repo);
    const { jobId } = await m.dispatch({ role: "coder", task: "x" });
    const job0 = m.status(jobId)[0];
    const helperPidFile = side(job0, "helper.pid");
    expect(await until(() => existsSync(helperPidFile))).toBe(true);
    const helperPid = Number(readFileSync(helperPidFile, "utf8"));
    const started = Date.now();
    const job = (await m.wait([jobId], 20)).jobs[0];
    expect(job.state).toBe("failed");
    expect(job.error).toContain("helper stalled: no output for 0.02 minutes");
    expect(job.error).not.toContain("timed out");
    expect(Date.now() - started).toBeLessThan(15_000);
    expect(await until(() => !alive(helperPid), 5000)).toBe(true);
    expect(git(job.worktree, "status", "--porcelain").trim()).toBe("");
    expect(git(job.worktree, "log", "-1", "--format=%s").trim()).toBe("harness: uncommitted changes from helper");
    expect(existsSync(join(job.worktree, "partial-stall.txt"))).toBe(true);
  });

  it("a helper that keeps emitting output survives a short stall window", async () => {
    process.env.FAKE_MODE = "chatty";
    const repo = makeRepo();
    setStallMinutes(repo, 0.02);
    const m = mgr(repo);
    const { jobId } = await m.dispatch({ role: "coder", task: "x" });
    const job = (await m.wait([jobId], 20)).jobs[0];
    expect(job.state).toBe("done");
    expect(job.error).toBeUndefined();
  });

  it("stall check does not override the total timeout report", async () => {
    process.env.FAKE_MODE = "stall";
    const repo = makeRepo();
    const cfg = join(repo, ".harness", "config.yaml");
    writeFileSync(cfg, readFileSync(cfg, "utf8") + "helper:\n  timeoutMinutes: 0.02\n  stallMinutes: 0.02\n");
    const m = mgr(repo);
    const { jobId } = await m.dispatch({ role: "coder", task: "x" });
    const job = (await m.wait([jobId], 20)).jobs[0];
    expect(job.state).toBe("failed");
    const stalled = job.error!.includes("helper stalled");
    const timedOut = job.error!.includes("helper timed out");
    expect(stalled !== timedOut).toBe(true);
  });

  it("captures the helper session id and records it on the job", async () => {
    const m = mgr(makeRepo());
    const { jobId } = await m.dispatch({ role: "coder", task: "x" });
    const job = (await m.wait([jobId], 20)).jobs[0];
    expect(job.state).toBe("done");
    expect(job.sessionId).toBe(`fake-session-${jobId}`);
    expect(job.runCount).toBe(1);
  });

  it("followUp resumes the same session in the same worktree and accumulates commits", async () => {
    const repo = makeRepo();
    const m = mgr(repo);
    const { jobId } = await m.dispatch({ role: "coder", task: "first task" });
    const first = (await m.wait([jobId], 20)).jobs[0];
    expect(first.state).toBe("done");
    const r = await m.followUp(jobId, "second task");
    expect(r.jobId).toBe(jobId);
    expect(["queued", "running"]).toContain(r.state);
    const job = (await m.wait([jobId], 20)).jobs[0];
    expect(job.state).toBe("done");
    expect(job.followUp).toBeUndefined();
    expect(job.runCount).toBe(2);
    expect(job.task).toBe("second task");
    expect(job.taskHistory).toEqual(["first task"]);
    expect(job.sessionId).toBe(`fake-session-${jobId}`);
    expect(job.summary).toContain("out-2.txt");
    const argv = JSON.parse(readFileSync(side(job, "argv.json"), "utf8"));
    expect(argv[argv.indexOf("--resume") + 1]).toBe(job.sessionId);
    const log = git(job.worktree, "log", "--format=%s", `${first.baseRef}..HEAD`).trim().split("\n");
    expect(log).toHaveLength(2);
    expect(existsSync(join(job.worktree, "out-1.txt"))).toBe(true);
    expect(existsSync(join(job.worktree, "out-2.txt"))).toBe(true);
    const res = m.result(jobId);
    expect(res.commits).toHaveLength(2);
    expect((await m.merge(jobId, "merge")).ok).toBe(true);
    expect(existsSync(join(repo, "out-1.txt"))).toBe(true);
    expect(existsSync(join(repo, "out-2.txt"))).toBe(true);
  });

  it("followUp keeps the stream log across runs", async () => {
    const m = mgr(makeRepo());
    const { jobId } = await m.dispatch({ role: "coder", task: "first" });
    await m.wait([jobId], 20);
    const before = readFileSync(join(m.status(jobId)[0].worktree, "..", "..", "jobs", jobId, "stream.jsonl"), "utf8");
    await m.followUp(jobId, "second");
    await m.wait([jobId], 20);
    const after = readFileSync(join(m.status(jobId)[0].worktree, "..", "..", "jobs", jobId, "stream.jsonl"), "utf8");
    expect(after.startsWith(before)).toBe(true);
    expect((after.match(/fake-session-/g) ?? []).length).toBeGreaterThanOrEqual(2);
  });

  it("followUp on a verification-failed job reruns verification and can succeed", async () => {
    const repo = makeRepo();
    addVerify(repo, "verify:\n  command: 'test -f out-2.txt'\n");
    const m = mgr(repo);
    const { jobId } = await m.dispatch({ role: "coder", task: "first" });
    const failed = (await m.wait([jobId], 20)).jobs[0];
    expect(failed.state).toBe("failed");
    expect(failed.error).toContain("verification failed");
    const r = await m.followUp(jobId, "create out-2.txt too");
    expect(r.jobId).toBe(jobId);
    const job = (await m.wait([jobId], 20)).jobs[0];
    expect(job.state).toBe("done");
    expect(job.verification).toMatchObject({ ok: true, exitCode: 0 });
    expect(await m.merge(jobId, "merge")).toMatchObject({ ok: true });
  });

  it("followUp refuses jobs that cannot be resumed with clear reasons", async () => {
    const repo = makeRepo();
    const m = mgr(repo);
    const { jobId } = await m.dispatch({ role: "coder", task: "first" });
    await m.wait([jobId], 20);
    const job = m.status(jobId)[0];
    // dirty worktree
    writeFileSync(join(job.worktree, "dirty.txt"), "x");
    await expect(m.followUp(jobId, "more")).rejects.toMatchObject({ code: "WORKTREE_DIRTY" });
    rmSync(join(job.worktree, "dirty.txt"), { force: true });
    // merged job
    expect((await m.merge(jobId, "merge")).ok).toBe(true);
    await expect(m.followUp(jobId, "more")).rejects.toMatchObject({ code: "NOT_FOLLOWABLE" });
    // missing session id
    const other = noChangeJob(repo, "20260101-000000-feed");
    await expect(m.followUp(other.id, "more")).rejects.toMatchObject({ code: "NO_SESSION" });
    // running job
    process.env.FAKE_MODE = "sleep";
    const slow = await m.dispatch({ role: "coder", task: "slow" });
    await expect(m.followUp(slow.jobId, "more")).rejects.toMatchObject({ code: "NOT_FOLLOWABLE" });
    m.cancel(slow.jobId);
  });

  it("prefers whole-session token totals from modelUsage when present", async () => {
    process.env.FAKE_MODE = "model-usage";
    const m = mgr(makeRepo());
    const { jobId } = await m.dispatch({ role: "coder", task: "x" });
    const job = (await m.wait([jobId], 20)).jobs[0];
    expect(job.state).toBe("done");
    expect(job.tokens).toEqual({ input: 999, output: 88, cacheRead: 77 });
  });

  it("rejects invalid job ids and tampered job records", () => {
    const repo = makeRepo();
    const m = mgr(repo);
    expect(() => m.status("../../outside")).toThrow(/No job/);
    expect(() => m.result("not-a-job")).toThrow(/No job/);
    const job = noChangeJob(repo, "20260101-000000-abcd");
    const file = join(repo, ".harness", "jobs", job.id, "job.json");
    const tampered = { ...job, worktree: join(repo, "..", "elsewhere"), branch: "main" };
    writeFileSync(file, JSON.stringify(tampered));
    expect(() => m.result(job.id)).toThrow(/invalid job record/i);
    expect(() => m.status(job.id)).toThrow(/invalid job record/i);
  });

  function addVerify(repo: string, block: string): void {
    const cfg = join(repo, ".harness", "config.yaml");
    writeFileSync(cfg, readFileSync(cfg, "utf8") + block);
  }

  it("runs the configured verify command and records it on success", async () => {
    const repo = makeRepo();
    addVerify(repo, "verify:\n  command: 'test -f out-1.txt'\n");
    const m = mgr(repo);
    const { jobId } = await m.dispatch({ role: "coder", task: "x" });
    const job = (await m.wait([jobId], 20)).jobs[0];
    expect(job.state).toBe("done");
    expect(job.verification).toMatchObject({ command: "test -f out-1.txt", ok: true, exitCode: 0 });
  });

  it("marks a job failed when verification fails, with output and the commit kept", async () => {
    const repo = makeRepo();
    addVerify(repo, "verify:\n  command: 'echo VERIFY_BOOM >&2; exit 5'\n");
    const m = mgr(repo);
    const { jobId } = await m.dispatch({ role: "coder", task: "x" });
    const job = (await m.wait([jobId], 20)).jobs[0];
    expect(job.state).toBe("failed");
    expect(job.exitCode).toBe(0);
    expect(job.error).toContain("verification failed");
    expect(job.error).toContain("exit 5");
    expect(job.error).toContain("VERIFY_BOOM");
    expect(job.verification).toMatchObject({ command: "echo VERIFY_BOOM >&2; exit 5", ok: false, exitCode: 5 });
    expect(git(job.worktree, "status", "--porcelain").trim()).toBe("");
    expect(git(job.worktree, "log", "-1", "--format=%s").trim()).toMatch(/fake work/);
  });

  it("marks a job failed when verification times out", async () => {
    const repo = makeRepo();
    addVerify(repo, "verify:\n  command: 'sleep 20'\n  timeoutMinutes: 0.02\n");
    const m = mgr(repo);
    const { jobId } = await m.dispatch({ role: "coder", task: "x" });
    const job = (await m.wait([jobId], 20)).jobs[0];
    expect(job.state).toBe("failed");
    expect(job.error).toMatch(/verification timed out/i);
    expect(job.verification).toMatchObject({ ok: false, timedOut: true });
  });

  it("timeout kills the helper process group even when a grandchild holds stdout", async () => {
    process.env.FAKE_MODE = "grandchild";
    const repo = makeRepo();
    setTimeoutMinutes(repo, 0.02);
    const m = mgr(repo);
    const start = Date.now();
    const { jobId } = await m.dispatch({ role: "coder", task: "x" });
    const job = (await m.wait([jobId], 20)).jobs[0];
    expect(job.state).toBe("failed");
    expect(job.error).toContain("helper timed out after 0.02 minutes");
    expect(Date.now() - start).toBeLessThan(4000);
    expect(existsSync(join(job.worktree, "partial-grandchild.txt"))).toBe(true);
  }, 20_000);

  it("does not record costUsd when modelUsage has costBasis unknown", async () => {
    process.env.FAKE_MODE = "unknown-cost";
    const repo = makeRepo();
    const m = mgr(repo);
    const { jobId } = await m.dispatch({ role: "coder", task: "x" });
    const w = await m.wait([jobId], 20);
    expect(w.jobs[0].state).toBe("done");
    expect(w.jobs[0].costUsd).toBeUndefined();
    expect(w.jobs[0].tokens).toEqual({ input: 100, output: 20, cacheRead: 7 });
  });
  describe("dependsOn", () => {
    it("validates dependencies at dispatch", async () => {
      process.env.FAKE_MODE = "sleep";
      const repo = makeRepo();
      const m = mgr(repo);
      await expect(m.dispatch({ role: "coder", task: "b", dependsOn: ["nope-1"] }))
        .rejects.toMatchObject({ code: "NO_SUCH_JOB" });
      const a = (await m.dispatch({ role: "coder", task: "a" })).jobId;
      m.cancel(a);
      await expect(m.dispatch({ role: "coder", task: "b", dependsOn: [a] }))
        .rejects.toMatchObject({ code: "BAD_DEPENDENCY", message: expect.stringContaining(a) });
      const f = (await m.dispatch({ role: "coder", task: "f" })).jobId;
      patchJob(join(repo, ".harness", "jobs", f), () => ({ state: "failed" }));
      await expect(m.dispatch({ role: "coder", task: "b", dependsOn: [f] }))
        .rejects.toMatchObject({ code: "BAD_DEPENDENCY" });
      const ids = [];
      for (let i = 0; i < 6; i++) ids.push((await m.dispatch({ role: "coder", task: `x${i}` })).jobId);
      await expect(m.dispatch({ role: "coder", task: "b", dependsOn: ids }))
        .rejects.toMatchObject({ code: "BAD_DEPENDENCY", message: expect.stringMatching(/at most 5/) });
      // A rejected dispatch leaves no worktree or job behind.
      expect(m.status().length).toBe(2 + 6);
      expect(readdirSync(join(repo, ".harness", "worktrees")).length).toBe(8);
    });

    it("deduplicates dependencies and stores them on the job", async () => {
      process.env.FAKE_MODE = "sleep";
      const m = mgr(makeRepo());
      const a = (await m.dispatch({ role: "coder", task: "a" })).jobId;
      const b = await m.dispatch({ role: "coder", task: "b", dependsOn: [a, a] });
      expect(m.status(b.jobId)[0].dependsOn).toEqual([a]);
      expect(m.blockedBy(m.status(b.jobId)[0])).toEqual([a]);
      const c = await m.dispatch({ role: "coder", task: "c", dependsOn: [] });
      expect(m.status(c.jobId)[0].dependsOn).toBeUndefined();
    });

    it("a blocked job does not start and does not take a slot", async () => {
      process.env.FAKE_MODE = "sleep";
      const repo = makeRepo(1);
      const m = mgr(repo);
      const a = (await m.dispatch({ role: "coder", task: "a" })).jobId;
      const b = (await m.dispatch({ role: "coder", task: "b", dependsOn: [a] })).jobId;
      const c = (await m.dispatch({ role: "coder", task: "c" })).jobId;
      expect(m.status(a)[0].state).toBe("running");
      expect(m.status(b)[0]).toMatchObject({ state: "queued" });
      expect(m.status(c)[0].state).toBe("queued");
      // A ends: exactly one of B (dependency satisfied) and C takes the only slot, whatever their id order.
      patchJob(join(repo, ".harness", "jobs", a), () => ({ state: "done" }));
      m.tick();
      const states = [m.status(b)[0].state, m.status(c)[0].state].sort();
      expect(states).toEqual(["queued", "running"]);
      const [first, second] = m.status(b)[0].state === "running" ? [b, c] : [c, b];
      m.cancel(first);
      m.tick();
      expect(m.status(second)[0].state).toBe("running");
    });

    it("an unrelated queued job starts while a blocked one waits (maxParallel 2)", async () => {
      process.env.FAKE_MODE = "sleep";
      const m = mgr(makeRepo(2));
      const a = (await m.dispatch({ role: "coder", task: "a" })).jobId;
      const b = (await m.dispatch({ role: "coder", task: "b", dependsOn: [a] })).jobId;
      const c = (await m.dispatch({ role: "coder", task: "c" })).jobId;
      expect(m.status(b)[0].state).toBe("queued");
      expect(m.status(c)[0].state).toBe("running");
      expect(m.blockedBy(m.status(b)[0])).toEqual([a]);
      expect(m.blockedBy(m.status(c)[0])).toEqual([]);
    });

    it("starts after the dependency is done and sees its files; wait on the dependent alone works", async () => {
      const repo = makeRepo();
      const m = mgr(repo);
      const a = (await m.dispatch({ role: "coder", task: "a" })).jobId;
      const b = (await m.dispatch({ role: "coder", task: "b", dependsOn: [a] })).jobId;
      expect(m.status(b)[0].state).toBe("queued");
      const w = await m.wait([b], 25);
      expect(w.timedOut).toBe(false);
      const jb = w.jobs[0];
      expect(jb.state).toBe("done");
      expect(m.status(a)[0].state).toBe("done");
      // fake-claude numbers its output file after the files already present: out-2 proves out-1 was there.
      expect(existsSync(join(jb.worktree, "out-1.txt"))).toBe(true);
      expect(existsSync(join(jb.worktree, "out-2.txt"))).toBe(true);
      expect(m.blockedBy(jb)).toEqual([]);
      const res = m.result(b);
      expect(res.commits.length).toBeGreaterThanOrEqual(2);
      expect(Date.parse(m.status(b)[0].startedAt!)).toBeGreaterThanOrEqual(Date.parse(m.status(a)[0].endedAt!));
    });

    it("merges several dependencies in order", async () => {
      const repo = makeRepo();
      process.env.FAKE_MODE = "unique";
      const m = mgr(repo);
      const a = (await m.dispatch({ role: "coder", task: "a" })).jobId;
      const b = (await m.dispatch({ role: "coder", task: "b" })).jobId;
      const c = (await m.dispatch({ role: "coder", task: "c", dependsOn: [a, b] })).jobId;
      const jc = (await m.wait([c], 25)).jobs[0];
      expect(jc.state).toBe("done");
      const log = git(jc.worktree, "log", "--format=%s", "-n", "10");
      expect(log).toContain(`fake work ${a}`);
      expect(log).toContain(`fake work ${b}`);
      expect(log).toContain(`fake work ${c}`);
    });

    it("fails the dependent cleanly when the dependency is cancelled", async () => {
      process.env.FAKE_MODE = "sleep";
      const m = mgr(makeRepo());
      const a = (await m.dispatch({ role: "coder", task: "a" })).jobId;
      const b = (await m.dispatch({ role: "coder", task: "b", dependsOn: [a] })).jobId;
      m.cancel(a);
      const jb = (await m.wait([b], 10)).jobs[0];
      expect(jb.state).toBe("failed");
      expect(jb.error).toBe(`dependency ${a} cancelled`);
      expect(jb.endedAt).toBeTruthy();
      expect(jb.pid).toBeUndefined();
      expect(existsSync(jb.worktree)).toBe(true);
    });

    it("fails the dependent cleanly when the dependency fails", async () => {
      process.env.FAKE_MODE = "sleep";
      const repo = makeRepo();
      const m = mgr(repo);
      const a = (await m.dispatch({ role: "coder", task: "a" })).jobId;
      const b = (await m.dispatch({ role: "coder", task: "b", dependsOn: [a] })).jobId;
      patchJob(join(repo, ".harness", "jobs", a), () => ({ state: "failed", error: "boom" }));
      const jb = (await m.wait([b], 10)).jobs[0];
      expect(jb.state).toBe("failed");
      expect(jb.error).toBe(`dependency ${a} failed`);
      expect(existsSync(jb.worktree)).toBe(true);
    });

    it("fails the dependent when a running dependency's process vanishes", async () => {
      process.env.FAKE_MODE = "sleep";
      const repo = makeRepo();
      const m = mgr(repo);
      const a = (await m.dispatch({ role: "coder", task: "a" })).jobId;
      const b = (await m.dispatch({ role: "coder", task: "b", dependsOn: [a] })).jobId;
      patchJob(join(repo, ".harness", "jobs", a), () => ({ pid: 2_000_000_000 }));
      m.tick();
      expect(m.status(a)[0].state).toBe("failed");
      expect(m.status(b)[0]).toMatchObject({ state: "failed", error: `dependency ${a} failed` });
    });

    it("fails with the dependency and files named when a dependency conflicts", async () => {
      process.env.FAKE_MODE = "conflict";
      const repo = makeRepo();
      const m = mgr(repo);
      const a = (await m.dispatch({ role: "coder", task: "a" })).jobId;
      const b = (await m.dispatch({ role: "coder", task: "b" })).jobId;
      const c = (await m.dispatch({ role: "coder", task: "c", dependsOn: [a, b] })).jobId;
      const jc = (await m.wait([c], 25)).jobs[0];
      expect(jc.state).toBe("failed");
      expect(jc.error).toContain(`harness/${b}`);
      expect(jc.error).toContain("shared.txt");
      expect(jc.error).toMatch(/conflict/i);
      expect(jc.endedAt).toBeTruthy();
      // The merge was aborted: no conflict markers, no merge in progress, helper never ran.
      expect(git(jc.worktree, "status", "--porcelain").trim()).toBe("");
      expect(existsSync(join(jc.worktree, ".git"))).toBe(true);
      expect(existsSync(join(process.env.FAKE_SIDE_DIR!, c, "prompt.txt"))).toBe(false);
    });

    it("fails clearly when a dependency branch no longer exists", async () => {
      const repo = makeRepo();
      const m = mgr(repo);
      const a = (await m.dispatch({ role: "coder", task: "a" })).jobId;
      await m.wait([a], 20);
      process.env.FAKE_MODE = "sleep";
      const blocker = (await m.dispatch({ role: "coder", task: "blocker" })).jobId;
      const b = (await m.dispatch({ role: "coder", task: "b", dependsOn: [a, blocker] })).jobId;
      git(repo, "worktree", "remove", "--force", m.status(a)[0].worktree);
      git(repo, "branch", "-D", `harness/${a}`);
      patchJob(join(repo, ".harness", "jobs", blocker), () => ({ state: "done" }));
      m.tick();
      const jb = (await m.wait([b], 15)).jobs[0];
      expect(jb.state).toBe("failed");
      expect(jb.error).toContain(`harness/${a}`);
      expect(jb.error).toMatch(/no longer exists/);
    });

    it("merges dependencies without a git identity", async () => {
      const repo = makeRepo();
      process.env.FAKE_MODE = "unique";
      const m = mgr(repo);
      const a = (await m.dispatch({ role: "coder", task: "a" })).jobId;
      const b = (await m.dispatch({ role: "coder", task: "b" })).jobId;
      await m.wait([a, b], 20);
      git(repo, "config", "--unset", "user.name");
      git(repo, "config", "--unset", "user.email");
      process.env.GIT_CONFIG_GLOBAL = "/dev/null";
      process.env.GIT_CONFIG_NOSYSTEM = "1";
      process.env.FAKE_MODE = "uncommitted";
      try {
        const c = (await m.dispatch({ role: "coder", task: "c", dependsOn: [a, b] })).jobId;
        const jc = (await m.wait([c], 25)).jobs[0];
        expect(jc.state).toBe("done");
        const log = git(jc.worktree, "log", "--format=%s", "-n", "10");
        expect(log).toContain(`fake work ${a}`);
        expect(log).toContain(`fake work ${b}`);
      } finally {
        delete process.env.GIT_CONFIG_GLOBAL;
        delete process.env.GIT_CONFIG_NOSYSTEM;
      }
    });

    it("merging the dependent also closes the dependency job", async () => {
      const repo = makeRepo();
      const m = mgr(repo);
      const a = (await m.dispatch({ role: "coder", task: "a" })).jobId;
      const b = (await m.dispatch({ role: "coder", task: "b", dependsOn: [a] })).jobId;
      await m.wait([a, b], 25);
      expect(await m.merge(b, "merge")).toMatchObject({ ok: true, alsoMerged: [a] });
      expect(m.status(a)[0].state).toBe("merged");
      expect(existsSync(join(repo, "out-1.txt"))).toBe(true);
      expect(existsSync(join(repo, "out-2.txt"))).toBe(true);
    });

    it("a follow-up does not re-apply or re-wait on dependencies", async () => {
      const repo = makeRepo();
      const m = mgr(repo);
      const a = (await m.dispatch({ role: "coder", task: "a" })).jobId;
      const b = (await m.dispatch({ role: "coder", task: "b", dependsOn: [a] })).jobId;
      await m.wait([b], 25);
      // Dependency later goes away (cancelled/failed state): the follow-up must still run.
      patchJob(join(repo, ".harness", "jobs", a), () => ({ state: "failed" }));
      await m.followUp(b, "again");
      const jb = (await m.wait([b], 25)).jobs[0];
      expect(jb.state).toBe("done");
      expect(m.blockedBy(jb)).toEqual([]);
    });
  });
});
