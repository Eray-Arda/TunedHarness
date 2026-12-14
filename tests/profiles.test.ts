import { describe, it, expect, beforeEach } from "vitest";
import { mkdtempSync, readFileSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildHelperLaunch, HELPER_PREAMBLE } from "../src/profiles.js";
import { harnessHome } from "../src/paths.js";
import { HarnessError } from "../src/errors.js";

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "harness-home-"));
});
const GO = "https://opencode.ai/inference/go/anthropic";
function build(profile: any, env: Record<string, string>, prompt = "do it", name = "p1") {
  return buildHelperLaunch({
    profileName: name,
    profile,
    worktree: "/wt/a b",
    prompt,
    env: { HARNESS_HOME: home, ...env } as NodeJS.ProcessEnv,
  });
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
    expect(s.text).not.toContain("ANTHROPIC_AUTH_TOKEN");
    expect(s.json.sandbox).toEqual({
      enabled: true,
      failIfUnavailable: true,
      allowUnsandboxedCommands: false,
      autoAllowBashIfSandboxed: true,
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
    expect(l.args[1].startsWith(HELPER_PREAMBLE)).toBe(true);
    expect(l.args.slice(2)).toEqual([
      "--settings", join(home, "profiles", "p1.json"), "--model", "glm-5.3",
      "--output-format", "stream-json", "--verbose", "--permission-mode", "bypassPermissions",
    ]);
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
    expect(s.text).not.toContain("ANTHROPIC_AUTH_TOKEN");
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
  });

  it("custom missing token names tokenEnv", () => {
    expect(() => build({ backend: "custom", model: "m", baseUrl: "https://x", tokenEnv: "MY_TOK" }, {})).toThrow(/MY_TOK/);
  });

  it("prompt passes verbatim as one arg", () => {
    const nasty = 'say "hi"\nline2 $(rm -rf /) `id` \'q\'';
    const l = build(goProfile, { OPENCODE_API_KEY: "k" }, nasty);
    expect(l.args).toContain(HELPER_PREAMBLE + "\n\n" + nasty);
  });
});
