import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import {
  mkdtempSync, mkdirSync, readdirSync, rmSync, writeFileSync, readFileSync, existsSync, realpathSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parse } from "smol-toml";
import { parse as parseYaml } from "yaml";
import { ALWAYS_ALLOWED, getMode, HARNESS_TOOLS, repoKey } from "../src/state.js";
import { DEFAULT_CONFIG_YAML } from "../src/config.js";
import { modelsFile } from "../src/shared-models.js";
import { modelKeysFile, saveModelKey } from "../src/model-keys.js";
import { buildHelperLaunch } from "../src/profiles.js";
import { buildNativeLaunch } from "../src/runtime/native-launch.js";
import {
  initCmd, modeCmd, statusCmd, logsCmd, cleanCmd, doctorCmd, revertCmd, buildProgram, renderEvent,
} from "../src/cli.js";

const ROOT = resolve(import.meta.dirname, "..");
const ENV_KEYS = ["HARNESS_HOME", "HARNESS_SKIP_MODEL_PROBE", "OPENCODE_API_KEY"];
const saved: Record<string, string | undefined> = {};

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

function makeRepo(): string {
  const d = mkdtempSync(join(tmpdir(), "th-cli-"));
  const repo = join(d, "my repo");
  mkdirSync(repo);
  const r = realpathSync(repo);
  git(r, "init", "-q", "-b", "main");
  git(r, "config", "user.name", "T");
  git(r, "config", "user.email", "t@example.com");
  git(r, "config", "commit.gpgsign", "false");
  writeFileSync(join(r, "a.txt"), "a\n");
  git(r, "add", "-A");
  git(r, "commit", "-q", "-m", "init");
  return r;
}

let lines: string[] = [];
const out = (s: string) => lines.push(s);
const text = () => lines.join("\n");

beforeEach(() => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  process.env.HARNESS_HOME = mkdtempSync(join(tmpdir(), "th-clihome-"));
  process.env.HARNESS_SKIP_MODEL_PROBE = "1";
  delete process.env.OPENCODE_API_KEY;
  lines = [];
});
afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

const FILES = [
  ".harness/config.yaml", ".gitignore", ".mcp.json", "AGENTS.md",
  ".claude/skills/orchestrate/SKILL.md", ".claude/settings.local.json", ".codex/config.toml",
];
const snap = (r: string) => FILES.map((f) => (existsSync(join(r, f)) ? readFileSync(join(r, f), "utf8") : null));

