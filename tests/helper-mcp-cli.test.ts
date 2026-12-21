import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { buildProgram, mcpConsoleOrList } from "../src/cli.js";
import { loadConfig } from "../src/config.js";
import {
  mcpAddCmd,
  mcpKeySetCmd,
  mcpKeyUnsetCmd,
  mcpListCmd,
  mcpRemoveCmd,
  mcpRolesCmd,
  mcpTestCmd,
  type KeyInput,
  type KeyOutput,
} from "../src/helper-mcp/cli-commands.js";
import { readKeys } from "../src/helper-mcp/keys.js";

const ROOT = resolve(import.meta.dirname, "..");
const FAKE = join(ROOT, "tests", "fixtures", "fake-mcp-server.mjs");
const ENV_KEYS = [
  "HARNESS_HOME",
  "HARNESS_SKIP_MODEL_PROBE",
  "BRAVE_API_KEY",
  "CUSTOM_KEY",
  "SERVE_KEY",
  "TTY_KEY",
  "CLI_KEY",
  "NEVER_SET_KEY",
  "FAKE_MCP_EXIT_AT_START",
  "FAKE_PROBE_LEAK_SECRET",
  "FAKE_MCP_FAIL_LIST_ONCE",
];

let repo: string;
let home: string;
let dirs: string[] = [];
let lines: string[] = [];
const saved: Record<string, string | undefined> = {};
const out = (s: string) => lines.push(s);
const text = () => lines.join("\n");

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

function makeRepo(): string {
  const d = mkdtempSync(join(tmpdir(), "th-mcp-cli-"));
  dirs.push(d);
  const r = join(d, "repo");
  mkdirSync(r);
  git(r, "init", "-q", "-b", "main");
  git(r, "config", "user.name", "T");
  git(r, "config", "user.email", "t@example.com");
  git(r, "config", "commit.gpgsign", "false");
  mkdirSync(join(r, ".harness"), { recursive: true });
  writeFileSync(
    join(r, ".harness", "config.yaml"),
    `roles:
  coder: { profile: p }
  explorer: { profile: p, readOnly: true }
profiles:
  p: { backend: anthropic, model: m }
helper:
  mcpServers: {}
`,
  );
  git(r, "add", "-A");
  git(r, "commit", "-q", "-m", "init");
  return r;
}

function fakeStreams(inputText: string | null, isTTY: boolean) {
  const outputChunks: string[] = [];
  const input = (inputText === null ? new PassThrough() : Readable.from([inputText])) as unknown as KeyInput & {
    isTTY?: boolean;
    isRaw?: boolean;
    setRawMode?: (mode: boolean) => unknown;
  };
  input.isTTY = isTTY;
  if (isTTY) {
    input.isRaw = false;
    input.setRawMode = (mode: boolean) => {
      input.isRaw = mode;
      return input;
    };
  }
  const output = {
    isTTY,
    write(s: string) {
      outputChunks.push(s);
      return true;
    },
  } as unknown as KeyOutput;
  return { input, output, outputText: () => outputChunks.join("") };
}

function runCli(...args: string[]): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync(process.execPath, [join(ROOT, "dist", "cli.js"), ...args], {
    cwd: repo,
    encoding: "utf8",
    env: { ...process.env, HARNESS_HOME: home, HARNESS_SKIP_MODEL_PROBE: "1" },
  });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

