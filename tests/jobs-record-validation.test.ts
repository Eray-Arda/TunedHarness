import { describe, it, expect, afterEach } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { JobManager, type Job } from "../src/jobs.js";
import { removeTree } from "./remove-tree.js";

const ROOT = resolve(import.meta.dirname, "..");
const RUNNER = join(ROOT, "dist", "runner.js");
const dirs: string[] = [];

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function makeRepo(): string {
  const d = mkdtempSync(join(tmpdir(), "th-record-validation-"));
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
  git(r, "add", "-A");
  git(r, "commit", "-q", "-m", "init");
  return r;
}

function writeRecord(repo: string, dirName: string, job: Partial<Job>): string {
  const dir = join(repo, ".harness", "jobs", dirName);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "job.json"), JSON.stringify(job, null, 2) + "\n");
  return dir;
}

function ownedJob(repo: string, id: string, state: Job["state"]): Job {
  return {
    id, role: "coder", profileName: "go", task: "t", baseRef: "HEAD",
    branch: `harness/${id}`, worktree: join(repo, ".harness", "worktrees", id),
    state, createdAt: new Date().toISOString(),
  };
}

function doneJobWithCommit(repo: string, id: string): { job: Job; wt: string; branch: string } {
  const branch = `harness/${id}`;
  const wt = join(repo, ".harness", "worktrees", id);
  mkdirSync(join(repo, ".harness", "worktrees"), { recursive: true });
  git(repo, "worktree", "add", "-q", "-b", branch, wt, "HEAD");
  writeFileSync(join(wt, `${id}.txt`), "work\n");
  git(wt, "add", "-A");
  git(wt, "commit", "-q", "-m", `work ${id}`);
  const job: Job = { ...ownedJob(repo, id, "done"), worktree: wt, branch };
  writeRecord(repo, id, job);
  return { job, wt, branch };
}

afterEach(() => {
  while (dirs.length) removeTree(dirs.pop()!);
});

describe("tampered job records", () => {
  it("listAll/status ignore records whose directory or ownership does not match", () => {
    const repo = makeRepo();
    // self-consistent record stored under another id's directory
    writeRecord(repo, "alias", ownedJob(repo, "victim", "queued"));
    // record whose branch/worktree point outside this job
    const bad = ownedJob(repo, "bad", "running");
    writeRecord(repo, "bad", { ...bad, branch: "main", worktree: repo, pid: process.pid });
    const m = new JobManager(repo);

    expect(m.status()).toEqual([]);
    expect(m.listJobs()).toEqual([]);
    expect(m.queuePositions().size).toBe(0);
    expect(() => m.status("alias")).toThrowError(expect.objectContaining({ code: "BAD_JOB" }));
    expect(() => m.status("bad")).toThrow(/invalid job record/i);
    expect(() => m.result("alias")).toThrow(/invalid job record/i);
    expect(() => m.result("bad")).toThrow(/invalid job record/i);

    m.tick();
    m.tickIfFree();
    expect(JSON.parse(readFileSync(join(repo, ".harness", "jobs", "alias", "job.json"), "utf8")).state).toBe("queued");
    expect(JSON.parse(readFileSync(join(repo, ".harness", "jobs", "bad", "job.json"), "utf8")).state).toBe("running");
    expect(existsSync(join(repo, ".harness", "worktrees"))).toBe(false);
  });

  it("closeContained during merge ignores tampered done records", async () => {
    const repo = makeRepo();
    const good = doneJobWithCommit(repo, "good");
    // A tampered done record pointing at the main branch and repo root must never be "contained".
    const evil: Job = {
      ...ownedJob(repo, "evil", "done"),
      branch: "main",
      worktree: repo,
    };
    const evilDir = writeRecord(repo, "evil", evil);
    const m = new JobManager(repo);

    const r = await m.merge("good", "merge");
    expect(r).toMatchObject({ ok: true, merged: true });
    expect(existsSync(join(repo, ".git"))).toBe(true);
    expect(existsSync(join(repo, "a.txt"))).toBe(true);
    expect(existsSync(good.wt)).toBe(false);
    expect(existsSync(evilDir)).toBe(true);
    expect(JSON.parse(readFileSync(join(evilDir, "job.json"), "utf8")).state).toBe("done");
  });

  it("runner refuses to operate on a tampered job record or directory", () => {
    const repo = makeRepo();
    const badDir = writeRecord(repo, "bad-run", {
      ...ownedJob(repo, "bad-run", "running"),
      branch: "main",
      worktree: repo,
    });
    const mismatchDir = writeRecord(repo, "alias-run", ownedJob(repo, "other-run", "running"));

    for (const dir of [badDir, mismatchDir]) {
      const r = spawnSync(process.execPath, [RUNNER, dir], {
        cwd: repo, encoding: "utf8", timeout: 10_000,
        env: { ...process.env, OPENCODE_API_KEY: "sk-dummy" },
      });
      expect(r.status).not.toBe(0);
      expect(existsSync(join(dir, "stream.jsonl"))).toBe(false);
      const job = JSON.parse(readFileSync(join(dir, "job.json"), "utf8"));
      expect(job.state).toBe("running");
      expect(job.exitCode).toBeUndefined();
    }
  });
});
