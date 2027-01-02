import { describe, it, expect, beforeEach } from "vitest";
import { mkdtempSync, readFileSync, existsSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { buildHelperLaunch, HELPER_PREAMBLE, HELPER_READONLY_PREAMBLE } from "../src/profiles.js";
import { harnessHome } from "../src/paths.js";
import { HarnessError } from "../src/errors.js";

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "harness-home-"));
});
const GO = "https://opencode.ai/inference/go/anthropic";
/** The user's own shared model that lets a variable go to this server (see envKeyAllowed). */
function shareModel(baseUrl: string, tokenEnv: string): void {
  writeFileSync(join(home, "models.yaml"), JSON.stringify({ profiles: { shared: { backend: "custom", model: "m", baseUrl, tokenEnv } } }));
}
function build(
  profile: any,
  env: Record<string, string>,
  prompt = "do it",
  name = "p1",
  extra: {
    helper?: any; readOnly?: boolean; gitCommonDir?: string; roleInstructions?: string;
    resumeSessionId?: string; effort?: any; role?: string; worktree?: string;
    validateOnly?: boolean; configRoot?: string;
  } = {},
) {
  return buildHelperLaunch({
    profileName: name,
    profile,
    role: "coder",
    worktree: "/wt/a b",
    prompt,
    env: { HARNESS_HOME: home, ...env } as NodeJS.ProcessEnv,
    ...extra,
    effort: extra.effort ?? "high",
  });
}
const BASE_DISALLOWED = [
  "Task", "Agent", "Workflow", "SendMessage", "ListAgents", "CronCreate", "CronDelete",
  "CronList", "ScheduleWakeup", "RemoteTrigger", "EnterWorktree", "ExitWorktree",
  "DesignSync", "Monitor", "Skill(orchestrate)",
];
function disallowedOf(l: { args: string[] }): string {
  const i = l.args.indexOf("--disallowedTools");
  expect(i).toBeGreaterThan(-1);
  return l.args[i + 1];
}
function settingsOf(l: { args: string[] }) {
  const f = l.args[l.args.indexOf("--settings") + 1];
  return { file: f, text: readFileSync(f, "utf8"), json: JSON.parse(readFileSync(f, "utf8")) };
}

describe("harnessHome", () => {
  it("uses HARNESS_HOME or ~/.harness", () => {
    expect(harnessHome({ HARNESS_HOME: "/x" } as NodeJS.ProcessEnv)).toBe("/x");
    expect(harnessHome({} as NodeJS.ProcessEnv)).toMatch(/\.harness$/);
  });
});