describe("init", () => {
  it("is idempotent and preserves existing content", async () => {
    const r = makeRepo();
    writeFileSync(join(r, ".gitignore"), "node_modules\n");
    writeFileSync(join(r, ".mcp.json"), JSON.stringify({ mcpServers: { other: { command: "x" } } }));
    writeFileSync(join(r, "AGENTS.md"), "# My rules\nBe nice.\n");
    mkdirSync(join(r, ".codex"));
    writeFileSync(join(r, ".codex", "config.toml"), 'model = "o3"\n[mcp_servers.other]\ncommand = "y"\n');

    await initCmd(r, out);
    const first = snap(r);
    await initCmd(r, out);
    expect(snap(r)).toEqual(first);

    const gi = readFileSync(join(r, ".gitignore"), "utf8");
    expect(gi).toContain("node_modules");
    expect(gi.match(/^\/\.harness\/$/gm)).toHaveLength(1);
    expect(gi.match(/^\/AGENTS\.md$/gm)).toHaveLength(1);
    expect(gi.match(/^\.claude\/settings\.local\.json$/gm)).toHaveLength(1);
    expect(gi.match(/^\.codex\/config\.toml$/gm)).toHaveLength(1);
    expect(text()).toMatch(/commit .*gitignore/i);

    const mcp = JSON.parse(readFileSync(join(r, ".mcp.json"), "utf8"));
    expect(mcp.mcpServers.other).toEqual({ command: "x" });
    expect(mcp.mcpServers.harness).toEqual({ command: "harness-mcp" });

    const agents = readFileSync(join(r, "AGENTS.md"), "utf8");
    expect(agents).toContain("# My rules\nBe nice.");
    expect(agents.match(/<!-- harness:start -->/g)).toHaveLength(1);
    expect(agents.match(/<!-- harness:end -->/g)).toHaveLength(1);
    expect(agents).not.toContain("name: orchestrate");

    const skill = readFileSync(join(r, ".claude/skills/orchestrate/SKILL.md"), "utf8");
    expect(skill).toMatch(/^---\nname: orchestrate\ndescription: .+/);
    expect(skill).toContain("followUp");
    expect(skill).toContain("`instructions`");

    const toml = readFileSync(join(r, ".codex/config.toml"), "utf8");
    expect(toml).toContain('model = "o3"');
    expect(toml).toContain("[mcp_servers.other]");
    expect(toml).toContain('command = "harness-mcp"');
    expect(toml).toContain("approval_mode");

    const settings = JSON.parse(readFileSync(join(r, ".claude/settings.local.json"), "utf8"));
    expect(settings.env).toBeUndefined();
    expect(settings.permissions.allow).not.toContain("mcp__harness__merge");
    expect(text()).toMatch(/trusted/i);
    expect(text()).toContain("npm install -g tuned-harness");
  });

  it("works from a subdirectory and reports non-git dirs clearly", async () => {
    const r = makeRepo();
    mkdirSync(join(r, "sub"));
    await initCmd(join(r, "sub"), out);
    expect(existsSync(join(r, ".harness/config.yaml"))).toBe(true);
    const d = mkdtempSync(join(tmpdir(), "th-nogit-"));
    await expect(initCmd(d, out)).rejects.toThrow(/not inside a git repository/);
  });

  it("never prints the API key; probe failure only hints", async () => {
    const r = makeRepo();
    process.env.OPENCODE_API_KEY = "sk-secret-VALUE-999";
    delete process.env.HARNESS_SKIP_MODEL_PROBE;
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (_u: any, init: any) => {
      expect(init.headers.Authorization ?? init.headers.authorization).toContain("sk-secret");
      return new Response(JSON.stringify({ data: [{ id: "glm-5.3" }, { id: "kimi-k3" }] }), { status: 200 });
    }) as any;
    try {
      await initCmd(r, out);
      expect(text()).toContain("glm-5.3");
      expect(text()).not.toContain("sk-secret");
      lines = [];
      globalThis.fetch = (async () => { throw new Error("boom sk-secret-VALUE-999"); }) as any;
      await initCmd(r, out);
      expect(text()).not.toContain("sk-secret");
      expect(text()).toMatch(/could not/i);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it("prints a hint when the key is unset", async () => {
    const r = makeRepo();
    await initCmd(r, out);
    expect(text()).toContain("OPENCODE_API_KEY");
  });

  it("init writes no profiles when shared models exist", async () => {
    writeFileSync(modelsFile(), `profiles:
  local-qwen:
    backend: custom
    baseUrl: http://localhost:8081
    model: qwen4
  go-deepseek:
    backend: opencode-go
    model: deepseek-v4.1-flash
`);
    const r = makeRepo();
    await initCmd(r, out);
    const parsed = parseYaml(readFileSync(join(r, ".harness/config.yaml"), "utf8"));
    expect(parsed.profiles).toBeUndefined();
    expect(parsed.roles.coder.profile).toBe("local-qwen");
    expect(parsed.roles.explorer.profile).toBe("local-qwen");
    expect(text()).toContain("local-qwen");
    expect(text()).toContain("harness settings");
  });

  it("init without shared models writes today's default byte for byte", async () => {
    const r = makeRepo();
    await initCmd(r, out);
    const written = readFileSync(join(r, ".harness/config.yaml"), "utf8");
    expect(written).toBe(DEFAULT_CONFIG_YAML);
    // Pin today's shape so the defaultConfigYaml refactor cannot silently change the default.
    expect(written).toContain("profiles:");
    expect(written).toContain("backend: opencode-go");
    expect(written).toContain("model: deepseek-v4.1-flash");
  });

  it("quotes a shared model name YAML would misread", async () => {
    for (const name of ["weird: name", "0x1F", "123", "a ", "a, b", "true"]) {
      writeFileSync(modelsFile(), `profiles:\n  ${JSON.stringify(name)}:\n    backend: custom\n    baseUrl: http://localhost:8081\n    model: m\n`);
      const r = makeRepo();
      await initCmd(r, out);
      const parsed = parseYaml(readFileSync(join(r, ".harness/config.yaml"), "utf8"));
      expect(parsed.roles.coder.profile).toBe(name);
    }
  });

  it("init uses the saved OpenCode Go key for its model probe", async () => {
    const r = makeRepo();
    saveModelKey({ name: "OPENCODE_API_KEY", destination: "opencode-go" }, "sk-saved-probe-value");
    delete process.env.HARNESS_SKIP_MODEL_PROBE;
    const realFetch = globalThis.fetch;
    let auth = "";
    globalThis.fetch = (async (_u: any, init: any) => {
      auth = String(init?.headers?.Authorization ?? "");
      return new Response(JSON.stringify({ data: [{ id: "glm-5.3" }] }), { status: 200 });
    }) as any;
    try {
      await initCmd(r, out);
    } finally {
      globalThis.fetch = realFetch;
    }
    expect(auth).toContain("sk-saved-probe-value");
    expect(text()).toContain("glm-5.3");
    expect(text()).not.toContain("sk-saved-probe-value");
  });

  it("probe goes through listModels with redirect: error and keeps its messages", async () => {
    const r = makeRepo();
    process.env.OPENCODE_API_KEY = "sk-probe-secret-123";
    delete process.env.HARNESS_SKIP_MODEL_PROBE;
    const realFetch = globalThis.fetch;
    const calls: any[] = [];
    try {
      globalThis.fetch = (async (_u: any, init: any) => {
        calls.push(init);
        return new Response(JSON.stringify({ data: [{ id: "glm-5.3" }, { id: "kimi-k3" }] }), { status: 200 });
      }) as any;
      await initCmd(r, out);
      expect(text()).toContain("OpenCode Go models: glm-5.3, kimi-k3");
      expect(calls[0]?.redirect).toBe("error");
      expect(calls[0]?.signal).toBeInstanceOf(AbortSignal);
      expect(text()).not.toContain("sk-probe-secret-123");

      lines = [];
      globalThis.fetch = (async () => new Response(JSON.stringify({ data: [] }), { status: 200 })) as any;
      await initCmd(r, out);
      expect(text()).toContain("OpenCode Go models endpoint returned no models.");

      lines = [];
      globalThis.fetch = (async () =>
        new Response(JSON.stringify({ error: { message: "rejected sk-probe-secret-123" } }), { status: 401 })) as any;
      await initCmd(r, out);
      expect(text()).toContain("Could not list OpenCode Go models (");
      expect(text()).not.toContain("sk-probe-secret-123");
    } finally {
      globalThis.fetch = realFetch;
    }

    // HARNESS_SKIP_MODEL_PROBE still skips the probe entirely.
    let skipped = 0;
    globalThis.fetch = (async () => {
      skipped += 1;
      return new Response("{}");
    }) as any;
    process.env.HARNESS_SKIP_MODEL_PROBE = "1";
    try {
      await initCmd(r, out);
    } finally {
      globalThis.fetch = realFetch;
    }
    expect(skipped).toBe(0);
  });

  it("init survives a damaged model key store", async () => {
    const r = makeRepo();
    writeFileSync(modelKeysFile(), "{ not json");
    await initCmd(r, out);
    expect(text()).toContain("model-keys.json");
  });

  it("stops init before writing anything when models.yaml is invalid", async () => {
    writeFileSync(modelsFile(), "profiles: 42\n");
    const r = makeRepo();
    await expect(initCmd(r, out)).rejects.toThrow(/models\.yaml/);
    expect(existsSync(join(r, ".harness", "config.yaml"))).toBe(false);
    expect(existsSync(join(r, ".gitignore"))).toBe(false);
    expect(existsSync(join(r, ".mcp.json"))).toBe(false);
  });

  it("init does not read shared models when a config already exists", async () => {
    writeFileSync(modelsFile(), "profiles: 42\n");
    const r = makeRepo();
    mkdirSync(join(r, ".harness"), { recursive: true });
    writeFileSync(
      join(r, ".harness", "config.yaml"),
      "roles:\n  coder: { profile: c }\nprofiles:\n  c: { backend: opencode-go, model: m }\n",
    );
    await initCmd(r, out);
    expect(readFileSync(join(r, ".harness/config.yaml"), "utf8")).toContain("backend: opencode-go");
  });
});

describe("missing key messages", () => {
  it("MISSING_TOKEN mentions harness settings", () => {
    expect(() => buildHelperLaunch({
      profileName: "go", profile: { backend: "opencode-go", model: "m" },
      role: "coder", worktree: "/wt", prompt: "t", env: {}, effort: "high", validateOnly: true,
    })).toThrow(/harness settings/);
    expect(() => buildNativeLaunch({
      profileName: "d",
      profile: { backend: "deepseek", runtime: "deepseek-harness", model: "m", tokenEnv: "DEEPSEEK_API_KEY" },
      role: "coder", worktree: "/wt", prompt: "t", systemPrompt: "", env: {},
      helper: { timeoutMinutes: 30, stallMinutes: 15, allowedDomains: [], web: true, allowLocalBinding: false, mcpServers: {} },
      effort: "high", validateOnly: true,
    })).toThrow(/harness settings/);
  });
});

describe("init: codex server entry", () => {
  const codexCfg = (r: string): any => parse(readFileSync(join(r, ".codex/config.toml"), "utf8"));
  it("raises tool_timeout_sec above the longest merge when post-merge verification is configured", async () => {
    const r = makeRepo();
    mkdirSync(join(r, ".harness"), { recursive: true });
    writeFileSync(
      join(r, ".harness/config.yaml"),
      `roles:
  coder: { profile: c }
profiles:
  c: { backend: opencode-go, model: m }
verify: { command: "npm test", timeoutMinutes: 20 }
`,
    );
    await initCmd(r, out);
    expect(codexCfg(r).mcp_servers.harness.tool_timeout_sec).toBeGreaterThanOrEqual(20 * 60 + 60);
  });
  it("forwards env var names (no secrets), sets tool_timeout_sec, merges and dedupes across re-runs", async () => {
    process.env.OPENCODE_API_KEY = "sk-secret-VALUE";
    const r = makeRepo();
    mkdirSync(join(r, ".codex"));
    writeFileSync(
      join(r, ".codex/config.toml"),
      '[mcp_servers.harness]\ncommand = "harness-mcp"\nenv_vars = ["MY_OWN", "HARNESS_HOME", { name = "X", source = "remote" }]\n',
    );
    mkdirSync(join(r, ".harness"), { recursive: true });
    writeFileSync(
      join(r, ".harness/config.yaml"),
      `roles:
  coder: { profile: c }
profiles:
  c: { backend: custom, model: m, baseUrl: "https://x.example", tokenEnv: MY_CUSTOM_TOKEN }
  d: { backend: custom, model: m, baseUrl: "https://x.example", tokenEnv: OPENCODE_API_KEY }
`,
    );
    await initCmd(r, out);
    await initCmd(r, out);
    const h = codexCfg(r).mcp_servers.harness;
    expect(h.tool_timeout_sec).toBe(660);
    expect(h.required).toBe(true);
    expect(h.supports_parallel_tool_calls).toBe(true);
    const names = h.env_vars.map((e: any) => (typeof e === "string" ? e : e.name));
    for (const n of ["OPENCODE_API_KEY", "HARNESS_HOME", "MY_OWN", "MY_CUSTOM_TOKEN", "X"]) {
      expect(names.filter((x: string) => x === n)).toHaveLength(1);
    }
    expect(h.env_vars).toContainEqual({ name: "X", source: "remote" });
    const raw = readFileSync(join(r, ".codex/config.toml"), "utf8");
    expect(raw).not.toContain("sk-secret-VALUE");
    expect(h.env).toBeUndefined();
  });
  it("forwards shared models' token names when the repo config has no profiles of its own", async () => {
    writeFileSync(modelsFile(), `profiles:
  shared-one:
    backend: custom
    baseUrl: http://localhost:8081
    model: m
    tokenEnv: SHARED_TOKEN
`);
    const r = makeRepo();
    await initCmd(r, out);
    const h = codexCfg(r).mcp_servers.harness;
    const names = h.env_vars.map((e: any) => (typeof e === "string" ? e : e.name));
    expect(names).toContain("SHARED_TOKEN");
  });
});

describe("mode warnings", () => {
  const GATED_TOOLS = [
    "dispatch", "followUp", "merge", "revert", "cancel", "message",
    "mcpList", "mcpAdd", "mcpRemove", "mcpRoles", "mcpTest",
  ];
  const settingsFile = (r: string) => join(r, ".claude", "settings.json");
  const writeAllow = (r: string, allow: unknown[], extra: Record<string, unknown> = {}) => {
    mkdirSync(join(r, ".claude"), { recursive: true });
    writeFileSync(settingsFile(r), JSON.stringify({ ...extra, permissions: { allow } }));
  };

  it("warns for the server entry and every exact gated tool name", async () => {
    const r = makeRepo();
    const gated = HARNESS_TOOLS.filter((t) => !(ALWAYS_ALLOWED as readonly string[]).includes(t));
    expect([...gated].sort()).toEqual([...GATED_TOOLS].sort());
    for (const entry of ["mcp__harness", ...gated.map((t) => `mcp__harness__${t}`)]) {
      writeAllow(r, [entry]);
      lines = [];
      await modeCmd(r, "supervised", out);
      expect(text()).toMatch(/settings\.json.*allows/s);
      expect(text()).toContain(entry);
    }
  });

  it("does not warn for exact always-allowed tool entries", async () => {
    const r = makeRepo();
    for (const tool of ALWAYS_ALLOWED) {
      writeAllow(r, [`mcp__harness__${tool}`]);
      lines = [];
      await modeCmd(r, "supervised", out);
      expect(text()).not.toMatch(/allows/);
    }
  });

  it("warns only for wildcard rules that actually match a gated tool", async () => {
    const r = makeRepo();
    const cases: Array<[string, boolean]> = [
      ["mcp__harness__*", true],
      ["mcp__harness*", true],
      ["mcp__*", true],
      ["mcp__harness__mcp*", true],
      ["mcp__harness__follow*", true],
      ["mcp__harness__di*ch", true],
      ["mcp__harness__status*", false],
      ["mcp__harness__st*", false],
      ["mcp__harness__*status", false],
      ["mcp__harness__unknown*", false],
      ["mcp__other__*", false],
      ["Bash(*)", false],
    ];
    for (const [entry, warns] of cases) {
      writeAllow(r, [entry]);
      lines = [];
      await modeCmd(r, "supervised", out);
      if (warns) expect(text()).toMatch(/settings\.json.*allows/s);
      else expect(text()).not.toMatch(/allows/);
    }
  });

  it("reports only gated entries from a mixed list and leaves unrelated settings untouched", async () => {
    const r = makeRepo();
    const committed = JSON.stringify({
      model: "x",
      permissions: {
        allow: [
          "Bash(npm test)",
          "mcp__harness__status",
          "mcp__harness__merge",
          "mcp__harness__cancel*",
          "mcp__harness__wait",
        ],
        deny: ["Bash(rm)"],
      },
      env: { FOO: "bar" },
    }, null, 2) + "\n";
    mkdirSync(join(r, ".claude"), { recursive: true });
    writeFileSync(settingsFile(r), committed);
    const localFile = join(r, ".claude", "settings.local.json");
    writeFileSync(localFile, JSON.stringify({
      model: "y",
      permissions: { allow: ["Bash(echo keep)"], deny: ["Bash(rm)"] },
    }));

    await modeCmd(r, "supervised", out);

    const warning = lines.find((l) => l.includes("Warning:")) ?? "";
    expect(warning).toContain("mcp__harness__merge");
    expect(warning).toContain("mcp__harness__cancel*");
    expect(warning).not.toContain("mcp__harness__status");
    expect(warning).not.toContain("mcp__harness__wait");
    expect(warning).not.toContain("Bash(npm test)");
    expect(readFileSync(settingsFile(r), "utf8")).toBe(committed);
    const local = JSON.parse(readFileSync(localFile, "utf8"));
    expect(local.model).toBe("y");
    expect(local.permissions.deny).toEqual(["Bash(rm)"]);
    expect(local.permissions.allow).toContain("Bash(echo keep)");
    expect(local.permissions.allow).toContain("mcp__harness__status");
    expect(local.permissions.allow).not.toContain("mcp__harness__merge");
  });
});

describe("mode", () => {
  it("prints, sets autonomous, and sets back", async () => {
    const r = makeRepo();
    await modeCmd(r, undefined, out);
    expect(text()).toContain("supervised");
    await modeCmd(r, "autonomous", out);
    const s = () => JSON.parse(readFileSync(join(r, ".claude/settings.local.json"), "utf8"));
    expect(s().permissions.allow).toContain("mcp__harness__merge");
    expect(readFileSync(join(r, ".codex/config.toml"), "utf8")).toContain("approve");
    await modeCmd(r, "supervised", out);
    expect(s().permissions.allow).not.toContain("mcp__harness__merge");
    expect(s().env).toBeUndefined();
    await expect(modeCmd(r, "bogus", out)).rejects.toThrow(/supervised|autonomous/);
  });

  it("smoke: dist/cli.js mode", () => {
    const r = makeRepo();
    const o = execFileSync("node", [join(ROOT, "dist", "cli.js"), "mode"], {
      cwd: r, encoding: "utf8", env: { ...process.env },
    });
    expect(o).toContain("supervised");
  });
});

describe("mode failure consistency", () => {
  const claude = (r: string) => JSON.parse(readFileSync(join(r, ".claude", "settings.local.json"), "utf8"));
  const codex = (r: string) => parse(readFileSync(join(r, ".codex", "config.toml"), "utf8"));
  /** Deterministically fail an atomic write without relying on directory permissions (root-safe). */
  const obstructTemp = (file: string): string => {
    const tmp = `${file}.${process.pid}.tmp`;
    mkdirSync(tmp);
    return tmp;
  };

  it("keeps autonomous state and permissions when the Claude host write fails", async () => {
    const r = makeRepo();
    await modeCmd(r, "autonomous", out);
    const obstruction = obstructTemp(join(r, ".claude", "settings.local.json"));
    try {
      await expect(modeCmd(r, "supervised", out)).rejects.toThrow();
    } finally {
      rmSync(obstruction, { recursive: true, force: true });
    }
    expect(getMode(r)).toBe("autonomous");
    expect(claude(r).permissions.allow).toContain("mcp__harness__merge");
    expect(codex(r).mcp_servers.harness.tools.merge.approval_mode).toBe("approve");
  });

  it("rolls back Claude permissions and preserves unrelated settings when the Codex write fails", async () => {
    const r = makeRepo();
    await modeCmd(r, "autonomous", out);
    const claudeFile = join(r, ".claude", "settings.local.json");
    const saved = JSON.parse(readFileSync(claudeFile, "utf8"));
    saved.env = { KEEP: "1" };
    saved.permissions.deny = ["Bash(rm -rf)"];
    saved.permissions.allow.push("Bash(echo keep)");
    writeFileSync(claudeFile, JSON.stringify(saved));

    const codexDir = join(r, ".codex");
    const codexFile = join(codexDir, "config.toml");
    const codexBefore = readFileSync(codexFile, "utf8");
    const obstruction = obstructTemp(codexFile);
    try {
      await expect(modeCmd(r, "supervised", out)).rejects.toThrow();
    } finally {
      rmSync(obstruction, { recursive: true, force: true });
    }

    expect(getMode(r)).toBe("autonomous");
    const c = claude(r);
    expect(c.env).toEqual({ KEEP: "1" });
    expect(c.permissions.deny).toEqual(["Bash(rm -rf)"]);
    expect(c.permissions.allow).toContain("Bash(echo keep)");
    for (const t of HARNESS_TOOLS) expect(c.permissions.allow).toContain(`mcp__harness__${t}`);
    expect(readFileSync(codexFile, "utf8")).toBe(codexBefore);
    expect(readdirSync(codexDir).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });

  it("rolls back both host files when writing mode state fails", async () => {
    const r = makeRepo();
    await modeCmd(r, "autonomous", out);
    const stateFile = join(process.env.HARNESS_HOME!, "state", `${repoKey(r)}.json`);
    const obstruction = obstructTemp(stateFile);
    try {
      await expect(modeCmd(r, "supervised", out)).rejects.toThrow();
    } finally {
      rmSync(obstruction, { recursive: true, force: true });
    }
    expect(getMode(r)).toBe("autonomous");
    expect(claude(r).permissions.allow).toContain("mcp__harness__merge");
    const c = codex(r);
    for (const t of HARNESS_TOOLS) expect(c.mcp_servers.harness.tools[t].approval_mode).toBe("approve");
  });
});

function fakeJob(
  r: string,
  id: string,
  state: string,
  opts: { worktree?: boolean; stream?: string; tokens?: { input: number; output: number; cacheRead: number }; costUsd?: number } = {},
) {
  const dir = join(r, ".harness", "jobs", id);
  mkdirSync(dir, { recursive: true });
  const wt = join(r, ".harness", "worktrees", id);
  const branch = `harness/${id}`;
  if (opts.worktree !== false) git(r, "worktree", "add", "-q", "-b", branch, wt, "HEAD");
  else git(r, "branch", branch);
  writeFileSync(join(dir, "job.json"), JSON.stringify({
    id, role: "coder", profileName: "go", task: "t", baseRef: "HEAD", branch, worktree: wt,
    state, createdAt: new Date().toISOString(), lastActivity: "editing",
    ...(opts.tokens ? { tokens: opts.tokens } : {}),
    ...(opts.costUsd !== undefined ? { costUsd: opts.costUsd } : {}),
  }));
  if (opts.stream !== undefined) writeFileSync(join(dir, "stream.jsonl"), opts.stream);
  return { dir, wt, branch };
}
const branches = (r: string) => git(r, "branch", "--list", "harness/*");

describe("doctor", () => {
  it("reports config, mode, token presence and host setup without exposing secrets", async () => {
    const r = makeRepo();
    await initCmd(r, out);
    lines = [];
    delete process.env.OPENCODE_API_KEY;
    const missing = doctorCmd(r, out, { probeBins: false });
    expect(missing.warnings).toBeGreaterThan(0);
    expect(text()).toContain("mode");
    expect(text()).toContain("OPENCODE_API_KEY");
    expect(text()).toMatch(/missing|unset/i);
    lines = [];
    process.env.OPENCODE_API_KEY = "sk-secret-DO-NOT-PRINT";
    const present = doctorCmd(r, out, { probeBins: false });
    expect(present.warnings).toBe(0);
    expect(text()).toContain("OPENCODE_API_KEY");
    expect(text()).not.toContain("sk-secret-DO-NOT-PRINT");
    expect(text()).toMatch(/verify/i);
    expect(text()).toMatch(/\.mcp\.json/);
  });

  it("reports a broken config as a failure", () => {
    const r = makeRepo();
    mkdirSync(join(r, ".harness"), { recursive: true });
    writeFileSync(join(r, ".harness", "config.yaml"), "roles: [not valid");
    lines = [];
    const res = doctorCmd(r, out, { probeBins: false });
    expect(res.failures).toBeGreaterThan(0);
    expect(text()).toMatch(/config/i);
  });
});

describe("clean", () => {
  it("--done removes merged/cancelled/failed, keeps running/queued/done", async () => {
    const r = makeRepo();
    await initCmd(r, out);
    const run = fakeJob(r, "j-run", "running");
    const que = fakeJob(r, "j-que", "queued");
    const dn = fakeJob(r, "j-done", "done");
    const mg = fakeJob(r, "j-merged", "merged");
    const fl = fakeJob(r, "j-fail", "failed", { worktree: false });
    lines = [];
    await cleanCmd(r, { done: true }, out);
    expect(existsSync(run.wt)).toBe(true);
    expect(existsSync(que.wt)).toBe(true);
    expect(existsSync(dn.wt)).toBe(true);
    expect(existsSync(mg.wt)).toBe(false);
    expect(existsSync(mg.dir)).toBe(false);
    expect(existsSync(fl.dir)).toBe(false);
    const b = branches(r);
    expect(b).toContain("harness/j-run");
    expect(b).toContain("harness/j-done");
    expect(b).not.toContain("harness/j-merged");
    expect(b).not.toContain("harness/j-fail");
    expect(text()).toContain("j-merged");
  });

  it("keeps job dir and branch when the worktree cannot be removed", async () => {
    const r = makeRepo();
    await initCmd(r, out);
    const f = fakeJob(r, "j-locked", "failed");
    git(r, "worktree", "lock", f.wt);
    lines = [];
    await cleanCmd(r, { done: true }, out);
    expect(existsSync(f.dir)).toBe(true);
    expect(existsSync(f.wt)).toBe(true);
    expect(branches(r)).toContain("harness/j-locked");
    expect(text()).toMatch(/Kept j-locked.*could not remove worktree/);
    expect(text()).not.toMatch(/Removed j-locked/);
    git(r, "worktree", "unlock", f.wt);
  });

  it("skips tampered job records and rejects path-like job ids in logs", async () => {
    const r = makeRepo();
    await initCmd(r, out);
    const f = fakeJob(r, "j-tampered", "failed");
    const job = JSON.parse(readFileSync(join(f.dir, "job.json"), "utf8"));
    job.worktree = join(r, "..", "escape");
    writeFileSync(join(f.dir, "job.json"), JSON.stringify(job));
    lines = [];
    await cleanCmd(r, { done: true }, out);
    expect(existsSync(f.dir)).toBe(true);
    expect(existsSync(f.wt)).toBe(true);
    expect(branches(r)).toContain("harness/j-tampered");
    expect(text()).toMatch(/Kept j-tampered.*invalid job record/i);
    await expect(logsCmd(r, "../escape", out)).rejects.toThrow(/No job/);
  });

  it("without --done also removes done jobs but never running", async () => {
    const r = makeRepo();
    await initCmd(r, out);
    const run = fakeJob(r, "j-run", "running");
    const dn = fakeJob(r, "j-done", "done");
    await cleanCmd(r, { done: false }, out);
    expect(existsSync(dn.wt)).toBe(false);
    expect(existsSync(dn.dir)).toBe(false);
    expect(existsSync(run.wt)).toBe(true);
    expect(branches(r)).not.toContain("harness/j-done");
  });
});

describe("status and logs", () => {
  it("status lists jobs", async () => {
    const r = makeRepo();
    await initCmd(r, out);
    fakeJob(r, "j-1", "done");
    lines = [];
    await statusCmd(r, out);
    expect(text()).toMatch(/j-1\s+coder\s+done/);
    expect(text()).toContain("editing");
    lines = [];
    const empty = makeRepo();
    await statusCmd(empty, out);
    expect(text()).toMatch(/no jobs/i);
  });

  it("status shows which dependencies block a queued job", async () => {
    const r = makeRepo();
    await initCmd(r, out);
    fakeJob(r, "j-a", "running");
    fakeJob(r, "j-b", "queued");
    for (const [id, extra] of [["j-a", { pid: process.pid }], ["j-b", { dependsOn: ["j-a"] }]] as const) {
      const f = join(r, ".harness", "jobs", id, "job.json");
      writeFileSync(f, JSON.stringify({ ...JSON.parse(readFileSync(f, "utf8")), ...extra }));
    }
    lines = [];
    await statusCmd(r, out);
    expect(text()).toMatch(/j-b\s+coder\s+queued.*blocked: j-a/);
    expect(text()).not.toMatch(/j-a\s+coder\s+running.*blocked/);
  });

  it("logs renders known events, skips unknown, tolerates garbage and missing file", async () => {
    const r = makeRepo();
    await initCmd(r, out);
    const stream = [
      JSON.stringify({ type: "system", subtype: "init" }),
      JSON.stringify({ type: "assistant", message: { content: [
        { type: "text", text: "Looking around" },
        { type: "tool_use", name: "Read", input: { file_path: "/x/y.ts" } },
      ] } }),
      "not json",
      JSON.stringify({ type: "mystery", foo: 1 }),
      JSON.stringify({ type: "result", subtype: "success", result: "All done", total_cost_usd: 0.0123,
        usage: { input_tokens: 120, output_tokens: 34, cache_read_input_tokens: 56 } }),
    ].join("\n") + "\n";
    fakeJob(r, "j-1", "done", { stream });
    fakeJob(r, "j-2", "done");
    lines = [];
    await logsCmd(r, "j-1", out);
    const t = text();
    expect(t).toContain("init: model=?");
    expect(t).toContain("Looking around");
    expect(t).toContain("Read");
    expect(t).toContain("/x/y.ts");
    expect(t).toContain("All done");
    expect(t).toContain("120");
    expect(t).toContain("34");
    expect(t).toContain("56");
    expect(t).toContain("$0.0123");
    expect(t).not.toContain("mystery");
    lines = [];
    await logsCmd(r, "j-2", out);
    expect(text()).toMatch(/no stream/i);
    await expect(logsCmd(r, "nope", out)).rejects.toThrow(/No job/);
  });

  it("logs shows tokens but hides cost when modelUsage costBasis is unknown", async () => {
    const r = makeRepo();
    await initCmd(r, out);
    const stream = JSON.stringify({
      type: "result", subtype: "success", result: "Done", total_cost_usd: 9.99,
      usage: { input_tokens: 11, output_tokens: 22, cache_read_input_tokens: 33 },
      modelUsage: { m1: { costBasis: "unknown" } },
    }) + "\n";
    fakeJob(r, "j-u", "done", { stream });
    lines = [];
    await logsCmd(r, "j-u", out);
    const t = text();
    expect(t).toContain("11");
    expect(t).toContain("22");
    expect(t).toContain("33");
    expect(t).not.toContain("9.99");
    expect(t).not.toContain("cost");
  });

  it("status shows tokens and cost when recorded", async () => {
    const r = makeRepo();
    await initCmd(r, out);
    fakeJob(r, "j-t", "done", {
      tokens: { input: 120, output: 34, cacheRead: 56 },
      costUsd: 0.0123,
    });
    lines = [];
    await statusCmd(r, out);
    const t = text();
    expect(t).toMatch(/j-t\s+coder\s+done/);
    expect(t).toContain("120");
    expect(t).toContain("34");
    expect(t).toContain("56");
    expect(t).toContain("0.0123");
  });
});

describe("status totals footer", () => {
  it("prints a one-line footer with state counts, tokens and cost", async () => {
    const r = makeRepo();
    await initCmd(r, out);
    fakeJob(r, "j-1", "done", { tokens: { input: 120, output: 34, cacheRead: 56 }, costUsd: 0.0123 });
    fakeJob(r, "j-2", "merged", { tokens: { input: 1, output: 2, cacheRead: 3 }, costUsd: 0.5 });
    lines = [];
    await statusCmd(r, out);
    const last = lines[lines.length - 1];
    expect(last).toMatch(/^2 jobs/);
    expect(last).toContain("1 done");
    expect(last).toContain("1 merged");
    expect(last).toContain("121/36/59");
    expect(last).toContain("$0.5123");
  });

  it("omits the cost when none is known", async () => {
    const r = makeRepo();
    await initCmd(r, out);
    fakeJob(r, "j-1", "done");
    lines = [];
    await statusCmd(r, out);
    const last = lines[lines.length - 1];
    expect(last).toMatch(/^1 job\b/);
    expect(last).not.toContain("$");
  });
});

describe("revert", () => {
  it("registers the command and reverts a merged job's commit", async () => {
    expect(buildProgram().commands.map((c) => c.name())).toContain("revert");
    const r = makeRepo();
    await initCmd(r, out);
    writeFileSync(join(r, "b.txt"), "b\n");
    git(r, "add", "b.txt");
    git(r, "commit", "-q", "-m", "work");
    const sha = git(r, "rev-parse", "HEAD").trim();
    fakeJob(r, "j-m", "merged", { worktree: false });
    const file = join(r, ".harness", "jobs", "j-m", "job.json");
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), mergeCommit: sha }));
    lines = [];
    await revertCmd(r, "j-m", out);
    expect(existsSync(join(r, "b.txt"))).toBe(false);
    expect(text()).toContain(git(r, "rev-parse", "HEAD").trim());
    expect(JSON.parse(readFileSync(file, "utf8")).revertedAt).toBeTruthy();
    await expect(revertCmd(r, "j-m", out)).rejects.toThrow(/ALREADY_REVERTED/);
  });

  it("refuses a job that is not merged and an unknown job", async () => {
    const r = makeRepo();
    await initCmd(r, out);
    fakeJob(r, "j-d", "done");
    await expect(revertCmd(r, "j-d", out)).rejects.toThrow(/NOT_MERGED/);
    await expect(revertCmd(r, "nope", out)).rejects.toThrow(/No job/);
  });
});

