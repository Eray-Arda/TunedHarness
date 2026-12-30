import { describe, it, expect, afterEach, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const state = vi.hoisted(() => ({ opts: [] as unknown[] }));

vi.mock("../src/verify.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/verify.js")>();
  return {
    ...actual,
    runConfiguredVerification: async (...args: Parameters<typeof actual.runConfiguredVerification>) => {
      state.opts.push(args[3]);
      return {
        result: { ok: true, exitCode: 0, signal: null, timedOut: false, output: "", durationMs: 0 },
        record: { command: "true", ok: true, exitCode: 0 },
      };
    },
  };
});

import { loadConfig } from "../src/config.js";
import { JobManager, type Job } from "../src/jobs.js";

const dirs: string[] = [];

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function makeRepo(): string {
  const d = mkdtempSync(join(tmpdir(), "th-verify-helper-"));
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
  mkdirSync(join(r, ".harness"));
  writeFileSync(
    join(r, ".harness", "config.yaml"),
    `maxParallel: 3
roles:
  coder: { profile: go }
profiles:
  go: { backend: opencode-go, model: m1 }
helper:
  mcpServers:
    demo:
      command: "true"
      env: [DEMO_TEST_ENV]
verify:
  command: "true"
  timeoutMinutes: 1
  preMerge: true
  postMerge: false
  cache: false
`,
  );
  git(r, "add", "-A");
  git(r, "commit", "-q", "-m", "init");
  return r;
}

function doneJobWithCommit(repo: string, id: string): Job {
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
  return job;
}

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("verifyCommit passes the loaded helper config", { timeout: 20_000 }, () => {
  it("passes cfg.helper explicitly to runConfiguredVerification", async () => {
    state.opts.length = 0;
    const repo = makeRepo();
    doneJobWithCommit(repo, "job-verify-helper");
    const m = new JobManager(repo);
    const r = await m.merge("job-verify-helper", "merge");
    expect(r).toMatchObject({ ok: true, merged: true, verified: true });
    expect(state.opts).toHaveLength(1);
    expect(state.opts[0]).toEqual({ helper: loadConfig(repo).helper, beforeSecondRun: expect.any(Function) });
  });
});
