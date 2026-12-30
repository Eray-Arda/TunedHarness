import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { loadConfig, parseConfig, serversForRole, type HarnessConfig } from "../src/config.js";
import { HarnessError } from "../src/errors.js";
import { launchEnv, setKey } from "../src/helper-mcp/keys.js";
import { buildHelperLaunch, missingLaunchEnv } from "../src/profiles.js";

let repo: string;
let home: string;
let savedHome: string | undefined;
let savedRoleKey: string | undefined;

beforeEach(() => {
  savedHome = process.env.HARNESS_HOME;
  savedRoleKey = process.env.EXPLORER_ONLY_KEY;
  repo = mkdtempSync(join(tmpdir(), "harness-roles-repo-"));
  home = mkdtempSync(join(tmpdir(), "harness-roles-home-"));
  process.env.HARNESS_HOME = home;
  delete process.env.EXPLORER_ONLY_KEY;
});
afterEach(() => {
  if (savedHome === undefined) delete process.env.HARNESS_HOME;
  else process.env.HARNESS_HOME = savedHome;
  if (savedRoleKey === undefined) delete process.env.EXPLORER_ONLY_KEY;
  else process.env.EXPLORER_ONLY_KEY = savedRoleKey;
  rmSync(repo, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

function writeConfig(yaml: string): void {
  mkdirSync(join(repo, ".harness"), { recursive: true });
  writeFileSync(join(repo, ".harness", "config.yaml"), yaml);
}

const CONFIG_WITH_ROLES = `roles:
  coder: { profile: p }
  explorer: { profile: p }
profiles:
  p: { backend: anthropic, model: m }
helper:
  mcpServers:
    shared:
      command: npx
    explorer-only:
      command: npx
      env: [EXPLORER_ONLY_KEY]
      roles: [explorer]
`;

function codeOf(fn: () => unknown): HarnessError {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(HarnessError);
    return e as HarnessError;
  }
  throw new Error("expected throw");
}

function build(cfg: HarnessConfig, role: string, env: NodeJS.ProcessEnv) {
  return buildHelperLaunch({
    profileName: "p",
    profile: cfg.profiles.p,
    worktree: "/wt",
    prompt: "do it",
    role,
    env,
    helper: cfg.helper,
    effort: "high",
  });
}

describe("helper MCP server roles config", () => {
  it("rejects a server role that is not a configured role", () => {
    writeConfig(`roles:
  coder: { profile: p }
profiles:
  p: { backend: anthropic, model: m }
helper:
  mcpServers:
    brave:
      command: npx
      roles: [nope]
`);
    const e = codeOf(() => loadConfig(repo));
    expect(e.code).toBe("BAD_CONFIG");
    expect(e.message).toContain("nope");
  });

  it("rejects an empty roles list", () => {
    writeConfig(`roles:
  coder: { profile: p }
profiles:
  p: { backend: anthropic, model: m }
helper:
  mcpServers:
    brave:
      command: npx
      roles: []
`);
    const e = codeOf(() => loadConfig(repo));
    expect(e.code).toBe("BAD_CONFIG");
  });

  it("parseConfig validates mcp server roles and names the file", () => {
    const raw = {
      roles: { coder: { profile: "p" } },
      profiles: { p: { backend: "anthropic", model: "m" } },
      helper: { mcpServers: { brave: { command: "npx", roles: ["ghost"] } } },
    };
    const e = codeOf(() => parseConfig(raw, "/tmp/c.yaml"));
    expect(e.code).toBe("BAD_CONFIG");
    expect(e.message).toContain("/tmp/c.yaml");
    expect(e.message).toContain("ghost");

    const ok = parseConfig(
      {
        roles: { coder: { profile: "p" }, explorer: { profile: "p" } },
        profiles: { p: { backend: "anthropic", model: "m" } },
        helper: { mcpServers: { brave: { command: "npx", roles: ["coder"] } } },
      },
      "/tmp/c.yaml",
    );
    expect(ok.helper.mcpServers.brave.roles).toEqual(["coder"]);
  });

  it("serversForRole excludes servers limited to explorer for coder and includes unscoped ones", () => {
    writeConfig(CONFIG_WITH_ROLES);
    const cfg = loadConfig(repo);
    const forCoder = serversForRole(cfg.helper, "coder");
    expect(Object.keys(forCoder)).toEqual(["shared"]);
    const forExplorer = serversForRole(cfg.helper, "explorer");
    expect(Object.keys(forExplorer).sort()).toEqual(["explorer-only", "shared"]);
  });

  it("buildHelperLaunch for coder does not throw MISSING_MCP_ENV for a key only an explorer-only server needs", () => {
    writeConfig(CONFIG_WITH_ROLES);
    const cfg = loadConfig(repo);
    const launch = build(cfg, "coder", { HARNESS_HOME: home });
    expect(launch.args).toContain("--mcp-config");
    const file = launch.args[launch.args.indexOf("--mcp-config") + 1];
    expect(basename(file)).toBe("p.coder.mcp.json");
    expect(file).toContain(".coder.mcp.json");
    expect(file.startsWith(join(home, "profiles"))).toBe(true);
    const text = readFileSync(file, "utf8");
    expect(JSON.parse(text)).toEqual({
      mcpServers: { shared: { command: "npx", args: [], env: { ANTHROPIC_AUTH_TOKEN: "", CLAUDE_CODE_OAUTH_TOKEN: "" } } },
    });
    expect(text).not.toContain("explorer-only");

    const e = codeOf(() => build(cfg, "explorer", { HARNESS_HOME: home }));
    expect(e.code).toBe("MISSING_MCP_ENV");
    expect(e.message).toContain("explorer-only");
    expect(e.message).toContain("EXPLORER_ONLY_KEY");
  });

  it("buildHelperLaunch writes a per-role mcp file with the role's servers", () => {
    writeConfig(CONFIG_WITH_ROLES);
    const cfg = loadConfig(repo);
    const launch = build(cfg, "explorer", { HARNESS_HOME: home, EXPLORER_ONLY_KEY: "k" });
    const file = launch.args[launch.args.indexOf("--mcp-config") + 1];
    expect(basename(file)).toBe("p.explorer.mcp.json");
    expect(file).toContain(".explorer.mcp.json");
    const json = JSON.parse(readFileSync(file, "utf8"));
    expect(Object.keys(json.mcpServers).sort()).toEqual(["explorer-only", "shared"]);
  });

  it("missingLaunchEnv checks only that role's servers when role is given", () => {
    writeConfig(CONFIG_WITH_ROLES);
    const cfg = loadConfig(repo);
    const env = { HARNESS_HOME: home };
    expect(missingLaunchEnv(cfg.profiles.p, cfg.helper, env, "coder")).toEqual([]);
    expect(missingLaunchEnv(cfg.profiles.p, cfg.helper, env, "explorer")).toEqual(["EXPLORER_ONLY_KEY"]);
    expect(missingLaunchEnv(cfg.profiles.p, cfg.helper, env)).toEqual(["EXPLORER_ONLY_KEY"]);
  });

  it("store key satisfies MISSING_MCP_ENV without process env", () => {
    writeConfig(CONFIG_WITH_ROLES);
    const cfg = loadConfig(repo);
    setKey("EXPLORER_ONLY_KEY", "from-store", { HARNESS_HOME: home });

    const env = { HARNESS_HOME: home, ...launchEnv(cfg.helper, {}) };
    expect(env.EXPLORER_ONLY_KEY).toBe("from-store");
    expect(missingLaunchEnv(cfg.profiles.p, cfg.helper, launchEnv(cfg.helper, { HARNESS_HOME: home }), "explorer")).toEqual([]);

    const launch = build(cfg, "explorer", env);
    expect(launch.env.EXPLORER_ONLY_KEY).toBe("from-store");
    const file = launch.args[launch.args.indexOf("--mcp-config") + 1];
    expect(readFileSync(file, "utf8")).not.toContain("from-store");
  });
});
