import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "smol-toml";
import { initCmd, modeCmd } from "../src/cli.js";

const ENV_KEYS = ["HARNESS_HOME", "HARNESS_SKIP_MODEL_PROBE", "OPENCODE_API_KEY"];
const saved: Record<string, string | undefined> = {};
beforeEach(() => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  process.env.HARNESS_HOME = mkdtempSync(join(tmpdir(), "th-keephome-"));
  process.env.HARNESS_SKIP_MODEL_PROBE = "1";
  delete process.env.OPENCODE_API_KEY;
});
afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

const quiet = () => {};
function makeRepo(): string {
  const r = mkdtempSync(join(tmpdir(), "th-keep-"));
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: r });
  git("init", "-q", "-b", "main");
  git("commit", "-q", "--allow-empty", "-m", "init");
  return r;
}
function put(repo: string, rel: string, text: string): string {
  const file = join(repo, rel);
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, text);
  return file;
}
const codex = (r: string) => readFileSync(join(r, ".codex/config.toml"), "utf8");

describe("codex config keeps the user's text", () => {
  const HEAD = `# my codex settings
model = 'o3'   # pinned

[mcp_servers.other]
command = "y"
args = [
  "a", # first
]
`;
  const TAIL = `# about profiles
[profiles.fast]
model = "mini" # cheap
`;

  it("init and mode edit only the harness tables, idempotently", async () => {
    const r = makeRepo();
    put(r, ".codex/config.toml", `${HEAD}\n[mcp_servers.harness]\ncommand = "harness-mcp"\n[mcp_servers.harness.tools.dispatch]\nnote = "n"\n\n${TAIL}`);
    await initCmd(r, quiet);
    const first = codex(r);
    expect(first).toContain(HEAD);
    expect(first).toContain(TAIL);
    expect((parse(first) as any).mcp_servers.harness.tools.dispatch.note).toBe("n");
    await initCmd(r, quiet);
    expect(codex(r)).toBe(first);
    await modeCmd(r, "autonomous", quiet);
    expect(codex(r)).toContain(HEAD);
    expect(codex(r)).toContain(TAIL);
    expect((parse(codex(r)) as any).mcp_servers.harness.tools.merge.approval_mode).toBe("approve");
    await modeCmd(r, "supervised", quiet);
    expect(codex(r)).toBe(first);
  });

  it.each([
    ["inline table", '[mcp_servers]\nharness = { command = "keep" }\n'],
    ["dotted keys", 'mcp_servers.harness.command = "keep"\n'],
    ["table-like lines in a string", 'note = """\n[mcp_servers.harness]\nx = 1\n"""\n[mcp_servers.harness]\ncommand = "keep"\n'],
  ])("falls back to a full rewrite without losing values: %s", async (_name, text) => {
    const r = makeRepo();
    put(r, ".codex/config.toml", text);
    await initCmd(r, quiet);
    const cfg = parse(codex(r)) as any;
    expect(cfg.mcp_servers.harness.command).toBe("keep");
    expect(cfg.mcp_servers.harness.tools.status.approval_mode).toBe("approve");
    if (text.startsWith("note")) expect(cfg.note).toBe("[mcp_servers.harness]\nx = 1\n");
    const first = codex(r);
    await initCmd(r, quiet);
    expect(codex(r)).toBe(first);
  });
});

describe("init with a broken host file", () => {
  it.each([
    [".codex/config.toml", 'token = "sk-SECRET\n'],
    [".mcp.json", '{"token": sk-SECRET}'],
    [".claude/settings.local.json", '{"token": "sk-SECRET",}'],
  ])("names %s and writes nothing", async (rel, text) => {
    const r = makeRepo();
    const file = put(r, rel, text);
    const before = readdirSync(r).sort();
    const error = await initCmd(r, quiet).then(() => undefined, (e) => e);
    expect(error.code).toMatch(/^BAD_/);
    expect(error.message).toContain(rel);
    expect(error.message).not.toContain("SECRET");
    expect(readdirSync(r).sort()).toEqual(before);
    expect(readFileSync(file, "utf8")).toBe(text);
    expect(existsSync(join(r, ".harness"))).toBe(false);
  });
});

describe("init keeps an existing harness entry", () => {
  it("does not replace a custom command, args, env or other fields", async () => {
    const r = makeRepo();
    const entry = { command: "/opt/h/dist/mcp.js", args: ["--x"], env: { A: "1" }, extra: true };
    put(r, ".mcp.json", JSON.stringify({ mcpServers: { harness: entry } }));
    put(r, ".codex/config.toml", `[mcp_servers.harness]
command = "/opt/h/dist/mcp.js"
args = ["--x"]
required = false
supports_parallel_tool_calls = false
tool_timeout_sec = 9000
[mcp_servers.harness.env]
A = "1"
`);
    const lines: string[] = [];
    await initCmd(r, (l) => lines.push(l));
    expect(JSON.parse(readFileSync(join(r, ".mcp.json"), "utf8")).mcpServers.harness).toEqual(entry);
    const h = (parse(codex(r)) as any).mcp_servers.harness;
    expect(h).toMatchObject({
      command: "/opt/h/dist/mcp.js", args: ["--x"], env: { A: "1" },
      required: false, supports_parallel_tool_calls: false, tool_timeout_sec: 9000,
    });
    expect(lines.join("\n")).toContain("command '/opt/h/dist/mcp.js'");
  });

  it("fills in a missing command and forwards HARNESS_CLAUDE_BIN by name", async () => {
    const r = makeRepo();
    put(r, ".mcp.json", JSON.stringify({ mcpServers: { harness: { env: { A: "1" } } } }));
    await initCmd(r, quiet);
    expect(JSON.parse(readFileSync(join(r, ".mcp.json"), "utf8")).mcpServers.harness)
      .toEqual({ env: { A: "1" }, command: "harness-mcp" });
    expect((parse(codex(r)) as any).mcp_servers.harness.env_vars).toEqual(expect.arrayContaining(["HARNESS_CLAUDE_BIN", "HARNESS_HELPER_ENV"]));
  });
});
