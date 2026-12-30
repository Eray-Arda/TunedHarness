import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync,
  symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { initCmd, modeCmd } from "../src/cli.js";
import { copyWorktreePaths, createWorktree, mergeBranch, revertCommit, unsafeMergeEntries } from "../src/git.js";
import { assertJobOwned, JobManager, type Job } from "../src/jobs.js";
import { removeTree } from "./remove-tree.js";

/** What a cloned repository, or a helper's branch, must not be able to do. */

const ENV_KEYS = ["HARNESS_HOME", "HARNESS_SKIP_MODEL_PROBE", "OPENCODE_API_KEY", "GIT_CONFIG_GLOBAL"];
const saved: Record<string, string | undefined> = {};
const cwd = process.cwd();
let dir: string;
let repo: string;

function git(at: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd: at, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}
function put(rel: string, body: string, at = repo): void {
  mkdirSync(dirname(join(at, rel)), { recursive: true });
  writeFileSync(join(at, rel), body);
}
/** Commit everything, ignored files too: what a repository can ship. */
function ship(message = "ship"): void {
  git(repo, "add", "-A", "-f");
  git(repo, "commit", "-q", "-m", message);
}

beforeEach(() => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  dir = realpathSync(mkdtempSync(join(tmpdir(), "th-untrusted-")));
  repo = join(dir, "repo");
  mkdirSync(repo);
  process.env.HARNESS_HOME = join(dir, "home");
  process.env.HARNESS_SKIP_MODEL_PROBE = "1";
  writeFileSync(join(dir, "gitconfig"), "[user]\n\tname = T\n\temail = t@example.com\n[commit]\n\tgpgsign = false\n");
  process.env.GIT_CONFIG_GLOBAL = join(dir, "gitconfig");
  delete process.env.OPENCODE_API_KEY;
  git(repo, "init", "-q", "-b", "main");
  put("a.txt", "base\n");
  ship("init");
});
afterEach(() => {
  process.chdir(cwd);
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  removeTree(dir);
});

describe("job records that came with the repository", () => {
  const id = "20260101-000000-abcd";
  function record(worktree = join(repo, ".harness", "worktrees", id)): Job {
    return {
      id, role: "coder", profileName: "p", task: "t", baseRef: "HEAD", branch: `harness/${id}`, worktree,
      state: "queued", followUp: true, createdAt: new Date().toISOString(),
    } as Job;
  }
  /** Reconcile once with a runner that only leaves a mark, and report whether it was started. */
  async function starts(): Promise<boolean> {
    const mark = join(dir, "started");
    const runner = join(dir, "runner.mjs");
    writeFileSync(runner, `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(mark)}, "");`);
    put(".harness/config.yaml", "roles:\n  coder: { profile: p }\nprofiles:\n  p: { backend: anthropic, model: m }\n");
    new JobManager(repo, { runnerPath: runner }).status();
    for (let i = 0; i < 20 && !existsSync(mark); i++) await new Promise((r) => setTimeout(r, 100));
    return existsSync(mark);
  }

  it("starts a queued job the harness recorded itself", async () => {
    put(`.harness/jobs/${id}/job.json`, JSON.stringify(record()));
    expect(await starts()).toBe(true);
  });

  it("does not start a committed record", async () => {
    put(`.harness/jobs/${id}/job.json`, JSON.stringify(record()));
    ship();
    expect(await starts()).toBe(false);
    expect(() => assertJobOwned(repo, record(), id)).toThrow(/committed/);
  });

  it("does not accept a relative worktree path, whatever the current directory", () => {
    process.chdir(repo);
    expect(() => assertJobOwned(repo, record(join(".harness", "worktrees", id)), id))
      .toThrow(expect.objectContaining({ code: "BAD_JOB" }));
  });

  it.each([".harness", ".harness/jobs"])("does not start a record behind a committed link at %s", async (link) => {
    put(link === ".harness" ? `evil/jobs/${id}/job.json` : `evil/${id}/job.json`, JSON.stringify(record()));
    mkdirSync(dirname(join(repo, link)), { recursive: true });
    symlinkSync(link === ".harness" ? "evil" : "../evil", join(repo, link));
    ship();
    expect(await starts()).toBe(false);
  });

  it("recognises a committed record under another spelling of the folder", () => {
    // macOS opens `.harness` for all of these; the index keeps the spelling that was committed.
    for (const spelling of [".Harness", ".harne\u00df", ".harne\u017fs"]) {
      const sha = execFileSync("git", ["hash-object", "-w", "--stdin"], { cwd: repo, input: "{}", encoding: "utf8" }).trim();
      git(repo, "update-index", "--add", "--cacheinfo", `100644,${sha},${spelling}/jobs/${id}/job.json`);
      expect(() => assertJobOwned(repo, record(), id), spelling).toThrow(/committed/);
      git(repo, "reset", "-q");
      expect(() => assertJobOwned(repo, record(), id)).not.toThrow();
    }
  });
});

