import { describe, it, expect, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JobManager, type Job } from "../src/jobs.js";

const dirs: string[] = [];

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

function makeRepo(): string {
  const d = mkdtempSync(join(tmpdir(), "th-prune-race-"));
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

function writeConfig(r: string, teardown: string): void {
  mkdirSync(join(r, ".harness"), { recursive: true });
  writeFileSync(
    join(r, ".harness", "config.yaml"),
    `maxParallel: 3
roles:
  coder: { profile: go }
profiles:
  go: { backend: opencode-go, model: m1 }
worktree:
  retainDays: 1
  teardown: '${teardown}'
`,
  );
}

function fakeMergedJob(
  r: string,
  id: string,
  endedAt: string,
): { dir: string; wt: string; branch: string } {
  const branch = `harness/${id}`;
  const wt = join(r, ".harness", "worktrees", id);
  const dir = join(r, ".harness", "jobs", id);
  mkdirSync(dir, { recursive: true });
  mkdirSync(join(r, ".harness", "worktrees"), { recursive: true });
  git(r, "worktree", "add", "-q", "-b", branch, wt, "HEAD");
  const job: Job = {
    id, role: "coder", profileName: "go", task: "t", baseRef: "HEAD", branch, worktree: wt, state: "merged",
    createdAt: new Date().toISOString(), endedAt,
  };
  writeFileSync(join(dir, "job.json"), JSON.stringify(job, null, 2) + "\n");
  return { dir, wt, branch };
}

function writeQueuedDependent(r: string, id: string, dependsOn: string[]): void {
  const dir = join(r, ".harness", "jobs", id);
  mkdirSync(dir, { recursive: true });
  const job: Job = {
    id, role: "coder", profileName: "go", task: "t", baseRef: "HEAD",
    branch: `harness/${id}`, worktree: join(r, ".harness", "worktrees", id), state: "queued",
    createdAt: new Date().toISOString(), dependsOn,
  };
  writeFileSync(join(dir, "job.json"), JSON.stringify(job, null, 2) + "\n");
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("retainDays pruning vs a dependent queued during teardown", () => {
  it("keeps an old job when a queued dependent appears while its teardown is running", async () => {
    const r = makeRepo();
    const marker = join(r, ".harness", "teardown-started");
    writeConfig(r, `touch "${marker}" && sleep 1`);
    const old = new Date(Date.now() - 3 * 86400_000).toISOString();
    const f = fakeMergedJob(r, "j-old", old);
    const m = new JobManager(r);
    const pruning = m.pruneStale();
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && !existsSync(marker)) await sleep(20);
    expect(existsSync(marker)).toBe(true);
    // dispatch() does not take the merge lock: a new dependent can show up mid-teardown.
    writeQueuedDependent(r, "j-new", ["j-old"]);
    const summary = await pruning;
    expect(summary.removedJobs).toEqual([]);
    expect(existsSync(f.wt)).toBe(true);
    expect(existsSync(f.dir)).toBe(true);
    expect(git(r, "for-each-ref", "--format=%(refname:short)", "refs/heads/harness/")).toContain("harness/j-old");
  }, 10000);
});
