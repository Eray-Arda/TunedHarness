import { describe, it, expect, beforeEach } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildHelperLaunch, missingLaunchEnv } from "../src/profiles.js";
import { credentialName, NO_KEY_TOKEN, parseConfig, type HarnessConfig, type Profile } from "../src/config.js";
import { HarnessError } from "../src/errors.js";

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "harness-limits-home-"));
});

const HELPER: HarnessConfig["helper"] = {
  timeoutMinutes: 30, stallMinutes: 15, allowedDomains: [], web: false, allowLocalBinding: false, mcpServers: {},
};

function build(profile: Profile, env: Record<string, string> = {}) {
  return buildHelperLaunch({
    profileName: "p", profile, role: "coder", worktree: "/wt/a", prompt: "do it",
    env: { HARNESS_HOME: home, ...env } as NodeJS.ProcessEnv,
    effort: "high",
  });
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

function parse(profile: Record<string, unknown>): Profile {
  return parseConfig({ roles: {}, profiles: { p: profile } }, "config.yaml").profiles.p;
}

describe("per-model limits", () => {
  it("sets both CLAUDE_CODE_MAX variables from the profile", () => {
    // Inherited env has 1000 / 500; profile has 524288 / 65536.
    const l = build(
      { backend: "anthropic", model: "m", contextWindow: 524288, maxOutputTokens: 65536 },
      { CLAUDE_CODE_MAX_CONTEXT_TOKENS: "1000", CLAUDE_CODE_MAX_OUTPUT_TOKENS: "500" },
    );
    expect(l.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBe("524288");
    expect(l.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS).toBe("65536");
  });

  it("passes inherited values through when the profile sets none", () => {
    const l = build(
      { backend: "anthropic", model: "m" },
      { CLAUDE_CODE_MAX_CONTEXT_TOKENS: "1000", CLAUDE_CODE_MAX_OUTPUT_TOKENS: "500" },
    );
    expect(l.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBe("1000");
    expect(l.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS).toBe("500");
  });

  it("rejects output larger than context on both runtimes", () => {
    // claude-code: checked on the effective values when both limits are set.
    expect(codeOf(() => parse({ backend: "anthropic", model: "m", contextWindow: 100, maxOutputTokens: 200 })).code).toBe("BAD_CONFIG");
    // deepseek-harness: top-level limits are compared after defaults fill native.
    expect(codeOf(() => parse({ backend: "opencode-go", model: "m", runtime: "deepseek-harness", contextWindow: 100, maxOutputTokens: 200 })).code).toBe("BAD_CONFIG");
    expect(codeOf(() => parse({ backend: "opencode-go", model: "m", runtime: "deepseek-harness", contextWindow: 100, native: { maxOutputTokens: 200 } })).code).toBe("BAD_CONFIG");
    // deepseek-harness: the native form keeps its existing behaviour.
    expect(codeOf(() => parse({ backend: "opencode-go", model: "m", runtime: "deepseek-harness", native: { contextWindow: 100, maxOutputTokens: 200 } })).code).toBe("BAD_CONFIG");
    // claude-code: one limit alone is fine, and output equal to context is fine.
    expect(parse({ backend: "anthropic", model: "m", contextWindow: 100 }).contextWindow).toBe(100);
    expect(parse({ backend: "anthropic", model: "m", contextWindow: 100, maxOutputTokens: 100 }).maxOutputTokens).toBe(100);
  });

  it("folds top-level limits into native for deepseek-harness", () => {
    const profile = parse({
      backend: "opencode-go", model: "m", runtime: "deepseek-harness", contextWindow: 200000, maxOutputTokens: 8000,
    });
    expect(profile.native).toEqual({ contextWindow: 200000, maxOutputTokens: 8000 });
    expect(profile.contextWindow).toBeUndefined();
    expect(profile.maxOutputTokens).toBeUndefined();
  });

  it("rejects the same limit in both places", () => {
    expect(codeOf(() => parse({
      backend: "opencode-go", model: "m", runtime: "deepseek-harness", contextWindow: 200000, native: { contextWindow: 300000 },
    })).code).toBe("BAD_CONFIG");
    expect(codeOf(() => parse({
      backend: "opencode-go", model: "m", runtime: "deepseek-harness", maxOutputTokens: 8000, native: { maxOutputTokens: 4000 },
    })).code).toBe("BAD_CONFIG");
  });

  it("allows different limits in the two places", () => {
    const profile = parse({
      backend: "opencode-go", model: "m", runtime: "deepseek-harness", contextWindow: 200000, native: { maxOutputTokens: 8000 },
    });
    expect(profile.native).toEqual({ contextWindow: 200000, maxOutputTokens: 8000 });
    expect(profile.contextWindow).toBeUndefined();
  });

  it("sends no-key to a custom server without tokenEnv on claude-code", () => {
    const profile: Profile = { backend: "custom", model: "m", baseUrl: "http://host:1" };
    expect(credentialName(profile)).toBeUndefined();
    // Without a credential name, missingLaunchEnv reports nothing for the model.
    expect(missingLaunchEnv(profile, HELPER, {}, "coder")).toEqual([]);
    const l = build(profile);
    expect(l.env.ANTHROPIC_AUTH_TOKEN).toBe(NO_KEY_TOKEN);
    expect(l.env.ANTHROPIC_BASE_URL).toBe("http://host:1");
  });
});