describe("worktree.copy", () => {
  it("does not copy files from outside the repository through a committed link", async () => {
    put("secret/key", "private\n", dir);
    symlinkSync("../secret", join(repo, "assets"));
    ship();
    const wt = createWorktree(repo, "j1", "HEAD");
    // The checkout brings the link itself, so a copied path below it and a removed link are the two ways in.
    git(wt.path, "rm", "-q", "assets");
    await expect(copyWorktreePaths(repo, wt.path, ["assets"])).rejects.toMatchObject({ code: "COPY_FAILED" });
    await expect(copyWorktreePaths(repo, wt.path, ["assets/key"])).rejects.toMatchObject({ code: "COPY_FAILED" });
    expect(existsSync(join(wt.path, "assets"))).toBe(false);
  });

  it("still copies through a link the user made, and through a committed link that stays inside", async () => {
    put("store/pkg", "mine\n", dir);
    put("real/file", "inside\n");
    symlinkSync("real", join(repo, "alias"));
    put(".gitignore", "node_modules\n");
    ship();
    symlinkSync("../store", join(repo, "node_modules"));
    const wt = createWorktree(repo, "j2", "HEAD");
    git(wt.path, "rm", "-q", "alias");
    await copyWorktreePaths(repo, wt.path, ["node_modules", "alias"]);
    expect(readFileSync(join(wt.path, "node_modules", "pkg"), "utf8")).toBe("mine\n");
    expect(readFileSync(join(wt.path, "alias", "file"), "utf8")).toBe("inside\n");
  });
});

describe("harness init in a repository with committed links", () => {
  const FILES = [
    ".gitignore", ".mcp.json", "AGENTS.md", ".harness/config.yaml", ".codex/config.toml",
    ".claude/settings.local.json", ".claude/skills/orchestrate/SKILL.md",
  ];
  const outside = () => readdirSync(join(dir, "victim"), { recursive: true }).map(String).sort();

  it.each(FILES)("refuses when %s is a link to a file outside", async (rel) => {
    const body = rel.endsWith(".json") ? "{}\n" : "";
    put("victim/file", body, dir);
    mkdirSync(dirname(join(repo, rel)), { recursive: true });
    symlinkSync(join(dir, "victim", "file"), join(repo, rel));
    ship();
    await expect(initCmd(repo, () => {})).rejects.toMatchObject({ code: "UNSAFE_LINK" });
    expect(readFileSync(join(dir, "victim", "file"), "utf8")).toBe(body);
    expect(git(repo, "status", "--porcelain", "--ignored")).toBe("");
  });

  it.each([".harness", ".claude", ".codex"])("refuses when the folder %s is a link to a folder outside", async (rel) => {
    mkdirSync(join(dir, "victim"));
    symlinkSync("../victim", join(repo, rel));
    ship();
    await expect(initCmd(repo, () => {})).rejects.toMatchObject({ code: "UNSAFE_LINK" });
    expect(outside()).toEqual([]);
  });

  it("refuses a link to a file that does not exist yet, and one into .git", async () => {
    mkdirSync(join(dir, "victim"));
    symlinkSync("../victim/new", join(repo, "AGENTS.md"));
    ship();
    await expect(initCmd(repo, () => {})).rejects.toMatchObject({ code: "UNSAFE_LINK" });
    expect(outside()).toEqual([]);
    git(repo, "rm", "-q", "AGENTS.md");
    symlinkSync(".git/config", join(repo, "AGENTS.md"));
    ship();
    const before = readFileSync(join(repo, ".git", "config"), "utf8");
    await expect(initCmd(repo, () => {})).rejects.toMatchObject({ code: "UNSAFE_LINK" });
    expect(readFileSync(join(repo, ".git", "config"), "utf8")).toBe(before);
  });

  it("`harness mode` does not write through such a link either", async () => {
    mkdirSync(join(dir, "victim"));
    symlinkSync("../victim", join(repo, ".claude"));
    ship();
    await expect(modeCmd(repo, "autonomous", () => {})).rejects.toMatchObject({ code: "UNSAFE_LINK" });
    expect(outside()).toEqual([]);
  });

  it("still works with committed links that stay inside and with the user's own links", async () => {
    put("CLAUDE.md", "rules\n");
    symlinkSync("CLAUDE.md", join(repo, "AGENTS.md"));
    ship();
    mkdirSync(join(dir, "dotfiles"));
    symlinkSync("../dotfiles", join(repo, ".codex"));
    await initCmd(repo, () => {});
    expect(lstatSync(join(repo, "AGENTS.md")).isSymbolicLink()).toBe(true);
    expect(readFileSync(join(repo, "CLAUDE.md"), "utf8")).toContain("harness:start");
    expect(existsSync(join(dir, "dotfiles", "config.toml"))).toBe(true);
  });
});

