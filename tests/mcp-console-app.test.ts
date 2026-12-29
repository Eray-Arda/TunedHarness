import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runMcpConsole } from "../src/mcp-console-app.js";

// The interactive console loop moved to `src/settings/app.ts` (tested in settings-app.test.ts);
// this file covers the plain print that `mcp-console-app.ts` keeps for a non-terminal output.

let dirs: string[] = [];
const saved: Record<string, string | undefined> = {};
let home: string;
let repo: string;

beforeEach(() => {
  for (const k of ["HARNESS_HOME", "BRAVE_API_KEY"]) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
  home = mkdtempSync(join(tmpdir(), "th-mcp-plain-home-"));
  dirs.push(home);
  process.env.HARNESS_HOME = home;
  const d = mkdtempSync(join(tmpdir(), "th-mcp-plain-"));
  dirs.push(d);
  repo = join(d, "repo");
  mkdirSync(repo);
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
  execFileSync("git", ["config", "user.name", "T"], { cwd: repo });
  execFileSync("git", ["config", "user.email", "t@example.com"], { cwd: repo });
  execFileSync("git", ["config", "commit.gpgsign", "false"], { cwd: repo });
  mkdirSync(join(repo, ".harness"), { recursive: true });
  writeFileSync(join(repo, ".gitignore"), ".harness/\n");
  execFileSync("git", ["add", ".gitignore"], { cwd: repo });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repo });
});

afterEach(() => {
  for (const k of ["HARNESS_HOME", "BRAVE_API_KEY"]) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function writeConfig(text: string): void {
  writeFileSync(join(repo, ".harness", "config.yaml"), text);
}

describe("runMcpConsole plain print", () => {
  it("prints the servers, roles and key states without a terminal, and never a key value", async () => {
    process.env.BRAVE_API_KEY = "plain-secret-value";
    writeConfig(`roles:
  coder: { profile: p }
profiles:
  p: { backend: anthropic, model: m }
helper:
  mcpServers:
    brave:
      command: npx
      env: [BRAVE_API_KEY]
`);
    const chunks: string[] = [];
    await runMcpConsole({
      repoRoot: repo,
      output: {
        columns: 100,
        write(s: string) {
          chunks.push(s);
          return true;
        },
      } as unknown as NodeJS.WriteStream,
    });
    const text = chunks.join("");
    expect(text).toContain("Helper MCP servers");
    expect(text).toContain("brave");
    expect(text).toContain("BRAVE_API_KEY");
    expect(text).toContain("✓");
    expect(text).not.toContain("plain-secret-value");
  });

  it("shows an error line when the config is invalid", async () => {
    writeConfig("roles:\n\tcoder: { profile: p }\n");
    const chunks: string[] = [];
    await runMcpConsole({
      repoRoot: repo,
      output: {
        columns: 100,
        write(s: string) {
          chunks.push(s);
          return true;
        },
      } as unknown as NodeJS.WriteStream,
    });
    const text = chunks.join("");
    expect(text).toContain("config.yaml");
  });
});
