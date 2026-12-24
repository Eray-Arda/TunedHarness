import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { JobManager, readJob } from "../src/jobs.js";
import { removeTree } from "./remove-tree.js";

const ROOT = resolve(import.meta.dirname, "..");
const RUNNER = join(ROOT, "dist", "runner.js");
const FAKE = join(ROOT, "tests", "fixtures", "fake-claude.mjs");
const TOKEN = "sk-dummy-token-VALUE-12345";

let tmpDirs: string[] = [];
let managers: JobManager[] = [];
const saved: Record<string, string | undefined> = {};
const ENV_KEYS = [
  "FAKE_SIDE_DIR", "FAKE_MODE", "FAKE_SLEEP_SEC", "HARNESS_HOME", "HARNESS_CLAUDE_BIN", "OPENCODE_API_KEY",
];

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

function makeRepo(): string {
  const d = mkdtempSync(join(tmpdir(), "th-readonly-"));
  tmpDirs.push(d);
  const repo = join(d, "repo");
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
    `maxParallel: 3
roles:
  coder: { profile: go }
  reviewer: { profile: go, readOnly: true }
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

function side(job: { id: string }, f: string): string {
  return join(process.env.FAKE_SIDE_DIR!, job.id, f);
}

function jobDir(repo: string, id: string): string {
  return join(repo, ".harness", "jobs", id);
}

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

async function until(cond: () => boolean, ms = 8000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (cond()) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return cond();
}

beforeEach(() => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  const home = mkdtempSync(join(tmpdir(), "th-readonly-home-"));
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
        if (j.pid !== undefined) pids.push(j.pid);
        if (j.helperPid !== undefined) pids.push(j.helperPid);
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

describe("read-only job baseline guards", { timeout: 45_000 }, () => {
  it("fails instead of auto-committing uncommitted leftovers", async () => {
    process.env.FAKE_MODE = "uncommitted";
    const repo = makeRepo();
    const m = mgr(repo);
    const { jobId } = await m.dispatch({ role: "reviewer", task: "review" });
    const job = (await m.wait([jobId], 20)).jobs[0];
    expect(job.state).toBe("failed");
    expect(job.error).toMatch(/read-only helper changed its own branch or worktree/i);
    expect(job.error).toContain("edit.txt");
    expect(existsSync(join(job.worktree, "edit.txt"))).toBe(true);
    expect(git(job.worktree, "status", "--porcelain")).toContain("edit.txt");
    expect(git(job.worktree, "log", "-1", "--format=%s").trim()).toBe("init");
  });

  it("fails when the helper commits its own HEAD change", async () => {
    process.env.FAKE_MODE = "ok";
    const repo = makeRepo();
    const m = mgr(repo);
    const { jobId } = await m.dispatch({ role: "reviewer", task: "review" });
    const job = (await m.wait([jobId], 20)).jobs[0];
    expect(job.state).toBe("failed");
    expect(job.error).toMatch(/read-only helper changed its own branch or worktree/i);
    expect(job.error).toMatch(/HEAD moved/i);
    expect(git(job.worktree, "log", "-1", "--format=%s").trim()).toMatch(/fake work/);
  });

  it("does not auto-commit leftovers after a timeout", async () => {
    process.env.FAKE_MODE = "sleep-dirty";
    const repo = makeRepo();
    const cfg = join(repo, ".harness", "config.yaml");
    writeFileSync(cfg, readFileSync(cfg, "utf8") + "helper:\n  timeoutMinutes: 0.02\n");
    const m = mgr(repo);
    const { jobId } = await m.dispatch({ role: "reviewer", task: "review" });
    const job = (await m.wait([jobId], 20)).jobs[0];
    expect(job.state).toBe("failed");
    expect(job.error).toContain("helper timed out after 0.02 minutes");
    expect(existsSync(join(job.worktree, "partial-timeout.txt"))).toBe(true);
    expect(git(job.worktree, "status", "--porcelain")).toContain("partial-timeout.txt");
    expect(git(job.worktree, "log", "-1", "--format=%s").trim()).toBe("init");
  });

  it("followUp of a cancelled read-only job does not auto-commit leftovers", async () => {
    process.env.FAKE_MODE = "sleep-dirty";
    const repo = makeRepo();
    const m = mgr(repo);
    const { jobId } = await m.dispatch({ role: "reviewer", task: "review" });
    const job = m.status(jobId)[0];
    expect(await until(() => existsSync(side(job, "helper.pid")))).toBe(true);
    const helperPid = Number(readFileSync(side(job, "helper.pid"), "utf8"));
    const dir = jobDir(repo, jobId);
    expect(await until(() => {
      try {
        const j = readJob(dir);
        return j.helperPid === helperPid && j.sessionId !== undefined
          && existsSync(join(j.worktree, "partial-timeout.txt"));
      } catch { return false; }
    })).toBe(true);
    m.cancel(jobId);
    expect(await until(() => !alive(job.pid!) && !alive(helperPid), 5000)).toBe(true);
    expect(git(job.worktree, "log", "-1", "--format=%s").trim()).toBe("init");
    await expect(m.followUp(jobId, "try again")).rejects.toMatchObject({ code: "WORKTREE_DIRTY" });
    expect(git(job.worktree, "status", "--porcelain")).toContain("partial-timeout.txt");
    expect(git(job.worktree, "log", "-1", "--format=%s").trim()).toBe("init");
  });

  it("fails a read-only job when its own worktree branch drifts", async () => {
    process.env.FAKE_MODE = "detach";
    const repo = makeRepo();
    const m = mgr(repo);
    const { jobId } = await m.dispatch({ role: "reviewer", task: "review" });
    const job = (await m.wait([jobId], 20)).jobs[0];
    expect(job.state).toBe("failed");
    expect(job.error).toMatch(/read-only helper changed its own branch or worktree/i);
    expect(git(job.worktree, "rev-parse", "--abbrev-ref", "HEAD").trim()).toBe("HEAD");
  });

  it("merge rejects unexpected own changes on a read-only branch", async () => {
    process.env.FAKE_MODE = "noop";
    const repo = makeRepo();
    const m = mgr(repo);
    const { jobId } = await m.dispatch({ role: "reviewer", task: "review" });
    const job = (await m.wait([jobId], 20)).jobs[0];
    expect(job.state).toBe("done");
    // Simulate an own commit appearing after the runner's success checks.
    writeFileSync(join(job.worktree, "late.txt"), "late\n");
    git(job.worktree, "add", "late.txt");
    git(job.worktree, "commit", "-q", "-m", "unexpected read-only commit");
    const headBefore = git(repo, "rev-parse", "HEAD").trim();
    const r = await m.merge(jobId, "merge");
    expect(r).toMatchObject({ ok: false, reason: "UNEXPECTED_CHANGES", files: ["late.txt"] });
    expect(git(repo, "rev-parse", "HEAD").trim()).toBe(headBefore);
    expect(existsSync(job.worktree)).toBe(true);
    expect(readJob(jobDir(repo, jobId)).state).toBe("done");
    expect(await m.merge(jobId, "merge", { dryRun: true }))
      .toMatchObject({ ok: false, reason: "UNEXPECTED_CHANGES" });
  });

  it("merge safely rejects a read-only job whose branch is missing", async () => {
    process.env.FAKE_MODE = "noop";
    const repo = makeRepo();
    const m = mgr(repo);
    const { jobId } = await m.dispatch({ role: "reviewer", task: "review" });
    const job = (await m.wait([jobId], 20)).jobs[0];
    expect(job.state).toBe("done");
    git(job.worktree, "checkout", "--detach", "-q");
    git(repo, "branch", "-D", `harness/${jobId}`);
    const r = await m.merge(jobId, "merge");
    expect(r).toMatchObject({ ok: false, reason: "UNEXPECTED_CHANGES" });
    expect((r as { hint?: string }).hint).toMatch(/branch is missing/i);
    expect(m.status(jobId)[0].state).toBe("done");
  });

  it("allows a read-only dependent with only inherited commits, measured from ownBase", async () => {
    process.env.FAKE_MODE = "ok";
    const repo = makeRepo();
    const m = mgr(repo);
    const a = (await m.dispatch({ role: "coder", task: "a" })).jobId;
    await m.wait([a], 20);
    process.env.FAKE_MODE = "noop";
    const b = (await m.dispatch({ role: "reviewer", task: "review", dependsOn: [a] })).jobId;
    const jb = (await m.wait([b], 25)).jobs[0];
    expect(jb.state).toBe("done");
    expect(jb.ownBase).toBe(git(repo, "rev-parse", `harness/${a}`).trim());
    expect(m.result(b).commits).toEqual([]);
    expect(m.result(b).inheritedCommits).toHaveLength(1);
    expect(await m.merge(b, "merge")).toMatchObject({ ok: true, alsoMerged: [a] });
    expect(existsSync(join(repo, "out-1.txt"))).toBe(true);
  });

  it("rejects a read-only dependent's own commit relative to ownBase, not its inherited commits", async () => {
    process.env.FAKE_MODE = "ok";
    const repo = makeRepo();
    const m = mgr(repo);
    const a = (await m.dispatch({ role: "coder", task: "a" })).jobId;
    await m.wait([a], 20);
    process.env.FAKE_MODE = "noop";
    const b = (await m.dispatch({ role: "reviewer", task: "review", dependsOn: [a] })).jobId;
    const jb = (await m.wait([b], 25)).jobs[0];
    expect(jb.state).toBe("done");
    expect(jb.ownBase).toBe(git(repo, "rev-parse", `harness/${a}`).trim());
    expect(m.result(b).commits).toEqual([]);
    expect(m.result(b).inheritedCommits).toHaveLength(1);
    // Simulate an own commit appearing after the runner's success checks.
    writeFileSync(join(jb.worktree, "out-2.txt"), "late\n");
    git(jb.worktree, "add", "out-2.txt");
    git(jb.worktree, "commit", "-q", "-m", "unexpected dependent commit");
    const res = m.result(b);
    expect(res.commits).toHaveLength(1);
    expect(res.commits[0]).toContain("unexpected dependent commit");
    expect(res.inheritedCommits).toHaveLength(1);
    const r = await m.merge(b, "merge");
    expect(r).toMatchObject({ ok: false, reason: "UNEXPECTED_CHANGES", files: ["out-2.txt"] });
    expect(existsSync(join(repo, "out-2.txt"))).toBe(false);
  });

  it("ignores configured linked paths when checking read-only leftovers on resume", async () => {
    process.env.FAKE_MODE = "noop";
    const repo = makeRepo();
    const cfg = join(repo, ".harness", "config.yaml");
    writeFileSync(cfg, readFileSync(cfg, "utf8") + "worktree:\n  link: [linked-dir]\n");
    const id = "20260101-000000-11aa";
    const branch = `harness/${id}`;
    const worktree = join(repo, ".harness", "worktrees", id);
    mkdirSync(join(repo, ".harness", "worktrees"), { recursive: true });
    git(repo, "worktree", "add", "-q", "-b", branch, worktree, "HEAD");
    mkdirSync(join(worktree, "linked-dir"), { recursive: true });
    writeFileSync(join(worktree, "linked-dir", "cache.txt"), "linked\n");
    const dir = jobDir(repo, id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "job.json"), JSON.stringify({
      id, role: "reviewer", profileName: "go", task: "review", baseRef: git(repo, "rev-parse", "HEAD").trim(),
      branch, worktree, state: "queued", runCount: 2, followUp: true,
      sessionId: "fake-session-resume", createdAt: new Date().toISOString(),
    }, null, 2) + "\n");
    const m = mgr(repo);
    m.tick();
    const job = (await m.wait([id], 20)).jobs[0];
    expect(job.state).toBe("done");
    expect(existsSync(join(worktree, "linked-dir", "cache.txt"))).toBe(true);
  });
});