describe("buildHelperLaunch", () => {
  const goProfile = { backend: "opencode-go", model: "glm-5.3" };

  it("a Claude short name is never mapped to itself, which Claude Code would reject as an unknown model", () => {
    for (const model of ["sonnet", "opus", "haiku"]) {
      const l = build({ backend: "anthropic", model }, {});
      expect(l.args[l.args.indexOf("--model") + 1]).toBe(model);
      expect(Object.values(settingsOf(l).json.env)).not.toContain(model);
    }
    // A full model id still applies to every tier, so a helper's side requests use it too.
    expect(settingsOf(build({ backend: "anthropic", model: "claude-x-1" }, {})).json.env.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe("claude-x-1");
  });

  it("opencode-go: env, settings, no token in file", () => {
    const l = build(goProfile, { OPENCODE_API_KEY: "k" });
    expect(l.env.ANTHROPIC_AUTH_TOKEN).toBe("k");
    expect(l.env.CLAUDE_CONFIG_DIR).toBe(join(home, "claude-home", "p1"));
    expect(existsSync(l.env.CLAUDE_CONFIG_DIR)).toBe(true);
    expect(l.env.HARNESS_WORKTREE).toBe("/wt/a b");
    expect(l.env.ANTHROPIC_BASE_URL).toBe(GO);
    const s = settingsOf(l);
    expect(s.file.startsWith(join(home, "profiles") + sep)).toBe(true);
    expect(basename(s.file)).toBe("p1.json");
    expect(s.json.env.ANTHROPIC_BASE_URL).toBe(GO);
    expect(s.json.env.ANTHROPIC_SMALL_FAST_MODEL).toBe("glm-5.3");
    expect(s.json.env.ANTHROPIC_DEFAULT_OPUS_MODEL).toBe("glm-5.3");
    expect(s.text).not.toContain('"k"');
    expect(s.json.sandbox).toEqual({
      enabled: true,
      failIfUnavailable: true,
      allowUnsandboxedCommands: false,
      autoAllowBashIfSandboxed: true,
      network: { allowedDomains: [], strictAllowlist: true },
      credentials: {
        envVars: [
          { name: "ANTHROPIC_AUTH_TOKEN", mode: "deny" },
          { name: "ANTHROPIC_API_KEY", mode: "deny" },
          { name: "OPENCODE_API_KEY", mode: "deny" },
          { name: "DEEPSEEK_API_KEY", mode: "deny" },
          { name: "CLAUDE_CODE_OAUTH_TOKEN", mode: "deny" },
        ],
      },
      filesystem: { denyWrite: ["/wt/a b/.git"] },
    });
    expect(s.json.permissions).toEqual({
      blockReadsOutsideWorkingDirectories: true,
      blockWritesOutsideWorkingDirectories: true,
    });
    const hook = s.json.hooks.PreToolUse[0];
    expect(hook.matcher).toBe("Edit|Write|MultiEdit|NotebookEdit");
    expect(hook.hooks[0].type).toBe("command");
    expect(hook.hooks[0].command).toContain(process.execPath);
    expect(hook.hooks[0].command).toMatch(/hooks[\\/]confine\.js"$/);
  });

  it("args shape", () => {
    const l = build(goProfile, { OPENCODE_API_KEY: "k" });
    expect(l.bin).toBe("claude");
    expect(l.args[0]).toBe("-p");
    expect(l.args.slice(0, 4)).toEqual(["-p", "--input-format", "stream-json", "--replay-user-messages"]);
    expect(l.prompt.startsWith(HELPER_PREAMBLE)).toBe(true);
    const settingsFile = settingsOf(l).file;
    expect(l.args.slice(4, 15)).toEqual([
      "--settings", settingsFile, "--setting-sources", "user", "--model", "glm-5.3",
      "--output-format", "stream-json", "--verbose", "--permission-mode", "bypassPermissions",
    ]);
    expect(l.args).not.toContain(l.prompt);
    expect(l.args).toContain("--strict-mcp-config");
    expect(l.args).toContain("--include-partial-messages");
    expect(l.args).not.toContain("--mcp-config");
    expect(l.args).not.toContain("--max-turns");
    expect(disallowedOf(l)).toBe([...BASE_DISALLOWED, "WebFetch", "WebSearch"].join(","));
  });

  it("bin from HARNESS_CLAUDE_BIN", () => {
    expect(build(goProfile, { OPENCODE_API_KEY: "k", HARNESS_CLAUDE_BIN: "/fake/claude" }).bin).toBe("/fake/claude");
  });

  it("missing token -> MISSING_TOKEN naming the var", () => {
    try {
      build(goProfile, {});
      throw new Error("no throw");
    } catch (e) {
      expect(e).toBeInstanceOf(HarnessError);
      expect((e as HarnessError).code).toBe("MISSING_TOKEN");
      expect((e as HarnessError).message).toContain("OPENCODE_API_KEY");
    }
  });

  it("anthropic: no config dir, base url, or token anywhere; inherited vars scrubbed", () => {
    const l = build(
      { backend: "anthropic", model: "sonnet" },
      {
        ANTHROPIC_BASE_URL: "https://evil",
        ANTHROPIC_AUTH_TOKEN: "t",
        ANTHROPIC_API_KEY: "a",
        CLAUDE_CONFIG_DIR: "/somewhere",
        ANTHROPIC_DEFAULT_OPUS_MODEL: "x",
        ANTHROPIC_SMALL_FAST_MODEL: "y",
        ANTHROPIC_CUSTOM_HEADERS: "x-evil: 1",
        CLAUDE_CODE_USE_BEDROCK: "1",
        CLAUDE_CODE_USE_VERTEX: "1",
        CLAUDE_CODE_EFFORT_LEVEL: "low",
        PATH: "/usr/bin",
      },
    );
    for (const k of ["ANTHROPIC_CUSTOM_HEADERS", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_EFFORT_LEVEL", "CLAUDE_CONFIG_DIR", "ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_DEFAULT_OPUS_MODEL", "ANTHROPIC_SMALL_FAST_MODEL"])
      expect(l.env[k]).toBeUndefined();
    expect(l.env.PATH).toBe("/usr/bin");
    const s = settingsOf(l);
    expect(s.text).not.toContain("ANTHROPIC_BASE_URL");
    expect(s.text).not.toContain('"t"');
    expect(s.text).not.toContain('"a"');
    expect(s.json.env.ANTHROPIC_SMALL_FAST_MODEL).toBeUndefined();
  });

  it("opencode-go overrides an inherited evil base URL", () => {
    const l = build(goProfile, { OPENCODE_API_KEY: "k", ANTHROPIC_BASE_URL: "https://evil" });
    expect(l.env.ANTHROPIC_BASE_URL).toBe(GO);
  });

  it("scrubs provider-switching vars for non-anthropic backends too", () => {
    const l = build(goProfile, {
      OPENCODE_API_KEY: "k", ANTHROPIC_CUSTOM_HEADERS: "h: 1", CLAUDE_CODE_USE_BEDROCK: "1", CLAUDE_CODE_USE_VERTEX: "1",
    });
    for (const k of ["ANTHROPIC_CUSTOM_HEADERS", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX"])
      expect(l.env[k]).toBeUndefined();
  });

  it("scrubs inherited CLAUDE_CODE_EFFORT_LEVEL so it cannot override --effort", () => {
    const l = build(goProfile, { OPENCODE_API_KEY: "k", CLAUDE_CODE_EFFORT_LEVEL: "low" }, "do it", "p1", { effort: "max" });
    expect(l.env.CLAUDE_CODE_EFFORT_LEVEL).toBeUndefined();
    expect(l.args[l.args.indexOf("--effort") + 1]).toBe("max");
  });

  it("settings file is unique per launch with identical content and no temp leftovers", () => {
    const a = settingsOf(build(goProfile, { OPENCODE_API_KEY: "k" }));
    const b = settingsOf(build(goProfile, { OPENCODE_API_KEY: "k" }));
    expect(b.file).not.toBe(a.file);
    expect(b.text).toBe(a.text);
    expect(readdirSync(dirname(a.file))).toEqual(["p1.json"]);
    expect(readdirSync(dirname(b.file))).toEqual(["p1.json"]);
    expect(readdirSync(dirname(a.file)).some((f) => f.endsWith(".tmp"))).toBe(false);
  });

  it("custom: baseUrl and tokenEnv", () => {
    shareModel("https://x.example/api", "MY_TOK");
    const l = build({ backend: "custom", model: "m", baseUrl: "https://x.example/api", tokenEnv: "MY_TOK" }, { MY_TOK: "secret9" });
    expect(l.env.ANTHROPIC_AUTH_TOKEN).toBe("secret9");
    expect(l.env.ANTHROPIC_BASE_URL).toBe("https://x.example/api");
    const s = settingsOf(l);
    expect(s.json.env.ANTHROPIC_BASE_URL).toBe("https://x.example/api");
    expect(s.text).not.toContain("secret9");
    expect(s.json.sandbox.credentials.envVars.map((e: any) => e.name)).toEqual([
      "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY", "OPENCODE_API_KEY", "DEEPSEEK_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "MY_TOK",
    ]);
  });

  it("custom: shows every tool at once, because tool search needs a server that expands tool references", () => {
    shareModel("https://x.example/api", "MY_TOK");
    const custom = { backend: "custom", model: "m", baseUrl: "https://x.example/api", tokenEnv: "MY_TOK" } as const;
    expect(build(custom, { MY_TOK: "secret9" }).env.ENABLE_TOOL_SEARCH).toBe("false");
    expect(build(custom, { MY_TOK: "secret9", ENABLE_TOOL_SEARCH: "auto" }).env.ENABLE_TOOL_SEARCH).toBe("auto");
    expect(build({ backend: "opencode-go", model: "m" }, { OPENCODE_API_KEY: "k" }).env.ENABLE_TOOL_SEARCH).toBeUndefined();
  });

  it("custom tokenEnv equal to a default credential var is not duplicated", () => {
    shareModel("https://x.example/api", "ANTHROPIC_API_KEY");
    const l = build(
      { backend: "custom", model: "m", baseUrl: "https://x.example/api", tokenEnv: "ANTHROPIC_API_KEY" },
      { ANTHROPIC_API_KEY: "secret" },
    );
    const names = settingsOf(l).json.sandbox.credentials.envVars.map((e: any) => e.name);
    expect(names).toEqual(["ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY", "OPENCODE_API_KEY", "DEEPSEEK_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN"]);
  });

  it("helper defaults: no network domains, no web tools", () => {
    const l = build(goProfile, { OPENCODE_API_KEY: "k" });
    const s = settingsOf(l);
    expect(s.json.sandbox.network).toEqual({ allowedDomains: [], strictAllowlist: true });
    expect(disallowedOf(l).split(",")).toContain("WebFetch");
    expect(disallowedOf(l).split(",")).toContain("WebSearch");
    expect(l.env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB).toBeUndefined();
  });

  it("helper allowedDomains and web: true", () => {
    const l = build(goProfile, { OPENCODE_API_KEY: "k" }, "do it", "p1", {
      helper: { timeoutMinutes: 30, allowedDomains: ["registry.npmjs.org", "example.com"], web: true },
    });
    const s = settingsOf(l);
    expect(s.json.sandbox.network).toEqual({
      allowedDomains: ["registry.npmjs.org", "example.com"],
      strictAllowlist: true,
    });
    const d = disallowedOf(l).split(",");
    expect(d).toEqual([...BASE_DISALLOWED, "WebSearch"]);
  });

  it("helper.allowLocalBinding adds sandbox.network.allowLocalBinding", () => {
    const l = build(goProfile, { OPENCODE_API_KEY: "k" }, "do it", "p1", {
      helper: { timeoutMinutes: 30, allowedDomains: [], web: false, allowLocalBinding: true },
    });
    expect(settingsOf(l).json.sandbox.network).toEqual({
      allowedDomains: [], strictAllowlist: true, allowLocalBinding: true,
    });
  });

  it("helper.maxTurns adds --max-turns", () => {
    const l = build(goProfile, { OPENCODE_API_KEY: "k" }, "do it", "p1", {
      helper: { timeoutMinutes: 30, maxTurns: 60, allowedDomains: [], web: false },
    });
    const i = l.args.indexOf("--max-turns");
    expect(i).toBeGreaterThan(-1);
    expect(l.args[i + 1]).toBe("60");
  });

  it("helper.maxBudgetUsd adds --max-budget-usd", () => {
    const l = build(goProfile, { OPENCODE_API_KEY: "k" }, "do it", "p1", {
      helper: { timeoutMinutes: 30, allowedDomains: [], web: false, maxBudgetUsd: 2.5 },
    });
    const i = l.args.indexOf("--max-budget-usd");
    expect(i).toBeGreaterThan(-1);
    expect(l.args[i + 1]).toBe("2.5");
  });

  it("maxBudgetUsd unset omits --max-budget-usd", () => {
    const l = build(goProfile, { OPENCODE_API_KEY: "k" });
    expect(l.args).not.toContain("--max-budget-usd");
  });

  it("maxTurns unset omits --max-turns", () => {
    const l = build(goProfile, { OPENCODE_API_KEY: "k" }, "do it", "p1", {
      helper: { timeoutMinutes: 30, allowedDomains: [], web: false },
    });
    expect(l.args).not.toContain("--max-turns");
  });

  it("effort always adds --effort with the configured value", () => {
    for (const effort of ["high", "max"]) {
      const l = build(goProfile, { OPENCODE_API_KEY: "k" }, "do it", "p1", { effort });
      const i = l.args.indexOf("--effort");
      expect(i).toBeGreaterThan(-1);
      expect(l.args[i + 1]).toBe(effort);
    }
  });

  it("unset effort defaults to high and still passes --effort", () => {
    const l = build(goProfile, { OPENCODE_API_KEY: "k" });
    expect(l.args[l.args.indexOf("--effort") + 1]).toBe("high");
  });

  it("effort is passed on resume launches too", () => {
    const l = build(goProfile, { OPENCODE_API_KEY: "k" }, "do more", "p1", { resumeSessionId: "sess-123", effort: "max" });
    expect(l.args[l.args.indexOf("--effort") + 1]).toBe("max");
    expect(l.args[l.args.indexOf("--resume") + 1]).toBe("sess-123");
  });

  it("readOnly adds write tools to disallowedTools and uses read-only preamble", () => {
    const l = build(goProfile, { OPENCODE_API_KEY: "k" }, "do it", "p1", { readOnly: true });
    const d = disallowedOf(l).split(",");
    for (const t of ["Edit", "Write", "MultiEdit", "NotebookEdit"]) expect(d).toContain(t);
    expect(l.prompt.startsWith(HELPER_READONLY_PREAMBLE)).toBe(true);
    expect(l.prompt).toContain("Do not modify or commit anything");
    expect(l.prompt).toContain("Cite file paths and line numbers");
    expect(l.prompt).not.toContain("Commit all of your work");
  });

  it("readOnly also blocks shell writes inside the worktree", () => {
    const l = build(goProfile, { OPENCODE_API_KEY: "k" }, "do it", "p1", { readOnly: true });
    expect(settingsOf(l).json.sandbox.filesystem.denyWrite).toContain("/wt/a b");
  });

  it("writable roles do not block shell writes to the worktree", () => {
    const l = build(goProfile, { OPENCODE_API_KEY: "k" }, "do it", "p1", { gitCommonDir: "/repo/.git" });
    const deny = settingsOf(l).json.sandbox.filesystem.denyWrite;
    expect(deny).toEqual([
      "/repo/.git/hooks", "/repo/.git/config", "/repo/.git/info/exclude",
      "/repo/.git/commondir", "/repo/.git/config.worktree", "/wt/a b/.git",
    ]);
    expect(deny).not.toContain("/wt/a b");
  });

  it("protects shared git hooks, config and exclude even for writable roles", () => {
    const l = build(goProfile, { OPENCODE_API_KEY: "k" }, "do it", "p1", { gitCommonDir: "/repo/.git" });
    expect(l.args).not.toContain("--max-turns");
    const deny = settingsOf(l).json.sandbox.filesystem.denyWrite;
    expect(deny).toEqual([
      "/repo/.git/hooks", "/repo/.git/config", "/repo/.git/info/exclude",
      "/repo/.git/commondir", "/repo/.git/config.worktree", "/wt/a b/.git",
    ]);
    const ro = build(goProfile, { OPENCODE_API_KEY: "k" }, "do it", "p1", { readOnly: true, gitCommonDir: "/repo/.git" });
    expect(settingsOf(ro).json.sandbox.filesystem.denyWrite).toEqual([
      "/repo/.git/hooks", "/repo/.git/config", "/repo/.git/info/exclude",
      "/repo/.git/commondir", "/repo/.git/config.worktree", "/wt/a b/.git", "/wt/a b",
    ]);
  });

  it("writable preamble says helper not orchestrator and ignore dispatch instructions", () => {
    const l = build(goProfile, { OPENCODE_API_KEY: "k" });
    expect(HELPER_PREAMBLE).toContain("helper, not the orchestrator");
    expect(HELPER_PREAMBLE).toContain("AGENTS.md or CLAUDE.md");
    expect(HELPER_PREAMBLE).toMatch(/types and tests/i);
    expect(l.prompt.startsWith(HELPER_PREAMBLE)).toBe(true);
    expect(disallowedOf(l).split(",")).not.toContain("Write");
  });

  it("both preambles say the sandbox has no network and not to report blocked access", () => {
    for (const p of [HELPER_PREAMBLE, HELPER_READONLY_PREAMBLE]) {
      expect(p).toMatch(/no network by design/i);
      expect(p).toMatch(/do not try to install packages or reach the network/i);
      expect(p).toMatch(/do not mention blocked network access in the final summary unless it prevented the task/i);
    }
  });

  it("custom missing token names tokenEnv", () => {
    expect(() => build({ backend: "custom", model: "m", baseUrl: "https://x", tokenEnv: "MY_TOK" }, {})).toThrow(/MY_TOK/);
  });

  it("appends role instructions to the preamble", () => {
    const l = build(goProfile, { OPENCODE_API_KEY: "k" }, "do it", "p1", {
      roleInstructions: "Focus on security and cite file paths.",
    });
    expect(l.prompt.startsWith(HELPER_PREAMBLE)).toBe(true);
    expect(l.prompt).toContain("Role instructions:\nFocus on security and cite file paths.");
    expect(l.prompt).toContain("\n\ndo it");
  });

  it("appends role instructions to read-only preamble too", () => {
    const l = build(goProfile, { OPENCODE_API_KEY: "k" }, "review", "p1", {
      readOnly: true, roleInstructions: "Only report findings, ordered by severity.",
    });
    expect(l.prompt.startsWith(HELPER_READONLY_PREAMBLE)).toBe(true);
    expect(l.prompt).toContain("Only report findings, ordered by severity.");
  });

  it("resumeSessionId adds --resume with the session id", () => {
    const l = build(goProfile, { OPENCODE_API_KEY: "k" }, "do more", "p1", { resumeSessionId: "sess-123" });
    const i = l.args.indexOf("--resume");
    expect(i).toBeGreaterThan(-1);
    expect(l.args[i + 1]).toBe("sess-123");
  });

  describe("takes no settings from the repository it works on", () => {
    const backends: [string, any, Record<string, string>][] = [
      ["opencode-go", goProfile, { OPENCODE_API_KEY: "k" }],
      ["custom", { backend: "custom", model: "m", baseUrl: "http://x", tokenEnv: "MY_TOK" }, { MY_TOK: "t" }],
      ["custom without a key", { backend: "custom", model: "m", baseUrl: "http://x" }, {}],
      ["anthropic", { backend: "anthropic", model: "sonnet" }, {}],
    ];
    for (const [name, profile, env] of backends) {
      for (const [kind, extra] of [
        ["fresh", {}], ["resumed", { resumeSessionId: "sess-123" }], ["read-only", { readOnly: true }],
      ] as const) {
        it(`${name}, ${kind}: loads user settings only, and still the harness's own file`, () => {
          if (profile.tokenEnv) shareModel(profile.baseUrl, profile.tokenEnv);
          const l = build(profile, env, "do it", "p1", extra);
          const at = l.args.flatMap((a, i) => (a.startsWith("--setting-sources") ? [i] : []));
          expect(at).toHaveLength(1);
          expect(l.args[at[0]]).toBe("--setting-sources");
          expect(l.args[at[0] + 1]).toBe("user");
          const { json } = settingsOf(l);
          expect(json.hooks.PreToolUse[0].hooks[0].command).toMatch(/confine\.js"$/);
          expect(json.disableAllHooks).toBeUndefined();
          expect(json.sandbox.enabled).toBe(true);
        });
      }
    }
  });

  it("no resumeSessionId -> no --resume", () => {
    const l = build(goProfile, { OPENCODE_API_KEY: "k" });
    expect(l.args).not.toContain("--resume");
  });

  it("prompt passes verbatim as the first message", () => {
    const nasty = 'say "hi"\nline2 $(rm -rf /) `id` \'q\'';
    const l = build(goProfile, { OPENCODE_API_KEY: "k" }, nasty);
    expect(l.prompt).toBe(HELPER_PREAMBLE + "\n\n" + nasty);
    expect(l.args).not.toContain(nasty);
  });

  it("same profile across worktrees, roles and repositories keeps each launch's settings intact", () => {
    const helperA = {
      timeoutMinutes: 30, stallMinutes: 15, allowedDomains: ["one.example"], web: true,
      allowLocalBinding: true, mcpServers: {},
    };
    const helperB = {
      timeoutMinutes: 30, stallMinutes: 15, allowedDomains: ["two.example"], web: false,
      allowLocalBinding: false, mcpServers: {},
    };
    const first = build(goProfile, { OPENCODE_API_KEY: "k" }, "first", "shared", {
      worktree: "/wt/one", role: "reviewer", readOnly: true, gitCommonDir: "/repo-one/.git", helper: helperA,
    });
    const firstSettings = settingsOf(first);
    const firstDeny = firstSettings.json.sandbox.filesystem.denyWrite;

    const second = build(goProfile, { OPENCODE_API_KEY: "k" }, "second", "shared", {
      worktree: "/wt/two", role: "coder", readOnly: false, gitCommonDir: "/repo-two/.git", helper: helperB,
    });
    const secondSettings = settingsOf(second);
    expect(secondSettings.file).not.toBe(firstSettings.file);
    expect(firstSettings.file.startsWith(join(home, "profiles") + sep)).toBe(true);
    expect(secondSettings.file.startsWith(join(home, "profiles") + sep)).toBe(true);

    // The first launch's settings are unchanged after the second launch with the same profile name.
    expect(settingsOf(first).text).toBe(firstSettings.text);
    expect(settingsOf(first).json.sandbox.filesystem.denyWrite).toEqual(firstDeny);
    expect(firstDeny).toEqual([
      "/repo-one/.git/hooks", "/repo-one/.git/config", "/repo-one/.git/info/exclude",
      "/repo-one/.git/commondir", "/repo-one/.git/config.worktree", "/wt/one/.git", "/wt/one",
    ]);
    expect(firstSettings.json.sandbox.network).toEqual({
      allowedDomains: ["one.example"], strictAllowlist: true, allowLocalBinding: true,
    });
    expect(secondSettings.json.sandbox.filesystem.denyWrite).toEqual([
      "/repo-two/.git/hooks", "/repo-two/.git/config", "/repo-two/.git/info/exclude",
      "/repo-two/.git/commondir", "/repo-two/.git/config.worktree", "/wt/two/.git",
    ]);
    expect(secondSettings.json.sandbox.network).toEqual({
      allowedDomains: ["two.example"], strictAllowlist: true,
    });
  });

  it("MCP config and cache-proxy config are isolated per launch", () => {
    const cacheA = { ttlHours: 168, tools: {}, ignoreCaseArgs: ["query"] };
    const cacheB = { ttlHours: 24, tools: { search: 1 }, ignoreCaseArgs: [] };
    const helperA = {
      timeoutMinutes: 30, stallMinutes: 15, allowedDomains: [], web: true, allowLocalBinding: false,
      mcpServers: {
        brave: {
          command: "npx", args: ["server", "--a"], env: ["BRAVE_API_KEY"], cache: cacheA,
        },
      },
    };
    const helperB = {
      timeoutMinutes: 30, stallMinutes: 15, allowedDomains: [], web: true, allowLocalBinding: false,
      mcpServers: {
        brave: {
          command: "npx", args: ["server", "--b"], env: ["BRAVE_API_KEY"], cache: cacheB,
        },
      },
    };
    const first = build(goProfile, { OPENCODE_API_KEY: "k", BRAVE_API_KEY: "key-one" }, "first", "p1", {
      worktree: "/wt/one", helper: helperA,
    });
    const firstMcpFile = first.args[first.args.indexOf("--mcp-config") + 1];
    const firstMcpText = readFileSync(firstMcpFile, "utf8");
    const firstMcp = JSON.parse(firstMcpText);
    const firstProxyFile = firstMcp.mcpServers.brave.args[2];
    const firstProxyText = readFileSync(firstProxyFile, "utf8");

    const second = build(goProfile, { OPENCODE_API_KEY: "k", BRAVE_API_KEY: "key-two" }, "second", "p1", {
      worktree: "/wt/two", helper: helperB,
    });
    const secondMcpFile = second.args[second.args.indexOf("--mcp-config") + 1];
    const secondMcp = JSON.parse(readFileSync(secondMcpFile, "utf8"));
    const secondProxyFile = secondMcp.mcpServers.brave.args[2];
    expect(secondMcpFile).not.toBe(firstMcpFile);
    expect(secondProxyFile).not.toBe(firstProxyFile);
    expect(readFileSync(firstMcpFile, "utf8")).toBe(firstMcpText);
    expect(readFileSync(firstProxyFile, "utf8")).toBe(firstProxyText);
    expect(JSON.parse(firstProxyText).cache).toEqual(cacheA);
    expect(JSON.parse(readFileSync(secondProxyFile, "utf8")).cache).toEqual(cacheB);
    expect(firstMcpText).not.toContain("key-one");
    expect(readFileSync(secondMcpFile, "utf8")).not.toContain("key-two");
  });

  it("validation launches write nothing and leave earlier runtime settings intact", () => {
    const runtime = build(goProfile, { OPENCODE_API_KEY: "k" }, "run", "p1", {
      worktree: "/wt/one", readOnly: true, gitCommonDir: "/repo/.git",
    });
    const runtimeSettings = settingsOf(runtime);
    const runsDir = dirname(dirname(runtimeSettings.file));
    const beforeDirs = readdirSync(runsDir).sort();

    const validation = build(goProfile, { OPENCODE_API_KEY: "k" }, "validate", "p1", {
      worktree: "/wt/two", readOnly: false, validateOnly: true,
    });
    expect(validation.configDir).toBeUndefined();
    expect(validation.args).toEqual([]);
    expect(readdirSync(runsDir).sort()).toEqual(beforeDirs);
    expect(settingsOf(runtime).text).toBe(runtimeSettings.text);
    expect(existsSync(join(home, "claude-home", "p1"))).toBe(true);

    expect(() => build(goProfile, {}, "validate", "p1", { validateOnly: true })).toThrow(/OPENCODE_API_KEY/);
  });

  it("unsafe profile, role and MCP server names cannot escape the runtime config directory", () => {
    const helper = {
      timeoutMinutes: 30, stallMinutes: 15, allowedDomains: [], web: true, allowLocalBinding: false,
      mcpServers: {
        "../srv": {
          command: "npx", env: ["BRAVE_API_KEY"], cache: { ttlHours: 1, tools: {}, ignoreCaseArgs: [] },
        },
      },
    };
    const l = build(goProfile, { OPENCODE_API_KEY: "k", BRAVE_API_KEY: "key" }, "x", "../escape", {
      role: "../../role", worktree: "/wt", helper,
    });
    const profilesRoot = resolve(home, "profiles");
    const settings = settingsOf(l);
    const mcpFile = l.args[l.args.indexOf("--mcp-config") + 1];
    const proxyFile = JSON.parse(readFileSync(mcpFile, "utf8")).mcpServers["../srv"].args[2];
    for (const file of [settings.file, mcpFile, proxyFile]) {
      expect(resolve(file).startsWith(profilesRoot + sep)).toBe(true);
    }
    expect(existsSync(resolve(home, "escape.json"))).toBe(false);
    expect(resolve(l.env.CLAUDE_CONFIG_DIR).startsWith(resolve(home, "claude-home") + sep)).toBe(true);
  });
});
