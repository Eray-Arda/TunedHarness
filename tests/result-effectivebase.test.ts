import { describe, it, expect, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JobManager, type Job } from "../src/jobs.js";

const dirs: string[] = [];
afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

function makeRepo(): string {
  const d = mkdtempSync(join(tmpdir(), "th-effectivebase-"));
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

function fakeJob(
  r: string,
  id: string,
  opts: { baseRef: string; ownBase?: string; commit?: string },
): { wt: string; branch: string } {
  const branch = `harness/${id}`;
  const wt = join(r, ".harness", "worktrees", id);
  const dir = join(r, ".harness", "jobs", id);
  mkdirSync(dir, { recursive: true });
  mkdirSync(join(r, ".harness", "worktrees"), { recursive: true });
  git(r, "worktree", "add", "-q", "-b", branch, wt, opts.baseRef);
  if (opts.ownBase) writeFileSync(join(wt, "dep.txt"), "dependency work\n");
  if (opts.commit) writeFileSync(join(wt, opts.commit), "own work\n");
  if (opts.ownBase || opts.commit) {
    git(wt, "add", "-A");
    git(wt, "commit", "-q", "-m", "work");
  }
  const job: Job = {
    id, role: "coder", profileName: "go", task: "t",
    baseRef: opts.baseRef, branch, worktree: wt, state: "done",
    createdAt: new Date().toISOString(),
    ...(opts.ownBase ? { ownBase: opts.ownBase } : {}),
  };
  writeFileSync(join(dir, "job.json"), JSON.stringify(job, null, 2) + "\n");
  return { wt, branch };
}

describe("result effectiveBase", () => {
  it("plain job reports the resolved baseRef and uses it in diffCommand", () => {
    const r = makeRepo();
    const base = git(r, "rev-parse", "HEAD").trim();
    const f = fakeJob(r, "plain", { baseRef: base, commit: "own.txt" });
    const m = new JobManager(r);
    const res = m.result("plain");
    expect(res.effectiveBase).toBe(base);
    expect(res.effectiveBase).toBe(res.job.baseRef);
    expect(res.diffCommand).toBe(`git diff ${base}...${f.branch}`);
    expect(res.diffCommand).toContain(res.effectiveBase!);
    expect(m.diff("plain").baseRef).toBe(res.effectiveBase);
  });

  it("dependent job reports ownBase rather than the original dispatch baseRef", () => {
    const r = makeRepo();
    const base = git(r, "rev-parse", "HEAD").trim();
    const branch = "harness/dep";
    const wt = join(r, ".harness", "worktrees", "dep");
    mkdirSync(join(r, ".harness", "worktrees"), { recursive: true });
    mkdirSync(join(r, ".harness", "jobs", "dep"), { recursive: true });
    git(r, "worktree", "add", "-q", "-b", branch, wt, base);
    writeFileSync(join(wt, "dep.txt"), "dependency work\n");
    git(wt, "add", "-A");
    git(wt, "commit", "-q", "-m", "dependency");
    const ownBase = git(wt, "rev-parse", "HEAD").trim();
    writeFileSync(join(wt, "own.txt"), "own work\n");
    git(wt, "add", "-A");
    git(wt, "commit", "-q", "-m", "own");
    const job: Job = {
      id: "dep", role: "coder", profileName: "go", task: "t",
      baseRef: base, ownBase, branch, worktree: wt, state: "done",
      dependsOn: ["upstream"], createdAt: new Date().toISOString(),
    };
    writeFileSync(join(r, ".harness", "jobs", "dep", "job.json"), JSON.stringify(job, null, 2) + "\n");

    const m = new JobManager(r);
    const res = m.result("dep");
    expect(res.effectiveBase).toBe(ownBase);
    expect(res.effectiveBase).not.toBe(base);
    expect(res.effectiveBase).not.toBe(res.job.baseRef);
    expect(res.diffCommand).toBe(`git diff ${ownBase}...${branch}`);
    expect(res.diffCommand).toContain(res.effectiveBase!);
    expect(m.diff("dep").baseRef).toBe(res.effectiveBase);
  });
});
