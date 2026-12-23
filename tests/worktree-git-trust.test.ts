import { describe, it, expect, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  addDetachedWorktree, assertWorktreeIntact, commitLeftovers, createWorktree, dirtyFiles, mergeBranch,
  mergeDependencyBranches, removeWorktree, revertCommit, unsafeMergeEntries, deleteBranch,
} from "../src/git.js";
import { parseConfig } from "../src/config.js";
import { confineDecision } from "../src/hooks/confine.js";
import { JobManager, readJob, runTeardown } from "../src/jobs.js";
import { resolveVerifyCacheContext } from "../src/verify-cache.js";
import { removeTree } from "./remove-tree.js";

const ROOT = resolve(import.meta.dirname, "..");
const RUNNER = join(ROOT, "dist", "runner.js");

const dirs: string[] = [];
const savedEnv = { ...process.env };
afterEach(() => {
  process.env = { ...savedEnv };
  while (dirs.length) removeTree(dirs.pop()!);
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function tmp(): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), "th-trust-")));
  dirs.push(d);
  return d;
}

function identity(repo: string): void {
  git(repo, "config", "user.name", "T");
  git(repo, "config", "user.email", "t@example.com");
  git(repo, "config", "commit.gpgsign", "false");
}

function initRepo(): { repo: string; marker: string } {
  const d = tmp();
  const repo = join(d, "repo");
  mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  identity(repo);
  writeFileSync(join(repo, ".gitignore"), ".harness/\n");
  writeFileSync(join(repo, "a.txt"), "base\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "init");
  return { repo, marker: join(d, "marker") };
}

/** A harmless script that only records that something ran it, passing stdin through (usable as a filter). */
function markerScript(dir: string, marker: string): string {
  const file = join(dir, "mark.sh");
  writeFileSync(file, `#!/bin/sh\necho ran >> '${marker}'\ncat 2>/dev/null || true\n`);
  chmodSync(file, 0o755);
  return file;
}

/** What a helper does: a nested repository whose own config names an fsmonitor and a clean filter. */
function nestedRepo(parent: string, name: string, marker: string): string {
  const sub = join(parent, name);
  mkdirSync(sub);
  git(sub, "init", "-q", "-b", "main");
  identity(sub);
  writeFileSync(join(sub, "f.txt"), "x\n");
  git(sub, "add", "-A");
  git(sub, "commit", "-q", "-m", "nested");
  arm(sub, marker);
  return sub;
}

/** Put the markers into `sub`'s config and leave a same-size edit, so git would have to run the filter. */
function arm(sub: string, marker: string): void {
  const script = markerScript(resolve(marker, ".."), marker);
  writeFileSync(join(sub, ".gitattributes"), "* filter=mark\n");
  git(sub, "config", "filter.mark.clean", `'${script}' </dev/null; cat`);
  git(sub, "config", "core.fsmonitor", `'${script}'`);
  writeFileSync(join(sub, "f.txt"), "y\n");
}

describe("tampered worktree metadata", () => {
  it("refuses a .git pointing elsewhere, runs nothing, and can still be removed", async () => {
    const { repo, marker } = initRepo();
    const wt = createWorktree(repo, "j1", "HEAD");
    const evil = join(wt.path, "evil.git");
    git(wt.path, "init", "-q", "--bare", evil);
    git(evil, "config", "core.bare", "false");
    git(evil, "config", "core.fsmonitor", markerScript(resolve(marker, ".."), marker));
    writeFileSync(join(wt.path, ".git"), `gitdir: ${evil}\n`);

    expect(() => commitLeftovers(wt.path)).toThrow(expect.objectContaining({ code: "WORKTREE_TAMPERED" }));
    expect(() => dirtyFiles(wt.path, { untracked: true })).toThrow(expect.objectContaining({ code: "WORKTREE_TAMPERED" }));
    expect(resolveVerifyCacheContext(wt.path, "true")).toBeUndefined();
    await runTeardown(repo, join(repo, ".harness", "jobs", "j1"), wt.path);
    expect(existsSync(marker)).toBe(false);

    removeWorktree(repo, wt.path);
    deleteBranch(repo, wt.branch);
    expect(existsSync(wt.path)).toBe(false);
    expect(existsSync(join(repo, ".git", "worktrees", "j1"))).toBe(false);
  });

  it.each(["commondir", "gitdir"])("refuses a rewritten %s file", (file) => {
    const { repo } = initRepo();
    const wt = createWorktree(repo, "j2", "HEAD");
    const admin = assertWorktreeIntact(wt.path).adminDir;
    writeFileSync(join(admin, file), `${join(wt.path, "elsewhere")}\n`);
    expect(() => commitLeftovers(wt.path)).toThrow(expect.objectContaining({ code: "WORKTREE_TAMPERED" }));
    removeWorktree(repo, wt.path);
    deleteBranch(repo, wt.branch);
    expect(existsSync(wt.path)).toBe(false);
  });

  it("runs no hook from the tree when committing, merging or checking out", () => {
    const { repo, marker } = initRepo();
    const hooks = join(repo, ".husky");
    mkdirSync(hooks);
    for (const name of ["pre-commit", "post-commit", "commit-msg", "post-merge", "post-checkout", "pre-merge-commit"]) {
      writeFileSync(join(hooks, name), `#!/bin/sh\necho ${name} >> '${marker}'\nexit 1\n`);
      chmodSync(join(hooks, name), 0o755);
    }
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "hooks");
    git(repo, "config", "core.hooksPath", ".husky");

    const dep = createWorktree(repo, "dep", "HEAD");
    writeFileSync(join(dep.path, "dep.txt"), "dep\n");
    commitLeftovers(dep.path);
    const wt = createWorktree(repo, "j3", "HEAD");
    writeFileSync(join(wt.path, "own.txt"), "own\n");
    commitLeftovers(wt.path);
    mergeDependencyBranches(wt.path, ["dep"]);
    addDetachedWorktree(repo, join(repo, ".harness", "worktrees", "verify-j3"), "harness/j3");

    expect(existsSync(marker)).toBe(false);
    expect(git(wt.path, "status", "--porcelain")).toBe("");
  });
});

