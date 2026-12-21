import { describe, it, expect, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JobManager, type Job } from "../src/jobs.js";

const dirs: string[] = [];

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function makeRepo(): string {
  const d = mkdtempSync(join(tmpdir(), "th-merge-config-"));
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

function doneJobWithCommit(repo: string, id: string): { job: Job; wt: string; branch: string; base: string } {
  const base = git(repo, "rev-parse", "HEAD").trim();
  const branch = `harness/${id}`;
  const wt = join(repo, ".harness", "worktrees", id);
  mkdirSync(join(repo, ".harness", "worktrees"), { recursive: true });
  git(repo, "worktree", "add", "-q", "-b", branch, wt, "HEAD");
  writeFileSync(join(wt, `${id}.txt`), "work\n");
  git(wt, "add", "-A");
  git(wt, "commit", "-q", "-m", `work ${id}`);
  const now = new Date().toISOString();
  const job: Job = {
    id, role: "coder", profileName: "go", task: "t", baseRef: base,
    branch, worktree: wt, state: "done", createdAt: now, startedAt: now, endedAt: now,
  };
  const dir = join(repo, ".harness", "jobs", id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "job.json"), JSON.stringify(job, null, 2) + "\n");
  return { job, wt, branch, base };
}

function repoWorktreeClean(repo: string): boolean {
  return git(repo, "status", "--porcelain", "--", ".", ":(exclude).harness").trim() === "";
}

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("merge fails closed when the config is unusable", { timeout: 20_000 }, () => {
  it("refuses a real merge when config is invalid or missing, changing nothing", async () => {
    for (const broken of ["invalid", "missing"] as const) {
      const repo = makeRepo();
      const f = doneJobWithCommit(repo, "job-merge");
      const headBefore = git(repo, "rev-parse", "HEAD").trim();
      if (broken === "invalid") {
        writeFileSync(join(repo, ".harness", "config.yaml"), "roles: [not valid");
      } else {
        rmSync(join(repo, ".harness", "config.yaml"));
      }
      const m = new JobManager(repo);
      await expect(m.merge("job-merge", "merge")).rejects.toMatchObject({
        code: broken === "invalid" ? "BAD_CONFIG" : "NO_CONFIG",
      });
      expect(git(repo, "rev-parse", "HEAD").trim()).toBe(headBefore);
      expect(repoWorktreeClean(repo)).toBe(true);
      expect(existsSync(join(repo, "job-merge.txt"))).toBe(false);
      expect(existsSync(f.wt)).toBe(true);
      expect(git(repo, "branch", "--list", f.branch)).toContain(f.branch);
      expect(m.status("job-merge")[0].state).toBe("done");
      expect(m.status("job-merge")[0].mergeCommit).toBeUndefined();

      // Squash goes through the same fail-closed gate.
      await expect(m.merge("job-merge", "squash")).rejects.toMatchObject({
        code: broken === "invalid" ? "BAD_CONFIG" : "NO_CONFIG",
      });
      expect(git(repo, "rev-parse", "HEAD").trim()).toBe(headBefore);
      expect(existsSync(f.wt)).toBe(true);
    }
  });

  it("fails a verified dry-run closed but keeps ordinary dry-runs working", async () => {
    const repo = makeRepo();
    const f = doneJobWithCommit(repo, "job-dry");
    const headBefore = git(repo, "rev-parse", "HEAD").trim();
    writeFileSync(join(repo, ".harness", "config.yaml"), "roles: [not valid");
    const m = new JobManager(repo);

    await expect(m.merge("job-dry", "merge", { dryRun: true, verify: true }))
      .rejects.toMatchObject({ code: "BAD_CONFIG" });
    expect(git(repo, "rev-parse", "HEAD").trim()).toBe(headBefore);
    expect(existsSync(f.wt)).toBe(true);
    expect(m.status("job-dry")[0].state).toBe("done");
    expect(existsSync(join(repo, ".harness", "worktrees", "verify-job-dry"))).toBe(false);

    // A plain dry-run does not need the config and still changes nothing.
    expect(await m.merge("job-dry", "merge", { dryRun: true }))
      .toEqual({ ok: true, dryRun: true, merged: false, clean: true, conflicts: [] });
    expect(git(repo, "rev-parse", "HEAD").trim()).toBe(headBefore);
    expect(repoWorktreeClean(repo)).toBe(true);
    expect(existsSync(f.wt)).toBe(true);
    expect(readFileSync(join(f.wt, "job-dry.txt"), "utf8")).toBe("work\n");
  });
});
