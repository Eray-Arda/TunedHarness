import { afterEach, describe, expect, it } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { buildHelperLaunch, helperPath } from "../src/profiles.js";
import { removeTree } from "./remove-tree.js";

const dirs: string[] = [];
afterEach(() => { while (dirs.length) removeTree(dirs.pop()!); });
function tmp(): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), "th-path-")));
  dirs.push(d);
  return d;
}

describe("helperPath", () => {
  it("moves folders the sandbox hides behind the readable ones, keeping the order within each group", () => {
    const h = homedir();
    expect(helperPath([`${h}/.local/bin`, "/usr/local/bin", "/Volumes/x/bin", "/usr/bin"].join(":"), "/wt"))
      .toBe(["/usr/local/bin", "/usr/bin", `${h}/.local/bin`, "/Volumes/x/bin"].join(":"));
  });

  it("keeps folders inside the worktree in place", () => {
    const wt = join(homedir(), "repo", ".harness", "worktrees", "j1");
    expect(helperPath(`${wt}/node_modules/.bin:/usr/bin`, wt)).toBe(`${wt}/node_modules/.bin:/usr/bin`);
  });

  it("does not mistake a sibling with the same prefix for the worktree", () => {
    const wt = join(homedir(), "j1");
    expect(helperPath(`${wt}-other/bin:/usr/bin`, wt)).toBe(`/usr/bin:${wt}-other/bin`);
  });

  it("follows a link that leads into a hidden folder", () => {
    const link = join(tmp(), "tools");
    symlinkSync(homedir(), link);
    expect(helperPath(`${link}:/usr/bin`, "/wt")).toBe(`/usr/bin:${link}`);
  });
});

describe("buildHelperLaunch and PATH", () => {
  function launch(env: Record<string, string>, mcpServers = {}) {
    return buildHelperLaunch({
      profileName: "p", profile: { backend: "opencode-go", model: "m" } as any, role: "coder", worktree: "/wt",
      prompt: "x", effort: "high", env: { HARNESS_HOME: tmp(), OPENCODE_API_KEY: "k", ...env } as NodeJS.ProcessEnv,
      helper: { timeoutMinutes: 1, stallMinutes: 1, allowedDomains: [], web: true, allowLocalBinding: false, mcpServers } as any,
    });
  }
  const mixed = `${homedir()}/.local/bin:/usr/bin`;

  it("reorders the helper's PATH but gives MCP servers the original", () => {
    const l = launch({ PATH: mixed }, { brave: { command: "npx", args: [] }, cached: { command: "npx", args: [], cache: { ttlHours: 1, tools: {}, ignoreCaseArgs: [] } } });
    expect(l.env.PATH).toBe(`/usr/bin:${homedir()}/.local/bin`);
    const mcp = JSON.parse(readFileSync(l.args[l.args.indexOf("--mcp-config") + 1], "utf8")).mcpServers;
    expect(mcp.brave.env.PATH).toBe(mixed);
    expect(mcp.cached.env.PATH).toBe(mixed);
  });

  it("starts the same claude the original PATH would find", () => {
    const d = tmp();
    for (const name of ["first", "second"]) {
      mkdirSync(join(d, name));
      writeFileSync(join(d, name, "claude"), "#!/bin/sh\n");
      chmodSync(join(d, name, "claude"), name === "first" ? 0o644 : 0o755);
    }
    expect(launch({ PATH: `${d}/first:${d}/second` }).bin).toBe(join(d, "second", "claude"));
    expect(launch({ PATH: `${d}/first` }).bin).toBe("claude");
    expect(launch({ PATH: `${d}/second`, HARNESS_CLAUDE_BIN: "/x/claude" }).bin).toBe("/x/claude");
  });
});
