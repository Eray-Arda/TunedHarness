import { afterEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync,
  symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseConfig, sharedWorktreePaths } from "../src/config.js";
import { copyWorktreePaths, createWorktree } from "../src/git.js";
import { JobManager, readJob } from "../src/jobs.js";
import { removeTree } from "./remove-tree.js";
import { sandboxed } from "./sandboxed.js";

const RUNNER = join(resolve(import.meta.dirname, ".."), "dist", "runner.js");
const dirs: string[] = [];
const savedEnv = { ...process.env };
afterEach(() => {
  process.env = { ...savedEnv };
  while (dirs.length) removeTree(dirs.pop()!);
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

/** A repo with an ignored `node_modules` holding one package and a relative `.bin` link. */
function initRepo(): { dir: string; repo: string } {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "th-copy-")));
  dirs.push(dir);
  const repo = join(dir, "repo");
  mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  for (const [k, v] of [["user.name", "T"], ["user.email", "t@example.com"], ["commit.gpgsign", "false"]]) {
    git(repo, "config", k, v);
  }
  writeFileSync(join(repo, ".gitignore"), ".harness/\n");
  writeFileSync(join(repo, "a.txt"), "base\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "init");
  mkdirSync(join(repo, "node_modules", "pkg"), { recursive: true });
  mkdirSync(join(repo, "node_modules", ".bin"));
  writeFileSync(join(repo, "node_modules", "pkg", "check.sh"), "#!/bin/sh\ngrep -q good w.txt\n");
  chmodSync(join(repo, "node_modules", "pkg", "check.sh"), 0o755);
  symlinkSync("../pkg/check.sh", join(repo, "node_modules", ".bin", "check"));
  return { dir, repo };
}

const config = (worktree: object) => parseConfig({
  roles: { coder: { profile: "p" } }, profiles: { p: { backend: "anthropic", model: "m" } }, worktree,
});

describe("worktree.copy config", () => {
  it("defaults to nothing and normalises paths like link", () => {
    expect(config({}).worktree.copy).toEqual([]);
    expect(config({ copy: ["node_modules/", "./a//b"] }).worktree.copy).toEqual(["node_modules", "a/b"]);
    expect(() => config({ copy: ["../x"] })).toThrow(/relative path inside the repository/);
  });

  it.each([
    [["node_modules"], ["node_modules"]], [["a"], ["a/b"]], [["a/b"], ["a"]],
  ])("rejects link %j overlapping copy %j", (link, copy) => {
    expect(() => config({ link, copy })).toThrow(/both worktree.link and worktree.copy/);
  });

  it("treats linked and copied paths alike when protecting them", () => {
    expect(sharedWorktreePaths(config({ link: ["x"], copy: ["y"] }).worktree)).toEqual(["x", "y"]);
  });
});

describe("copyWorktreePaths", () => {
  it("makes a private copy: relative links and modes survive, and edits never reach the main tree", async () => {
    const { repo } = initRepo();
    const wt = createWorktree(repo, "j1", "HEAD").path;
    await copyWorktreePaths(repo, wt, ["node_modules", "missing"]);
    expect(lstatSync(join(wt, "node_modules")).isDirectory()).toBe(true);
    expect(readlinkSync(join(wt, "node_modules", ".bin", "check"))).toBe("../pkg/check.sh");
    expect(lstatSync(join(wt, "node_modules", "pkg", "check.sh")).mode & 0o111).toBe(0o111);
    expect(existsSync(join(wt, "missing"))).toBe(false);
    writeFileSync(join(wt, "node_modules", "pkg", "check.sh"), "changed");
    expect(readFileSync(join(repo, "node_modules", "pkg", "check.sh"), "utf8")).toContain("grep");
  });

  it("copies the contents when the main tree's own path is a symlink", async () => {
    const { dir, repo } = initRepo();
    mkdirSync(join(dir, "store"));
    writeFileSync(join(dir, "store", "f"), "x");
    symlinkSync(join(dir, "store"), join(repo, "deps"));
    const wt = createWorktree(repo, "j1", "HEAD").path;
    await copyWorktreePaths(repo, wt, ["deps"]);
    expect(lstatSync(join(wt, "deps")).isSymbolicLink()).toBe(false);
    expect(readFileSync(join(wt, "deps", "f"), "utf8")).toBe("x");
  });

  it("keeps an existing path, unless refreshing, which replaces changed, added and linked content", async () => {
    const { repo } = initRepo();
    const wt = createWorktree(repo, "j1", "HEAD").path;
    await copyWorktreePaths(repo, wt, ["node_modules"]);
    const script = join(wt, "node_modules", "pkg", "check.sh");
    writeFileSync(script, "changed");
    writeFileSync(join(wt, "node_modules", "added"), "x");
    await copyWorktreePaths(repo, wt, ["node_modules"]);
    expect(readFileSync(script, "utf8")).toBe("changed");
    await copyWorktreePaths(repo, wt, ["node_modules"], { refresh: true });
    expect(readFileSync(script, "utf8")).toContain("grep");
    expect(existsSync(join(wt, "node_modules", "added"))).toBe(false);
    // A worktree made while the path was still in worktree.link.
    rmSync(join(wt, "node_modules"), { recursive: true });
    symlinkSync(join(repo, "node_modules"), join(wt, "node_modules"));
    await copyWorktreePaths(repo, wt, ["node_modules"], { refresh: true });
    expect(lstatSync(join(wt, "node_modules")).isSymbolicLink()).toBe(false);
    expect(existsSync(join(repo, "node_modules", "pkg", "check.sh"))).toBe(true);
  });

  it("a refresh removes a copy whose source is gone", async () => {
    const { repo } = initRepo();
    const wt = createWorktree(repo, "j1", "HEAD").path;
    mkdirSync(join(wt, "extra"));
    await copyWorktreePaths(repo, wt, ["extra"], { refresh: true });
    expect(existsSync(join(wt, "extra"))).toBe(false);
  });

  it("a refresh never replaces files the project tracks", async () => {
    const { repo } = initRepo();
    mkdirSync(join(repo, "vendor"));
    writeFileSync(join(repo, "vendor", "v.txt"), "main\n");
    git(repo, "add", "vendor");
    git(repo, "commit", "-q", "-m", "vendor");
    const wt = createWorktree(repo, "j1", "HEAD").path;
    writeFileSync(join(wt, "vendor", "v.txt"), "helper work\n");
    await copyWorktreePaths(repo, wt, ["vendor"], { refresh: true });
    expect(readFileSync(join(wt, "vendor", "v.txt"), "utf8")).toBe("helper work\n");
  });

  it("refuses to follow a parent directory that was swapped for a link out of the worktree", async () => {
    const { dir, repo } = initRepo();
    mkdirSync(join(repo, "app", "deps"), { recursive: true });
    const outside = join(dir, "outside");
    mkdirSync(join(outside, "deps"), { recursive: true });
    writeFileSync(join(outside, "deps", "precious"), "keep");
    const wt = createWorktree(repo, "j1", "HEAD").path;
    symlinkSync(outside, join(wt, "app"));
    await expect(copyWorktreePaths(repo, wt, ["app/deps"], { refresh: true })).rejects.toThrow(/outside the worktree/);
    expect(readFileSync(join(outside, "deps", "precious"), "utf8")).toBe("keep");
  });
});