beforeEach(() => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  home = mkdtempSync(join(tmpdir(), "th-mcp-cli-home-"));
  dirs.push(home);
  process.env.HARNESS_HOME = home;
  process.env.HARNESS_SKIP_MODEL_PROBE = "1";
  for (const k of ["BRAVE_API_KEY", "CUSTOM_KEY", "SERVE_KEY", "TTY_KEY", "CLI_KEY", "NEVER_SET_KEY", "FAKE_MCP_EXIT_AT_START", "FAKE_PROBE_LEAK_SECRET", "FAKE_MCP_FAIL_LIST_ONCE"]) {
    delete process.env[k];
  }
  repo = makeRepo();
  lines = [];
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("harness mcp CLI commands", { timeout: 30_000 }, () => {
  it("adds a command server and list prints it as text and JSON", async () => {
    await mcpAddCmd(
      repo,
      "custom",
      { command: ["npx", "-y", "x"], env: ["CUSTOM_KEY"], roles: ["coder"], cache: true },
      out,
    );
    expect(text()).toContain("CUSTOM_KEY");

    lines = [];
    const rows = await mcpListCmd(repo, { json: true }, out);
    const parsed = JSON.parse(text());
    const expected = [
      {
        name: "custom",
        commandText: "npx -y x",
        rolesText: "coder",
        keys: [{ name: "CUSTOM_KEY", set: false, source: null }],
        cache: true,
      },
    ];
    expect(parsed).toEqual(expected);
    expect(rows).toEqual(expected);

    lines = [];
    await mcpListCmd(repo, {}, out);
    expect(text()).toContain("custom");
    expect(text()).toContain("npx -y x");
    expect(text()).toContain("coder");
    expect(text()).toContain("CUSTOM_KEY: missing");
    expect(text()).toContain("cache: on");

    lines = [];
    await mcpListCmd(repo, {}, out);
    expect(text()).toContain("CUSTOM_KEY: missing");
  });

  it("adds a preset, reports missing keys and lists all roles by default", async () => {
    await mcpAddCmd(repo, "brave", { preset: "brave" }, out);
    expect(text()).toContain("harness mcp key set BRAVE_API_KEY");
    expect(text()).toContain("next helper launch");

    lines = [];
    await mcpListCmd(repo, {}, out);
    expect(text()).toContain("roles: all roles");
    expect(text()).toContain("BRAVE_API_KEY: missing");
    expect(text()).toContain("cache: on");
    expect(loadConfig(repo).helper.mcpServers.brave!.cache).toEqual({
      ttlHours: 168,
      tools: {},
      ignoreCaseArgs: [],
    });
  });

  it("rejects an existing name without --force and overwrites with --force", async () => {
    await mcpAddCmd(repo, "srv", { command: ["npx", "-y", "x"] }, out);
    lines = [];
    await expect(
      mcpAddCmd(repo, "srv", { command: ["node", "y.js"] }, out),
    ).rejects.toMatchObject({ code: "EXISTS" });
    expect(loadConfig(repo).helper.mcpServers.srv!.command).toBe("npx");

    await mcpAddCmd(repo, "srv", { command: ["node", "y.js"], force: true }, out);
    expect(loadConfig(repo).helper.mcpServers.srv!.command).toBe("node");
  });

  it("rejects preset plus command, neither, and an unknown preset", async () => {
    await expect(
      mcpAddCmd(repo, "x", { preset: "brave", command: ["npx"] }, out),
    ).rejects.toMatchObject({ code: "BAD_ARGS" });
    await expect(mcpAddCmd(repo, "x", {}, out)).rejects.toMatchObject({ code: "BAD_ARGS" });
    await expect(
      mcpAddCmd(repo, "x", { preset: "nope" }, out),
    ).rejects.toMatchObject({ code: "BAD_ARGS" });
  });

  it("key set reads one line from stdin, stores it, and never prints the value", async () => {
    await mcpAddCmd(repo, "srv", { command: [process.execPath, FAKE], env: ["SERVE_KEY"] }, out);
    lines = [];
    const streams = fakeStreams("supersecret\n", false);
    await mcpKeySetCmd("SERVE_KEY", out, { input: streams.input, output: streams.output });
    expect(readKeys(process.env)).toEqual({ SERVE_KEY: "supersecret" });
    expect(text() + streams.outputText()).not.toContain("supersecret");

    lines = [];
    await mcpListCmd(repo, {}, out);
    expect(text()).toContain("SERVE_KEY: set (store)");
    expect(text()).not.toContain("supersecret");

    lines = [];
    await mcpListCmd(repo, { json: true }, out);
    expect(JSON.parse(text())[0].keys).toEqual([
      { name: "SERVE_KEY", set: true, source: "store" },
    ]);
    expect(text()).not.toContain("supersecret");

    mcpKeyUnsetCmd("SERVE_KEY", out);
    expect(readKeys(process.env)).toEqual({});
    lines = [];
    await mcpListCmd(repo, {}, out);
    expect(text()).toContain("SERVE_KEY: missing");
  });

  it("key set on a TTY prompts without echoing the value or raw mode left on", async () => {
    const input = new PassThrough() as unknown as KeyInput & {
      isTTY?: boolean;
      isRaw?: boolean;
      setRawMode?: (mode: boolean) => unknown;
    };
    input.isTTY = true;
    input.isRaw = false;
    const rawModes: boolean[] = [];
    input.setRawMode = (mode: boolean) => {
      input.isRaw = mode;
      rawModes.push(mode);
      return input;
    };
    const outputChunks: string[] = [];
    const output = {
      isTTY: true,
      write(s: string) {
        outputChunks.push(s);
        return true;
      },
    } as unknown as KeyOutput;

    lines = [];
    const pending = mcpKeySetCmd("TTY_KEY", out, { input, output });
    (input as unknown as PassThrough).write("topsecret\r");
    await pending;

    expect(readKeys(process.env)).toEqual({ TTY_KEY: "topsecret" });
    expect(rawModes[0]).toBe(true);
    expect(rawModes[rawModes.length - 1]).toBe(false);
    expect(outputChunks.join("")).not.toContain("topsecret");
    expect(text() + outputChunks.join("")).not.toContain("topsecret");
  });

  it("roles sets roles, no roles restores all roles, remove deletes the server", async () => {
    await mcpAddCmd(repo, "srv", { command: ["npx"] }, out);
    mcpRolesCmd(repo, "srv", ["coder", "explorer"], out);
    expect(loadConfig(repo).helper.mcpServers.srv!.roles).toEqual(["coder", "explorer"]);
    mcpRolesCmd(repo, "srv", undefined, out);
    expect(loadConfig(repo).helper.mcpServers.srv!.roles).toBeUndefined();
    expect(() => mcpRolesCmd(repo, "missing", ["coder"], out)).toThrow(/not found/i);

    mcpRemoveCmd(repo, "srv", out);
    expect(loadConfig(repo).helper.mcpServers.srv).toBeUndefined();
    expect(() => mcpRemoveCmd(repo, "srv", out)).toThrow(/not found/i);
  });

  it("test prints the fake server's tools and is ok; failures print the stage and stderr tail", async () => {
    await mcpAddCmd(repo, "fake", { command: [process.execPath, FAKE] }, out);
    lines = [];
    const ok = await mcpTestCmd(repo, "fake", out);
    expect(ok.ok).toBe(true);
    expect(text()).toContain("search");

    await mcpAddCmd(
      repo,
      "broken",
      { command: [process.execPath, FAKE], env: ["FAKE_MCP_EXIT_AT_START"] },
      out,
    );
    process.env.FAKE_MCP_EXIT_AT_START = "1";
    lines = [];
    const bad = await mcpTestCmd(repo, "broken", out);
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.stage).toBe("initialize");
    expect(text()).toContain("initialize");
    expect(text()).toContain("fake-mcp-server: exiting at start");

    await mcpAddCmd(repo, "keyless", { command: [process.execPath, FAKE], env: ["NEVER_SET_KEY"] }, out);
    lines = [];
    const missing = await mcpTestCmd(repo, "keyless", out);
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.stage).toBe("missing-keys");
    expect(text()).toContain("NEVER_SET_KEY");
    expect(text()).toContain("harness mcp key set NEVER_SET_KEY");

    await expect(mcpTestCmd(repo, "nope", out)).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("test redacts configured key values from success and failure output", async () => {
    const secret = "cli-s3cr3t-value";
    process.env.FAKE_PROBE_LEAK_SECRET = secret;
    await mcpAddCmd(
      repo,
      "leaky",
      { command: [process.execPath, FAKE], env: ["FAKE_PROBE_LEAK_SECRET"] },
      out,
    );
    lines = [];
    const ok = await mcpTestCmd(repo, "leaky", out);
    expect(ok.ok).toBe(true);
    expect(text()).toContain("leak-[redacted]");
    expect(text()).not.toContain(secret);
    expect(JSON.stringify(ok)).not.toContain(secret);

    const dir = mkdtempSync(join(tmpdir(), "th-mcp-cli-leak-"));
    dirs.push(dir);
    process.env.FAKE_MCP_FAIL_LIST_ONCE = join(dir, "fail-once");
    await mcpAddCmd(
      repo,
      "leaky-fail",
      {
        command: [process.execPath, FAKE],
        env: ["FAKE_PROBE_LEAK_SECRET", "FAKE_MCP_FAIL_LIST_ONCE"],
      },
      out,
    );
    lines = [];
    const bad = await mcpTestCmd(repo, "leaky-fail", out);
    expect(bad.ok).toBe(false);
    if (!bad.ok) {
      expect(bad.stage).toBe("listTools");
      expect(bad.message).toContain("[redacted]");
      expect(bad.stderrTail).toContain("[redacted]");
    }
    expect(text()).toContain("injected tools/list failure");
    expect(text()).toContain("[redacted]");
    expect(text()).not.toContain(secret);
    expect(JSON.stringify(bad)).not.toContain(secret);
  });

  it("manages existing legacy-named entries through the CLI commands", async () => {
    writeFileSync(
      join(repo, ".harness", "config.yaml"),
      `roles:
  coder: { profile: p }
  explorer: { profile: p, readOnly: true }
profiles:
  p: { backend: anthropic, model: m }
helper:
  mcpServers:
    Legacy.Server:
      command: npx
      args: ["-y", "legacy@1"]
    harness:
      command: npx
`,
    );
    mcpRolesCmd(repo, "Legacy.Server", ["coder"], out);
    expect(loadConfig(repo).helper.mcpServers["Legacy.Server"]!.roles).toEqual(["coder"]);

    await expect(
      mcpAddCmd(repo, "Legacy.Server", { command: ["node", "new.js"] }, out),
    ).rejects.toMatchObject({ code: "EXISTS" });

    await mcpAddCmd(repo, "harness", { command: ["node", "harness.js"], force: true }, out);
    expect(loadConfig(repo).helper.mcpServers.harness!.command).toBe("node");

    await expect(
      mcpAddCmd(repo, "New.Bad", { command: ["node"] }, out),
    ).rejects.toMatchObject({ code: "BAD_ARGS" });

    mcpRemoveCmd(repo, "Legacy.Server", out);
    expect(loadConfig(repo).helper.mcpServers["Legacy.Server"]).toBeUndefined();
    expect(loadConfig(repo).helper.mcpServers.harness).toBeDefined();
  });

  it("registers the mcp commands and exports mcpConsoleOrList", () => {
    const mcp = buildProgram().commands.find((c) => c.name() === "mcp");
    expect(mcp).toBeDefined();
    expect(mcp!.commands.map((c) => c.name())).toEqual(
      expect.arrayContaining(["list", "add", "remove", "test", "roles", "key"]),
    );
    const key = mcp!.commands.find((c) => c.name() === "key")!;
    expect(key.commands.map((c) => c.name())).toEqual(expect.arrayContaining(["set", "unset"]));
    expect(typeof mcpConsoleOrList).toBe("function");
  });
});

describe("dist harness mcp CLI", { timeout: 30_000 }, () => {
  it("bare mcp on a non-TTY lists; add/list/roles/remove work through argv", () => {
    const empty = runCli("mcp");
    expect(empty.status).toBe(0);
    expect(empty.stdout).toMatch(/No helper MCP servers/);

    const add = runCli("mcp", "add", "custom", "--", "npx", "-y", "x");
    expect(add.status).toBe(0);
    expect(add.stdout).toContain("custom");

    const listed = runCli("mcp", "list", "--json");
    expect(listed.status).toBe(0);
    expect(JSON.parse(listed.stdout)).toEqual([
      {
        name: "custom",
        commandText: "npx -y x",
        rolesText: "all roles",
        keys: [],
        cache: false,
      },
    ]);

    const duplicate = runCli("mcp", "add", "custom", "--", "npx", "-y", "x");
    expect(duplicate.status).toBe(1);
    expect(duplicate.stderr).toContain("EXISTS");

    const roles = runCli("mcp", "roles", "custom", "coder", "explorer");
    expect(roles.status).toBe(0);
    expect(JSON.parse(runCli("mcp", "list", "--json").stdout)[0].rolesText).toBe("coder, explorer");

    const all = runCli("mcp", "roles", "custom");
    expect(all.status).toBe(0);
    expect(JSON.parse(runCli("mcp", "list", "--json").stdout)[0].rolesText).toBe("all roles");

    const removed = runCli("mcp", "remove", "custom");
    expect(removed.status).toBe(0);
    expect(JSON.parse(runCli("mcp", "list", "--json").stdout)).toEqual([]);
  });

  it("key set from stdin stores the value without printing it", () => {
    expect(runCli("mcp", "add", "keyed", "--env", "CLI_KEY", "--", "npx", "-y", "x").status).toBe(0);
    const set = spawnSync(process.execPath, [join(ROOT, "dist", "cli.js"), "mcp", "key", "set", "CLI_KEY"], {
      cwd: repo,
      encoding: "utf8",
      input: "cli-supersecret\n",
      env: { ...process.env, HARNESS_HOME: home },
    });
    expect(set.status).toBe(0);
    expect(set.stdout + set.stderr).not.toContain("cli-supersecret");
    const listed = runCli("mcp", "list", "--json");
    expect(listed.stdout).not.toContain("cli-supersecret");
    expect(JSON.parse(listed.stdout)[0].keys).toEqual([
      { name: "CLI_KEY", set: true, source: "store" },
    ]);
    expect(runCli("mcp", "key", "unset", "CLI_KEY").status).toBe(0);
    expect(JSON.parse(runCli("mcp", "list", "--json").stdout)[0].keys).toEqual([
      { name: "CLI_KEY", set: false, source: null },
    ]);
  });

  it("test exits 0 and prints a tool name on success, 1 on failure", () => {
    expect(runCli("mcp", "add", "fake", "--", process.execPath, FAKE).status).toBe(0);
    const ok = runCli("mcp", "test", "fake");
    expect(ok.status).toBe(0);
    expect(ok.stdout).toContain("search");

    expect(
      runCli("mcp", "add", "keyless", "--env", "NEVER_SET_KEY", "--", process.execPath, FAKE).status,
    ).toBe(0);
    const bad = runCli("mcp", "test", "keyless");
    expect(bad.status).toBe(1);
    expect(bad.stdout).toContain("missing-keys");
    expect(bad.stdout).toContain("NEVER_SET_KEY");
  });
});
