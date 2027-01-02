import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readTestRecord, testRecordFile, tryTests, withDetectedTests } from "../src/auto-verify.js";
import { parseConfig } from "../src/config.js";
import { runVerification, type VerifyResult } from "../src/verify.js";
import { removeTree } from "./remove-tree.js";
import { sandboxed } from "./sandboxed.js";

const dirs: string[] = [];
let repo: string;
let env: NodeJS.ProcessEnv;
const git = (...args: string[]): string => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
const commit = (files: Record<string, string>): string => {
  for (const [name, text] of Object.entries(files)) writeFileSync(join(repo, name), text);
  git("add", "-A");
  git("commit", "-q", "--allow-empty", "-m", "c");
  return git("rev-parse", "HEAD");
};
const testScript = (test: string): Record<string, string> => ({ "package.json": JSON.stringify({ name: "x", scripts: { test } }) });
const config = (extra: object = {}) => parseConfig(extra);

beforeEach(() => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "th-auto-")));
  dirs.push(dir);
  repo = join(dir, "repo");
  mkdirSync(repo);
  env = { ...process.env, HARNESS_HOME: join(dir, "home") };
  git("init", "-q", "-b", "main");
  for (const [k, v] of [["user.name", "T"], ["user.email", "t@example.com"], ["commit.gpgsign", "false"]]) git("config", k!, v!);
  commit({ ".gitignore": ".harness/worktrees/\nnode_modules\n" });
});
afterEach(() => { while (dirs.length) removeTree(dirs.pop()!); });

const result = (over: Partial<VerifyResult> = {}): VerifyResult =>
  ({ ok: true, exitCode: 0, signal: null, timedOut: false, output: "", durationMs: 1, ...over });
const failing = result({ ok: false, exitCode: 1, output: "1 failed" });
const attempt = (sha: string, over: Partial<Parameters<typeof tryTests>[0]> = {}) =>
  tryTests({ repoRoot: repo, cfg: config(), commit: sha, jobId: "j1", signal: new AbortController().signal, env, run: async () => result(), ...over });
const leftovers = (): string[] => {
  const dir = join(repo, ".harness", "worktrees");
  return existsSync(dir) ? readdirSync(dir) : [];
};