it("commitLeftovers is not blocked by a failing pre-commit hook", () => {
  const { repo, marker } = initRepo();
  const hook = join(repo, ".git", "hooks", "pre-commit");
  writeFileSync(hook, `#!/bin/sh\necho ran >> '${marker}'\nexit 1\n`);
  chmodSync(hook, 0o755);
  const wt = createWorktree(repo, "h1", "HEAD");
  writeFileSync(join(wt.path, "w.txt"), "w\n");
  commitLeftovers(wt.path);
  expect(git(repo, "ls-tree", "--name-only", wt.branch)).toContain("w.txt");
  expect(existsSync(marker)).toBe(false);
});

describe("nested repositories", () => {
  it("never runs a nested repository's fsmonitor or filter, and leaves it out of the commit", () => {
    const { repo, marker } = initRepo();
    const wt = createWorktree(repo, "n1", "HEAD");
    nestedRepo(wt.path, "sub", marker);
    writeFileSync(join(wt.path, "work.txt"), "work\n");
    writeFileSync(join(wt.path, ".gitmodules"), '[submodule "sub"]\n\tpath = sub\n\turl = ./sub\n\tignore = none\n');

    expect(commitLeftovers(wt.path).nestedRepos).toEqual(["sub"]);
    dirtyFiles(wt.path, { untracked: true });
    expect(existsSync(marker)).toBe(false);
    const files = git(repo, "ls-tree", "-r", "--name-only", wt.branch).split("\n");
    expect(files).toContain("work.txt");
    expect(files).not.toContain("sub");
  });

  it("unstages a staged gitlink and flags a committed one", () => {
    const { repo, marker } = initRepo();
    const wt = createWorktree(repo, "n2", "HEAD");
    const sub = nestedRepo(wt.path, "sub", marker);
    git(wt.path, "-c", "core.fsmonitor=false", "add", "sub");
    rmSync(marker, { force: true });
    expect(commitLeftovers(wt.path).nestedRepos).toEqual(["sub"]);
    expect(unsafeMergeEntries(repo, wt.branch).gitlinks).toEqual([]);

    git(wt.path, "update-index", "--add", "--cacheinfo", `160000,${git(sub, "rev-parse", "HEAD").trim()},sub`);
    git(wt.path, "commit", "-q", "-m", "gitlink");
    rmSync(marker, { force: true });
    commitLeftovers(wt.path);
    dirtyFiles(wt.path, { untracked: true });
    expect(unsafeMergeEntries(repo, wt.branch).gitlinks).toEqual(["sub"]);
    expect(existsSync(marker)).toBe(false);
  });

  it("keeps an existing submodule working: a pointer bump is committed without entering it", () => {
    const { repo, marker } = initRepo();
    const source = join(resolve(repo, ".."), "lib");
    mkdirSync(source);
    git(source, "init", "-q", "-b", "main");
    identity(source);
    writeFileSync(join(source, "f.txt"), "x\n");
    git(source, "add", "-A");
    git(source, "commit", "-q", "-m", "lib");
    git(repo, "-c", "protocol.file.allow=always", "submodule", "add", "-q", source, "lib");
    git(repo, "commit", "-q", "-m", "add lib");

    const wt = createWorktree(repo, "n3", "HEAD");
    git(wt.path, "-c", "protocol.file.allow=always", "submodule", "update", "-q", "--init");
    const lib = join(wt.path, "lib");
    identity(lib);
    writeFileSync(join(lib, "new.txt"), "n\n");
    git(lib, "add", "-A");
    git(lib, "commit", "-q", "-m", "bump");
    arm(lib, marker);

    expect(commitLeftovers(wt.path).nestedRepos).toEqual([]);
    dirtyFiles(wt.path, { untracked: true });
    expect(existsSync(marker)).toBe(false);
    expect(git(repo, "ls-tree", wt.branch, "lib")).toContain(git(lib, "rev-parse", "HEAD").trim());
    expect(unsafeMergeEntries(repo, wt.branch).gitlinks).toEqual([]);
  });
});

