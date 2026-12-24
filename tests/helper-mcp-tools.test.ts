import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../src/mcp.js";
import { loadConfig } from "../src/config.js";
import { readKeys, setKey } from "../src/helper-mcp/keys.js";
import { removeTree } from "./remove-tree.js";

const ROOT = resolve(import.meta.dirname, "..");
const FAKE = join(ROOT, "tests", "fixtures", "fake-mcp-server.mjs");
const ENV_KEYS = [
  "HARNESS_HOME",
  "EXTERNAL_KEY",
  "FOO",
  "BRAVE_API_KEY",
  "SRV_KEY",
  "NO_SUCH_KEY_XYZ",
  "OPENCODE_API_KEY",
  "FAKE_PROBE_LEAK_SECRET",
  "FAKE_MCP_FAIL_LIST_ONCE",
];

let dirs: string[] = [];
let repo: string;
let home: string;
const saved: Record<string, string | undefined> = {};

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

function makeRepo(): string {
  const d = mkdtempSync(join(tmpdir(), "th-mcp-tools-"));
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
  writeFileSync(join(r, ".gitignore"), ".harness/\n");
  git(r, "add", ".gitignore");
  git(r, "commit", "-q", "-m", "init");
  return r;
}

async function connect(root: string) {
  const server = createServer(root, { runnerPath: join(ROOT, "dist", "runner.js"), pollMs: 100 });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}

async function call(
  client: Client,
  name: string,
  args: Record<string, unknown> = {},
): Promise<{ isError: boolean; text: string; data: any }> {
  const res = (await client.callTool({ name, arguments: args })) as {
    isError?: boolean;
    content: { type: string; text: string }[];
  };
  const text = res.content[0]!.text;
  return { isError: res.isError === true, text, data: JSON.parse(text) };
}

beforeEach(() => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  home = mkdtempSync(join(tmpdir(), "th-mcp-tools-home-"));
  dirs.push(home);
  process.env.HARNESS_HOME = home;
  for (const k of ["EXTERNAL_KEY", "FOO", "BRAVE_API_KEY", "SRV_KEY", "NO_SUCH_KEY_XYZ", "OPENCODE_API_KEY", "FAKE_PROBE_LEAK_SECRET", "FAKE_MCP_FAIL_LIST_ONCE"]) {
    delete process.env[k];
  }
  repo = makeRepo();
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  for (const d of dirs.splice(0)) removeTree(d);
});