describe("logs and status sanitization", () => {
  const ESC = "\u001b";
  const BEL = "\u0007";
  const OSC = `${ESC}]52;c;ZGF0YQ${BEL}`;
  const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/;

  it("renderEvent strips ANSI, OSC and control/bidi sequences from fields", () => {
    const init = renderEvent({
      type: "system", subtype: "init",
      model: `${ESC}[31mclaude${ESC}[0m`,
      session_id: `${OSC}abcdef123456`,
      permissionMode: `bypass${ESC}[2J\nspoof`,
      tools: [{}, {}],
    });
    expect(init).toHaveLength(1);
    expect(init[0]).not.toMatch(CONTROL);
    expect(init[0]).not.toContain("\n");
    expect(init[0]).toBe("init: model=claude session=abcdef12 tools=2 mode=bypass spoof");

    const retry = renderEvent({
      type: "system", subtype: "api_retry", attempt: `2${BEL}`, error_status: `${ESC}[31m503`,
    });
    expect(retry).toEqual(["api retry 2 HTTP 503"]);

    const assistant = renderEvent({
      type: "assistant",
      message: {
        content: [
          { type: "text", text: `hello ${ESC}[31mred${ESC}[0m\nsecond \u202e line` },
          { type: "tool_use", name: `Bash${ESC}[31m`, input: { command: `echo ${OSC}hi${BEL}` } },
        ],
      },
    });
    expect(assistant).toHaveLength(2);
    expect(assistant[0]).not.toMatch(CONTROL);
    expect(assistant[0]).toContain("hello red");
    expect(assistant[0]).toContain("\nsecond");
    expect(assistant[0]).toContain("line");
    expect(assistant[1]).toBe("tool: Bash echo hi");

    const result = renderEvent({
      type: "result", subtype: `success${ESC}[0m`,
      result: `done ${OSC}ok${ESC}[1;31m\nmore`,
      usage: { input_tokens: 1, output_tokens: 2, cache_read_input_tokens: 3 },
    });
    expect(result).toEqual(["result [success]: done ok more (tokens: 1 in, 2 out, 3 cache)"]);
  });

  it("logsCmd strips raw escapes from stream events", async () => {
    const r = makeRepo();
    await initCmd(r, out);
    const stream = [
      JSON.stringify({
        type: "assistant",
        message: {
          content: [
            { type: "text", text: `safe ${ESC}[31mtext${ESC}[0m ${OSC}tail` },
            { type: "tool_use", name: `Read${ESC}[2J`, input: { file_path: `a${BEL}.ts` } },
          ],
        },
      }),
      JSON.stringify({ type: "result", subtype: "success", result: `${ESC}[31mok${OSC}${BEL}` }),
    ].join("\n") + "\n";
    fakeJob(r, "j-esc", "done", { stream });
    lines = [];
    await logsCmd(r, "j-esc", out);
    const t = text();
    expect(t).not.toMatch(CONTROL);
    expect(t).not.toContain("]52;c");
    expect(t).toContain("safe text");
    expect(t).toContain("Read");
    expect(t).toContain("ok");
  });

  it("statusCmd renders each job row on one sanitized line", async () => {
    const r = makeRepo();
    await initCmd(r, out);
    const f = fakeJob(r, "j-esc", "done");
    const jobFile = join(f.dir, "job.json");
    const job = JSON.parse(readFileSync(jobFile, "utf8"));
    job.role = `coder${OSC}\nrole`;
    job.lastActivity = `edit \u202e${ESC}[2Jspoofed`;
    job.tokens = { input: `1${ESC}[31m`, output: 2, cacheRead: 3 };
    writeFileSync(jobFile, JSON.stringify(job));

    lines = [];
    await statusCmd(r, out);
    expect(lines).toHaveLength(3);
    for (const line of lines) {
      expect(line).not.toMatch(CONTROL);
      expect(line).not.toContain("\n");
      expect(line).not.toContain("]52;c");
    }
    expect(lines[1]).toContain("j-esc");
    expect(lines[1]).toContain("coder role");
    expect(lines[1]).toContain("edit spoofed");
  });
});
