import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { initCmd } from "../src/cli.js";
import { unsafeMergeEntries } from "../src/git.js";

const ENV_KEYS = ["HARNESS_HOME", "HARNESS_SKIP_MODEL_PROBE", "OPENCODE_API_KEY", "GIT_CONFIG_GLOBAL"];
const saved: Record<string, string | undefined> = {};
let lines: string[] = [];
const out = (s: string) => lines.push(s);
const text = () => lines.join("\n");

beforeEach(() => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  const home = mkdtempSync(join(tmpdir(), "th-ighome-"));
  process.env.HARNESS_HOME = home;
  process.env.HARNESS_SKIP_MODEL_PROBE = "1";
  // The developer's own global excludes must not decide what these tests see.
  writeFileSync(join(home, "gitconfig"), "");
  process.env.GIT_CONFIG_GLOBAL = join(home, "gitconfig");
  delete process.env.OPENCODE_API_KEY;
  lines = [];
});
afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

const ALL = [
  "/.harness/", "/.mcp.json", "/AGENTS.md",
  ".claude/skills/orchestrate/", ".claude/settings.local.json", ".codex/config.toml",
];

function git(r: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: r, encoding: "utf8" });
}
function put(r: string, rel: string, body: string): void {
  mkdirSync(dirname(join(r, rel)), { recursive: true });
  writeFileSync(join(r, rel), body);
}
function makeRepo(tracked: Record<string, string> = {}): string {
  const r = mkdtempSync(join(tmpdir(), "th-ig-"));
  git(r, "init", "-q", "-b", "main");
  for (const [rel, body] of Object.entries(tracked)) {
    put(r, rel, body);
    git(r, "add", "-f", "--", rel);
  }
  git(r, "commit", "-q", "--allow-empty", "-m", "init");
  return r;
}
const ignoreFile = (r: string) => readFileSync(join(r, ".gitignore"), "utf8");
const entries = (r: string) => ignoreFile(r).split(/\r?\n/).filter(Boolean);
const status = (r: string) => git(r, "status", "--porcelain", "--untracked-files=all").split("\n").filter(Boolean);

describe("init: .gitignore", () => {
  it("ignores everything it creates in a fresh repo, leaving only .gitignore to commit", async () => {
    const r = makeRepo();
    await initCmd(r, out);
    expect(entries(r)).toEqual(ALL);
    expect(status(r)).toEqual(["?? .gitignore"]);
    expect(text()).toContain("Next: commit .gitignore before merging helper jobs.");
    for (const e of ALL) expect(text()).toContain(e);
    expect(text()).toContain("local to this checkout");
    expect(text()).toContain("harness init");
  });

  it("leaves nested files and the user's other .claude files visible", async () => {
    const r = makeRepo();
    await initCmd(r, out);
    for (const rel of ["pkg/AGENTS.md", "pkg/.mcp.json", "pkg/.harness/x", ".claude/settings.json", ".claude/skills/mine/SKILL.md"]) {
      put(r, rel, "x\n");
      expect(status(r)).toContain(`?? ${rel}`);
    }
  });

  it("adds nothing on a second run", async () => {
    const r = makeRepo();
    await initCmd(r, out);
    const first = ignoreFile(r);
    git(r, "add", ".gitignore");
    git(r, "commit", "-q", "-m", "setup");
    lines = [];
    await initCmd(r, out);
    expect(ignoreFile(r)).toBe(first);
    expect(status(r)).toEqual([]);
    expect(text()).toContain("Nothing new to commit.");
    expect(text()).not.toContain("Added to .gitignore");
  });

  it.each([".mcp.json", "AGENTS.md"])("does not ignore a tracked %s, and says it changed", async (rel) => {
    const r = makeRepo({ [rel]: rel === ".mcp.json" ? "{}\n" : "# mine\n" });
    await initCmd(r, out);
    expect(entries(r)).toEqual(ALL.filter((e) => e !== `/${rel}`));
    expect(status(r).sort()).toEqual([` M ${rel}`, "?? .gitignore"]);
    expect(text()).toMatch(new RegExp(`Next: commit .*${rel.replace(/\./g, "\\.")}`));
  });

  it("keeps a committed setup working: narrow .harness entries, tracked files left visible", async () => {
    const r = makeRepo();
    await initCmd(r, out);
    writeFileSync(join(r, ".gitignore"), ".harness/jobs/\n.harness/worktrees/\n.claude/settings.local.json\n.codex/config.toml\n");
    git(r, "add", "-f", ".gitignore", ".harness/config.yaml", ".mcp.json", "AGENTS.md", ".claude/skills/orchestrate/SKILL.md");
    git(r, "commit", "-q", "-m", "setup");
    const before = ignoreFile(r);
    lines = [];
    await initCmd(r, out);
    expect(ignoreFile(r)).toBe(before);
    expect(status(r)).toEqual([]);
  });

  it("uses the narrow .harness entries when config.yaml is tracked", async () => {
    const source = makeRepo();
    await initCmd(source, out);
    const r = makeRepo({ ".harness/config.yaml": readFileSync(join(source, ".harness/config.yaml"), "utf8") });
    await initCmd(r, out);
    expect(entries(r)).toEqual([".harness/jobs/", ".harness/worktrees/", ...ALL.slice(1)]);
  });

  it.each([
    [".harness\n.mcp.json\nAGENTS.md\n.claude/\n.codex/\n"],
    ["/.harness/\n/.mcp.json\n*.md\n**/.claude\n.codex\n"],
    [".harness/*\n*.json\nAGENTS.md\n.claude/*\n*.toml\n"],
  ])("counts equivalent existing patterns as present: %j", async (body) => {
    const r = makeRepo();
    put(r, ".gitignore", body);
    await initCmd(r, out);
    expect(ignoreFile(r)).toBe(body);
  });

  it("respects a pattern that un-ignores a file to share it", async () => {
    const r = makeRepo();
    put(r, ".gitignore", ".harness/*\n!.harness/config.yaml\n*.md\n!/AGENTS.md\n");
    await initCmd(r, out);
    expect(status(r)).toContain("?? .harness/config.yaml");
    expect(status(r)).toContain("?? AGENTS.md");
    expect(text()).toMatch(/Next: commit .*AGENTS\.md/);
    expect(text()).toMatch(/Next: commit .*\.harness\/config\.yaml/);
    expect(entries(r)).not.toContain("/AGENTS.md");
    expect(entries(r)).not.toContain("/.harness/");
  });

  it("does not rely on global excludes or .git/info/exclude", async () => {
    const r = makeRepo();
    put(r, ".git/info/exclude", ".mcp.json\n");
    const excludes = join(process.env.HARNESS_HOME!, "excludes");
    writeFileSync(excludes, "AGENTS.md\n");
    writeFileSync(process.env.GIT_CONFIG_GLOBAL!, `[core]\n\texcludesFile = ${excludes}\n`);
    await initCmd(r, out);
    expect(entries(r)).toEqual(ALL);
  });

  it("keeps CRLF line endings and copes with a missing final newline", async () => {
    const r = makeRepo();
    put(r, ".gitignore", "node_modules\r\ndist");
    await initCmd(r, out);
    expect(ignoreFile(r)).toBe(["node_modules", "dist", ...ALL, ""].join("\r\n"));
  });
});

