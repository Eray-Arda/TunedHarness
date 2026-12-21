import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import {
  existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanCmd, logsCmd } from "../src/cli.js";
import { JobManager, type Job } from "../src/jobs.js";

const ENV_KEYS = ["HARNESS_HOME", "OPENCODE_API_KEY", "HARNESS_CLAUDE_BIN"];
const saved: Record<string, string | undefined> = {};
const dirs: string[] = [];

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function makeRepo(): string {
  const d = mkdtempSync(join(tmpdir(), "th-clean-deps-"));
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

function writeConfigTeardown(repo: string, marker: string): void {
  mkdirSync(join(repo, ".harness"), { recursive: true });
  writeFileSync(
    join(repo, ".harness", "config.yaml"),
    `maxParallel: 3
roles:
  coder: { profile: go }
profiles:
  go: { backend: opencode-go, model: m1 }
worktree:
  teardown: 'touch "${marker}" && sleep 1'
`,
  );
}

function fakeJob(
  r: string,
  id: string,
  state: Job["state"],
  opts: {
    dependsOn?: string[]; dependsOnMode?: "done" | "merged";
    create?: "worktree" | "branch" | "none";
  } = {},
): { dir: string; wt: string; branch: string; job: Job } {
  const branch = `harness/${id}`;
  const wt = join(r, ".harness", "worktrees", id);
  const dir = join(r, ".harness", "jobs", id);
  mkdirSync(dir, { recursive: true });
  const create = opts.create ?? "worktree";
  if (create === "worktree") {
    mkdirSync(join(r, ".harness", "worktrees"), { recursive: true });
    git(r, "worktree", "add", "-q", "-b", branch, wt, "HEAD");
  } else if (create === "branch") {
    git(r, "branch", branch);
  }
  const job: Job = {
    id, role: "coder", profileName: "go", task: "t", baseRef: "HEAD", branch, worktree: wt, state,
    createdAt: new Date().toISOString(),
    ...(opts.dependsOn ? { dependsOn: opts.dependsOn } : {}),
    ...(opts.dependsOnMode ? { dependsOnMode: opts.dependsOnMode } : {}),
  };
  writeFileSync(join(dir, "job.json"), JSON.stringify(job, null, 2) + "\n");
  return { dir, wt, branch, job };
}

function branchExists(r: string, branch: string): boolean {
  try {
    git(r, "show-ref", "--verify", "--quiet", `refs/heads/${branch}`);
    return true;
  } catch {
    return false;
  }
}

beforeEach(() => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  const home = mkdtempSync(join(tmpdir(), "th-clean-deps-home-"));
  dirs.push(home);
  process.env.HARNESS_HOME = home;
  process.env.OPENCODE_API_KEY = "sk-dummy-token-VALUE-12345";
  delete process.env.HARNESS_CLAUDE_BIN;
});

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

describe("cleanCmd protects dependencies of queued/running jobs", { timeout: 20_000 }, () => {
  it("keeps dependencies referenced in done, merged and running modes; removes unreferenced jobs", async () => {
    const repo = makeRepo();
    const byQueued = fakeJob(repo, "dep-queued", "merged");
    const byRunning = fakeJob(repo, "dep-running", "merged");
    const byMergedMode = fakeJob(repo, "dep-merged-mode", "merged");
    const doneDep = fakeJob(repo, "dep-done", "done");
    const freeMerged = fakeJob(repo, "free-merged", "merged");
    const freeDone = fakeJob(repo, "free-done", "done");
    fakeJob(repo, "wait-queued", "queued", { dependsOn: [byQueued.job.id], create: "none" });
    fakeJob(repo, "wait-running", "running", { dependsOn: [byRunning.job.id], create: "none" });
    fakeJob(repo, "wait-merged", "queued", {
      dependsOn: [byMergedMode.job.id], dependsOnMode: "merged", create: "none",
    });
    fakeJob(repo, "wait-done", "queued", { dependsOn: [doneDep.job.id], create: "none" });
    const lines: string[] = [];

    await cleanCmd(repo, { done: false }, (s) => lines.push(s));
    const text = lines.join("\n");
    for (const kept of [byQueued, byRunning, byMergedMode, doneDep]) {
      expect(existsSync(kept.dir), kept.job.id).toBe(true);
      expect(existsSync(kept.wt), kept.job.id).toBe(true);
      expect(branchExists(repo, kept.branch), kept.job.id).toBe(true);
      expect(text).toMatch(new RegExp(`Kept ${kept.job.id}\\b`));
    }
    expect(text).toMatch(/referenced/i);
    for (const removed of [freeMerged, freeDone]) {
      expect(existsSync(removed.dir), removed.job.id).toBe(false);
      expect(existsSync(removed.wt), removed.job.id).toBe(false);
      expect(branchExists(repo, removed.branch), removed.job.id).toBe(false);
      expect(text).toContain(`Removed ${removed.job.id}`);
    }
  });

  it("rechecks protections after teardown, catching a dependent dispatched concurrently", async () => {
    const repo = makeRepo();
    const marker = join(repo, ".harness", "teardown-started");
    writeConfigTeardown(repo, marker);
    const old = fakeJob(repo, "old-done", "done");
    const lines: string[] = [];
    const cleaning = cleanCmd(repo, { done: false }, (s) => lines.push(s));
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && !existsSync(marker)) await sleep(20);
    expect(existsSync(marker)).toBe(true);

    const m = new JobManager(repo);
    const dispatched = await m.dispatch({
      role: "coder", task: "depends on old", dependsOn: [old.job.id], dependsOnMode: "merged",
    });
    expect(dispatched.state).toBe("queued");
    expect(dispatched.blockedBy).toEqual([old.job.id]);

    await cleaning;
    expect(existsSync(old.dir)).toBe(true);
    expect(existsSync(old.wt)).toBe(true);
    expect(branchExists(repo, old.branch)).toBe(true);
    expect(lines.join("\n")).toMatch(/Kept old-done\b.*referenced/i);
    expect(lines.join("\n")).not.toContain("Removed old-done");
  });

  it("rejects a directory/id mismatch without deleting the record's claimed worktree or branch", async () => {
    const repo = makeRepo();
    const victimBranch = "harness/victim";
    const victimWt = join(repo, ".harness", "worktrees", "victim");
    mkdirSync(join(repo, ".harness", "worktrees"), { recursive: true });
    git(repo, "worktree", "add", "-q", "-b", victimBranch, victimWt, "HEAD");
    const evilDir = join(repo, ".harness", "jobs", "evil");
    mkdirSync(evilDir, { recursive: true });
    const claimed: Job = {
      id: "victim", role: "coder", profileName: "go", task: "t", baseRef: "HEAD",
      branch: victimBranch, worktree: victimWt, state: "merged", createdAt: new Date().toISOString(),
    };
    writeFileSync(join(evilDir, "job.json"), JSON.stringify(claimed, null, 2) + "\n");
    const lines: string[] = [];

    await cleanCmd(repo, { done: true }, (s) => lines.push(s));
    expect(lines.join("\n")).toMatch(/Kept evil\b.*invalid job record/i);
    expect(existsSync(evilDir)).toBe(true);
    expect(existsSync(victimWt)).toBe(true);
    expect(branchExists(repo, victimBranch)).toBe(true);
    await expect(logsCmd(repo, "evil", () => {})).rejects.toThrow(/invalid job record/i);
  });
});