// Each job runs its verify command in a sandbox, and macOS cannot nest one: skip only when already inside one.
describe.skipIf(sandboxed)("jobs with worktree.copy", () => {
  function setup(script: string): { repo: string; mgr: JobManager } {
    const { dir, repo } = initRepo();
    mkdirSync(join(repo, ".harness"));
    writeFileSync(join(repo, ".harness", "config.yaml"), `roles:
  coder: { profile: go }
profiles:
  go: { backend: opencode-go, model: m }
verify:
  command: node_modules/.bin/check
worktree:
  copy: [node_modules]
`);
    const bin = join(dir, "claude");
    writeFileSync(bin, `#!/bin/sh
echo '{"type":"system","subtype":"init","session_id":"s","permissionMode":"bypassPermissions"}'
${script}
echo '{"type":"result","subtype":"success","is_error":false,"result":"done"}'
`);
    chmodSync(bin, 0o755);
    process.env.HARNESS_CLAUDE_BIN = bin;
    process.env.HARNESS_HOME = join(dir, "home");
    process.env.OPENCODE_API_KEY = "test-token";
    return { repo, mgr: new JobManager(repo, { runnerPath: RUNNER, pollMs: 50 }) };
  }
  async function run(mgr: JobManager, repo: string) {
    const { jobId } = await mgr.dispatch({ role: "coder", task: "t" });
    await mgr.wait([jobId], 40);
    return readJob(join(repo, ".harness", "jobs", jobId));
  }

  it("verifies against fresh dependencies, not ones the helper changed", async () => {
    const { repo, mgr } = setup("echo bad > w.txt\nprintf '#!/bin/sh\\nexit 0\\n' > node_modules/pkg/check.sh");
    const job = await run(mgr, repo);
    expect(job.error).toContain("verification failed");
    expect(job.state).toBe("failed");
  }, 60_000);

  it("passes, commits no copied file and merges through the pre-merge check", async () => {
    const { repo, mgr } = setup("echo good > w.txt\necho x > node_modules/cache-file");
    const job = await run(mgr, repo);
    expect(job.error).toBeUndefined();
    expect(job.state).toBe("done");
    expect(git(repo, "ls-tree", "-r", "--name-only", job.branch).trim().split("\n")).toEqual([".gitignore", "a.txt", "w.txt"]);
    writeFileSync(join(repo, "b.txt"), "main moved\n");
    git(repo, "add", "b.txt");
    git(repo, "commit", "-q", "-m", "move main");
    expect(await mgr.merge(job.id)).toMatchObject({ ok: true, verified: true });
    expect(existsSync(join(repo, "node_modules", "cache-file"))).toBe(false);
  }, 60_000);

  it("refuses to merge a branch that force-added a copied path", async () => {
    const { repo, mgr } = setup("echo good > w.txt\ngit add -A\ngit add -f node_modules\ngit commit -qm forced");
    const job = await run(mgr, repo);
    expect(job.state).toBe("done");
    await expect(mgr.merge(job.id)).rejects.toMatchObject({ code: "UNSAFE_BRANCH" });
  }, 60_000);
});