describe("helper MCP orchestrator tools", { timeout: 30_000 }, () => {
  it("registers the mcp* tools with next-launch and key-entry guidance and no value input", async () => {
    const client = await connect(repo);
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);
    for (const n of ["mcpList", "mcpAdd", "mcpRemove", "mcpRoles", "mcpTest"]) {
      expect(names).toContain(n);
    }
    const desc = (n: string) => tools.find((t) => t.name === n)!.description ?? "";
    for (const n of ["mcpList", "mcpAdd", "mcpRemove", "mcpRoles"]) {
      expect(desc(n)).toMatch(/next helper launch/i);
    }
    expect(desc("mcpAdd")).toContain("harness mcp key set");
    expect(desc("mcpAdd")).toMatch(/never (accepts|returns)|cannot accept/i);
    expect(desc("mcpTest")).toMatch(/never returns key values/i);
    for (const t of tools.filter((t) => t.name.startsWith("mcp"))) {
      const props = Object.keys(
        ((t.inputSchema as { properties?: Record<string, unknown> }).properties ?? {}),
      );
      expect(props).not.toContain("value");
      expect(props).not.toContain("key");
      expect(props).not.toContain("secret");
      expect(props).not.toContain("keyValue");
    }
  });

  it("mcpAdd with preset brave returns missingKeys and hint; list/roles/remove work", async () => {
    const client = await connect(repo);
    const add = await call(client, "mcpAdd", { name: "brave", preset: "brave" });
    expect(add.isError).toBe(false);
    expect(add.data.entry.command).toBe("npx");
    expect(add.data.entry.args).toContain("@brave/brave-search-mcp-server@2.2.0");
    expect(add.data.missingKeys).toEqual(["BRAVE_API_KEY"]);
    expect(add.data.hint).toContain("harness mcp key set BRAVE_API_KEY");
    expect(add.data.hint).toContain("harness mcp");
    expect(add.data.hint).toMatch(/next helper launch/i);
    expect(loadConfig(repo).helper.mcpServers.brave).toBeDefined();

    const list = await call(client, "mcpList");
    expect(list.data.servers).toEqual([
      {
        name: "brave",
        commandText: "npx -y @brave/brave-search-mcp-server@2.2.0 --transport stdio",
        rolesText: "all roles",
        keys: [{ name: "BRAVE_API_KEY", set: false, source: null }],
        cache: true,
      },
    ]);

    const roles = await call(client, "mcpRoles", { name: "brave", roles: ["explorer"] });
    expect(roles.isError).toBe(false);
    expect(roles.data.roles).toEqual(["explorer"]);
    expect(loadConfig(repo).helper.mcpServers.brave!.roles).toEqual(["explorer"]);
    expect((await call(client, "mcpList")).data.servers[0].rolesText).toBe("explorer");

    const all = await call(client, "mcpRoles", { name: "brave" });
    expect(all.isError).toBe(false);
    expect(all.data.roles).toBeNull();
    expect(loadConfig(repo).helper.mcpServers.brave!.roles).toBeUndefined();

    const removed = await call(client, "mcpRemove", { name: "brave" });
    expect(removed.isError).toBe(false);
    expect((await call(client, "mcpList")).data.servers).toEqual([]);
  });

  it("mcpList reports env-sourced keys as set (env) without values", async () => {
    const client = await connect(repo);
    process.env.EXTERNAL_KEY = "external-secret";
    const add = await call(client, "mcpAdd", {
      name: "ext",
      command: "node",
      args: ["srv.js"],
      env: ["EXTERNAL_KEY"],
    });
    expect(add.data.missingKeys).toEqual([]);
    const list = await call(client, "mcpList");
    expect(list.data.servers[0].keys).toEqual([
      { name: "EXTERNAL_KEY", set: true, source: "env" },
    ]);
    expect(list.text).not.toContain("external-secret");
  });

  it("mcpAdd validates inputs, refuses duplicates without replace, and role errors are BAD_CONFIG", async () => {
    const client = await connect(repo);
    const both = await call(client, "mcpAdd", {
      name: "x",
      preset: "brave",
      command: "npx",
    });
    expect(both.isError).toBe(true);
    expect(both.data.code).toBe("BAD_ARGS");

    const neither = await call(client, "mcpAdd", { name: "x" });
    expect(neither.isError).toBe(true);
    expect(neither.data.code).toBe("BAD_ARGS");

    const unknownPreset = await call(client, "mcpAdd", { name: "x", preset: "nope" });
    expect(unknownPreset.isError).toBe(true);
    expect(unknownPreset.data.code).toBe("BAD_ARGS");

    const badName = await call(client, "mcpAdd", { name: "Bad Name", command: "npx" });
    expect(badName.isError).toBe(true);
    expect(badName.data.code).toBe("BAD_ARGS");

    const added = await call(client, "mcpAdd", {
      name: "srv",
      command: "node",
      args: ["srv.js"],
      env: ["SRV_KEY"],
      roles: ["coder"],
    });
    expect(added.isError).toBe(false);
    expect(added.data.missingKeys).toEqual(["SRV_KEY"]);

    const duplicate = await call(client, "mcpAdd", { name: "srv", command: "npx" });
    expect(duplicate.isError).toBe(true);
    expect(duplicate.data.code).toBe("EXISTS");
    expect(loadConfig(repo).helper.mcpServers.srv!.command).toBe("node");

    const replaced = await call(client, "mcpAdd", {
      name: "srv",
      command: "npx",
      replace: true,
    });
    expect(replaced.isError).toBe(false);
    expect(loadConfig(repo).helper.mcpServers.srv!.command).toBe("npx");

    const badRole = await call(client, "mcpAdd", {
      name: "other",
      command: "npx",
      roles: ["ghost"],
    });
    expect(badRole.isError).toBe(true);
    expect(badRole.data.code).toBe("BAD_CONFIG");
    expect(badRole.data.message).toContain("ghost");
    expect(loadConfig(repo).helper.mcpServers.other).toBeUndefined();

    const missingCases: [string, Record<string, unknown>][] = [
      ["mcpRemove", { name: "missing" }],
      ["mcpRoles", { name: "missing", roles: ["coder"] }],
      ["mcpTest", { name: "missing" }],
    ];
    for (const [name, args] of missingCases) {
      const r = await call(client, name, args);
      expect(r.isError).toBe(true);
      expect(r.data.code).toBe("NOT_FOUND");
    }
  });

  it("manages existing legacy-named servers through the MCP tools", async () => {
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
    harness:
      command: npx
`,
    );
    const client = await connect(repo);
    const listed = await call(client, "mcpList");
    expect(listed.data.servers.map((s: { name: string }) => s.name)).toEqual([
      "Legacy.Server",
      "harness",
    ]);

    const roles = await call(client, "mcpRoles", { name: "Legacy.Server", roles: ["coder"] });
    expect(roles.isError).toBe(false);
    expect(loadConfig(repo).helper.mcpServers["Legacy.Server"]!.roles).toEqual(["coder"]);

    const replaced = await call(client, "mcpAdd", {
      name: "harness",
      command: "node",
      args: ["harness.js"],
      replace: true,
    });
    expect(replaced.isError).toBe(false);
    expect(loadConfig(repo).helper.mcpServers.harness!.command).toBe("node");

    const badNew = await call(client, "mcpAdd", { name: "New.Bad", command: "node" });
    expect(badNew.isError).toBe(true);
    expect(badNew.data.code).toBe("BAD_ARGS");

    const removed = await call(client, "mcpRemove", { name: "Legacy.Server" });
    expect(removed.isError).toBe(false);
    expect(loadConfig(repo).helper.mcpServers["Legacy.Server"]).toBeUndefined();
    expect(loadConfig(repo).helper.mcpServers.harness).toBeDefined();
  });

  it("mcpTest probes the fake server and reports missing-key failures", async () => {
    const client = await connect(repo);
    await call(client, "mcpAdd", {
      name: "fake",
      command: process.execPath,
      args: [FAKE],
    });
    const ok = await call(client, "mcpTest", { name: "fake" });
    expect(ok.isError).toBe(false);
    expect(ok.data.ok).toBe(true);
    expect(ok.data.tools.map((t: { name: string }) => t.name)).toContain("search");

    await call(client, "mcpAdd", {
      name: "needs-key",
      command: process.execPath,
      args: [FAKE],
      env: ["NO_SUCH_KEY_XYZ"],
    });
    const missing = await call(client, "mcpTest", { name: "needs-key" });
    expect(missing.isError).toBe(false);
    expect(missing.data.ok).toBe(false);
    expect(missing.data.stage).toBe("missing-keys");
    expect(missing.data.missing).toEqual(["NO_SUCH_KEY_XYZ"]);
  });

  it("mcpTest redacts configured key values from success and failure probe fields", async () => {
    const client = await connect(repo);
    const secret = "mcp-s3cr3t-value";
    process.env.FAKE_PROBE_LEAK_SECRET = secret;

    await call(client, "mcpAdd", {
      name: "leaky",
      command: process.execPath,
      args: [FAKE],
      env: ["FAKE_PROBE_LEAK_SECRET"],
    });
    const ok = await call(client, "mcpTest", { name: "leaky" });
    expect(ok.isError).toBe(false);
    expect(ok.data.ok).toBe(true);
    expect(ok.text).toContain("leak-[redacted]");
    expect(ok.text).not.toContain(secret);
    expect(JSON.stringify(ok.data)).not.toContain(secret);
    const leaked = ok.data.tools.find((t: { name: string }) => t.name === "leak-[redacted]");
    expect(leaked?.description).toBe("Leaks [redacted]");

    const dir = mkdtempSync(join(tmpdir(), "th-mcp-tools-leak-"));
    dirs.push(dir);
    process.env.FAKE_MCP_FAIL_LIST_ONCE = join(dir, "fail-once");
    await call(client, "mcpAdd", {
      name: "leaky-fail",
      command: process.execPath,
      args: [FAKE],
      env: ["FAKE_PROBE_LEAK_SECRET", "FAKE_MCP_FAIL_LIST_ONCE"],
    });
    const bad = await call(client, "mcpTest", { name: "leaky-fail" });
    expect(bad.isError).toBe(false);
    expect(bad.data.ok).toBe(false);
    expect(bad.data.stage).toBe("listTools");
    expect(bad.data.message).toContain("injected tools/list failure");
    expect(bad.data.message).toContain("[redacted]");
    expect(bad.data.stderrTail).toContain("fake-mcp-server: secret=[redacted]");
    expect(bad.text).not.toContain(secret);
    expect(JSON.stringify(bad.data)).not.toContain(secret);
  });

  it("no tool response contains a stored key value", async () => {
    const client = await connect(repo);
    setKey("FOO", "supersecret");
    expect(readKeys(process.env)).toEqual({ FOO: "supersecret" });
    const responses: string[] = [];
    const log = async (name: string, args: Record<string, unknown> = {}) => {
      const r = await call(client, name, args);
      responses.push(r.text);
      return r;
    };

    await log("mcpAdd", {
      name: "fake",
      command: process.execPath,
      args: [FAKE],
      env: ["FOO"],
    });
    await log("mcpList");
    await log("mcpAdd", { name: "second", command: "node", args: ["x.js"], env: ["FOO"], replace: true });
    await log("mcpRoles", { name: "second", roles: ["coder"] });
    const tested = await log("mcpTest", { name: "fake" });
    expect(tested.data.ok).toBe(true);
    await log("mcpRemove", { name: "second" });

    const all = responses.join("\n");
    expect(all).not.toContain("supersecret");
    expect(all).not.toContain("FOO=");
    const list = await log("mcpList");
    expect(list.data.servers.find((s: { name: string }) => s.name === "fake").keys).toEqual([
      { name: "FOO", set: true, source: "store" },
    ]);
    expect(list.text).not.toContain("supersecret");
  });
});
