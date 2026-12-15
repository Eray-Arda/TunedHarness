import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import {
  mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HarnessConfig } from "../src/config.js";
import { runConfiguredVerification, runVerification } from "../src/verify.js";
import {
  resolveVerifyCacheContext, verifyCacheKey, verifyLinkFingerprint,
} from "../src/verify-cache.js";

let dirs: string[] = [];
let savedHome: string | undefined;

beforeEach(() => {
  dirs = [];
  savedHome = process.env.HARNESS_HOME;
  const home = mkdtempSync(join(tmpdir(), "th-verify-link-fp-home-"));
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
  const parent = mkdtempSync(join(tmpdir(), "th-verify-link-fp-repo-"));
  dirs.push(parent);
  const repo = join(parent, "repo");
  mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.name", "T");
  git(repo, "config", "user.email", "t@example.com");
  git(repo, "config", "commit.gpgsign", "false");
  writeFileSync(join(repo, ".gitignore"), "node_modules\n");
  writeFileSync(join(repo, "app.txt"), "v1\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "init");
  return repo;
}

describe("verify cache link fingerprint", () => {
  it("produces the same key for the same link fingerprint", () => {
    const repo = makeRepo();
    const linked = join(repo, "node_modules");
    mkdirSync(linked);
    writeFileSync(join(linked, ".package-lock.json"), "{\"lockfileVersion\":3}\n");

    const a = resolveVerifyCacheContext(repo, "npm test", ["node_modules"]);
    const b = resolveVerifyCacheContext(repo, "npm test", ["node_modules"]);
    expect(a).toBeDefined();
    expect(b).toBeDefined();
    expect(a!.key).toBe(b!.key);
    expect(a!.key).not.toBe(verifyCacheKey("npm test", a!.treeSha));
  });

  it("changes the key when <link>/.package-lock.json is touched or changed", () => {
    const repo = makeRepo();
    const linked = join(repo, "node_modules");
    mkdirSync(linked);
    const lock = join(linked, ".package-lock.json");
    writeFileSync(lock, "{\"lockfileVersion\":3}\n");

    const before = resolveVerifyCacheContext(repo, "npm test", ["node_modules"])!;
    expect(before).toBeDefined();

    // Timestamp change only (same size).
    const future = new Date(Date.now() + 60_000);
    utimesSync(lock, future, future);
    const touched = resolveVerifyCacheContext(repo, "npm test", ["node_modules"])!;
    expect(touched).toBeDefined();
    expect(touched.key).not.toBe(before.key);

    // Size/content change.
    writeFileSync(lock, "{\"lockfileVersion\":3,\"packages\":{}}\n");
    const changed = resolveVerifyCacheContext(repo, "npm test", ["node_modules"])!;
    expect(changed.key).not.toBe(touched.key);
    expect(changed.key).not.toBe(before.key);
  });

  it("produces a stable key when a link path is missing", () => {
    const repo = makeRepo();
    const fp1 = verifyLinkFingerprint(repo, ["node_modules"]);
    const fp2 = verifyLinkFingerprint(repo, ["node_modules"]);
    expect(fp1).toBe(fp2);
    expect(fp1).toContain("missing");

    const a = resolveVerifyCacheContext(repo, "npm test", ["node_modules"]);
    const b = resolveVerifyCacheContext(repo, "npm test", ["node_modules"]);
    expect(a).toBeDefined();
    expect(b).toBeDefined();
    expect(a!.key).toBe(b!.key);
    expect(a!.key).toBe(verifyCacheKey("npm test", a!.treeSha, fp1));
  });

  it("includes the realpath of a symlinked link path", () => {
    const repo = makeRepo();
    const target = realpathSync(mkdtempSync(join(tmpdir(), "th-verify-link-fp-target-")));
    dirs.push(target);
    writeFileSync(join(target, ".package-lock.json"), "v1\n");
    symlinkSync(target, join(repo, "node_modules"));

    const fp = verifyLinkFingerprint(repo, ["node_modules"]);
    expect(fp).toContain(`link:${target}`);

    // Repointing the symlink to another directory with an identical lock changes the key.
    const target2 = realpathSync(mkdtempSync(join(tmpdir(), "th-verify-link-fp-target2-")));
    dirs.push(target2);
    writeFileSync(join(target2, ".package-lock.json"), "v1\n");
    rmSync(join(repo, "node_modules"));
    symlinkSync(target2, join(repo, "node_modules"));
    const fp2 = verifyLinkFingerprint(repo, ["node_modules"]);
    expect(fp2).toContain(`link:${target2}`);
    expect(fp2).not.toBe(fp);
  });

  it("empty fingerprint equals the legacy key", () => {
    const repo = makeRepo();
    const legacy = verifyCacheKey("npm test", "a".repeat(40));
    expect(verifyCacheKey("npm test", "a".repeat(40), "")).toBe(legacy);
    expect(verifyLinkFingerprint(repo, [])).toBe("");

    const ctx = resolveVerifyCacheContext(repo, "npm test")!;
    expect(ctx).toBeDefined();
    expect(ctx.key).toBe(verifyCacheKey("npm test", ctx.treeSha));
    expect(verifyCacheKey("npm test", ctx.treeSha, "x")).not.toBe(legacy);
  });

  it("re-runs verify after the linked package lock changes", async () => {
    const repo = makeRepo();
    writeFileSync(join(repo, ".gitignore"), "node_modules\ncounter.log\n");
    git(repo, "add", ".gitignore");
    git(repo, "commit", "-q", "-m", "ignore counter");
    const linked = join(repo, "node_modules");
    mkdirSync(linked);
    const lock = join(linked, ".package-lock.json");
    writeFileSync(lock, "{\"lockfileVersion\":3}\n");
    const command = "echo run >> counter.log";
    const cfg: NonNullable<HarnessConfig["verify"]> = {
      command, timeoutMinutes: 10, preMerge: true, postMerge: true, cache: true,
    };
    const hostRun: typeof runVerification = async (input) => {
      const r = spawnSync("sh", ["-c", input.command], { cwd: input.cwd, env: input.env, encoding: "utf8" });
      return {
        ok: r.status === 0, exitCode: r.status, signal: r.signal, timedOut: false,
        output: "", durationMs: 1,
      };
    };

    const first = await runConfiguredVerification(cfg, {}, repo, { run: hostRun, link: ["node_modules"] });
    expect(first.record.cached).toBeUndefined();
    const second = await runConfiguredVerification(cfg, {}, repo, { run: hostRun, link: ["node_modules"] });
    expect(second.record.cached).toBe(true);

    const future = new Date(Date.now() + 60_000);
    utimesSync(lock, future, future);
    const third = await runConfiguredVerification(cfg, {}, repo, { run: hostRun, link: ["node_modules"] });
    expect(third.record.cached).toBeUndefined();
    const fourth = await runConfiguredVerification(cfg, {}, repo, { run: hostRun, link: ["node_modules"] });
    expect(fourth.record.cached).toBe(true);
  });
});
