import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import {
  mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HarnessConfig } from "../src/config.js";
import { runConfiguredVerification, runVerification } from "../src/verify.js";
import { verifyCacheDir } from "../src/verify-cache.js";

let dirs: string[] = [];
let savedHome: string | undefined;

beforeEach(() => {
  dirs = [];
  savedHome = process.env.HARNESS_HOME;
  const home = mkdtempSync(join(tmpdir(), "th-verify-cache-cosmetics-home-"));
  dirs.push(home);
  process.env.HARNESS_HOME = home;
});

afterEach(() => {
  if (savedHome === undefined) delete process.env.HARNESS_HOME;
  else process.env.HARNESS_HOME = savedHome;
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

function makeRepo(): string {
  const parent = mkdtempSync(join(tmpdir(), "th-verify-cache-cosmetics-repo-"));
  dirs.push(parent);
  const repo = join(parent, "repo");
  mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.name", "T");
  git(repo, "config", "user.email", "t@example.com");
  git(repo, "config", "commit.gpgsign", "false");
  writeFileSync(join(repo, "app.txt"), "v1\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "init");
  return repo;
}

function addWorktree(repo: string, branch: string): string {
  const parent = mkdtempSync(join(tmpdir(), "th-verify-cache-cosmetics-wt-"));
  dirs.push(parent);
  const wt = join(parent, "worktree");
  git(repo, "worktree", "add", "-q", "-b", branch, wt);
  return wt;
}

function verifyCfg(command: string): NonNullable<HarnessConfig["verify"]> {
  return { command, timeoutMinutes: 10, preMerge: true, postMerge: true, cache: true };
}

function cacheFiles(repo: string): string[] {
  return readdirSync(verifyCacheDir(repo)).filter((f) => f.endsWith(".json")).map((f) => join(verifyCacheDir(repo), f));
}

describe("verify cache cosmetics", () => {
  it("replays lookup duration and rewrites the original worktree path in outputTail", async () => {
    const repo = makeRepo();
    const wt = addWorktree(repo, "other");
    const command = "echo verify";
    const originalPath = realpathSync(repo);
    const currentPath = realpathSync(wt);

    const first = await runConfiguredVerification(verifyCfg(command), {}, repo, {
      run: async (input) => ({
        ok: true,
        exitCode: 0,
        signal: null,
        timedOut: false,
        output: `RUN v5.1.2 ${realpathSync(input.cwd)}\nsecond line in ${realpathSync(input.cwd)}`,
        durationMs: 4321,
      }),
    });
    expect(first.record.cached).toBeUndefined();
    expect(first.record.durationMs).toBe(4321);
    expect(first.record.originalWorktreePath).toBe(originalPath);

    const stored = JSON.parse(readFileSync(cacheFiles(repo)[0], "utf8"));
    expect(stored.originalWorktreePath).toBe(originalPath);
    expect(stored.durationMs).toBe(4321);

    let runnerCalls = 0;
    const failingRunner: typeof runVerification = async () => {
      runnerCalls++;
      throw new Error("cache hit must not run the command");
    };
    const second = await runConfiguredVerification(verifyCfg(command), {}, wt, { run: failingRunner });
    expect(runnerCalls).toBe(0);
    expect(second.record.cached).toBe(true);
    expect(second.result.ok).toBe(true);
    expect(second.record.originalDurationMs).toBe(4321);
    expect(second.result.originalDurationMs).toBe(4321);
    expect(second.record.durationMs).toBeGreaterThanOrEqual(0);
    expect(second.record.durationMs).toBeLessThan(4321);
    expect(second.result.durationMs).toBe(second.record.durationMs);

    const expectedOutput = `RUN v5.1.2 ${currentPath}\nsecond line in ${currentPath}`;
    expect(second.record.outputTail).toBe(expectedOutput);
    expect(second.result.output).toBe(expectedOutput);
    expect(second.record.outputTail).not.toContain(originalPath);
    expect(second.record.cached).toBe(true);
  });

  it("reads old cache entries without originalWorktreePath and leaves outputTail unchanged", async () => {
    const repo = makeRepo();
    const command = "echo verify";
    const originalPath = realpathSync(repo);

    await runConfiguredVerification(verifyCfg(command), {}, repo, {
      run: async (input) => ({
        ok: true,
        exitCode: 0,
        signal: null,
        timedOut: false,
        output: `RUN v5.1.2 ${realpathSync(input.cwd)}`,
        durationMs: 987,
      }),
    });

    // Simulate an entry written by the previous version.
    const file = cacheFiles(repo)[0];
    const entry = JSON.parse(readFileSync(file, "utf8"));
    delete entry.originalWorktreePath;
    writeFileSync(file, JSON.stringify(entry));

    const hit = await runConfiguredVerification(verifyCfg(command), {}, repo, {
      run: async () => { throw new Error("cache hit must not run the command"); },
    });
    expect(hit.record.cached).toBe(true);
    expect(hit.record.originalDurationMs).toBe(987);
    expect(hit.result.originalDurationMs).toBe(987);
    expect(hit.record.durationMs).toBeGreaterThanOrEqual(0);
    expect(hit.result.durationMs).toBe(hit.record.durationMs);
    expect(hit.record.outputTail).toBe(`RUN v5.1.2 ${originalPath}`);
    expect(hit.result.output).toBe(`RUN v5.1.2 ${originalPath}`);
  });

  it("also updates result durationMs and keeps cached true on a same-worktree hit", async () => {
    const repo = makeRepo();
    const command = "echo verify";
    const path = realpathSync(repo);

    await runConfiguredVerification(verifyCfg(command), {}, repo, {
      run: async (input) => ({
        ok: true,
        exitCode: 0,
        signal: null,
        timedOut: false,
        output: `DONE ${realpathSync(input.cwd)}`,
        durationMs: 2500,
      }),
    });
    const hit = await runConfiguredVerification(verifyCfg(command), {}, repo, {
      run: async () => { throw new Error("cache hit must not run the command"); },
    });
    expect(hit.record.cached).toBe(true);
    expect(hit.record.originalDurationMs).toBe(2500);
    expect(hit.record.outputTail).toBe(`DONE ${path}`);
    expect(hit.result.output).toBe(`DONE ${path}`);
    expect(hit.result.durationMs).toBe(hit.record.durationMs);
    expect(hit.result.durationMs).toBeLessThan(2500);
  });
});