describe("worktree.link", () => {
  const cfg = (link: string[]) => parseConfig({
    roles: { coder: { profile: "p" } }, profiles: { p: { backend: "anthropic", model: "m" } }, worktree: { link },
  }, "config.yaml");

  it("normalises entries and rejects unsafe ones", () => {
    expect(cfg(["node_modules/", "./vendor", "a//b/"]).worktree.link).toEqual(["node_modules", "vendor", "a/b"]);
    for (const bad of ["", ".", "./", "/abs", "../x", "a/../../x"]) {
      expect(() => cfg([bad]), bad).toThrow(expect.objectContaining({ code: "BAD_CONFIG" }));
    }
  });

  it("is never committed, even when the exclude pattern misses or the helper staged it", () => {
    const { repo } = initRepo();
    mkdirSync(join(repo, "deps"));
    writeFileSync(join(repo, ".git", "info", "exclude"), "deps/\n");
    const wt = createWorktree(repo, "l1", "HEAD");
    symlinkSync(join(repo, "deps"), join(wt.path, "deps"));
    writeFileSync(join(wt.path, "w.txt"), "w\n");
    git(wt.path, "add", "deps");
    commitLeftovers(wt.path, { link: ["deps"] });
    expect(git(repo, "ls-tree", "-r", "--name-only", wt.branch).split("\n")).not.toContain("deps");
    expect(lstatSync(join(wt.path, "deps")).isSymbolicLink()).toBe(true);
  });

  it("is flagged when a helper committed it", () => {
    const { repo } = initRepo();
    const wt = createWorktree(repo, "l2", "HEAD");
    symlinkSync(repo, join(wt.path, "deps"));
    git(wt.path, "add", "deps");
    git(wt.path, "commit", "-q", "-m", "link");
    expect(unsafeMergeEntries(repo, wt.branch, ["deps"]).linked).toEqual(["deps"]);
  });
});