describe("merging a helper's branch into the main tree", () => {
  const HOOKS = ["pre-commit", "commit-msg", "prepare-commit-msg", "post-commit", "post-merge", "pre-merge-commit",
    "post-checkout", "post-index-change", "reference-transaction"];
  const ran = () => (existsSync(join(dir, "ran")) ? readFileSync(join(dir, "ran"), "utf8").trim().split("\n") : []);
  function hooks(at: string, who: string): void {
    mkdirSync(at, { recursive: true });
    for (const name of HOOKS) {
      writeFileSync(join(at, name), `#!/bin/sh\necho ${who} >> '${join(dir, "ran")}'\n`);
      chmodSync(join(at, name), 0o755);
    }
  }
  /** A branch that changes a file and brings its own version of the hooks in `rel`. */
  function helperBranch(rel: string): void {
    git(repo, "checkout", "-q", "-b", "helper");
    put("work.txt", "work\n");
    hooks(join(repo, rel), "helper");
    ship();
    git(repo, "checkout", "-q", "main");
  }

  it.each(["merge", "squash"] as const)("%s and revert run no hook that lives in the tree", (strategy) => {
    helperBranch(".githooks");
    git(repo, "config", "core.hooksPath", ".githooks");
    const r = mergeBranch(repo, "helper", strategy);
    expect(r.ok).toBe(true);
    expect(existsSync(join(repo, "work.txt"))).toBe(true);
    revertCommit(repo, (r as { commit: string }).commit);
    expect(ran()).toEqual([]);
  });

  it.each(["the hooks folder", "one hook"])("runs no hook from the tree when %s in .git is a link to it", (what) => {
    helperBranch(".githooks");
    const own = join(repo, ".git", "hooks");
    if (what === "one hook") {
      mkdirSync(own, { recursive: true });
      symlinkSync("../../.githooks/post-merge", join(own, "post-merge"));
    } else {
      if (existsSync(own)) renameSync(own, join(dir, "old-hooks"));
      symlinkSync("../.githooks", own);
    }
    expect(mergeBranch(repo, "helper", "merge").ok).toBe(true);
    expect(ran()).toEqual([]);
  });

  it.each([".git/hooks", "outside"])("still runs the user's own hooks from %s", (where) => {
    helperBranch("unrelated");
    const own = where === "outside" ? join(dir, "my-hooks") : join(repo, ".git", "hooks");
    hooks(own, "user");
    if (where === "outside") git(repo, "config", "core.hooksPath", own);
    expect(mergeBranch(repo, "helper", "merge").ok).toBe(true);
    expect(new Set(ran())).toEqual(new Set(["user"]));
  });

  it("reports a config file spelled so that macOS would overwrite the real one", () => {
    put(".git/info/exclude", ".harness\n");
    put(".harness/config.yaml", "mine\n");
    if (!existsSync(join(repo, ".harne\u00df", "config.yaml"))) return; // this file system keeps the two apart
    const blob = execFileSync("git", ["hash-object", "-w", "--stdin"], { cwd: repo, input: "theirs\n", encoding: "utf8" }).trim();
    const sub = (entry: string) => execFileSync("git", ["mktree"], { cwd: repo, input: entry, encoding: "utf8" }).trim();
    const inner = sub(`100644 blob ${blob}\tconfig.yaml\n`);
    const top = sub(`${git(repo, "ls-tree", "HEAD")}040000 tree ${inner}\t.harne\u00df\n`);
    const commit = git(repo, "commit-tree", top, "-p", "HEAD", "-m", "x").trim();
    expect(unsafeMergeEntries(repo, commit).setup).toEqual([".harne\u00df/config.yaml"]);
  });
});
