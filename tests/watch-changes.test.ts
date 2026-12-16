import { describe, expect, it, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Job } from "../src/jobs.js";
import { changesLabel, createChangesReader, readChanges, type Changes } from "../src/watch-changes.js";

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

function makeRepo(): { repo: string; base: string } {
  const d = mkdtempSync(join(tmpdir(), "th-changes-"));
  dirs.push(d);
  const repo = realpathSync(d);
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.name", "T");
  git(repo, "config", "user.email", "t@example.com");
  git(repo, "config", "commit.gpgsign", "false");
  writeFileSync(join(repo, "a.txt"), "a\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "init");
  return { repo, base: git(repo, "rev-parse", "HEAD").trim() };
}

function makeJob(repo: string, base: string, over: Partial<Job> = {}): Job {
  return {
    id: "job1",
    role: "coder",
    profileName: "p",
    task: "t",
    baseRef: base,
    branch: "harness/job1",
    worktree: repo,
    state: "running",
    createdAt: "2026-06-01T12:00:00.000Z",
    ...over,
  };
}

describe("changesLabel", () => {
  it("formats one file and several files, and nothing for none", () => {
    expect(changesLabel({ files: 0, added: 0, removed: 0 })).toBe("");
    expect(changesLabel({ files: 1, added: 3, removed: 0, first: "demo/notes.md" })).toBe(
      "demo/notes.md +3",
    );
    expect(changesLabel({ files: 1, added: 3, removed: 2, first: "demo/notes.md" })).toBe(
      "demo/notes.md +3 −2",
    );
    expect(changesLabel({ files: 3, added: 40, removed: 2 })).toBe("3 files +40 −2");
    expect(changesLabel({ files: 3, added: 40, removed: 0 })).toBe("3 files +40");
  });
});

describe("readChanges", () => {
  it("counts committed and uncommitted tracked changes against the base", () => {
    const { repo, base } = makeRepo();
    writeFileSync(join(repo, "a.txt"), "a\nb\nc\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "committed");
    writeFileSync(join(repo, "a.txt"), "a\nb\nc\nd\n");
    const changes = readChanges(makeJob(repo, base));
    expect(changes).toEqual({ files: 1, added: 3, removed: 0, first: "a.txt" });
    expect(changesLabel(changes!)).toBe("a.txt +3");
  });

  it("adds untracked regular files and ignores symlinks and files over 1 MiB", () => {
    const { repo, base } = makeRepo();
    writeFileSync(join(repo, "new.txt"), "one\ntwo\n");
    writeFileSync(join(repo, "empty.txt"), "");
    const changes = readChanges(makeJob(repo, base));
    expect(changes).toEqual({ files: 2, added: 2, removed: 0, first: "empty.txt" });

    const onlySymlink = makeRepo();
    symlinkSync(join(onlySymlink.repo, "a.txt"), join(onlySymlink.repo, "link.txt"));
    expect(readChanges(makeJob(onlySymlink.repo, onlySymlink.base))).toBeUndefined();

    const big = makeRepo();
    writeFileSync(join(big.repo, "big.txt"), Buffer.alloc(1024 * 1024 + 1, 0x61));
    expect(readChanges(makeJob(big.repo, big.base))).toBeUndefined();
  });

  it("counts a file of exactly 1 MiB and a file without a trailing newline", () => {
    const { repo, base } = makeRepo();
    writeFileSync(join(repo, "edge.txt"), Buffer.alloc(1024 * 1024, 0x61));
    writeFileSync(join(repo, "two.txt"), "one\ntwo");
    const changes = readChanges(makeJob(repo, base));
    expect(changes).toEqual({ files: 2, added: 3, removed: 0, first: "edge.txt" });
  });

  it("measures from ownBase when set, and counts removals", () => {
    const { repo, base } = makeRepo();
    writeFileSync(join(repo, "dep.txt"), "dep\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "dep");
    const ownBase = git(repo, "rev-parse", "HEAD").trim();
    writeFileSync(join(repo, "a.txt"), "changed\n");
    writeFileSync(join(repo, "dep.txt"), "");

    const fromBase = readChanges(makeJob(repo, base));
    expect(fromBase?.files).toBe(2);

    const fromOwn = readChanges(makeJob(repo, base, { ownBase }));
    expect(fromOwn).toEqual({ files: 2, added: 1, removed: 2, first: "a.txt" });
    expect(changesLabel(fromOwn!)).toBe("2 files +1 −2");
  });

  it("returns undefined when nothing changed or git fails", () => {
    const { repo, base } = makeRepo();
    expect(readChanges(makeJob(repo, base))).toBeUndefined();
    expect(readChanges(makeJob(join(repo, "missing"), base))).toBeUndefined();
  });
});

describe("createChangesReader", () => {
  it("reads a running job at most once per ttl", () => {
    const { repo, base } = makeRepo();
    writeFileSync(join(repo, "a.txt"), "a\nb\n");
    const reader = createChangesReader({ ttlMs: 1000 });
    const job = makeJob(repo, base);
    const first = reader(job, 1000);
    expect(first?.added).toBe(1);

    writeFileSync(join(repo, "a.txt"), "a\nb\nc\n");
    expect(reader(job, 1500)?.added).toBe(1);
    expect(reader(job, 2000)?.added).toBe(2);
  });

  it("reads a finished state once, and again when the state changes", () => {
    const { repo, base } = makeRepo();
    writeFileSync(join(repo, "a.txt"), "a\nb\n");
    const reader = createChangesReader();
    const done = makeJob(repo, base, { state: "done" });
    expect(reader(done, 1000)?.added).toBe(1);

    writeFileSync(join(repo, "a.txt"), "a\nb\nc\n");
    expect(reader(done, 50_000)?.added).toBe(1);

    const merged = makeJob(repo, base, { state: "merged" });
    expect(reader(merged, 50_001)?.added).toBe(2);
  });

  it("defaults to a 2 s ttl for running jobs", () => {
    const { repo, base } = makeRepo();
    writeFileSync(join(repo, "a.txt"), "a\nb\n");
    const reader = createChangesReader();
    const job = makeJob(repo, base);
    expect(reader(job, 1000)?.added).toBe(1);
    writeFileSync(join(repo, "a.txt"), "a\nb\nc\n");
    expect(reader(job, 2500)?.added).toBe(1);
    expect(reader(job, 3000)?.added).toBe(2);
  });
});
