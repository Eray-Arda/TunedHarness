import { describe, it, expect, beforeEach } from "vitest";
import { mkdtempSync, readFileSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildHelperLaunch, HELPER_PREAMBLE, HELPER_READONLY_PREAMBLE } from "../src/profiles.js";
import { harnessHome } from "../src/paths.js";
import { HarnessError } from "../src/errors.js";

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "harness-home-"));
});
const GO = "https://opencode.ai/inference/go/anthropic";
function build(
  profile: any,
  env: Record<string, string>,
  prompt = "do it",
  name = "p1",
  extra: { helper?: any; readOnly?: boolean; gitCommonDir?: string; roleInstructions?: string; resumeSessionId?: string; effort?: any; thinking?: boolean } = {},
) {
  return buildHelperLaunch({
    profileName: name,
    profile,
    worktree: "/wt/a b",
    prompt,
    env: { HARNESS_HOME: home, ...env } as NodeJS.ProcessEnv,
    ...extra,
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

  it("opencode-go: env, settings, no token in file", () => {
    const l = build(goProfile, { OPENCODE_API_KEY: "k" });
    expect(l.env.ANTHROPIC_AUTH_TOKEN).toBe("k");
    expect(l.env.CLAUDE_CONFIG_DIR).toBe(join(home, "claude-home", "p1"));
    expect(existsSync(l.env.CLAUDE_CONFIG_DIR)).toBe(true);
    expect(l.env.HARNESS_WORKTREE).toBe("/wt/a b");
    expect(l.env.ANTHROPIC_BASE_URL).toBe(GO);
    const s = settingsOf(l);
    expect(s.file).toBe(join(home, "profiles", "p1.json"));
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
        ],
      },
    });
    expect(s.json.permissions).toEqual({
      blockReadsOutsideWorkingDirectories: true,
      blockWritesOutsideWorkingDirectories: true,
    });
    expect(s.json.sandbox.filesystem).toBeUndefined();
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
    expect(l.args.slice(4, 13)).toEqual([
      "--settings", join(home, "profiles", "p1.json"), "--model", "glm-5.3",
      "--output-format", "stream-json", "--verbose", "--permission-mode", "bypassPermissions",
    ]);
    expect(l.args).not.toContain(l.prompt);
    expect(l.args).toContain("--strict-mcp-config");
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
        PATH: "/usr/bin",
      },
    );
    for (const k of ["ANTHROPIC_CUSTOM_HEADERS", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CONFIG_DIR", "ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_DEFAULT_OPUS_MODEL", "ANTHROPIC_SMALL_FAST_MODEL"])
      expect(l.env[k]).toBeUndefined();
    expect(l.env.PATH).toBe("/usr/bin");
    const s = settingsOf(l);
    expect(s.text).not.toContain("ANTHROPIC_BASE_URL");
    expect(s.text).not.toContain('"t"');
    expect(s.text).not.toContain('"a"');
    expect(s.json.env.ANTHROPIC_SMALL_FAST_MODEL).toBe("sonnet");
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

  it("settings file is written atomically (no temp leftovers) with identical content on rewrite", () => {
    const a = settingsOf(build(goProfile, { OPENCODE_API_KEY: "k" }));
    const b = settingsOf(build(goProfile, { OPENCODE_API_KEY: "k" }));
    expect(b.text).toBe(a.text);
    expect(readdirSync(join(home, "profiles"))).toEqual(["p1.json"]);
  });

  it("custom: baseUrl and tokenEnv", () => {
    const l = build({ backend: "custom", model: "m", baseUrl: "https://x.example/api", tokenEnv: "MY_TOK" }, { MY_TOK: "secret9" });
    expect(l.env.ANTHROPIC_AUTH_TOKEN).toBe("secret9");
    expect(l.env.ANTHROPIC_BASE_URL).toBe("https://x.example/api");
    const s = settingsOf(l);
    expect(s.json.env.ANTHROPIC_BASE_URL).toBe("https://x.example/api");
    expect(s.text).not.toContain("secret9");
    expect(s.json.sandbox.credentials.envVars.map((e: any) => e.name)).toEqual([
      "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY", "OPENCODE_API_KEY", "MY_TOK",
    ]);
  });

  it("custom tokenEnv equal to a default credential var is not duplicated", () => {
    const l = build(
      { backend: "custom", model: "m", baseUrl: "https://x.example/api", tokenEnv: "ANTHROPIC_API_KEY" },
      { ANTHROPIC_API_KEY: "secret" },
    );
    const names = settingsOf(l).json.sandbox.credentials.envVars.map((e: any) => e.name);
    expect(names).toEqual(["ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY", "OPENCODE_API_KEY"]);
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

  it("effort adds --effort with the configured value", () => {
    for (const effort of ["low", "medium", "high", "xhigh", "max"]) {
      const l = build(goProfile, { OPENCODE_API_KEY: "k" }, "do it", "p1", { effort });
      const i = l.args.indexOf("--effort");
      expect(i).toBeGreaterThan(-1);
      expect(l.args[i + 1]).toBe(effort);
    }
  });

  it("unset effort omits --effort", () => {
    const l = build(goProfile, { OPENCODE_API_KEY: "k" });
    expect(l.args).not.toContain("--effort");
  });

  it("effort is passed on resume launches too", () => {
    const l = build(goProfile, { OPENCODE_API_KEY: "k" }, "do more", "p1", { resumeSessionId: "sess-123", effort: "low" });
    expect(l.args[l.args.indexOf("--effort") + 1]).toBe("low");
    expect(l.args[l.args.indexOf("--resume") + 1]).toBe("sess-123");
  });

  it("thinking: false disables thinking through CLAUDE_CODE_EXTRA_BODY", () => {
    const l = build(goProfile, { OPENCODE_API_KEY: "k" }, "do it", "p1", { thinking: false });
    expect(JSON.parse(l.env.CLAUDE_CODE_EXTRA_BODY!)).toEqual({ thinking: { type: "disabled" } });
    expect(settingsOf(l).json.env.CLAUDE_CODE_EXTRA_BODY).toBeUndefined();
  });

  it("thinking: false merges an inherited JSON object and ignores invalid values", () => {
    const l = build(goProfile, {
      OPENCODE_API_KEY: "k",
      CLAUDE_CODE_EXTRA_BODY: JSON.stringify({ top_k: 40, thinking: { type: "enabled" } }),
    }, "do it", "p1", { thinking: false });
    expect(JSON.parse(l.env.CLAUDE_CODE_EXTRA_BODY!)).toEqual({ top_k: 40, thinking: { type: "disabled" } });
    for (const bad of ["not json", "[1,2]", "null", '"str"', "42"]) {
      const b = build(goProfile, { OPENCODE_API_KEY: "k", CLAUDE_CODE_EXTRA_BODY: bad }, "do it", "p1", { thinking: false });
      expect(JSON.parse(b.env.CLAUDE_CODE_EXTRA_BODY!)).toEqual({ thinking: { type: "disabled" } });
    }
  });

  it("thinking: false applies on resume launches too", () => {
    const l = build(goProfile, { OPENCODE_API_KEY: "k" }, "do more", "p1", { thinking: false, resumeSessionId: "sess-123" });
    expect(JSON.parse(l.env.CLAUDE_CODE_EXTRA_BODY!)).toEqual({ thinking: { type: "disabled" } });
    expect(l.args[l.args.indexOf("--resume") + 1]).toBe("sess-123");
  });

  it("thinking: true or unset leaves CLAUDE_CODE_EXTRA_BODY exactly as inherited", () => {
    const raw = '{"keep":{"a":1}}';
    for (const thinking of [undefined, true]) {
      const l = build(goProfile, { OPENCODE_API_KEY: "k", CLAUDE_CODE_EXTRA_BODY: raw }, "do it", "p1", { thinking });
      expect(l.env.CLAUDE_CODE_EXTRA_BODY).toBe(raw);
    }
    const none = build(goProfile, { OPENCODE_API_KEY: "k" }, "do it", "p1", { thinking: true });
    expect(none.env.CLAUDE_CODE_EXTRA_BODY).toBeUndefined();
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
    expect(deny).toEqual(["/repo/.git/hooks", "/repo/.git/config", "/repo/.git/info/exclude"]);
    expect(deny).not.toContain("/wt/a b");
  });

  it("protects shared git hooks, config and exclude even for writable roles", () => {
    const l = build(goProfile, { OPENCODE_API_KEY: "k" }, "do it", "p1", { gitCommonDir: "/repo/.git" });
    expect(l.args).not.toContain("--max-turns");
    const deny = settingsOf(l).json.sandbox.filesystem.denyWrite;
    expect(deny).toEqual(["/repo/.git/hooks", "/repo/.git/config", "/repo/.git/info/exclude"]);
    const ro = build(goProfile, { OPENCODE_API_KEY: "k" }, "do it", "p1", { readOnly: true, gitCommonDir: "/repo/.git" });
    expect(settingsOf(ro).json.sandbox.filesystem.denyWrite).toEqual([
      "/repo/.git/hooks", "/repo/.git/config", "/repo/.git/info/exclude", "/wt/a b",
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
});