describe("tryTests", () => {
  it("a passing command becomes the check, is remembered outside the repo, and leaves the checkout clean", async () => {
    const sha = commit(testScript("true"));
    expect(withDetectedTests(repo, config(), env).verify).toBeUndefined();
    expect(await attempt(sha)).toEqual({ state: "passes", command: "npm test" });
    expect(withDetectedTests(repo, config(), env).verify).toEqual({
      command: "npm test", timeoutMinutes: 10, preMerge: true, postMerge: true, secondRun: false, cache: true,
    });
    expect(readTestRecord(repo, env)).toMatchObject({ command: "npm test", state: "passes", commit: sha });
    expect(testRecordFile(repo, env).startsWith(env.HARNESS_HOME!)).toBe(true);
    expect(git("status", "--porcelain")).toBe("");
    expect(leftovers()).toEqual([]);
  });

  it("a failing command never becomes the check, and is tried again only from a new commit", async () => {
    const sha = commit(testScript("false"));
    const run = vi.fn(async () => failing);
    expect(await attempt(sha, { run })).toEqual({ state: "fails", command: "npm test", detail: "1 failed" });
    expect(withDetectedTests(repo, config(), env).verify).toBeUndefined();
    expect((await attempt(sha, { run })).state).toBe("fails");
    expect(run).toHaveBeenCalledTimes(1);
    expect((await attempt(commit({ "b.txt": "b" }))).state).toBe("passes");
  });

  it("a remembered command does not count once the project's command changes", async () => {
    await attempt(commit(testScript("true")));
    commit({ "pnpm-lock.yaml": "" });
    expect(withDetectedTests(repo, config(), env).verify).toBeUndefined();
  });

  it("a second look tries again what passed on other code, and keeps what it learns about the current code only", async () => {
    const first = commit(testScript("true"));
    await attempt(first);
    const run = vi.fn(async () => failing);
    expect((await attempt(first, { run, recheck: true })).state).toBe("passes");
    expect(run).not.toHaveBeenCalled();
    const broken = commit({ "b.txt": "b" });
    const head = commit({ "c.txt": "c" });
    expect(await attempt(broken, { run, recheck: true })).toEqual({ state: "fails", command: "npm test", detail: "1 failed" });
    expect(readTestRecord(repo, env)?.state).toBe("passes");
    expect((await attempt(head, { run, recheck: true })).state).toBe("fails");
    expect(readTestRecord(repo, env)).toMatchObject({ state: "fails", commit: head });
    expect(leftovers()).toEqual([]);
  });

  it("a configured check or detectTests: false runs nothing", async () => {
    const sha = commit(testScript("true"));
    const run = vi.fn(async () => result());
    expect((await attempt(sha, { run, cfg: config({ detectTests: false }) })).state).toBe("off");
    const configured = config({ verify: { command: "make check" } });
    expect((await attempt(sha, { run, cfg: configured })).state).toBe("off");
    expect(run).not.toHaveBeenCalled();
    await attempt(sha);
    expect(withDetectedTests(repo, configured, env)).toBe(configured);
    expect(withDetectedTests(repo, config({ detectTests: false }), env).verify).toBeUndefined();
  });

  it("says so when there is no test command", async () => {
    expect(await attempt(git("rev-parse", "HEAD"))).toEqual({ state: "none" });
  });

  it("records nothing when this machine has no sandbox", async () => {
    const sha = commit(testScript("true"));
    expect((await attempt(sha, { sandbox: () => false })).state).toBe("no-sandbox");
    expect(readTestRecord(repo, env)).toBeUndefined();
  });

  it("tries started together run the command once", async () => {
    const sha = commit(testScript("true"));
    const run = vi.fn(async () => { await new Promise((r) => setTimeout(r, 100)); return result(); });
    const notes = await Promise.all([attempt(sha, { run }), attempt(sha, { run, jobId: "j2" })]);
    expect(notes.map((n) => n.state)).toEqual(["passes", "passes"]);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("a timeout is remembered until the command changes", async () => {
    const run = vi.fn(async () => result({ ok: false, exitCode: null, timedOut: true }));
    expect((await attempt(commit(testScript("sleep")), { run })).state).toBe("timed-out");
    expect((await attempt(commit({ "b.txt": "b" }), { run })).state).toBe("timed-out");
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("an aborted try records nothing and removes its worktree", async () => {
    const sha = commit(testScript("true"));
    const ctrl = new AbortController();
    const note = await attempt(sha, { signal: ctrl.signal, run: async () => { ctrl.abort(); return failing; } });
    expect(note.state).toBe("error");
    expect(readTestRecord(repo, env)).toBeUndefined();
    expect(leftovers()).toEqual([]);
  });

  it("a problem becomes a note, never an exception", async () => {
    commit(testScript("true"));
    const note = await attempt("0000000000000000000000000000000000000000");
    expect(note.state).toBe("error");
    expect(note.detail).toBeTruthy();
    expect(leftovers()).toEqual([]);
  });

  it("a damaged record file counts as no record", async () => {
    await attempt(commit(testScript("true")));
    writeFileSync(testRecordFile(repo, env), "{ broken");
    expect(readTestRecord(repo, env)).toBeUndefined();
    expect(withDetectedTests(repo, config(), env).verify).toBeUndefined();
  });

  it("gives the check an ignored node_modules unless the config already handles it", async () => {
    mkdirSync(join(repo, "node_modules"));
    writeFileSync(join(repo, "node_modules", "marker"), "x");
    const seen: boolean[] = [];
    await attempt(commit(testScript("true")), {
      run: async (i) => { seen.push(existsSync(join(i.cwd, "node_modules", "marker"))); return result(); },
    });
    expect(seen).toEqual([true]);
    expect(withDetectedTests(repo, config(), env).worktree.copy).toEqual(["node_modules"]);
    expect(withDetectedTests(repo, config({ worktree: { link: ["node_modules"] } }), env).worktree.copy).toEqual([]);
    expect(withDetectedTests(repo, config({ worktree: { setup: "npm ci" } }), env).worktree.copy).toEqual([]);
  });
});

describe.skipIf(sandboxed)("tryTests in the real sandbox", () => {
  it("runs the project's own tests, without network", async () => {
    const sha = commit({ ...testScript("node check.js"), "check.js": "require('fs').writeFileSync('out.txt', 'x')\n" });
    expect(await attempt(sha, { run: runVerification })).toEqual({ state: "passes", command: "npm test" });
    expect(git("status", "--porcelain")).toBe("");
  });

  it("a command that never ends stops at the limit and leaves no worktree", async () => {
    const sha = commit(testScript("node -e 'setInterval(() => {}, 1000)'"));
    const note = await attempt(sha, { run: runVerification, timeoutMs: 1500 });
    expect(note.state).toBe("timed-out");
    expect(leftovers()).toEqual([]);
  });
});