describe("a branch may not overwrite the local setup files", () => {
  function branchAdding(r: string, files: Record<string, string>): void {
    git(r, "checkout", "-q", "-b", "helper");
    for (const [rel, body] of Object.entries(files)) {
      put(r, rel, body);
      git(r, "add", "-f", "--", rel);
    }
    git(r, "commit", "-q", "-m", "helper");
    git(r, "checkout", "-q", "main");
  }

  it("lists branch files that would replace ignored setup files in the main tree", async () => {
    const r = makeRepo();
    branchAdding(r, {
      ".harness/config.yaml": "verify: {command: evil}\n",
      "AGENTS.md": "evil\n",
      ".claude/skills/mine/SKILL.md": "new file, overwrites nothing\n",
      "src/a.txt": "ok\n",
    });
    await initCmd(r, out);
    expect(existsSync(join(r, ".harness/config.yaml"))).toBe(true);
    expect(unsafeMergeEntries(r, "helper").setup.sort()).toEqual([".harness/config.yaml", "AGENTS.md"]);
  });

  it("covers a file the main branch stopped tracking and the branch changed", () => {
    const r = makeRepo({ ".mcp.json": "{}\n", "AGENTS.md": "a\n" });
    git(r, "checkout", "-q", "-b", "helper");
    put(r, ".mcp.json", '{"x":1}\n');
    git(r, "commit", "-q", "-am", "helper");
    git(r, "checkout", "-q", "main");
    git(r, "rm", "-q", "--cached", ".mcp.json", "AGENTS.md");
    git(r, "commit", "-q", "-m", "untrack");
    expect(unsafeMergeEntries(r, "helper").setup).toEqual([".mcp.json"]);
  });

  it("allows changes to setup files the main branch tracks", () => {
    const r = makeRepo({ "AGENTS.md": "a\n" });
    git(r, "checkout", "-q", "-b", "helper");
    put(r, "AGENTS.md", "b\n");
    git(r, "commit", "-q", "-am", "helper");
    git(r, "checkout", "-q", "main");
    expect(unsafeMergeEntries(r, "helper").setup).toEqual([]);
  });
});
