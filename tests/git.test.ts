import { describe, it, expect, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, lstatSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  repoRootOf, createWorktree, prepareWorktree, removeWorktree, diffStat,
  dirtyFiles, mergeBranch, deleteBranch,
} from "../src/git.js";

const dirs: string[] = [];
afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}
function tmp(name: string): string {
  const d = mkdtempSync(join(tmpdir(), "th-git-"));
  dirs.push(d);
  const p = join(d, name);
  mkdirSync(p);
  return realpathSync(p);
}
function initRepo(name: string, commit = true): string {
  const p = tmp(name);
  git(p, "init", "-q", "-b", "main");
  git(p, "config", "user.name", "T");
  git(p, "config", "user.email", "t@example.com");
  git(p, "config", "commit.gpgsign", "false");
  if (commit) {
    writeFileSync(join(p, ".gitignore"), ".harness/\n");
    writeFileSync(join(p, "a.txt"), "base\n");
    git(p, "add", "-A");
    git(p, "commit", "-q", "-m", "init");
  }
  return p;
}
function commitIn(cwd: string, file: string, content: string, msg: string): void {
  writeFileSync(join(cwd, file), content);
  git(cwd, "add", "-A");
  git(cwd, "commit", "-q", "-m", msg);
}

describe.each([["repo"], ["repo with space"]])("git ops (%s)", (name) => {
  it("repoRootOf errors", () => {
    const d = tmp("plain");
    expect(() => repoRootOf(d)).toThrow(expect.objectContaining({ code: "NOT_A_REPO" }));
    const e = initRepo(name, false);
    expect(() => repoRootOf(e)).toThrow(expect.objectContaining({ code: "NO_COMMITS" }));
  });

  it("repoRootOf resolves from subdir", () => {
    const r = initRepo(name);
    mkdirSync(join(r, "sub"));
    expect(repoRootOf(join(r, "sub"))).toBe(r);
  });

  it("createWorktree makes branch at base", () => {
    const r = initRepo(name);
    const wt = createWorktree(r, "j1", "HEAD");
    expect(wt.branch).toBe("harness/j1");
    expect(wt.path).toBe(join(r, ".harness", "worktrees", "j1"));
    expect(git(r, "rev-parse", "harness/j1").trim()).toBe(git(r, "rev-parse", "HEAD").trim());
    expect(existsSync(join(wt.path, "a.txt"))).toBe(true);
  });

  it("prepareWorktree links and runs setup", () => {
    const r = initRepo(name);
    mkdirSync(join(r, "node_modules"));
    const wt = createWorktree(r, "j1", "HEAD");
    prepareWorktree(r, wt.path, { link: ["node_modules", "missing"], setup: "echo ok > setup.txt" });
    expect(lstatSync(join(wt.path, "node_modules")).isSymbolicLink()).toBe(true);
    expect(existsSync(join(wt.path, "missing"))).toBe(false);
    expect(readFileSync(join(wt.path, "setup.txt"), "utf8").trim()).toBe("ok");
  });

  it("failing setup -> SETUP_FAILED", () => {
    const r = initRepo(name);
    const wt = createWorktree(r, "j1", "HEAD");
    expect(() => prepareWorktree(r, wt.path, { link: [], setup: "echo boom >&2; exit 3" }))
      .toThrow(expect.objectContaining({ code: "SETUP_FAILED", message: expect.stringContaining("boom") }));
  });

  it("merge clean", () => {
    const r = initRepo(name);
    const wt = createWorktree(r, "j1", "HEAD");
    commitIn(wt.path, "b.txt", "b\n", "add b");
    const res = mergeBranch(r, wt.branch, "merge");
    expect(res.ok).toBe(true);
    expect(existsSync(join(r, "b.txt"))).toBe(true);
    if (res.ok) expect(res.commit).toBe(git(r, "rev-parse", "HEAD").trim());
    expect(git(r, "log", "-1", "--format=%s").trim()).toBe("harness: merge harness/j1");
  });

  it("squash is a single new commit", () => {
    const r = initRepo(name);
    const wt = createWorktree(r, "j1", "HEAD");
    commitIn(wt.path, "b.txt", "b\n", "one");
    commitIn(wt.path, "c.txt", "c\n", "two");
    const before = git(r, "rev-list", "--count", "HEAD").trim();
    const res = mergeBranch(r, wt.branch, "squash");
    expect(res.ok).toBe(true);
    expect(Number(git(r, "rev-list", "--count", "HEAD").trim())).toBe(Number(before) + 1);
    expect(existsSync(join(r, "c.txt"))).toBe(true);
    expect(git(r, "log", "-1", "--format=%s").trim()).toBe("harness: squash harness/j1");
  });

  for (const strategy of ["merge", "squash"] as const) {
    it(`conflict (${strategy}) leaves tree clean`, () => {
      const r = initRepo(name);
      const wt = createWorktree(r, "j1", "HEAD");
      commitIn(wt.path, "a.txt", "theirs\n", "theirs");
      commitIn(r, "a.txt", "ours\n", "ours");
      const head = git(r, "rev-parse", "HEAD").trim();
      const res = mergeBranch(r, wt.branch, strategy);
      expect(res).toEqual({ ok: false, conflicts: ["a.txt"] });
      expect(git(r, "status", "--porcelain").trim()).toBe("");
      expect(git(r, "rev-parse", "HEAD").trim()).toBe(head);
    });
  }

  it("uncommitted .harness/config.yaml edit counts as dirty and survives", () => {
    const r = initRepo(name);
    mkdirSync(join(r, ".harness"));
    writeFileSync(join(r, ".harness", "config.yaml"), "maxParallel: 1\n");
    writeFileSync(join(r, ".gitignore"), ".harness/jobs/\n.harness/worktrees/\n");
    git(r, "add", "-A");
    git(r, "commit", "-q", "-m", "cfg");
    const wt = createWorktree(r, "j1", "HEAD");
    commitIn(wt.path, "a.txt", "theirs\n", "theirs");
    writeFileSync(join(r, ".harness", "config.yaml"), "maxParallel: 9\n");
    expect(() => mergeBranch(r, wt.branch, "merge"))
      .toThrow(expect.objectContaining({ code: "DIRTY_TREE" }));
    expect(readFileSync(join(r, ".harness", "config.yaml"), "utf8")).toBe("maxParallel: 9\n");
  });

  it("jobs/worktrees under .harness do not count as dirty", () => {
    const r = initRepo(name);
    mkdirSync(join(r, ".harness", "jobs", "x"), { recursive: true });
    writeFileSync(join(r, ".harness", "jobs", "x", "job.json"), "{}");
    expect(dirtyFiles(r, { untracked: true }).length > 0).toBe(false);
  });

  it("dirty tree is refused and user changes survive", () => {
    const r = initRepo(name);
    const wt = createWorktree(r, "j1", "HEAD");
    commitIn(wt.path, "a.txt", "theirs\n", "theirs");
    writeFileSync(join(r, "a.txt"), "mine uncommitted\n");
    for (const strategy of ["merge", "squash"] as const) {
      expect(() => mergeBranch(r, wt.branch, strategy))
        .toThrow(expect.objectContaining({ code: "DIRTY_TREE" }));
      expect(readFileSync(join(r, "a.txt"), "utf8")).toBe("mine uncommitted\n");
    }
  });

  for (const strategy of ["merge", "squash"] as const) {
    it(`modify/delete conflict (${strategy}) lists file, tree clean`, () => {
      const r = initRepo(name);
      const wt = createWorktree(r, "j1", "HEAD");
      git(wt.path, "rm", "-q", "a.txt");
      git(wt.path, "commit", "-q", "-m", "delete a");
      commitIn(r, "a.txt", "modified\n", "modify a");
      const head = git(r, "rev-parse", "HEAD").trim();
      const res = mergeBranch(r, wt.branch, strategy);
      expect(res).toEqual({ ok: false, conflicts: ["a.txt"] });
      expect(git(r, "status", "--porcelain").trim()).toBe("");
      expect(git(r, "rev-parse", "HEAD").trim()).toBe(head);
    });
  }

  it("dirtyFiles ignores .harness", () => {
    const r = initRepo(name);
    mkdirSync(join(r, ".harness", "jobs"), { recursive: true });
    writeFileSync(join(r, ".harness", "jobs", "x.json"), "{}");
    expect(dirtyFiles(r, { untracked: true }).length > 0).toBe(false);
    writeFileSync(join(r, "a.txt"), "changed\n");
    expect(dirtyFiles(r, { untracked: true }).length > 0).toBe(true);
  });

  it("untracked files (as `harness init` leaves them) do not block a merge", () => {
    const r = initRepo(name);
    writeFileSync(join(r, "AGENTS.md"), "from init\n");
    const wt = createWorktree(r, "j1", "HEAD");
    commitIn(wt.path, "b.txt", "b\n", "add b");
    expect(mergeBranch(r, wt.branch, "merge").ok).toBe(true);
    expect(readFileSync(join(r, "AGENTS.md"), "utf8")).toBe("from init\n");
  });

  for (const strategy of ["merge", "squash"] as const) {
    it(`an untracked file in the way (${strategy}) fails the merge and survives`, () => {
      const r = initRepo(name);
      const wt = createWorktree(r, "j1", "HEAD");
      commitIn(wt.path, "b.txt", "theirs\n", "add b");
      writeFileSync(join(r, "b.txt"), "mine untracked\n");
      expect(() => mergeBranch(r, wt.branch, strategy))
        .toThrow(expect.objectContaining({ code: "MERGE_FAILED" }));
      expect(readFileSync(join(r, "b.txt"), "utf8")).toBe("mine untracked\n");
    });
  }

  it("diffStat, removeWorktree, deleteBranch", () => {
    const r = initRepo(name);
    const wt = createWorktree(r, "j1", "HEAD");
    commitIn(wt.path, "b.txt", "b\n", "add b");
    expect(diffStat(wt.path, "main")).toContain("b.txt");
    removeWorktree(r, wt.path);
    expect(existsSync(wt.path)).toBe(false);
    deleteBranch(r, wt.branch);
    expect(git(r, "branch", "--list", "harness/j1").trim()).toBe("");
  });
});
