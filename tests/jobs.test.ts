import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { execFileSync } from "node:child_process";
import {
  mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, rmSync, realpathSync, chmodSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";
import { JobManager, jobTotals, normalizeGoal, patchJob, readJob, type Job } from "../src/jobs.js";
import { removeTree } from "./remove-tree.js";

const ROOT = resolve(import.meta.dirname, "..");
const RUNNER = join(ROOT, "dist", "runner.js");
const FAKE = join(ROOT, "tests", "fixtures", "fake-claude.mjs");
const TOKEN = "sk-dummy-token-VALUE-12345";

let tmpDirs: string[] = [];
let managers: JobManager[] = [];
const saved: Record<string, string | undefined> = {};
const ENV_KEYS = [
  "FAKE_SIDE_DIR", "HARNESS_HOME", "HARNESS_CLAUDE_BIN", "OPENCODE_API_KEY", "FAKE_MODE", "FAKE_SLEEP_SEC",
  "BRAVE_API_KEY",
];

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
  while (tmpDirs.length) removeTree(tmpDirs.pop()!);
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
    // The helper dies by itself (EPIPE) if it still has output to write when its runner is gone.
    const stream = join(resolve(job.worktree, "..", "..", "jobs", jobId), "stream.jsonl");
    expect(await until(() => readFileSync(stream, "utf8").includes("sleeping"))).toBe(true);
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

  it("cancel kills an owned detached helper even when the runner is dead", async () => {
    process.env.FAKE_MODE = "sleep";
    const repo = makeRepo();
    const m = mgr(repo);
    const { jobId } = await m.dispatch({ role: "coder", task: "z" });
    const job = m.status(jobId)[0];
    expect(await until(() => existsSync(side(job, "helper.pid")))).toBe(true);
    const helperPid = Number(readFileSync(side(job, "helper.pid"), "utf8"));
    const dir = join(repo, ".harness", "jobs", jobId);
    expect(await until(() => readJob(dir).helperPid === helperPid)).toBe(true);
    process.kill(job.pid!, "SIGKILL");
    expect(await until(() => !alive(job.pid!))).toBe(true);
    // Do not tick/status here: that would clean up the vanished runner before cancel does.
    const c = m.cancel(jobId);
    expect(c.state).toBe("cancelled");
    expect(await until(() => !alive(helperPid), 5000)).toBe(true);
  });

  it("cancel does not kill an unverified helper when ps cannot be run", async () => {
    process.env.FAKE_MODE = "sleep";
    const repo = makeRepo();
    const m = mgr(repo);
    const { jobId } = await m.dispatch({ role: "coder", task: "z" });
    const job = m.status(jobId)[0];
    expect(await until(() => existsSync(side(job, "helper.pid")))).toBe(true);
    const helperPid = Number(readFileSync(side(job, "helper.pid"), "utf8"));
    const dir = join(repo, ".harness", "jobs", jobId);
    expect(await until(() => readJob(dir).helperPid === helperPid)).toBe(true);
    // The helper dies by itself (EPIPE) if it still has output to write when its runner is gone.
    expect(await until(() => readFileSync(join(dir, "stream.jsonl"), "utf8").includes("sleeping"))).toBe(true);
    process.kill(job.pid!, "SIGKILL");
    expect(await until(() => !alive(job.pid!))).toBe(true);
    const path = process.env.PATH;
    process.env.PATH = "";
    try {
      m.cancel(jobId);
    } finally {
      process.env.PATH = path;
    }
    await new Promise((r) => setTimeout(r, 300));
    expect(alive(helperPid)).toBe(true);
    try { process.kill(-helperPid, "SIGKILL"); } catch {
      try { process.kill(helperPid, "SIGKILL"); } catch { /* gone */ }
    }
  });

  it("cancel leaves a recycled helperPid alone", async () => {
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
    const c = m.cancel(jobId);
    expect(c.state).toBe("cancelled");
    await new Promise((r) => setTimeout(r, 300));
    expect(alive(other.pid!)).toBe(true);
    try { process.kill(-other.pid!, "SIGKILL"); } catch {
      try { process.kill(other.pid!, "SIGKILL"); } catch { /* gone */ }
    }
    try { process.kill(-realHelper, "SIGKILL"); } catch { /* gone */ }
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

  it("keyless tick keeps a queued first-run job queued until the token is present", async () => {
    process.env.FAKE_MODE = "sleep";
    const repo = makeRepo(1);
    const m = mgr(repo);
    const a = await m.dispatch({ role: "coder", task: "a" });
    const b = await m.dispatch({ role: "coder", task: "b" });
    expect(a.state).toBe("running");
    expect(b.state).toBe("queued");
    // Free the slot without signalling the running runner (its exit tick still has the token).
    patchJob(join(repo, ".harness", "jobs", a.jobId), () => ({ state: "done", endedAt: new Date().toISOString() }));
    delete process.env.OPENCODE_API_KEY;
    expect(m.status(b.jobId)[0].state).toBe("queued");
    const w = await m.wait([b.jobId], 0);
    expect(w.timedOut).toBe(true);
    expect(w.jobs[0].state).toBe("queued");
    process.env.OPENCODE_API_KEY = TOKEN;
    m.tick();
    expect(m.status(b.jobId)[0].state).toBe("running");
  });

  it("keyless tick keeps a queued first-run job queued until MCP env is present", async () => {
    process.env.FAKE_MODE = "sleep";
    process.env.BRAVE_API_KEY = "test-brave-key";
    const repo = makeRepo(1);
    const cfgPath = join(repo, ".harness", "config.yaml");
    writeFileSync(cfgPath, readFileSync(cfgPath, "utf8") +
      "helper:\n  mcpServers:\n    brave:\n      command: npx\n      env: [BRAVE_API_KEY]\n");
    const m = mgr(repo);
    const a = await m.dispatch({ role: "coder", task: "a" });
    const b = await m.dispatch({ role: "coder", task: "b" });
    expect(a.state).toBe("running");
    expect(b.state).toBe("queued");
    patchJob(join(repo, ".harness", "jobs", a.jobId), () => ({ state: "done", endedAt: new Date().toISOString() }));
    delete process.env.BRAVE_API_KEY;
    m.tick();
    expect(m.status(b.jobId)[0].state).toBe("queued");
    process.env.BRAVE_API_KEY = "test-brave-key";
    m.tick();
    expect(m.status(b.jobId)[0].state).toBe("running");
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

  it("stores a trimmed goal on dispatch and keeps it through followUp", async () => {
    expect(normalizeGoal("  keep the build green  ")).toBe("keep the build green");
    expect(normalizeGoal("   ")).toBeUndefined();
    expect(normalizeGoal("x".repeat(400))).toBe("x".repeat(300));
    const m = mgr(makeRepo());
    const { jobId } = await m.dispatch({ role: "coder", task: "first task", goal: "  keep the build green  " });
    expect(m.status(jobId)[0].goal).toBe("keep the build green");
    await m.wait([jobId], 20);
    await m.followUp(jobId, "second task");
    const job = (await m.wait([jobId], 20)).jobs[0];
    expect(job.state).toBe("done");
    expect(job.goal).toBe("keep the build green");
    expect(job.task).toBe("second task");
    expect(job.taskHistory).toEqual(["first task"]);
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
      expect(res.commits.length).toBe(1);
      expect(res.inheritedCommits).toHaveLength(1);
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

    it("fails fast, without starting the helper, when two dependencies do not pass verify together", async () => {
      process.env.FAKE_MODE = "unique";
      const repo = makeRepo();
      const cfg = join(repo, ".harness", "config.yaml");
      // Each branch alone has one unique-*.txt file; the two together have two.
      writeFileSync(cfg, readFileSync(cfg, "utf8") + "verify:\n  command: 'test $(ls | grep -c \"^unique-\") -lt 2 || { echo TOGETHER_BROKEN >&2; exit 7; }'\n");
      const m = mgr(repo);
      const a = (await m.dispatch({ role: "coder", task: "a" })).jobId;
      const b = (await m.dispatch({ role: "coder", task: "b" })).jobId;
      const c = (await m.dispatch({ role: "coder", task: "c", dependsOn: [a, b] })).jobId;
      const w = await m.wait([a, b, c], 30);
      const [ja, jb, jc] = w.jobs;
      expect(ja.state).toBe("done");
      expect(jb.state).toBe("done");
      expect(jc.state).toBe("failed");
      expect(jc.error).toMatch(/^dependencies do not pass verify together: /);
      expect(jc.error).toContain("TOGETHER_BROKEN");
      expect(jc.verification).toMatchObject({ ok: false, exitCode: 7 });
      expect(jc.ownBase).toBeDefined();
      expect(existsSync(side(jc, "prompt.txt"))).toBe(false);
      expect(existsSync(side(ja, "prompt.txt"))).toBe(true);
    });

    it("dependencies that pass verify together still start the helper", async () => {
      process.env.FAKE_MODE = "unique";
      const repo = makeRepo();
      const cfg = join(repo, ".harness", "config.yaml");
      writeFileSync(cfg, readFileSync(cfg, "utf8") + "verify:\n  command: 'test $(ls | grep -c \"^unique-\") -lt 3'\n");
      const m = mgr(repo);
      const a = (await m.dispatch({ role: "coder", task: "a" })).jobId;
      const b = (await m.dispatch({ role: "coder", task: "b" })).jobId;
      const c = (await m.dispatch({ role: "coder", task: "c", dependsOn: [a, b] })).jobId;
      const jc = (await m.wait([c], 30)).jobs[0];
      expect(jc.state).toBe("failed");
      // Helper ran (its own file makes three unique files, failing the post-run gate) rather than the fail-fast check.
      expect(jc.error).toMatch(/^verification failed/);
      expect(existsSync(side(jc, "prompt.txt"))).toBe(true);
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
      expect(existsSync(jb.worktree)).toBe(false); // worktree is created lazily, so a dependent that never starts leaves none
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
      expect(existsSync(jb.worktree)).toBe(false);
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

  describe("own diff of dependent jobs, overlaps and model", () => {
    it("shows a dependent's own commits and files, not its dependencies'", async () => {
      const repo = makeRepo();
      const m = mgr(repo);
      const a = (await m.dispatch({ role: "coder", task: "a" })).jobId;
      const b = (await m.dispatch({ role: "coder", task: "b", dependsOn: [a] })).jobId;
      await m.wait([a, b], 25);
      const ja = m.status(a)[0];
      const jb = m.status(b)[0];
      expect(ja.ownBase).toBeUndefined();
      expect("ownBase" in ja).toBe(false);
      expect(jb.ownBase).toBe(git(repo, "rev-parse", `harness/${a}`).trim());
      const r = m.result(b);
      expect(r.commits).toHaveLength(1);
      expect(r.commits[0]).toContain(`fake work ${b}`);
      expect(r.inheritedCommits).toHaveLength(1);
      expect(r.inheritedCommits![0]).toContain(`fake work ${a}`);
      expect(r.diffStat).toContain("out-2.txt");
      expect(r.diffStat).not.toContain("out-1.txt");
      expect(r.diffCommand).toBe(`git diff ${jb.ownBase}...harness/${b}`);
      expect(r.noChanges).toBeUndefined();
      const d = m.diff(b);
      expect(d.inheritedFrom).toEqual([a]);
      expect(d.baseRef).toBe(jb.ownBase);
      expect(d.files).toEqual(["A\tout-2.txt"]);
      expect(d.patch).toContain("out-2.txt");
      expect(d.patch).not.toContain("out-1.txt");
      // The dependency itself and independent jobs are unchanged.
      const ra = m.result(a);
      expect(ra.inheritedCommits).toBeUndefined();
      expect(ra.diffCommand).toBe(`git diff ${ja.baseRef}...harness/${a}`);
      expect(m.diff(a).inheritedFrom).toBeUndefined();
      expect(m.diff(a).baseRef).toBe(ja.baseRef);
    });

    it("a dependent with no commits of its own still merges its inherited work", async () => {
      const repo = makeRepo();
      const m = mgr(repo);
      const a = (await m.dispatch({ role: "coder", task: "a" })).jobId;
      await m.wait([a], 20);
      process.env.FAKE_MODE = "noop";
      const b = (await m.dispatch({ role: "coder", task: "b", dependsOn: [a] })).jobId;
      const jb = (await m.wait([b], 25)).jobs[0];
      expect(jb.state).toBe("done");
      const r = m.result(b);
      expect(r.commits).toEqual([]);
      expect(r.inheritedCommits).toHaveLength(1);
      expect(r.noChanges).toBe(true);
      const merged = await m.merge(b, "merge");
      expect(merged).toMatchObject({ ok: true, alsoMerged: [a] });
      expect((merged as { noChanges?: boolean }).noChanges).toBeUndefined();
      expect(existsSync(join(repo, "out-1.txt"))).toBe(true);
    });

    it("records the model on the job at dispatch", async () => {
      process.env.FAKE_MODE = "sleep";
      const m = mgr(makeRepo());
      const a = (await m.dispatch({ role: "coder", task: "a" })).jobId;
      expect(m.status(a)[0].model).toBe("m1");
      expect(m.result(a).job.model).toBe("m1");
    });

    it("lists done and running jobs that touched the same files, with the shared files", async () => {
      process.env.FAKE_MODE = "conflict";
      const repo = makeRepo();
      const m = mgr(repo);
      const a = (await m.dispatch({ role: "coder", task: "a" })).jobId;
      const b = (await m.dispatch({ role: "coder", task: "b" })).jobId;
      await m.wait([a, b], 25);
      process.env.FAKE_MODE = "unique";
      const c = (await m.dispatch({ role: "coder", task: "c" })).jobId;
      await m.wait([c], 25);
      expect(m.result(a).overlaps).toEqual([{ jobId: b, state: "done", files: ["shared.txt"] }]);
      expect(m.result(b).overlaps).toEqual([{ jobId: a, state: "done", files: ["shared.txt"] }]);
      // Disjoint job: no overlaps, and it does not appear in the others'.
      expect(m.result(c).overlaps).toBeUndefined();
      expect("overlaps" in m.result(c)).toBe(false);
      // A running job with commits is reported; a queued or merged one is not.
      patchJob(join(repo, ".harness", "jobs", b), () => ({ state: "running", pid: process.pid }));
      expect(m.result(a).overlaps).toEqual([{ jobId: b, state: "running", files: ["shared.txt"] }]);
      patchJob(join(repo, ".harness", "jobs", b), () => ({ state: "merged" }));
      expect(m.result(a).overlaps).toBeUndefined();
    });

    it("overlaps skip jobs whose branch is gone and non-done results", async () => {
      process.env.FAKE_MODE = "conflict";
      const repo = makeRepo();
      const m = mgr(repo);
      const a = (await m.dispatch({ role: "coder", task: "a" })).jobId;
      const b = (await m.dispatch({ role: "coder", task: "b" })).jobId;
      await m.wait([a, b], 25);
      patchJob(join(repo, ".harness", "jobs", a), () => ({ state: "failed" }));
      expect(m.result(a).overlaps).toBeUndefined();
      patchJob(join(repo, ".harness", "jobs", a), () => ({ state: "done" }));
      git(repo, "worktree", "remove", "--force", m.status(b)[0].worktree);
      git(repo, "branch", "-D", `harness/${b}`);
      expect(m.result(a).overlaps).toBeUndefined();
    });

    it("overlaps ignore files a dependent merely inherited", async () => {
      const repo = makeRepo();
      const m = mgr(repo);
      const a = (await m.dispatch({ role: "coder", task: "a" })).jobId;
      const b = (await m.dispatch({ role: "coder", task: "b", dependsOn: [a] })).jobId;
      await m.wait([a, b], 25);
      expect(m.result(a).overlaps).toBeUndefined();
      expect(m.result(b).overlaps).toBeUndefined();
    });

    describe("effective diff base", () => {
      const commitOnMain = (repo: string, file: string): string => {
        writeFileSync(join(repo, file), `${file}\n`);
        git(repo, "add", file);
        git(repo, "commit", "-q", "-m", `main adds ${file}`);
        return git(repo, "rev-parse", "HEAD").trim();
      };

      it("a done job that merged main afterwards shows only its own work", async () => {
        const repo = makeRepo();
        const m = mgr(repo);
        const a = (await m.dispatch({ role: "coder", task: "a" })).jobId;
        await m.wait([a], 20);
        const mainHead = commitOnMain(repo, "main-change.txt");
        git(m.status(a)[0].worktree, "merge", "-q", "--no-edit", "main");
        const r = m.result(a);
        expect(r.commits.join("\n")).toContain(`fake work ${a}`);
        expect(r.commits.join("\n")).not.toContain("main adds main-change.txt");
        expect(r.diffStat).toContain("out-1.txt");
        expect(r.diffStat).not.toContain("main-change.txt");
        expect(r.diffCommand).toBe(`git diff ${mainHead}...harness/${a}`);
        expect(r.inheritedCommits).toBeUndefined();
        const d = m.diff(a);
        expect(d.baseRef).toBe(mainHead);
        expect(d.files).toEqual(["A\tout-1.txt"]);
        expect(d.patch).not.toContain("main-change.txt");
      });

      it("a job whose base is still current keeps baseRef, even after main moved on", async () => {
        const repo = makeRepo();
        const m = mgr(repo);
        const a = (await m.dispatch({ role: "coder", task: "a" })).jobId;
        await m.wait([a], 20);
        commitOnMain(repo, "later.txt");
        const job = m.status(a)[0];
        expect(m.result(a).diffCommand).toBe(`git diff ${job.baseRef}...harness/${a}`);
        expect(m.diff(a).baseRef).toBe(job.baseRef);
      });

      it("a dependent keeps ownBase while its inherited commits are unmerged", async () => {
        const repo = makeRepo();
        const m = mgr(repo);
        const a = (await m.dispatch({ role: "coder", task: "a" })).jobId;
        const b = (await m.dispatch({ role: "coder", task: "b", dependsOn: [a] })).jobId;
        await m.wait([a, b], 25);
        commitOnMain(repo, "later.txt");
        const jb = m.status(b)[0];
        const r = m.result(b);
        expect(r.diffCommand).toBe(`git diff ${jb.ownBase}...harness/${b}`);
        expect(r.commits).toHaveLength(1);
        expect(r.inheritedCommits).toHaveLength(1);
        expect(m.diff(b).baseRef).toBe(jb.ownBase);
        expect(m.diff(b).files).toEqual(["A\tout-2.txt"]);
      });

      it("merged jobs keep baseRef even though their branch is now part of HEAD", async () => {
        const repo = makeRepo();
        const m = mgr(repo);
        const a = (await m.dispatch({ role: "coder", task: "a" })).jobId;
        await m.wait([a], 20);
        expect((await m.merge(a, "merge")).ok).toBe(true);
        commitOnMain(repo, "later.txt");
        const job = m.status(a)[0];
        expect(m.result(a).diffCommand).toBe(`git diff ${job.baseRef}...harness/${a}`);
        expect(m.result(a).commits).toHaveLength(1);
        expect(m.diff(a).baseRef).toBe(job.baseRef);
        expect(m.diff(a).files).toEqual(["A\tout-1.txt"]);
      });

      it("falls back to baseRef when git cannot compute a merge-base", () => {
        const repo = makeRepo();
        const m = mgr(repo);
        const job = noChangeJob(repo, "20260101-000000-ba5e");
        git(job.worktree, "checkout", "--detach", "-q");
        git(repo, "branch", "-D", job.branch);
        const r = m.result(job.id);
        expect(r.diffCommand).toBe(`git diff ${job.baseRef}...${job.branch}`);
        expect(r.overlaps).toBeUndefined();
      });

      it("overlaps use each job's effective base", async () => {
        process.env.FAKE_MODE = "conflict";
        const repo = makeRepo();
        const m = mgr(repo);
        const a = (await m.dispatch({ role: "coder", task: "a" })).jobId;
        const b = (await m.dispatch({ role: "coder", task: "b" })).jobId;
        await m.wait([a, b], 25);
        // Main changes shared.txt; a merges it in, so its own diff against main is still shared.txt (its own edit).
        writeFileSync(join(repo, "other.txt"), "other\n");
        git(repo, "add", "other.txt");
        git(repo, "commit", "-q", "-m", "main adds other.txt");
        git(m.status(a)[0].worktree, "merge", "-q", "--no-edit", "main");
        expect(m.result(a).overlaps).toEqual([{ jobId: b, state: "done", files: ["shared.txt"] }]);
        expect(m.result(b).overlaps).toEqual([{ jobId: a, state: "done", files: ["shared.txt"] }]);
      });
    });
  });

  describe("diff, mergeCheck, dryRun, post-merge verification and revert", () => {
    function addConfig(repo: string, block: string): void {
      const cfg = join(repo, ".harness", "config.yaml");
      writeFileSync(cfg, readFileSync(cfg, "utf8") + block);
    }
    const head = (repo: string) => git(repo, "rev-parse", "HEAD").trim();
    const repoState = (repo: string) => ({
      head: head(repo),
      refs: git(repo, "for-each-ref"),
      worktrees: git(repo, "worktree", "list", "--porcelain"),
      status: git(repo, "status", "--porcelain", "--", ".", ":(exclude).harness"),
    });
    async function runJob(m: JobManager, task = "x", baseRef?: string): Promise<string> {
      const { jobId } = await m.dispatch({ role: "coder", task, baseRef });
      await m.wait([jobId], 20);
      return jobId;
    }

    it("diff returns name-status lines, the patch and refs", async () => {
      const repo = makeRepo();
      const m = mgr(repo);
      const id = await runJob(m);
      const job = m.status(id)[0];
      const d = m.diff(id);
      expect(d).toMatchObject({ jobId: id, baseRef: job.baseRef, branch: `harness/${id}`, truncated: false });
      expect(d.files).toEqual(["A\tout-1.txt"]);
      expect(d.patch).toContain("+output of " + id);
      expect(d.totalChars).toBe(d.patch.length);
    });

    it("diff truncates to maxChars and reports the full size", async () => {
      const repo = makeRepo();
      const m = mgr(repo);
      const id = await runJob(m);
      const full = m.diff(id);
      const cut = m.diff(id, { maxChars: 30 });
      expect(cut.patch).toHaveLength(30);
      expect(cut.truncated).toBe(true);
      expect(cut.totalChars).toBe(full.totalChars);
      expect(full.patch.startsWith(cut.patch)).toBe(true);
    });

    it("diff still works after the worktree is removed by a merge", async () => {
      const repo = makeRepo();
      const m = mgr(repo);
      const id = await runJob(m);
      const before = m.diff(id);
      expect((await m.merge(id, "merge")).ok).toBe(true);
      expect(existsSync(m.status(id)[0].worktree)).toBe(false);
      expect(m.diff(id)).toEqual(before);
    });

    it("diff can be limited to a path", async () => {
      const repo = makeRepo();
      const m = mgr(repo);
      const id = await runJob(m);
      const wt = m.status(id)[0].worktree;
      writeFileSync(join(wt, "extra.txt"), "extra\n");
      git(wt, "add", "extra.txt");
      git(wt, "commit", "-q", "-m", "extra");
      const all = m.diff(id);
      expect(all.files).toEqual(["A\textra.txt", "A\tout-1.txt"]);
      const one = m.diff(id, { path: "out-1.txt" });
      expect(one.files).toEqual(["A\tout-1.txt"]);
      expect(one.patch).toContain("out-1.txt");
      expect(one.patch).not.toContain("extra.txt");
    });

    it("diff refuses unknown jobs and reports a missing branch clearly", () => {
      const repo = makeRepo();
      const m = mgr(repo);
      expect(() => m.diff("nope")).toThrowError(expect.objectContaining({ code: "NO_SUCH_JOB" }));
      const job = noChangeJob(repo, "20260101-000000-d1ff");
      git(job.worktree, "checkout", "--detach", "-q");
      git(repo, "branch", "-D", job.branch);
      expect(() => m.diff(job.id)).toThrowError(expect.objectContaining({ code: "NO_BRANCH" }));
    });

    it("result includes a ready diffCommand", async () => {
      const repo = makeRepo();
      const m = mgr(repo);
      const id = await runJob(m);
      const r = m.result(id);
      expect(r.diffCommand).toBe(`git diff ${r.job.baseRef}...harness/${id}`);
      expect(git(repo, ...r.diffCommand.split(" ").slice(1))).toContain("out-1.txt");
    });

    it("result reports mergeCheck clean for a done job and nothing for other states", async () => {
      const repo = makeRepo();
      const m = mgr(repo);
      const id = await runJob(m);
      expect(m.result(id).mergeCheck).toEqual({ clean: true, conflicts: [], against: head(repo).slice(0, 12) });
      await m.merge(id, "merge");
      expect(m.result(id).mergeCheck).toBeUndefined();

      process.env.FAKE_MODE = "sleep";
      const slow = await m.dispatch({ role: "coder", task: "slow" });
      expect(m.result(slow.jobId).mergeCheck).toBeUndefined();
      m.cancel(slow.jobId);
      expect(m.result(slow.jobId).mergeCheck).toBeUndefined();
      process.env.FAKE_MODE = "fail";
      const bad = await runJob(m);
      expect(m.status(bad)[0].state).toBe("failed");
      expect(m.result(bad).mergeCheck).toBeUndefined();
    });

    it("result reports the conflicting files in mergeCheck and leaves the repo alone", async () => {
      process.env.FAKE_MODE = "conflict";
      const repo = makeRepo();
      const m = mgr(repo);
      const a = await m.dispatch({ role: "coder", task: "a" });
      const b = await m.dispatch({ role: "coder", task: "b" });
      await m.wait([a.jobId, b.jobId], 20);
      await m.merge(a.jobId, "merge");
      const before = repoState(repo);
      expect(m.result(b.jobId).mergeCheck).toEqual({ clean: false, conflicts: ["shared.txt"], against: head(repo).slice(0, 12) });
      expect(repoState(repo)).toEqual(before);
    });

    it("mergeCheck is omitted instead of throwing when it cannot be computed", () => {
      const repo = makeRepo();
      const m = mgr(repo);
      const job = noChangeJob(repo, "20260101-000000-b4d0");
      git(job.worktree, "checkout", "--detach", "-q");
      git(repo, "branch", "-D", job.branch);
      const r = m.result(job.id);
      expect(r.job.state).toBe("done");
      expect(r.mergeCheck).toBeUndefined();
    });

    it("merge dryRun reports clean without merging or changing anything", async () => {
      const repo = makeRepo();
      const m = mgr(repo);
      const id = await runJob(m);
      const before = repoState(repo);
      const r = await m.merge(id, "merge", { dryRun: true });
      expect(r).toEqual({ ok: true, dryRun: true, merged: false, clean: true, conflicts: [] });
      expect(repoState(repo)).toEqual(before);
      expect(existsSync(join(repo, "out-1.txt"))).toBe(false);
      expect(m.status(id)[0].state).toBe("done");
      expect(existsSync(m.status(id)[0].worktree)).toBe(true);
      expect(m.status(id)[0].mergeCommit).toBeUndefined();
      expect(() => git(repo, "rev-parse", "-q", "--verify", "MERGE_HEAD")).toThrow();
    });

    it("merge dryRun lists conflicts and leaves the repo untouched", async () => {
      process.env.FAKE_MODE = "conflict";
      const repo = makeRepo();
      const m = mgr(repo);
      const a = await m.dispatch({ role: "coder", task: "a" });
      const b = await m.dispatch({ role: "coder", task: "b" });
      await m.wait([a.jobId, b.jobId], 20);
      await m.merge(a.jobId, "merge");
      const before = repoState(repo);
      const r = await m.merge(b.jobId, "squash", { dryRun: true });
      expect(r).toEqual({ ok: true, dryRun: true, merged: false, clean: false, conflicts: ["shared.txt"] });
      expect(repoState(repo)).toEqual(before);
      expect(m.status(b.jobId)[0].state).toBe("done");
    });

    it("merge dryRun applies the NOT_DONE and DIRTY refusals", async () => {
      const repo = makeRepo();
      const m = mgr(repo);
      process.env.FAKE_MODE = "sleep";
      const slow = await m.dispatch({ role: "coder", task: "slow" });
      expect(await m.merge(slow.jobId, "merge", { dryRun: true })).toMatchObject({ ok: false, reason: "NOT_DONE" });
      m.cancel(slow.jobId);
      process.env.FAKE_MODE = "ok";
      const id = await runJob(m);
      writeFileSync(join(repo, "shared.txt"), "uncommitted");
      expect(await m.merge(id, "merge", { dryRun: true })).toMatchObject({ ok: false, reason: "DIRTY", files: ["shared.txt"] });
    });

    it("merge records the merge commit and time on the job", async () => {
      const repo = makeRepo();
      const m = mgr(repo);
      const id = await runJob(m);
      const r = await m.merge(id, "merge");
      if (!r.ok || "dryRun" in r) throw new Error("expected a real merge");
      const job = m.status(id)[0];
      expect(job.mergeCommit).toBe(r.commit);
      expect(job.mergeCommit).toBe(head(repo));
      expect(Date.parse(job.mergedAt!)).toBeGreaterThan(0);
    });

    it("post-merge verification runs on the merge commit in a throwaway worktree and is recorded", async () => {
      const repo = makeRepo();
      addConfig(repo, "verify:\n  command: 'test -f out-1.txt'\n  preMerge: false\n");
      const m = mgr(repo);
      const id = await runJob(m);
      expect(m.status(id)[0].state).toBe("done");
      const r = await m.merge(id, "merge");
      expect(r).toMatchObject({ ok: true, verification: { command: "test -f out-1.txt", ok: true, exitCode: 0 } });
      expect((r as { hint?: string }).hint).toBeUndefined();
      expect(m.status(id)[0].mergeVerification).toMatchObject({ ok: true, exitCode: 0 });
      expect(git(repo, "worktree", "list")).not.toContain("verify-");
      expect(existsSync(join(repo, ".harness", "worktrees", `verify-${id}`))).toBe(false);
    });

    it("a failing post-merge verification keeps the merge and says how to recover", async () => {
      const repo = makeRepo();
      // Passes on the job branch (cwd is .harness/worktrees/<id>), fails in verify-<id>.
      addConfig(repo, "verify:\n  command: 'case \"$(pwd -P)\" in *verify-*) echo COMBO_BROKEN >&2; exit 3;; esac'\n  preMerge: false\n  cache: false\n");
      const m = mgr(repo);
      const id = await runJob(m);
      expect(m.status(id)[0].state).toBe("done");
      const r = (await m.merge(id, "merge")) as {
        ok: true; commit: string; verification: { ok: boolean; exitCode: number; outputTail: string }; hint: string;
      };
      expect(r.ok).toBe(true);
      expect(r.verification).toMatchObject({ ok: false, exitCode: 3 });
      expect(r.verification.outputTail).toContain("COMBO_BROKEN");
      expect(r.hint).toMatch(/revert/);
      expect(r.hint).toMatch(/new coder job/);
      expect(r.hint).toMatch(/followUp is unavailable/);
      expect(r.hint).toMatch(/baseRef/);
      expect(head(repo)).toBe(r.commit);
      expect(m.status(id)[0]).toMatchObject({ state: "merged", mergeVerification: { ok: false } });
      expect(git(repo, "worktree", "list")).not.toContain("verify-");
      expect(existsSync(join(repo, ".harness", "worktrees", `verify-${id}`))).toBe(false);
    });

    it("a timed out post-merge verification is reported and its worktree removed", async () => {
      const repo = makeRepo();
      addConfig(repo, "verify:\n  command: 'case \"$(pwd -P)\" in *verify-*) sleep 20;; esac'\n  timeoutMinutes: 0.02\n  preMerge: false\n  cache: false\n");
      const m = mgr(repo);
      const id = await runJob(m);
      expect(m.status(id)[0].state).toBe("done");
      const r = (await m.merge(id, "merge")) as { ok: true; verification: { ok: boolean; timedOut?: boolean } };
      expect(r.ok).toBe(true);
      expect(r.verification).toMatchObject({ ok: false, timedOut: true });
      expect(git(repo, "worktree", "list")).not.toContain("verify-");
    });

    it("post-merge verification links worktree.link paths but does not run worktree.setup", async () => {
      const repo = makeRepo();
      mkdirSync(join(repo, "node_modules"));
      writeFileSync(join(repo, "node_modules", "dep.txt"), "dep\n");
      addConfig(
        repo,
        "verify:\n  command: 'test -f node_modules/dep.txt && test -f out-1.txt'\n  preMerge: false\n" +
          "worktree:\n  setup: 'mkdir -p \"$FAKE_SIDE_DIR\" && echo ran >> \"$FAKE_SIDE_DIR/setup.log\"'\n  link: [node_modules]\n",
      );
      const m = mgr(repo);
      const id = await runJob(m);
      expect(m.status(id)[0].state).toBe("done");
      const setupLog = join(process.env.FAKE_SIDE_DIR!, "setup.log");
      expect(readFileSync(setupLog, "utf8").trim().split("\n")).toHaveLength(1);
      const r = await m.merge(id, "squash");
      expect(r).toMatchObject({ ok: true, verification: { ok: true } });
      expect(readFileSync(setupLog, "utf8").trim().split("\n")).toHaveLength(1);
    });

    it("verify.postMerge: false skips post-merge verification", async () => {
      const repo = makeRepo();
      addConfig(repo, "verify:\n  command: 'case \"$(pwd -P)\" in *verify-*) exit 3;; esac'\n  postMerge: false\n  preMerge: false\n");
      const m = mgr(repo);
      const id = await runJob(m);
      const r = await m.merge(id, "merge");
      expect(r.ok).toBe(true);
      expect(r).not.toHaveProperty("verification");
      expect(m.status(id)[0].mergeVerification).toBeUndefined();
    });

    it("dryRun and unconfigured verify never run post-merge verification", async () => {
      const repo = makeRepo();
      const m = mgr(repo);
      const id = await runJob(m);
      expect(await m.merge(id, "merge")).not.toHaveProperty("verification");

      const repo2 = makeRepo();
      addConfig(repo2, "verify:\n  command: 'test -f out-1.txt'\n");
      const m2 = mgr(repo2);
      const id2 = await runJob(m2);
      expect(await m2.merge(id2, "merge", { dryRun: true })).not.toHaveProperty("verification");
      expect(m2.status(id2)[0].mergeVerification).toBeUndefined();
    });

    it("dryRun with verify runs the verify command on the predicted merge result and merges nothing", async () => {
      const repo = makeRepo();
      // Passes on the job branch, fails on the predicted merge (cwd is .harness/worktrees/verify-<id>).
      addConfig(repo, "verify:\n  command: 'case \"$(pwd -P)\" in *verify-*) echo PREFLIGHT_BROKEN >&2; exit 4;; esac'\n  cache: false\n");
      const m = mgr(repo);
      const id = await runJob(m);
      const before = head(repo);
      const r = (await m.merge(id, "merge", { dryRun: true, verify: true })) as {
        ok: true; dryRun: true; merged: false; clean: boolean; verified?: boolean;
        verification?: { ok: boolean; exitCode: number; outputTail: string };
      };
      expect(r).toMatchObject({ ok: true, dryRun: true, merged: false, clean: true, verified: false });
      expect(r.verification).toMatchObject({ ok: false, exitCode: 4 });
      expect(r.verification!.outputTail).toContain("PREFLIGHT_BROKEN");
      expect(head(repo)).toBe(before);
      expect(m.status(id)[0].state).toBe("done");
      expect(m.status(id)[0].mergeVerification).toBeUndefined();
      expect(git(repo, "worktree", "list")).not.toContain("verify-");
      expect(existsSync(join(repo, ".harness", "worktrees", `verify-${id}`))).toBe(false);
      expect(git(repo, "status", "--porcelain", "--", ".", ":(exclude).harness").trim()).toBe("");
    });

    it("dryRun with verify passes when the combination is green and skips verification on conflicts", async () => {
      const repo = makeRepo();
      addConfig(repo, "verify:\n  command: 'test -f out-1.txt'\n");
      const m = mgr(repo);
      const id = await runJob(m);
      expect(await m.merge(id, "merge", { dryRun: true, verify: true }))
        .toMatchObject({ ok: true, dryRun: true, clean: true, verified: true, verification: { ok: true } });

      // A conflicting job: main changes shared.txt after the job branched.
      const repo2 = makeRepo();
      addConfig(repo2, "verify:\n  command: 'true'\n");
      process.env.FAKE_MODE = "conflict";
      const m2 = mgr(repo2);
      const id2 = await runJob(m2);
      writeFileSync(join(repo2, "shared.txt"), "main change\n");
      git(repo2, "add", "shared.txt");
      git(repo2, "commit", "-q", "-m", "main edits shared");
      const r2 = (await m2.merge(id2, "merge", { dryRun: true, verify: true })) as Record<string, unknown>;
      expect(r2).toMatchObject({ ok: true, dryRun: true, clean: false });
      expect(r2.verification).toBeUndefined();
      expect(r2.hint).toMatch(/conflict/i);
    });

    it("dryRun with verify says so when no verify command is configured", async () => {
      const repo = makeRepo();
      const m = mgr(repo);
      const id = await runJob(m);
      const r = (await m.merge(id, "merge", { dryRun: true, verify: true })) as Record<string, unknown>;
      expect(r).toMatchObject({ ok: true, dryRun: true, clean: true });
      expect(r.verification).toBeUndefined();
      expect(String(r.hint)).toMatch(/no verify/i);
    });

    it("a real merge reports merged:true and verified from the post-merge verification", async () => {
      const repo = makeRepo();
      addConfig(repo, "verify:\n  command: 'test -f out-1.txt'\n");
      const m = mgr(repo);
      const id = await runJob(m);
      expect(await m.merge(id, "merge")).toMatchObject({ ok: true, merged: true, verified: true });

      const repo2 = makeRepo();
      addConfig(repo2, "verify:\n  command: 'case \"$(pwd -P)\" in *verify-*) exit 3;; esac'\n  preMerge: false\n  cache: false\n");
      const m2 = mgr(repo2);
      const id2 = await runJob(m2);
      expect(await m2.merge(id2, "merge")).toMatchObject({ ok: true, merged: true, verified: false });

      const repo3 = makeRepo();
      const m3 = mgr(repo3);
      const id3 = await runJob(m3);
      const r3 = (await m3.merge(id3, "merge")) as Record<string, unknown>;
      expect(r3).toMatchObject({ ok: true, merged: true });
      expect(r3).not.toHaveProperty("verified");
    });

    it("mergeCheck names the HEAD it was computed against and goes stale when main moves", async () => {
      const repo = makeRepo();
      const m = mgr(repo);
      const id = await runJob(m);
      const first = m.result(id).mergeCheck!;
      expect(first.against).toMatch(/^[0-9a-f]{12}$/);
      expect(first.against).toBe(head(repo).slice(0, 12));
      writeFileSync(join(repo, "later.txt"), "later\n");
      git(repo, "add", "later.txt");
      git(repo, "commit", "-q", "-m", "main moves on");
      const second = m.result(id).mergeCheck!;
      expect(second.against).toBe(head(repo).slice(0, 12));
      expect(second.against).not.toBe(first.against);
    });

    describe("pre-merge verification", () => {
      const brokenOnMerge = (extra = "") =>
        `verify:\n  command: 'case \"$(pwd -P)\" in *verify-*) echo COMBO_BROKEN >&2; exit 3;; esac'\n  cache: false\n${extra}`;
      const spyVerify = (m: JobManager) => vi.spyOn(m as unknown as { verifyCommit: () => unknown }, "verifyCommit");

      it("refuses VERIFY_FAILED without merging and leaves HEAD, state and worktrees unchanged", async () => {
        const repo = makeRepo();
        addConfig(repo, brokenOnMerge());
        const m = mgr(repo);
        const id = await runJob(m);
        expect(m.status(id)[0].state).toBe("done");
        const before = repoState(repo);
        const r = (await m.merge(id, "merge")) as {
          ok: false; reason: string; hint: string; verification: { ok: boolean; exitCode: number; outputTail: string };
        };
        expect(r).toMatchObject({ ok: false, reason: "VERIFY_FAILED", verification: { ok: false, exitCode: 3 } });
        expect(r.verification.outputTail).toContain("COMBO_BROKEN");
        expect(r.hint).toMatch(/nothing was merged/i);
        expect(r.hint).toMatch(/followUp/);
        expect(r.hint).not.toMatch(/revert/i);
        expect(repoState(repo)).toEqual(before);
        expect(existsSync(join(repo, "out-1.txt"))).toBe(false);
        const job = m.status(id)[0];
        expect(job.state).toBe("done");
        expect(job.mergeCommit).toBeUndefined();
        expect(job.mergeVerification).toMatchObject({ ok: false, exitCode: 3 });
        expect(existsSync(job.worktree)).toBe(true);
        expect(existsSync(join(repo, ".harness", "worktrees", `verify-${id}`))).toBe(false);
        // The job can still be followed up.
        await expect(m.followUp(id, "fix it")).resolves.toMatchObject({ jobId: id });
      });

      it("followUp clears a stale mergeVerification", async () => {
        const repo = makeRepo();
        addConfig(repo, brokenOnMerge());
        const m = mgr(repo);
        const id = await runJob(m);
        const r = await m.merge(id, "merge");
        expect(r).toMatchObject({ ok: false, reason: "VERIFY_FAILED" });
        expect(m.status(id)[0].mergeVerification).toMatchObject({ ok: false, exitCode: 3 });
        await m.followUp(id, "fix it");
        const w = await m.wait([id], 20);
        expect(w.jobs[0].state).toBe("done");
        expect(w.jobs[0].mergeVerification).toBeUndefined();
      });

      it("merges for real after one passing verification run and skips the post-merge run", async () => {
        const repo = makeRepo();
        addConfig(repo, "verify:\n  command: 'test -f out-1.txt'\n");
        const m = mgr(repo);
        const id = await runJob(m);
        const spy = spyVerify(m);
        const r = await m.merge(id, "merge");
        expect(r).toMatchObject({ ok: true, merged: true, verified: true, verification: { ok: true, exitCode: 0 } });
        expect(spy).toHaveBeenCalledTimes(1);
        expect(head(repo)).toBe((r as { commit: string }).commit);
        expect(existsSync(join(repo, "out-1.txt"))).toBe(true);
        expect(m.status(id)[0]).toMatchObject({ state: "merged", mergeVerification: { ok: true } });
        expect(git(repo, "worktree", "list")).not.toContain("verify-");
      });

      it("squash goes through the same gate", async () => {
        const repo = makeRepo();
        addConfig(repo, brokenOnMerge());
        const m = mgr(repo);
        const id = await runJob(m);
        const before = repoState(repo);
        expect(await m.merge(id, "squash")).toMatchObject({ ok: false, reason: "VERIFY_FAILED" });
        expect(repoState(repo)).toEqual(before);

        const repo2 = makeRepo();
        addConfig(repo2, "verify:\n  command: 'test -f out-1.txt'\n");
        const m2 = mgr(repo2);
        const id2 = await runJob(m2);
        const spy = spyVerify(m2);
        expect(await m2.merge(id2, "squash")).toMatchObject({ ok: true, merged: true, verified: true });
        expect(spy).toHaveBeenCalledTimes(1);
        expect(git(repo2, "rev-list", "--parents", "-n1", "HEAD").trim().split(" ")).toHaveLength(2);
      });

      it("preMerge: false falls back to post-merge verification", async () => {
        const repo = makeRepo();
        addConfig(repo, brokenOnMerge("  preMerge: false\n"));
        const m = mgr(repo);
        const id = await runJob(m);
        const spy = spyVerify(m);
        const r = await m.merge(id, "merge");
        expect(r).toMatchObject({ ok: true, merged: true, verified: false });
        expect(spy).toHaveBeenCalledTimes(1);
        expect(m.status(id)[0].state).toBe("merged");
      });

      it("a conflict still reports CONFLICT and nothing is verified", async () => {
        process.env.FAKE_MODE = "conflict";
        const repo = makeRepo();
        addConfig(repo, "verify:\n  command: 'true'\n");
        const m = mgr(repo);
        const a = await runJob(m);
        const b = await runJob(m);
        expect((await m.merge(a, "merge")).ok).toBe(true);
        const spy = spyVerify(m);
        const before = repoState(repo);
        const r = await m.merge(b, "merge");
        expect(r).toMatchObject({ ok: false, reason: "CONFLICT", conflicts: ["shared.txt"] });
        expect(spy).not.toHaveBeenCalled();
        expect(repoState(repo)).toEqual(before);
        expect(m.status(b)[0].state).toBe("done");
      });

      it("without a verify command nothing is verified and merges work as before", async () => {
        const repo = makeRepo();
        const m = mgr(repo);
        const id = await runJob(m);
        const spy = spyVerify(m);
        const r = await m.merge(id, "merge");
        expect(r).toMatchObject({ ok: true, merged: true });
        expect(r).not.toHaveProperty("verified");
        expect(spy).not.toHaveBeenCalled();
      });

      it("a timed out pre-merge verification refuses and removes its worktree", async () => {
        const repo = makeRepo();
        addConfig(repo, "verify:\n  command: 'case \"$(pwd -P)\" in *verify-*) sleep 20;; esac'\n  timeoutMinutes: 0.02\n  cache: false\n");
        const m = mgr(repo);
        const id = await runJob(m);
        const before = head(repo);
        const r = (await m.merge(id, "merge")) as { ok: false; reason: string; verification: { timedOut?: boolean } };
        expect(r).toMatchObject({ ok: false, reason: "VERIFY_FAILED" });
        expect(r.verification.timedOut).toBe(true);
        expect(head(repo)).toBe(before);
        expect(git(repo, "worktree", "list")).not.toContain("verify-");
      });
    });

    it("reverts a merged job's merge commit as a new commit", async () => {
      const repo = makeRepo();
      const m = mgr(repo);
      const id = await runJob(m);
      const mr = (await m.merge(id, "merge")) as { commit: string };
      expect(git(repo, "rev-list", "--parents", "-n1", "HEAD").trim().split(" ")).toHaveLength(3);
      const r = await m.revert(id);
      expect(r).toMatchObject({ ok: true, commit: head(repo) });
      expect(head(repo)).not.toBe(mr.commit);
      expect(git(repo, "rev-parse", "HEAD~1").trim()).toBe(mr.commit);
      expect(existsSync(join(repo, "out-1.txt"))).toBe(false);
      expect(git(repo, "status", "--porcelain", "--", ".", ":(exclude).harness").trim()).toBe("");
      const job = m.status(id)[0];
      expect(job.state).toBe("merged");
      expect(job.revertCommit).toBe(head(repo));
      expect(Date.parse(job.revertedAt!)).toBeGreaterThan(0);
      expect(await m.revert(id)).toMatchObject({ ok: false, reason: "ALREADY_REVERTED" });
    });

    it("reverts a squash merge with a plain revert", async () => {
      const repo = makeRepo();
      const m = mgr(repo);
      const id = await runJob(m);
      await m.merge(id, "squash");
      expect(git(repo, "rev-list", "--parents", "-n1", "HEAD").trim().split(" ")).toHaveLength(2);
      expect(existsSync(join(repo, "out-1.txt"))).toBe(true);
      expect(await m.revert(id)).toMatchObject({ ok: true });
      expect(existsSync(join(repo, "out-1.txt"))).toBe(false);
      expect(m.status(id)[0].revertCommit).toBe(head(repo));
    });

    it("revert refuses with a structured reason when it cannot apply", async () => {
      const repo = makeRepo();
      const m = mgr(repo);
      const id = await runJob(m);
      expect(await m.revert(id)).toMatchObject({ ok: false, reason: "NOT_MERGED" });
      await expect(m.revert("nope")).rejects.toMatchObject({ code: "NO_SUCH_JOB" });

      // Merged without a recorded commit: a no-change job and a job closed because a follow-up carried it.
      const nc = noChangeJob(repo, "20260101-000000-0c0c");
      await m.merge(nc.id, "merge");
      expect(await m.revert(nc.id)).toMatchObject({ ok: false, reason: "NO_MERGE_COMMIT" });
      const second = await runJob(m, "y", `harness/${id}`);
      expect(await m.merge(second, "merge")).toMatchObject({ ok: true, alsoMerged: [id] });
      const closed = await m.revert(id);
      expect(closed).toMatchObject({ ok: false, reason: "NO_MERGE_COMMIT" });
      expect((closed as { hint?: string }).hint).toMatch(/by hand/);

      // Merge commit no longer in HEAD.
      const third = await runJob(m, "z");
      await m.merge(third, "merge");
      git(repo, "reset", "-q", "--hard", "HEAD~1");
      expect(await m.revert(third)).toMatchObject({ ok: false, reason: "NOT_IN_HEAD" });
    });

    it("revert refuses DIRTY and leaves the dirty file alone", async () => {
      const repo = makeRepo();
      const m = mgr(repo);
      const id = await runJob(m);
      await m.merge(id, "merge");
      writeFileSync(join(repo, "shared.txt"), "uncommitted");
      const before = head(repo);
      expect(await m.revert(id)).toMatchObject({ ok: false, reason: "DIRTY", files: ["shared.txt"] });
      expect(head(repo)).toBe(before);
      expect(readFileSync(join(repo, "shared.txt"), "utf8")).toBe("uncommitted");
    });

    it("revert conflict aborts, leaves the tree clean and records nothing", async () => {
      process.env.FAKE_MODE = "conflict";
      const repo = makeRepo();
      const m = mgr(repo);
      const id = await runJob(m);
      await m.merge(id, "merge");
      writeFileSync(join(repo, "shared.txt"), "someone else changed it later\n");
      git(repo, "commit", "-qam", "later change");
      const before = repoState(repo);
      const r = await m.revert(id);
      expect(r).toMatchObject({ ok: false, reason: "CONFLICT", conflicts: ["shared.txt"] });
      expect(repoState(repo)).toEqual(before);
      expect(() => git(repo, "rev-parse", "-q", "--verify", "REVERT_HEAD")).toThrow();
      expect(readFileSync(join(repo, "shared.txt"), "utf8")).toBe("someone else changed it later\n");
      const job = m.status(id)[0];
      expect(job.revertedAt).toBeUndefined();
      expect(job.revertCommit).toBeUndefined();
    });
  });

  describe("queue position and totals", () => {
    it("queuePositions numbers queued jobs in start order", async () => {
      process.env.FAKE_MODE = "sleep";
      const repo = makeRepo(1);
      const m = mgr(repo);
      const a = await m.dispatch({ role: "coder", task: "a" });
      const b = await m.dispatch({ role: "coder", task: "b" });
      const c = await m.dispatch({ role: "coder", task: "c" });
      const pos = m.queuePositions();
      expect(pos.get(a.jobId)).toBeUndefined();
      // Queued jobs start in job-id order, which is random within one second.
      const [first, second] = [b.jobId, c.jobId].sort();
      expect(pos.get(first)).toBe(1);
      expect(pos.get(second)).toBe(2);
    });

    it("dispatch reports queuePosition for a queued job and blockedBy for a blocked one", async () => {
      process.env.FAKE_MODE = "sleep";
      const repo = makeRepo(1);
      const m = mgr(repo);
      const a = await m.dispatch({ role: "coder", task: "a" });
      expect(a.state).toBe("running");
      expect(a).not.toHaveProperty("queuePosition");
      expect(a).not.toHaveProperty("blockedBy");
      const b = await m.dispatch({ role: "coder", task: "b" });
      expect(b).toMatchObject({ state: "queued", queuePosition: 1 });
      expect(b).not.toHaveProperty("blockedBy");
      const c = await m.dispatch({ role: "coder", task: "c" });
      expect(c.queuePosition).toBe(m.queuePositions().get(c.jobId));
      expect([1, 2]).toContain(c.queuePosition);
      const d = await m.dispatch({ role: "coder", task: "d", dependsOn: [a.jobId] });
      expect(d).toMatchObject({ state: "queued", blockedBy: [a.jobId] });
      expect(d).not.toHaveProperty("queuePosition");
    });

    it("jobTotals sums states, tokens and known costs", () => {
      const mk = (state: Job["state"], extra: Partial<Job> = {}) => ({ state, ...extra }) as Job;
      expect(jobTotals([
        mk("done", { tokens: { input: 1, output: 2, cacheRead: 3 }, costUsd: 0.5 }),
        mk("done", { tokens: { input: 10, output: 20, cacheRead: 30 } }),
        mk("running"),
      ])).toEqual({
        byState: { queued: 0, running: 1, done: 2, failed: 0, cancelled: 0, merged: 0 },
        tokens: { input: 11, output: 22, cacheRead: 33 },
        costUsd: 0.5,
      });
      expect(jobTotals([mk("done")])).not.toHaveProperty("costUsd");
    });
  });
});
