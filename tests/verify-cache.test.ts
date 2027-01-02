import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, type HarnessConfig } from "../src/config.js";
import { DEFAULT_CONFIG_YAML } from "./fixtures/default-config.js";
import { HarnessError } from "../src/errors.js";
import { runConfiguredVerification, runVerification } from "../src/verify.js";
import { MAX_VERIFY_CACHE_ENTRIES, verifyCacheDir, writeVerifyCache, type VerifyCacheContext } from "../src/verify-cache.js";

let dirs: string[] = [];
let savedHome: string | undefined;

beforeEach(() => {
  dirs = [];
  savedHome = process.env.HARNESS_HOME;
  const home = mkdtempSync(join(tmpdir(), "th-verify-cache-home-"));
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
  const parent = mkdtempSync(join(tmpdir(), "th-verify-cache-repo-"));
  dirs.push(parent);
  const repo = join(parent, "repo");
  mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.name", "T");
  git(repo, "config", "user.email", "t@example.com");
  git(repo, "config", "commit.gpgsign", "false");
  writeFileSync(join(repo, ".gitignore"), "counter.log\n");
  writeFileSync(join(repo, "app.txt"), "v1\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "init");
  return repo;
}

function verifyCfg(
  command: string,
  extra: Partial<NonNullable<HarnessConfig["verify"]>> = {},
): NonNullable<HarnessConfig["verify"]> {
  return { command, timeoutMinutes: 10, preMerge: true, postMerge: true, cache: true, ...extra };
}

function runCount(repo: string): number {
  const file = join(repo, "counter.log");
  if (!existsSync(file)) return 0;
  return readFileSync(file, "utf8").split("\n").filter(Boolean).length;
}

/** Host-side stand-in for the sandboxed runner so these tests work without nested sandbox-exec/bwrap. */
const hostRun: typeof runVerification = async (input) => {
  const started = Date.now();
  const r = spawnSync("sh", ["-c", input.command], {
    cwd: input.cwd,
    env: input.env,
    encoding: "utf8",
    timeout: input.timeoutMs,
  });
  const timedOut = Boolean(r.error && (r.error as NodeJS.ErrnoException).code === "ETIMEDOUT");
  return {
    ok: !r.error && r.status === 0 && !timedOut,
    exitCode: r.status,
    signal: r.signal,
    timedOut,
    output: `${r.stdout ?? ""}${r.stderr ?? ""}`.trim(),
    durationMs: Date.now() - started,
  };
};

describe("verify cache", () => {
  it("caches a passing result and does not re-run the command for the same tree", async () => {
    const repo = makeRepo();
    const command = "echo run >> counter.log";

    const first = await runConfiguredVerification(verifyCfg(command), {}, repo, { run: hostRun });
    expect(first.record).toMatchObject({ command, ok: true, exitCode: 0 });
    expect(first.record.cached).toBeUndefined();
    expect(runCount(repo)).toBe(1);

    // counter.log is gitignored, so the worktree still counts as clean and hits the cache.
    const second = await runConfiguredVerification(verifyCfg(command), {}, repo, { run: hostRun });
    expect(second.record).toMatchObject({ command, ok: true, exitCode: 0, cached: true });
    expect(second.result).toMatchObject({ ok: true, exitCode: 0, timedOut: false });
    expect(second.result.durationMs).toBeGreaterThanOrEqual(0);
    expect(second.result.output).toBe("");
    expect(runCount(repo)).toBe(1);

    const cacheDir = verifyCacheDir(repo);
    expect(cacheDir.startsWith(process.env.HARNESS_HOME!)).toBe(true);
    expect(existsSync(cacheDir)).toBe(true);
    expect(git(repo, "status", "--porcelain").trim()).toBe("");
  });

  it("does not cache a failing result and re-runs", async () => {
    const repo = makeRepo();
    const command = "echo run >> counter.log; exit 3";

    const first = await runConfiguredVerification(verifyCfg(command), {}, repo, { run: hostRun });
    expect(first.record).toMatchObject({ command, ok: false, exitCode: 3 });
    expect(first.record.cached).toBeUndefined();
    expect(runCount(repo)).toBe(1);

    const second = await runConfiguredVerification(verifyCfg(command), {}, repo, { run: hostRun });
    expect(second.record).toMatchObject({ command, ok: false, exitCode: 3 });
    expect(second.record.cached).toBeUndefined();
    expect(runCount(repo)).toBe(2);
    expect(existsSync(verifyCacheDir(repo))).toBe(false);
  });

  it("never caches timeouts or results that could not run", async () => {
    const repo = makeRepo();
    let calls = 0;
    const failingRunner: typeof runVerification = async (input) => {
      calls++;
      return input.command === "cmd timeout"
        ? { ok: false, exitCode: null, signal: null, timedOut: true, output: "", durationMs: 1 }
        : { ok: false, exitCode: null, signal: null, timedOut: false, output: "could not run", durationMs: 1 };
    };
    for (let i = 0; i < 2; i++) {
      const timeout = await runConfiguredVerification(verifyCfg("cmd timeout"), {}, repo, { run: failingRunner });
      expect(timeout.record).toMatchObject({ ok: false, timedOut: true });
      expect(timeout.record.cached).toBeUndefined();
    }
    for (let i = 0; i < 2; i++) {
      const couldNotRun = await runConfiguredVerification(verifyCfg("cmd error"), {}, repo, { run: failingRunner });
      expect(couldNotRun.record).toMatchObject({ ok: false, outputTail: "could not run" });
      expect(couldNotRun.record.cached).toBeUndefined();
    }
    expect(calls).toBe(4);
  });

  it("misses when the command changes or the tree changes", async () => {
    const repo = makeRepo();
    const commandA = "echo run >> counter.log";
    const commandB = "echo run >> counter.log ";

    const a1 = await runConfiguredVerification(verifyCfg(commandA), {}, repo, { run: hostRun });
    expect(a1.record.cached).toBeUndefined();
    expect(runCount(repo)).toBe(1);

    const b1 = await runConfiguredVerification(verifyCfg(commandB), {}, repo, { run: hostRun });
    expect(b1.record.cached).toBeUndefined();
    expect(runCount(repo)).toBe(2);

    writeFileSync(join(repo, "app.txt"), "v2\n");
    git(repo, "add", "app.txt");
    git(repo, "commit", "-q", "-m", "tree change");

    const b2 = await runConfiguredVerification(verifyCfg(commandB), {}, repo, { run: hostRun });
    expect(b2.record.cached).toBeUndefined();
    expect(runCount(repo)).toBe(3);

    const b3 = await runConfiguredVerification(verifyCfg(commandB), {}, repo, { run: hostRun });
    expect(b3.record.cached).toBe(true);
    expect(runCount(repo)).toBe(3);
  });

  it("bypasses the cache in a dirty worktree and does not store the dirty result", async () => {
    const repo = makeRepo();
    const command = "echo run >> counter.log";

    await runConfiguredVerification(verifyCfg(command), {}, repo, { run: hostRun });
    expect(runCount(repo)).toBe(1);
    const hit = await runConfiguredVerification(verifyCfg(command), {}, repo, { run: hostRun });
    expect(hit.record.cached).toBe(true);
    expect(runCount(repo)).toBe(1);

    // Dirty tracked file: the cached clean result for the same HEAD tree is not used.
    writeFileSync(join(repo, "app.txt"), "dirty\n");
    const dirty = await runConfiguredVerification(verifyCfg(command), {}, repo, { run: hostRun });
    expect(dirty.record).toMatchObject({ ok: true });
    expect(dirty.record.cached).toBeUndefined();
    expect(runCount(repo)).toBe(2);

    // A dirty run's pass is not stored under the clean HEAD tree.
    const repo2 = makeRepo();
    writeFileSync(join(repo2, "app.txt"), "dirty\n");
    const dirty2 = await runConfiguredVerification(verifyCfg(command), {}, repo2, { run: hostRun });
    expect(dirty2.record).toMatchObject({ ok: true });
    expect(dirty2.record.cached).toBeUndefined();
    expect(runCount(repo2)).toBe(1);
    git(repo2, "checkout", "--", "app.txt");
    const clean = await runConfiguredVerification(verifyCfg(command), {}, repo2, { run: hostRun });
    expect(clean.record.cached).toBeUndefined();
    expect(runCount(repo2)).toBe(2);
    const cached = await runConfiguredVerification(verifyCfg(command), {}, repo2, { run: hostRun });
    expect(cached.record.cached).toBe(true);
    expect(runCount(repo2)).toBe(2);
  });

  it("verify.cache: false disables lookup and storage", async () => {
    const repo = makeRepo();
    const command = "echo run >> counter.log";

    const off1 = await runConfiguredVerification(verifyCfg(command, { cache: false }), {}, repo, { run: hostRun });
    expect(off1.record.cached).toBeUndefined();
    expect(runCount(repo)).toBe(1);
    const off2 = await runConfiguredVerification(verifyCfg(command, { cache: false }), {}, repo, { run: hostRun });
    expect(off2.record.cached).toBeUndefined();
    expect(runCount(repo)).toBe(2);
    expect(existsSync(verifyCacheDir(repo))).toBe(false);

    const on1 = await runConfiguredVerification(verifyCfg(command), {}, repo, { run: hostRun });
    expect(on1.record.cached).toBeUndefined();
    expect(runCount(repo)).toBe(3);
    const on2 = await runConfiguredVerification(verifyCfg(command), {}, repo, { run: hostRun });
    expect(on2.record.cached).toBe(true);
    expect(runCount(repo)).toBe(3);
  });

  it("falls back to running when the cache file is corrupt", async () => {
    const repo = makeRepo();
    const command = "echo run >> counter.log";

    await runConfiguredVerification(verifyCfg(command), {}, repo, { run: hostRun });
    expect(runCount(repo)).toBe(1);
    const cacheDir = verifyCacheDir(repo);
    const files = readdirSync(cacheDir).filter((f) => f.endsWith(".json"));
    expect(files).toHaveLength(1);
    const file = join(cacheDir, files[0]);

    writeFileSync(file, "{not json");
    const afterInvalidJson = await runConfiguredVerification(verifyCfg(command), {}, repo, { run: hostRun });
    expect(afterInvalidJson.record).toMatchObject({ ok: true });
    expect(afterInvalidJson.record.cached).toBeUndefined();
    expect(runCount(repo)).toBe(2);

    // The passing run rewrote a valid cache entry.
    const rewritten = await runConfiguredVerification(verifyCfg(command), {}, repo, { run: hostRun });
    expect(rewritten.record.cached).toBe(true);
    expect(runCount(repo)).toBe(2);

    // Valid JSON with the wrong shape/command is also treated as a miss.
    writeFileSync(file, JSON.stringify({ ok: true, command: "something else" }));
    const afterWrongShape = await runConfiguredVerification(verifyCfg(command), {}, repo, { run: hostRun });
    expect(afterWrongShape.record.cached).toBeUndefined();
    expect(runCount(repo)).toBe(3);
  });

  it("swallows cache write errors and still runs the command", async () => {
    const repo = makeRepo();
    const command = "echo run >> counter.log";
    const parent = mkdtempSync(join(tmpdir(), "th-verify-cache-badhome-"));
    dirs.push(parent);
    const notADir = join(parent, "not-a-dir");
    writeFileSync(notADir, "file\n");
    process.env.HARNESS_HOME = notADir;

    const r = await runConfiguredVerification(verifyCfg(command), {}, repo, { run: hostRun });
    expect(r.record).toMatchObject({ command, ok: true, exitCode: 0 });
    expect(r.record.cached).toBeUndefined();
    expect(runCount(repo)).toBe(1);
  });

  it("prunes the cache to the newest entries on write", () => {
    const repo = makeRepo();
    const dir = verifyCacheDir(repo);
    mkdirSync(dir, { recursive: true });
    const ctx = (i: number): VerifyCacheContext => ({
      repoRoot: repo,
      treeSha: `tree-${i}`,
      command: "cmd",
      key: `key${i}`,
      file: join(dir, `key${i}.json`),
    });
    for (let i = 0; i < MAX_VERIFY_CACHE_ENTRIES; i++) {
      writeVerifyCache(ctx(i), { command: "cmd", ok: true, exitCode: 0 });
    }
    const oldest = join(dir, "key0.json");
    utimesSync(oldest, new Date(1000), new Date(1000));
    writeVerifyCache(ctx(MAX_VERIFY_CACHE_ENTRIES), { command: "cmd", ok: true, exitCode: 0 });

    const files = readdirSync(dir).filter((f) => f.endsWith(".json"));
    expect(files).toHaveLength(MAX_VERIFY_CACHE_ENTRIES);
    expect(files).not.toContain("key0.json");
    expect(files).toContain(`key${MAX_VERIFY_CACHE_ENTRIES}.json`);
  });
});

describe("verify.cache config", () => {
  function configRepo(yaml: string): string {
    const d = mkdtempSync(join(tmpdir(), "th-verify-cache-cfg-"));
    dirs.push(d);
    mkdirSync(join(d, ".harness"), { recursive: true });
    writeFileSync(join(d, ".harness", "config.yaml"), yaml);
    return d;
  }
  function codeOf(fn: () => unknown): HarnessError {
    try {
      fn();
    } catch (e) {
      expect(e).toBeInstanceOf(HarnessError);
      return e as HarnessError;
    }
    throw new Error("expected throw");
  }

  it("defaults to true, accepts false and rejects non-booleans", () => {
    const repo = configRepo(DEFAULT_CONFIG_YAML + "\nverify:\n  command: npm test\n");
    expect(loadConfig(repo).verify?.cache).toBe(true);

    writeFileSync(join(repo, ".harness", "config.yaml"), DEFAULT_CONFIG_YAML + "\nverify:\n  command: npm test\n  cache: false\n");
    expect(loadConfig(repo).verify?.cache).toBe(false);

    writeFileSync(join(repo, ".harness", "config.yaml"), DEFAULT_CONFIG_YAML + "\nverify:\n  command: npm test\n  cache: nope\n");
    expect(codeOf(() => loadConfig(repo)).code).toBe("BAD_CONFIG");
    expect(DEFAULT_CONFIG_YAML).toContain("cache");
  });
});