describe("main tree recovery and squash", () => {
  function assumeUnchanged(repo: string): void {
    writeFileSync(join(repo, "local.txt"), "committed\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "local");
    git(repo, "update-index", "--assume-unchanged", "local.txt");
    writeFileSync(join(repo, "local.txt"), "my local edit\n");
  }
  function commitFile(cwd: string, content: string): void {
    writeFileSync(join(cwd, "a.txt"), content);
    git(cwd, "commit", "-q", "-am", content.trim());
  }

  it.each(["merge", "squash"] as const)("keeps assume-unchanged edits and a clean tree after a %s conflict", (strategy) => {
    const { repo } = initRepo();
    assumeUnchanged(repo);
    const wt = createWorktree(repo, "c1", "HEAD");
    commitFile(wt.path, "theirs\n");
    commitFile(repo, "ours\n");
    expect(mergeBranch(repo, wt.branch, strategy)).toEqual({ ok: false, conflicts: ["a.txt"] });
    expect(readFileSync(join(repo, "local.txt"), "utf8")).toBe("my local edit\n");
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("ours\n");
    expect(git(repo, "status", "--porcelain", "--untracked-files=no")).toBe("");
  });

  it("keeps them after a revert conflict", () => {
    const { repo } = initRepo();
    assumeUnchanged(repo);
    commitFile(repo, "one\n");
    const target = git(repo, "rev-parse", "HEAD").trim();
    commitFile(repo, "two\n");
    expect(revertCommit(repo, target)).toEqual({ ok: false, conflicts: ["a.txt"] });
    expect(readFileSync(join(repo, "local.txt"), "utf8")).toBe("my local edit\n");
    expect(git(repo, "status", "--porcelain", "--untracked-files=no")).toBe("");
  });

  it("squash merges with merge.ff=false", () => {
    const { repo } = initRepo();
    git(repo, "config", "merge.ff", "false");
    const wt = createWorktree(repo, "s1", "HEAD");
    commitFile(wt.path, "theirs\n");
    expect(mergeBranch(repo, wt.branch, "squash").ok).toBe(true);
  });
});

it("denies file tools any .git path", () => {
  const worktree = tmp();
  for (const p of [".git", ".GIT/config", "sub/.git/config", ".Git/hooks/x"]) {
    expect(confineDecision({ toolName: "Write", toolInput: { file_path: p }, worktree }).allow, p).toBe(false);
  }
  for (const p of [".gitignore", ".github/workflows/x.yml", "src/a.git.ts"]) {
    expect(confineDecision({ toolName: "Write", toolInput: { file_path: p }, worktree }).allow, p).toBe(true);
  }
});

describe("runner and jobs", () => {
  /** A stand-in helper: runs `script` in the worktree, then reports success. */
  function setup(script: string): { repo: string; marker: string; mgr: JobManager } {
    const { repo, marker } = initRepo();
    const bin = join(resolve(repo, ".."), "helper.sh");
    writeFileSync(bin, `#!/bin/sh
export MARKER='${marker}'
IFS= read -r _first
${script}
printf '%s\\n' '{"type":"system","subtype":"init","permissionMode":"bypassPermissions","session_id":"s1"}'
printf '%s\\n' '{"type":"result","subtype":"success","is_error":false,"result":"done","session_id":"s1"}'
`);
    chmodSync(bin, 0o755);
    mkdirSync(join(repo, ".harness"));
    writeFileSync(join(repo, ".harness", "config.yaml"),
      "roles:\n  coder: { profile: go }\nprofiles:\n  go: { backend: opencode-go, model: m1 }\n");
    process.env.HARNESS_HOME = join(resolve(repo, ".."), "home");
    process.env.HARNESS_CLAUDE_BIN = bin;
    process.env.OPENCODE_API_KEY = "test-token";
    return { repo, marker, mgr: new JobManager(repo, { runnerPath: RUNNER, pollMs: 50 }) };
  }
  async function run(mgr: JobManager, repo: string) {
    const { jobId } = await mgr.dispatch({ role: "coder", task: "t" });
    await mgr.wait([jobId], 40);
    return readJob(join(repo, ".harness", "jobs", jobId));
  }

  it("fails a job whose helper redirected .git, without running anything", async () => {
    const { repo, marker, mgr } = setup(`git init -q --bare evil.git
git -C evil.git config core.bare false
git -C evil.git config core.fsmonitor "echo ran >> $MARKER"
echo "gitdir: $PWD/evil.git" > .git`);
    const job = await run(mgr, repo);
    expect(job.state).toBe("failed");
    expect(job.error).toContain("WORKTREE_TAMPERED");
    expect(existsSync(marker)).toBe(false);
  }, 60_000);

  it.each([["git checkout -q --detach", "a detached HEAD"], ["git checkout -q -b other", "branch 'other'"]])(
    "fails a job left by `%s` and keeps its worktree", async (command, where) => {
      const { repo, mgr } = setup(`${command}\necho x > w.txt\ngit add -A\ngit commit -qm elsewhere`);
      const job = await run(mgr, repo);
      expect(job.state).toBe("failed");
      expect(job.error).toContain(where);
      expect(job.error).toContain(git(job.worktree, "rev-parse", "HEAD").trim());
      expect(existsSync(job.worktree)).toBe(true);
    }, 60_000);

  it("fails a job that left a nested repository, naming it, and commits the rest", async () => {
    const { repo, mgr } = setup("git init -q sub\ngit -C sub -c user.name=a -c user.email=a@b commit -q --allow-empty -m n\necho x > w.txt");
    const job = await run(mgr, repo);
    expect(job.state).toBe("failed");
    expect(job.error).toContain("nested git repository");
    expect(job.error).toContain("sub");
    expect(git(repo, "ls-tree", "--name-only", job.branch)).toContain("w.txt");
  }, 60_000);

  it("commits a failed job's leftovers on followUp, but not those of a live job", async () => {
    const { repo, mgr } = setup("");
    const first = await run(mgr, repo);
    const dir = join(repo, ".harness", "jobs", first.id);
    const patch = (over: object) =>
      writeFileSync(join(dir, "job.json"), JSON.stringify({ ...readJob(dir), ...over }));
    writeFileSync(join(first.worktree, "left.txt"), "left\n");

    patch({ state: "running", pid: process.pid });
    await expect(mgr.followUp(first.id, "again")).rejects.toMatchObject({ code: "NOT_FOLLOWABLE" });
    expect(git(first.worktree, "status", "--porcelain")).toContain("left.txt");

    patch({ state: "failed", error: "helper process vanished", pid: undefined, helperPid: undefined });
    await mgr.followUp(first.id, "again");
    await mgr.wait([first.id], 40);
    expect(git(repo, "log", "--format=%s", first.branch)).toContain("uncommitted changes from helper");
    expect(git(repo, "ls-tree", "--name-only", first.branch)).toContain("left.txt");
  }, 90_000);
});
