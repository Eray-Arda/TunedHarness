import { describe, it, expect, afterEach } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config.js";
import { DEFAULT_CONFIG_YAML } from "./fixtures/default-config.js";
import { HarnessError } from "../src/errors.js";
import {
  listServers,
  removeServer,
  setServerRoles,
  upsertServer,
  validServerName,
} from "../src/helper-mcp/config-edit.js";
import { parseCommandLine } from "../src/helper-mcp/command-line.js";
import { PRESETS, findPreset } from "../src/helper-mcp/presets.js";

const dirs: string[] = [];
const children: ChildProcess[] = [];

afterEach(() => {
  for (const child of children.splice(0)) {
    try {
      child.kill("SIGKILL");
    } catch {
      /* already gone */
    }
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeRepo(yaml: string): string {
  const dir = mkdtempSync(join(tmpdir(), "harness-mcp-edit-"));
  dirs.push(dir);
  mkdirSync(join(dir, ".harness"), { recursive: true });
  writeFileSync(join(dir, ".harness", "config.yaml"), yaml);
  return dir;
}

function configPath(repo: string): string {
  return join(repo, ".harness", "config.yaml");
}

function lockPath(repo: string): string {
  return join(repo, ".harness", "config.yaml.lock");
}

function codeOf(fn: () => unknown): HarnessError {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(HarnessError);
    return e as HarnessError;
  }
  throw new Error("expected throw");
}

async function waitFor(cond: () => boolean, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const COMMENTED_CONFIG = `# top-level comment survives edits
maxParallel: 2
roles:
  coder:
    profile: go
  explorer:
    profile: go
    readOnly: true
profiles:
  go:
    backend: opencode-go
    model: m1
helper:
  # helper comment survives edits
  timeoutMinutes: 45
  mcpServers:
    # existing server comment
    existing:
      command: npx
      args:
        - -y
        - pkg@1
      env:
        - EXISTING_API_KEY
`;

describe("helper MCP config editing", () => {
  it("preserves comments above and inside helper on add and remove", () => {
    const repo = makeRepo(COMMENTED_CONFIG);

    upsertServer(repo, "added", {
      command: "npx",
      args: ["-y", "added@1"],
      env: ["ADDED_KEY"],
      roles: ["coder"],
    });

    const afterAdd = readFileSync(configPath(repo), "utf8");
    expect(afterAdd).toContain("# top-level comment survives edits\n");
    expect(afterAdd).toContain("  # helper comment survives edits\n  timeoutMinutes: 45\n");
    expect(afterAdd).toContain("    # existing server comment\n    existing:\n");
    expect(afterAdd).toMatch(/\n    added:\n/);

    const cfg = loadConfig(repo);
    expect(cfg.helper.mcpServers.existing).toEqual({
      command: "npx",
      args: ["-y", "pkg@1"],
      env: ["EXISTING_API_KEY"],
    });
    expect(cfg.helper.mcpServers.added).toEqual({
      command: "npx",
      args: ["-y", "added@1"],
      env: ["ADDED_KEY"],
      roles: ["coder"],
    });

    removeServer(repo, "added");
    expect(readFileSync(configPath(repo), "utf8")).toBe(COMMENTED_CONFIG);
    expect(existsSync(lockPath(repo))).toBe(false);
  });

  it("restores configs with no mcpServers, no helper, or an empty flow mcpServers", () => {
    const withoutServers = `maxParallel: 2
roles:
  coder:
    profile: go
profiles:
  go:
    backend: opencode-go
    model: m1
helper:
  # timeout comment stays
  timeoutMinutes: 15
`;
    const r1 = makeRepo(withoutServers);
    upsertServer(r1, "added", { command: "npx", args: ["-y", "x@1"] });
    expect(readFileSync(configPath(r1), "utf8")).toContain("# timeout comment stays");
    removeServer(r1, "added");
    expect(readFileSync(configPath(r1), "utf8")).toBe(withoutServers);

    const withoutHelper = `maxParallel: 2
roles:
  coder:
    profile: go
profiles:
  go:
    backend: opencode-go
    model: m1
`;
    const r2 = makeRepo(withoutHelper);
    upsertServer(r2, "added", { command: "npx", args: ["-y", "x@1"] });
    removeServer(r2, "added");
    expect(readFileSync(configPath(r2), "utf8")).toBe(withoutHelper);

    const emptyFlowMap = `${withoutServers}  mcpServers: {}
`;
    const r3 = makeRepo(emptyFlowMap);
    upsertServer(r3, "added", { command: "npx", args: ["-y", "x@1"] });
    removeServer(r3, "added");
    expect(readFileSync(configPath(r3), "utf8")).toBe(emptyFlowMap);
  });

  it("adds helper and mcpServers when absent and leaves other config intact", () => {
    const repo = makeRepo(DEFAULT_CONFIG_YAML);
    upsertServer(repo, "brave", findPreset("brave")!.entry);

    const text = readFileSync(configPath(repo), "utf8");
    expect(text).toContain("mcpServers:");
    expect(text).toContain("# extra MCP servers given to every helper");
    expect(text).toContain("# roles also accept");

    const cfg = loadConfig(repo);
    expect(cfg.roles.coder!.profile).toBe("go-deepseek");
    expect(cfg.profiles["go-deepseek"]!.model).toBe("deepseek-v4.1-flash");
    expect(cfg.helper.mcpServers.brave).toEqual({
      command: "npx",
      args: ["-y", "@brave/brave-search-mcp-server@2.2.0", "--transport", "stdio"],
      env: ["BRAVE_API_KEY"],
      cache: { ttlHours: 168, tools: {}, ignoreCaseArgs: [] },
    });
  });

  it("concurrent upserts both land", async () => {
    const repo = makeRepo(COMMENTED_CONFIG);
    const childConfig = `${COMMENTED_CONFIG}    child:
      command: npx
      args:
        - -y
        - child@1
`;
    const nextConfig = join(repo, "child-next.yaml");
    writeFileSync(nextConfig, childConfig);
    const ready = join(repo, ".child-ready");
    const release = join(repo, ".child-release");

    // A second writer that takes the same lock, waits until the parent tries to write, then
    // updates the config while holding the lock and releases it.
    const childScript = `
const fs = require("node:fs");
const [lock, ready, release, config, nextConfig] = process.argv.slice(1);
const tmp = lock + "." + process.pid + ".tmp";
fs.writeFileSync(tmp, String(process.pid));
fs.linkSync(tmp, lock);
fs.unlinkSync(tmp);
fs.writeFileSync(ready, "");
(async () => {
  while (!fs.existsSync(release)) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  await new Promise((resolve) => setTimeout(resolve, 150));
  const content = fs.readFileSync(nextConfig, "utf8");
  const out = config + "." + process.pid + ".tmp";
  fs.writeFileSync(out, content);
  fs.renameSync(out, config);
  fs.unlinkSync(lock);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
`;
    const child = spawn(
      process.execPath,
      ["-e", childScript, lockPath(repo), ready, release, configPath(repo), nextConfig],
      { stdio: "ignore" },
    );
    children.push(child);
    const exited = new Promise<number | null>((resolve) => {
      child.on("exit", (code) => resolve(code));
    });

    await waitFor(() => existsSync(ready));
    writeFileSync(release, "");
    upsertServer(repo, "parent", { command: "node", args: ["parent.js"], env: ["PARENT_KEY"] });

    expect(await exited).toBe(0);
    expect(existsSync(lockPath(repo))).toBe(false);

    const names = listServers(repo).map((s) => s.name);
    expect(names).toEqual(["existing", "child", "parent"]);
    const cfg = loadConfig(repo);
    expect(cfg.helper.mcpServers.child).toEqual({ command: "npx", args: ["-y", "child@1"] });
    expect(cfg.helper.mcpServers.parent).toEqual({
      command: "node",
      args: ["parent.js"],
      env: ["PARENT_KEY"],
    });
    expect(readFileSync(configPath(repo), "utf8")).toContain("# helper comment survives edits");
  });

  it("rejects an unknown or empty role without writing", () => {
    const repo = makeRepo(COMMENTED_CONFIG);

    const unknown = codeOf(() =>
      upsertServer(repo, "added", { command: "npx", roles: ["nope"] }),
    );
    expect(unknown.code).toBe("BAD_CONFIG");
    expect(unknown.message).toContain("nope");
    expect(readFileSync(configPath(repo), "utf8")).toBe(COMMENTED_CONFIG);

    const empty = codeOf(() => upsertServer(repo, "added", { command: "npx", roles: [] }));
    expect(empty.code).toBe("BAD_CONFIG");
    expect(readFileSync(configPath(repo), "utf8")).toBe(COMMENTED_CONFIG);
    expect(existsSync(lockPath(repo))).toBe(false);
  });

  it("refuses to write when the existing config is invalid", () => {
    const invalidConfig = `roles:
  coder:
    profile: missing
profiles: {}
`;
    const repo = makeRepo(invalidConfig);
    const e = codeOf(() => upsertServer(repo, "added", { command: "npx" }));
    expect(e.code).toBe("BAD_CONFIG");
    expect(readFileSync(configPath(repo), "utf8")).toBe(invalidConfig);

    const badYaml = "helper: [\n";
    const repo2 = makeRepo(badYaml);
    const e2 = codeOf(() => upsertServer(repo2, "added", { command: "npx" }));
    expect(e2.code).toBe("BAD_CONFIG");
    expect(readFileSync(configPath(repo2), "utf8")).toBe(badYaml);
    expect(existsSync(lockPath(repo2))).toBe(false);
  });

  it("throws NO_CONFIG when the config file is missing", () => {
    const dir = mkdtempSync(join(tmpdir(), "harness-mcp-edit-"));
    dirs.push(dir);
    const e = codeOf(() => upsertServer(dir, "added", { command: "npx" }));
    expect(e.code).toBe("NO_CONFIG");
  });

  it("refuses an existing name without replace and overwrites with replace", () => {
    const repo = makeRepo(COMMENTED_CONFIG);

    const e = codeOf(() => upsertServer(repo, "existing", { command: "npx" }));
    expect(e.code).toBe("EXISTS");
    expect(readFileSync(configPath(repo), "utf8")).toBe(COMMENTED_CONFIG);

    upsertServer(
      repo,
      "existing",
      { command: "npx", args: ["-y", "new@2"], env: ["NEW_KEY"] },
      { replace: true },
    );
    expect(loadConfig(repo).helper.mcpServers.existing).toEqual({
      command: "npx",
      args: ["-y", "new@2"],
      env: ["NEW_KEY"],
    });

    upsertServer(repo, "fresh", { command: "node", args: ["srv.js"] }, { replace: true });
    expect(listServers(repo).map((s) => s.name)).toEqual(["existing", "fresh"]);
  });

  it("setServerRoles sets roles and removes the roles key with undefined", () => {
    const repo = makeRepo(COMMENTED_CONFIG);
    upsertServer(repo, "srv", { command: "npx", roles: ["coder"] });

    setServerRoles(repo, "srv", ["explorer", "coder"]);
    expect(loadConfig(repo).helper.mcpServers.srv!.roles).toEqual(["explorer", "coder"]);
    expect(
      readFileSync(configPath(repo), "utf8")
        .split("\n")
        .filter((line) => line.trim().startsWith("roles:")).length,
    ).toBe(2);

    setServerRoles(repo, "srv", undefined);
    expect(loadConfig(repo).helper.mcpServers.srv!.roles).toBeUndefined();
    const text = readFileSync(configPath(repo), "utf8");
    expect(text.split("\n").filter((line) => line.trim().startsWith("roles:")).length).toBe(1);
    expect(text).toContain("# helper comment survives edits");

    const bad = codeOf(() => setServerRoles(repo, "srv", ["nope"]));
    expect(bad.code).toBe("BAD_CONFIG");
    expect(bad.message).toContain("nope");
    expect(loadConfig(repo).helper.mcpServers.srv!.roles).toBeUndefined();

    const missing = codeOf(() => setServerRoles(repo, "missing", ["coder"]));
    expect(missing.code).toBe("NOT_FOUND");
  });

  it("removeServer removes an existing server and throws NOT_FOUND otherwise", () => {
    const repo = makeRepo(COMMENTED_CONFIG);
    const missing = codeOf(() => removeServer(repo, "missing"));
    expect(missing.code).toBe("NOT_FOUND");
    expect(readFileSync(configPath(repo), "utf8")).toBe(COMMENTED_CONFIG);

    upsertServer(repo, "srv", { command: "npx" });
    removeServer(repo, "srv");
    expect(listServers(repo).map((s) => s.name)).toEqual(["existing"]);
    expect(readFileSync(configPath(repo), "utf8")).toBe(COMMENTED_CONFIG);
  });

  it("keeps a commented section when its last server is removed, and it still loads", () => {
    const config = `maxParallel: 2
roles:
  coder: { profile: go }
profiles:
  go: { backend: opencode-go, model: m1 }
helper: # my helper settings
  mcpServers: # the user's servers
    brave:
      command: npx
`;
    const repo = makeRepo(config);

    removeServer(repo, "brave");

    const text = readFileSync(configPath(repo), "utf8");
    // Both comments and the section keys stay; the emptied mcpServers is not null but {}.
    expect(text).toContain("my helper settings");
    expect(text).toContain("the user's servers");
    expect(text).toContain("mcpServers:");
    expect(text).not.toContain("brave");
    const cfg = loadConfig(repo);
    expect(cfg.helper.mcpServers).toEqual({});
    expect(cfg.helper.timeoutMinutes).toBe(30);
    expect(existsSync(lockPath(repo))).toBe(false);
  });

  it("keeps the comments of the entries before and after a removed server", () => {
    const config = `maxParallel: 2
roles:
  coder: { profile: go }
profiles:
  go: { backend: opencode-go, model: m1 }
helper:
  mcpServers:
    # before comment
    first:
      command: npx
    # middle comment
    middle:
      command: node
    # after comment
    last:
      command: npm
`;
    const repo = makeRepo(config);

    removeServer(repo, "middle");

    // The removed entry and its comment are gone; every other byte, including the comments of
    // the entries before and after it, is kept.
    expect(readFileSync(configPath(repo), "utf8")).toBe(
      config.replace("    # middle comment\n    middle:\n      command: node\n", ""),
    );
    expect(loadConfig(repo).helper.mcpServers).toEqual({
      first: { command: "npx" },
      last: { command: "npm" },
    });
  });

  it("throws NO_CONFIG for a missing config without creating directories", () => {
    const parent = mkdtempSync(join(tmpdir(), "harness-mcp-edit-"));
    dirs.push(parent);
    const repo = join(parent, "repo");

    for (const fn of [
      () => upsertServer(repo, "x", { command: "npx" }),
      () => removeServer(repo, "x"),
      () => setServerRoles(repo, "x", ["coder"]),
    ]) {
      expect(codeOf(fn).code).toBe("NO_CONFIG");
    }
    expect(existsSync(repo)).toBe(false); // not even the repo directory was created
    expect(existsSync(join(repo, ".harness"))).toBe(false);
  });

  it("listServers returns names and entries in file order", () => {
    const repo = makeRepo(COMMENTED_CONFIG);
    upsertServer(repo, "brave", findPreset("brave")!.entry);

    const servers = listServers(repo);
    expect(servers.map((s) => s.name)).toEqual(["existing", "brave"]);
    expect(servers[1]!.entry).toEqual(findPreset("brave")!.entry);
  });

  it("validServerName enforces lowercase names and reserves harness", () => {
    for (const name of ["brave", "my-server_2", "a", "1abc"]) {
      expect(validServerName(name)).toBe(true);
    }
    for (const name of ["harness", "Bad Name", "Bad", "HARNESS", "-bad", "_bad", "", "a.b", "a/b", "a b"]) {
      expect(validServerName(name)).toBe(false);
    }

    const repo = makeRepo(COMMENTED_CONFIG);
    for (const name of ["harness", "Bad Name", "-bad"]) {
      const e = codeOf(() => upsertServer(repo, name, { command: "npx" }));
      expect(e.code).toBe("BAD_ARGS");
    }
    expect(readFileSync(configPath(repo), "utf8")).toBe(COMMENTED_CONFIG);
  });
});

describe("parseCommandLine", () => {
  it("splits a command line with POSIX-style quoting", () => {
    expect(parseCommandLine('npx -y pkg@1 --q "a b" \'c d\'')).toEqual({
      command: "npx",
      args: ["-y", "pkg@1", "--q", "a b", "c d"],
    });
    expect(parseCommandLine("  node   srv.js  ")).toEqual({ command: "node", args: ["srv.js"] });
    expect(parseCommandLine("npx")).toEqual({ command: "npx", args: [] });
    expect(parseCommandLine('a "say \\"hi\\""')).toEqual({ command: "a", args: ['say "hi"'] });
    expect(parseCommandLine("a b\\ c")).toEqual({ command: "a", args: ["b c"] });
    expect(parseCommandLine('a ""')).toEqual({ command: "a", args: [""] });
    expect(parseCommandLine("echo $HOME")).toEqual({ command: "echo", args: ["$HOME"] });
  });

  it("allows shell metacharacters inside quotes", () => {
    expect(parseCommandLine("a '|' b")).toEqual({ command: "a", args: ["|", "b"] });
    expect(parseCommandLine('a "; && $(x) `y`"')).toEqual({
      command: "a",
      args: ["; && $(x) `y`"],
    });
  });

  it("rejects unquoted shell composition and empty input", () => {
    for (const line of [
      "",
      "   ",
      "''",
      "a | b",
      "a; b",
      "a && b",
      "a || b",
      "a $(b)",
      "a `b`",
      "echo 'unterminated",
      'echo "unterminated',
      "echo trailing\\",
    ]) {
      const e = codeOf(() => parseCommandLine(line));
      expect(e.code).toBe("BAD_ARGS");
    }
  });
});

describe("MCP server presets", () => {
  it("brave equals the README entry plus cache: true", () => {
    const brave = findPreset("brave");
    expect(brave).toBeDefined();
    expect(findPreset("nope")).toBeUndefined();
    expect(brave!.id).toBe("brave");
    expect(brave!.title.length).toBeGreaterThan(0);
    expect(brave!.note.length).toBeGreaterThan(0);
    expect(brave!.entry).toEqual({
      command: "npx",
      args: ["-y", "@brave/brave-search-mcp-server@2.2.0", "--transport", "stdio"],
      env: ["BRAVE_API_KEY"],
      cache: true,
    });
  });

  it("context7 is pinned with env CONTEXT7_API_KEY and no extra stdio args", () => {
    const context7 = findPreset("context7");
    expect(context7).toBeDefined();
    expect(context7!.entry.command).toBe("npx");
    expect(context7!.entry.args).toEqual(["-y", "@upstash/context7-mcp@4.9.15"]);
    expect(context7!.entry.env).toEqual(["CONTEXT7_API_KEY"]);
    expect(context7!.entry.args).not.toContain("--transport");
  });

  it("has unique ids and every preset saves as a valid server", () => {
    const ids = PRESETS.map((preset) => preset.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const preset of PRESETS) {
      const repo = makeRepo(DEFAULT_CONFIG_YAML);
      upsertServer(repo, preset.id, preset.entry);
      const cfg = loadConfig(repo);
      expect(cfg.helper.mcpServers[preset.id]!.command).toBe(preset.entry.command);
      expect(cfg.helper.mcpServers[preset.id]!.env).toEqual(preset.entry.env);
    }
  });
});

const LEGACY_CONFIG = `roles:
  coder: { profile: p }
  explorer: { profile: p }
profiles:
  p:
    backend: opencode-go
    model: m1
helper:
  mcpServers:
    Legacy.Server:
      command: npx
      args:
        - -y
        - legacy@1
      env:
        - LEGACY_KEY
    harness:
      command: npx
    HARNESS:
      command: node
`;

describe("legacy MCP server names", () => {
  it("lists and manages existing legacy entries (uppercase, dotted, reserved harness)", () => {
    const repo = makeRepo(LEGACY_CONFIG);
    expect(listServers(repo).map((s) => s.name)).toEqual(["Legacy.Server", "harness", "HARNESS"]);

    setServerRoles(repo, "Legacy.Server", ["coder"]);
    expect(loadConfig(repo).helper.mcpServers["Legacy.Server"]!.roles).toEqual(["coder"]);
    expect(loadConfig(repo).helper.mcpServers.harness!.command).toBe("npx");

    setServerRoles(repo, "harness", ["explorer"]);
    expect(loadConfig(repo).helper.mcpServers.harness!.roles).toEqual(["explorer"]);
    setServerRoles(repo, "harness", undefined);
    expect(loadConfig(repo).helper.mcpServers.harness!.roles).toBeUndefined();

    const before = readFileSync(configPath(repo), "utf8");
    const exists = codeOf(() =>
      upsertServer(repo, "Legacy.Server", { command: "node", args: ["new.js"] }),
    );
    expect(exists.code).toBe("EXISTS");
    expect(readFileSync(configPath(repo), "utf8")).toBe(before);

    upsertServer(repo, "Legacy.Server", { command: "node", args: ["new.js"] }, { replace: true });
    expect(loadConfig(repo).helper.mcpServers["Legacy.Server"]).toEqual({
      command: "node",
      args: ["new.js"],
    });
    expect(loadConfig(repo).helper.mcpServers.harness).toEqual({ command: "npx" });

    upsertServer(repo, "harness", { command: "node", args: ["harness.js"] }, { replace: true });
    expect(loadConfig(repo).helper.mcpServers.harness).toEqual({
      command: "node",
      args: ["harness.js"],
    });

    removeServer(repo, "Legacy.Server");
    expect(listServers(repo).map((s) => s.name)).toEqual(["harness", "HARNESS"]);
    removeServer(repo, "HARNESS");
    expect(listServers(repo).map((s) => s.name)).toEqual(["harness"]);
    expect(existsSync(lockPath(repo))).toBe(false);
  });

  it("keeps new-name validation and rejects prototype keys and path-like names", () => {
    const repo = makeRepo(COMMENTED_CONFIG);
    for (const name of [
      "Bad.Name",
      "HARNESS",
      "harness",
      "constructor",
      "prototype",
      "__proto__",
      "../escape",
      "a/b",
      "a\\b",
      "..",
      "  padded  ",
    ]) {
      const e = codeOf(() => upsertServer(repo, name, { command: "npx" }));
      expect(e.code).toBe("BAD_ARGS");
    }
    expect(readFileSync(configPath(repo), "utf8")).toBe(COMMENTED_CONFIG);

    expect(validServerName("constructor")).toBe(false);
    expect(validServerName("prototype")).toBe(false);
    expect(validServerName("__proto__")).toBe(false);
    expect(validServerName("a/b")).toBe(false);

    expect(codeOf(() => removeServer(repo, "Bad.Name")).code).toBe("BAD_ARGS");
    expect(codeOf(() => setServerRoles(repo, "Bad.Name", ["coder"])).code).toBe("BAD_ARGS");
    expect(codeOf(() => removeServer(repo, "missing")).code).toBe("NOT_FOUND");
    expect(codeOf(() => setServerRoles(repo, "missing", ["coder"])).code).toBe("NOT_FOUND");
  });

  it("manages every exact existing legacy key, including path-like, long and padded names", () => {
    const names = [
      "../escape",
      "foo..bar",
      "team/server",
      "  Padded.Legacy  ",
      "Bad Name",
      "constructor",
      "prototype",
      "long-" + "x".repeat(300),
    ];
    const serversYaml = names
      .map((name) => `    ${JSON.stringify(name)}:\n      command: npx\n`)
      .join("");
    const yaml = `roles:
  coder: { profile: p }
profiles:
  p:
    backend: opencode-go
    model: m1
helper:
  mcpServers:
${serversYaml}`;
    const repo = makeRepo(yaml);
    expect(listServers(repo).map((s) => s.name)).toEqual(names);

    for (const name of names) {
      setServerRoles(repo, name, ["coder"]);
      expect(loadConfig(repo).helper.mcpServers[name]!.roles).toEqual(["coder"]);
    }
    for (const name of names) {
      upsertServer(repo, name, { command: "node", args: ["edited.js"] }, { replace: true });
      expect(loadConfig(repo).helper.mcpServers[name]!.command).toBe("node");
    }
    expect(listServers(repo).map((s) => s.name)).toEqual(names);

    for (const name of names) {
      removeServer(repo, name);
    }
    expect(listServers(repo)).toEqual([]);
    expect(existsSync(lockPath(repo))).toBe(false);
  });
});
