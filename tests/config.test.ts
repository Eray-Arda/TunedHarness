import { describe, it, expect, beforeEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, resolveEffort, resolveRole, credentialName, EFFORT_LEVELS, SCRUBBED_ENV_NAMES, CREDENTIAL_ENV_NAMES, DEFAULT_CONTEXT_WINDOW, DEFAULT_MAX_OUTPUT_TOKENS, DEFAULT_RUNTIME, RUNTIMES, isReservedMcpEnvName, resolveRuntime, defaultConfigYaml } from "../src/config.js";
import { DEFAULT_CONFIG_YAML } from "./fixtures/default-config.js";
import { HarnessError } from "../src/errors.js";

let repo: string;
function write(yaml: string) {
  mkdirSync(join(repo, ".harness"), { recursive: true });
  writeFileSync(join(repo, ".harness", "config.yaml"), yaml);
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

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), "harness-cfg-"));
});

describe("loadConfig", () => {
  it("loads DEFAULT_CONFIG_YAML", () => {
    write(DEFAULT_CONFIG_YAML);
    const cfg = loadConfig(repo);
    expect(cfg.maxParallel).toBe(3);
    expect(cfg.roles.coder.profile).toBe("go-deepseek");
    expect(new Set(Object.values(cfg.roles).map((r) => r.profile))).toEqual(new Set(["go-deepseek"]));
    expect(Object.keys(cfg.profiles)).toEqual(["go-deepseek"]);
    expect(cfg.profiles["go-deepseek"].model).toBe("deepseek-v4.1-flash");
    expect(cfg.worktree).toEqual({ link: [], copy: [] });
    expect(cfg.helper).toMatchObject({ timeoutMinutes: 30, allowedDomains: [], web: true, allowLocalBinding: false });
    expect(cfg.helper.maxBudgetUsd).toBeUndefined();
  });

  it("missing file", () => {
    const e = codeOf(() => loadConfig(repo));
    expect(e.code).toBe("NO_CONFIG");
    expect(e.message).toContain("harness init");
  });

  it("parses per-role instructions", () => {
    write(DEFAULT_CONFIG_YAML + "\n");
    write(DEFAULT_CONFIG_YAML.replace(
      "coder:    { profile: go-deepseek }",
      "coder:    { profile: go-deepseek, instructions: 'Run the tests before finishing.' }",
    ));
    expect(loadConfig(repo).roles.coder.instructions).toBe("Run the tests before finishing.");
  });

  it("parses helper.maxBudgetUsd and rejects non-positive values", () => {
    write(DEFAULT_CONFIG_YAML + "\nhelper:\n  maxBudgetUsd: 2.5\n");
    expect(loadConfig(repo).helper.maxBudgetUsd).toBe(2.5);
    write(DEFAULT_CONFIG_YAML + "\nhelper:\n  maxBudgetUsd: 0\n");
    expect(codeOf(() => loadConfig(repo)).code).toBe("BAD_CONFIG");
  });

  it("helper.stallMinutes defaults to 15, accepts fractions and rejects non-positive values", () => {
    write(DEFAULT_CONFIG_YAML);
    expect(loadConfig(repo).helper.stallMinutes).toBe(15);
    write(DEFAULT_CONFIG_YAML + "\nhelper:\n  timeoutMinutes: 5\n");
    expect(loadConfig(repo).helper.stallMinutes).toBe(15);
    write(DEFAULT_CONFIG_YAML + "\nhelper:\n  stallMinutes: 0.02\n");
    expect(loadConfig(repo).helper.stallMinutes).toBe(0.02);
    write(DEFAULT_CONFIG_YAML + "\nhelper:\n  stallMinutes: 0\n");
    expect(codeOf(() => loadConfig(repo)).code).toBe("BAD_CONFIG");
  });

  it("parses effort on profiles and roles and rejects anything except high and max", () => {
    expect([...EFFORT_LEVELS]).toEqual(["high", "max"]);
    write(DEFAULT_CONFIG_YAML + "\n");
    write(DEFAULT_CONFIG_YAML.replace("model: deepseek-v4.1-flash", "model: deepseek-v4.1-flash\n    effort: max")
      .replace("coder:    { profile: go-deepseek }", "coder:    { profile: go-deepseek, effort: high }"));
    const cfg = loadConfig(repo);
    expect(cfg.profiles["go-deepseek"].effort).toBe("max");
    expect(cfg.roles.coder.effort).toBe("high");
    for (const effort of EFFORT_LEVELS) {
      write(`roles:\n  coder: { profile: p, effort: ${effort} }\nprofiles:\n  p: { backend: anthropic, model: m, effort: ${effort} }\n`);
      const c = loadConfig(repo);
      expect(c.roles.coder.effort).toBe(effort);
      expect(c.profiles.p.effort).toBe(effort);
    }
    for (const bad of ["low", "medium", "xhigh", "turbo"]) {
      write(DEFAULT_CONFIG_YAML.replace("model: deepseek-v4.1-flash", `model: deepseek-v4.1-flash\n    effort: ${bad}`));
      expect(codeOf(() => loadConfig(repo)).code).toBe("BAD_CONFIG");
      write(DEFAULT_CONFIG_YAML.replace("coder:    { profile: go-deepseek }", `coder:    { profile: go-deepseek, effort: ${bad} }`));
      expect(codeOf(() => loadConfig(repo)).code).toBe("BAD_CONFIG");
    }
    expect(DEFAULT_CONFIG_YAML).toContain("effort");
    expect(DEFAULT_CONFIG_YAML).not.toContain("thinking");
  });

  it("resolveEffort prefers the requested effort, then the role's, then the profile's, else high", () => {
    expect(resolveEffort({ effort: "high" }, { effort: "max" }, "max")).toBe("max");
    expect(resolveEffort({ effort: "high" }, { effort: "max" })).toBe("high");
    expect(resolveEffort({}, { effort: "max" })).toBe("max");
    expect(resolveEffort(undefined, { effort: "max" })).toBe("max");
    expect(resolveEffort({}, {})).toBe("high");
    expect(resolveEffort(undefined, undefined)).toBe("high");
  });

  it("scrubs CLAUDE_CODE_EFFORT_LEVEL from inherited helper env and reserves it from MCP env", () => {
    expect(SCRUBBED_ENV_NAMES).toContain("CLAUDE_CODE_EFFORT_LEVEL");
    expect(isReservedMcpEnvName("CLAUDE_CODE_EFFORT_LEVEL")).toBe(true);
  });

  it("treats DEEPSEEK_API_KEY as a reserved credential and scrubbed env variable", () => {
    expect(CREDENTIAL_ENV_NAMES).toContain("DEEPSEEK_API_KEY");
    expect(SCRUBBED_ENV_NAMES).toContain("DEEPSEEK_API_KEY");
    expect(isReservedMcpEnvName("DEEPSEEK_API_KEY")).toBe(true);
    write(DEFAULT_CONFIG_YAML + "\nhelper:\n  mcpServers:\n    brave:\n      command: npx\n      env: [DEEPSEEK_API_KEY]\n");
    expect(codeOf(() => loadConfig(repo)).code).toBe("BAD_CONFIG");
  });

  it("migrates absent profile runtime to claude-code independently of backend and keeps native unset", () => {
    expect([...RUNTIMES]).toEqual(["claude-code", "deepseek-harness"]);
    expect(DEFAULT_RUNTIME).toBe("claude-code");
    write(DEFAULT_CONFIG_YAML);
    const legacy = loadConfig(repo);
    expect(legacy.profiles["go-deepseek"].runtime).toBe("claude-code");
    expect(legacy.profiles["go-deepseek"].backend).toBe("opencode-go");
    expect(legacy.profiles["go-deepseek"].native).toBeUndefined();
    write("roles:\n  coder: { profile: p }\nprofiles:\n  p: { backend: anthropic, model: m }\n");
    const cfg = loadConfig(repo);
    expect(cfg.profiles.p.runtime).toBe("claude-code");
    expect(cfg.profiles.p.native).toBeUndefined();
    expect(resolveRuntime(cfg.profiles.p)).toBe("claude-code");
    expect(resolveRuntime(undefined)).toBe("claude-code");
    write("roles: {}\nprofiles:\n  p: { backend: opencode-go, model: m, runtime: claude-code }\n");
    expect(loadConfig(repo).profiles.p.runtime).toBe("claude-code");
  });

  it("accepts deepseek-harness runtime with opencode-go provider or deepseek backend requiring tokenEnv", () => {
    write(
      "roles: {}\nprofiles:\n" +
        "  go: { backend: opencode-go, model: m, runtime: deepseek-harness }\n" +
        "  ds: { backend: deepseek, model: m, runtime: deepseek-harness, tokenEnv: DEEPSEEK_API_KEY }\n",
    );
    const cfg = loadConfig(repo);
    expect(cfg.profiles.go.runtime).toBe("deepseek-harness");
    expect(resolveRuntime(cfg.profiles.go)).toBe("deepseek-harness");
    expect(cfg.profiles.ds.backend).toBe("deepseek");
    expect(cfg.profiles.ds.tokenEnv).toBe("DEEPSEEK_API_KEY");
    for (const bad of [
      "  ds: { backend: deepseek, model: m, runtime: deepseek-harness }\n",
      "  ds: { backend: deepseek, model: m, runtime: deepseek-harness, tokenEnv: '' }\n",
      "  ds: { backend: deepseek, model: m, runtime: deepseek-harness, tokenEnv: '   ' }\n",
    ]) {
      write("roles: {}\nprofiles:\n" + bad);
      expect(codeOf(() => loadConfig(repo)).code).toBe("BAD_CONFIG");
    }
  });

  it("rejects the anthropic backend for deepseek-harness runtime", () => {
    write("roles: {}\nprofiles:\n  p: { backend: anthropic, model: m, runtime: deepseek-harness }\n");
    const e = codeOf(() => loadConfig(repo));
    expect(e.code).toBe("BAD_CONFIG");
    expect(e.message).toContain("deepseek-harness");
    expect(e.message).toContain("backend");
  });

  it("accepts a custom server for deepseek-harness runtime and requires only baseUrl", () => {
    const custom = (extra: string) =>
      `roles: {}\nprofiles:\n  p: { backend: custom, model: m, runtime: deepseek-harness${extra} }\n`;
    write(custom(", baseUrl: 'http://x.example:8080', tokenEnv: MY_TOK"));
    const p = loadConfig(repo).profiles.p;
    expect(p.baseUrl).toBe("http://x.example:8080");
    expect(p.native).toStrictEqual({ contextWindow: 1000000, maxOutputTokens: 49152 });
    // Without tokenEnv the server needs no key: no credential name, so launches send the placeholder.
    write(custom(", baseUrl: 'http://x.example:8080'"));
    const noKey = loadConfig(repo).profiles.p;
    expect(noKey.tokenEnv).toBeUndefined();
    expect(credentialName(noKey)).toBeUndefined();
    for (const bad of ["", ", tokenEnv: MY_TOK"]) {
      write(custom(bad));
      const e = codeOf(() => loadConfig(repo));
      expect(e.code, bad).toBe("BAD_CONFIG");
      expect(e.message).toContain("baseUrl");
    }
  });

  it("accepts a known native.thinkingFormat only for custom servers", () => {
    const profile = (backend: string, format: string) =>
      `roles: {}\nprofiles:\n  p: { ${backend}, model: m, runtime: deepseek-harness, native: { thinkingFormat: ${format} } }\n`;
    const custom = "backend: custom, baseUrl: 'http://x.example', tokenEnv: MY_TOK";
    write(profile(custom, "qwen"));
    expect(loadConfig(repo).profiles.p.native?.thinkingFormat).toBe("qwen");
    write(profile(custom, "bogus"));
    expect(codeOf(() => loadConfig(repo)).code).toBe("BAD_CONFIG");
    for (const backend of ["backend: opencode-go", "backend: deepseek, tokenEnv: DEEPSEEK_API_KEY"]) {
      write(profile(backend, "qwen"));
      const e = codeOf(() => loadConfig(repo));
      expect(e.code, backend).toBe("BAD_CONFIG");
      expect(e.message).toContain("thinkingFormat");
    }
  });

  it("rejects backend deepseek for claude-code runtime (absent or explicit)", () => {
    for (const runtime of ["", ", runtime: claude-code"]) {
      write(`roles: {}\nprofiles:\n  ds: { backend: deepseek, model: m, tokenEnv: DEEPSEEK_API_KEY${runtime} }\n`);
      const e = codeOf(() => loadConfig(repo));
      expect(e.code).toBe("BAD_CONFIG");
      expect(e.message).toContain("deepseek");
      expect(e.message).toContain("deepseek-harness");
    }
  });

  it("defaults nested native.contextWindow and native.maxOutputTokens and validates positive integers and output<=context", () => {
    expect(DEFAULT_CONTEXT_WINDOW).toBe(1000000);
    expect(DEFAULT_MAX_OUTPUT_TOKENS).toBe(49152);
    const native = (extra = "") =>
      `roles: {}\nprofiles:\n  n: { backend: opencode-go, model: m, runtime: deepseek-harness${extra} }\n`;
    write(native());
    let cfg = loadConfig(repo);
    expect(cfg.profiles.n.native).toEqual({ contextWindow: 1000000, maxOutputTokens: 49152 });

    write(native(", native: { contextWindow: 200000, maxOutputTokens: 8192 }"));
    cfg = loadConfig(repo);
    expect(cfg.profiles.n.native).toEqual({ contextWindow: 200000, maxOutputTokens: 8192 });

    write(native(", native: { contextWindow: 200000, maxOutputTokens: 200000 }"));
    expect(loadConfig(repo).profiles.n.native?.maxOutputTokens).toBe(200000);

    write(native(", native: { contextWindow: 200000 }"));
    expect(loadConfig(repo).profiles.n.native?.maxOutputTokens).toBe(49152);

    write(native(", native: { maxOutputTokens: 8192 }"));
    expect(loadConfig(repo).profiles.n.native).toEqual({ contextWindow: 1000000, maxOutputTokens: 8192 });

    for (const bad of [
      ", native: { contextWindow: 200000, maxOutputTokens: 200001 }",
      ", native: { maxOutputTokens: 1000001 }",
      ", native: { contextWindow: 41000 }",
      ", native: { contextWindow: 0 }",
      ", native: { contextWindow: -1 }",
      ", native: { contextWindow: 1.5 }",
      ", native: { contextWindow: '1000000' }",
      ", native: { maxOutputTokens: 0 }",
      ", native: { maxOutputTokens: -1 }",
      ", native: { maxOutputTokens: 1.5 }",
      ", native: { maxOutputTokens: '49152' }",
      ", native: true",
      ", native: 'limits'",
    ]) {
      write(native(bad));
      expect(codeOf(() => loadConfig(repo)).code, bad).toBe("BAD_CONFIG");
    }
  });

  it("rejects nested native config for claude-code runtime (absent or explicit)", () => {
    for (const runtime of ["", ", runtime: claude-code"]) {
      for (const native of [
        "native: { contextWindow: 1000000, maxOutputTokens: 49152 }",
        "native: { contextWindow: 1000000 }",
        "native: { maxOutputTokens: 49152 }",
        "native: {}",
      ]) {
        write(`roles: {}\nprofiles:\n  p: { backend: opencode-go, model: m${runtime}, ${native} }\n`);
        const e = codeOf(() => loadConfig(repo));
        expect(e.code).toBe("BAD_CONFIG");
        expect(e.message).toContain("native");
        expect(e.message).toContain("deepseek-harness");
      }
    }
  });

  it("rejects an unknown runtime", () => {
    for (const runtime of ["native", "deepseek", "claude", "Claude-Code"]) {
      write(`roles: {}\nprofiles:\n  p: { backend: opencode-go, model: m, runtime: ${runtime} }\n`);
      expect(codeOf(() => loadConfig(repo)).code).toBe("BAD_CONFIG");
    }
  });

  it("role pointing to unknown profile", () => {
    write("roles:\n  coder: { profile: ghost }\nprofiles:\n  real: { backend: anthropic, model: sonnet }\n");
    const e = codeOf(() => loadConfig(repo));
    expect(e.code).toBe("BAD_CONFIG");
    expect(e.message).toContain("coder");
    expect(e.message).toContain("ghost");
  });

  it("custom without tokenEnv means the server needs no key", () => {
    write("roles:\n  coder: { profile: c }\nprofiles:\n  c: { backend: custom, model: m, baseUrl: 'http://x' }\n");
    const c = loadConfig(repo).profiles.c;
    expect(c.tokenEnv).toBeUndefined();
    expect(credentialName(c)).toBeUndefined();
    expect(credentialName({ backend: "anthropic", model: "m" })).toBeUndefined();
    expect(credentialName({ backend: "opencode-go", model: "m" })).toBe("OPENCODE_API_KEY");
  });

  it("parses verify.command with a default timeout and rejects an empty command", () => {
    write(DEFAULT_CONFIG_YAML + "\nverify:\n  command: npm test\n");
    const cfg = loadConfig(repo);
    expect(cfg.verify).toEqual({ command: "npm test", timeoutMinutes: 10, postMerge: true, preMerge: true, cache: true, secondRun: false });
    write(DEFAULT_CONFIG_YAML + "\nverify:\n  command: ''\n");
    expect(codeOf(() => loadConfig(repo)).code).toBe("BAD_CONFIG");
  });

  it("verify.postMerge defaults to true and can be turned off", () => {
    write(DEFAULT_CONFIG_YAML + "\nverify:\n  command: npm test\n  postMerge: false\n");
    expect(loadConfig(repo).verify?.postMerge).toBe(false);
    write(DEFAULT_CONFIG_YAML + "\nverify:\n  command: npm test\n  postMerge: nope\n");
    expect(codeOf(() => loadConfig(repo)).code).toBe("BAD_CONFIG");
    expect(DEFAULT_CONFIG_YAML).toContain("postMerge");
  });

  it("verify.secondRun is off by default and can be turned on", () => {
    write(DEFAULT_CONFIG_YAML + "\nverify:\n  command: npm test\n  secondRun: true\n");
    expect(loadConfig(repo).verify?.secondRun).toBe(true);
    write(DEFAULT_CONFIG_YAML + "\nverify:\n  command: npm test\n  secondRun: nope\n");
    expect(codeOf(() => loadConfig(repo)).code).toBe("BAD_CONFIG");
    expect(DEFAULT_CONFIG_YAML).toContain("secondRun");
  });

  it("verify.preMerge defaults to true and can be turned off", () => {
    write(DEFAULT_CONFIG_YAML + "\nverify:\n  command: npm test\n");
    expect(loadConfig(repo).verify?.preMerge).toBe(true);
    write(DEFAULT_CONFIG_YAML + "\nverify:\n  command: npm test\n  preMerge: false\n");
    expect(loadConfig(repo).verify?.preMerge).toBe(false);
    write(DEFAULT_CONFIG_YAML + "\nverify:\n  command: npm test\n  preMerge: nope\n");
    expect(codeOf(() => loadConfig(repo)).code).toBe("BAD_CONFIG");
    expect(DEFAULT_CONFIG_YAML).toContain("preMerge");
  });

  it("worktree.teardown parses and defaults to unset", () => {
    write(DEFAULT_CONFIG_YAML);
    expect(loadConfig(repo).worktree.teardown).toBeUndefined();
    write(DEFAULT_CONFIG_YAML + "\nworktree:\n  teardown: 'rm -rf node_modules'\n");
    expect(loadConfig(repo).worktree.teardown).toBe("rm -rf node_modules");
    expect(DEFAULT_CONFIG_YAML).toContain("teardown");
  });

  it("worktree.retainDays accepts positive numbers, defaults to unset, and rejects zero/negative/non-numbers", () => {
    write(DEFAULT_CONFIG_YAML);
    expect(loadConfig(repo).worktree.retainDays).toBeUndefined();
    write(DEFAULT_CONFIG_YAML + "\nworktree:\n  retainDays: 2.5\n");
    expect(loadConfig(repo).worktree.retainDays).toBe(2.5);
    expect(DEFAULT_CONFIG_YAML).toContain("retainDays");
    for (const bad of ["0", "-1", "soon", "'7'"]) {
      write(DEFAULT_CONFIG_YAML + `\nworktree:\n  retainDays: ${bad}\n`);
      expect(codeOf(() => loadConfig(repo)).code).toBe("BAD_CONFIG");
    }
  });

  it("config containing mode: is ignored", () => {
    write("mode: autonomous\n" + DEFAULT_CONFIG_YAML);
    const cfg = loadConfig(repo);
    expect(cfg).not.toHaveProperty("mode");
  });
});

describe("defaultConfigYaml", () => {
  it("writes the default template without a shared model and a shared-only config with one", () => {
    expect(DEFAULT_CONFIG_YAML).toContain("profiles:");
    write(DEFAULT_CONFIG_YAML);
    expect(loadConfig(repo).profiles["go-deepseek"].model).toBe("deepseek-v4.1-flash");
    const shared = defaultConfigYaml({ roles: { coder: "weird: name", explorer: "weird: name", reviewer: "weird: name" }, exa: false });
    expect(shared).not.toContain("profiles:");
    expect(shared).toContain('profile: "weird: name"');
    expect(shared).toContain("# Models are shared");
  });
});

describe("resolveRole", () => {
  it("resolves a known role", () => {
    write(DEFAULT_CONFIG_YAML);
    const r = resolveRole(loadConfig(repo), "coder");
    expect(r.profileName).toBe("go-deepseek");
    expect(r.profile.backend).toBe("opencode-go");
  });

  it("unknown role", () => {
    write(DEFAULT_CONFIG_YAML);
    const e = codeOf(() => resolveRole(loadConfig(repo), "nope"));
    expect(e.code).toBe("UNKNOWN_ROLE");
    expect(e.message).toContain("nope");
    expect(e.message).toContain("coder, explorer, reviewer");
  });
});

describe("notify config", () => {
  it("is absent by default and documented in DEFAULT_CONFIG_YAML", () => {
    write(DEFAULT_CONFIG_YAML);
    expect(loadConfig(repo).notify).toBeUndefined();
    expect(DEFAULT_CONFIG_YAML).toContain("notify:");
  });

  it("parses notify.command with defaults", () => {
    write(DEFAULT_CONFIG_YAML + "\nnotify:\n  command: 'echo hi'\n");
    expect(loadConfig(repo).notify).toEqual({
      command: "echo hi",
      on: ["done", "failed", "stalled"],
      timeoutSeconds: 10,
    });
  });

  it("accepts a subset of events and a custom timeout", () => {
    write(DEFAULT_CONFIG_YAML + "\nnotify:\n  command: 'echo hi'\n  on: [done, stalled]\n  timeoutSeconds: 2.5\n");
    expect(loadConfig(repo).notify).toEqual({
      command: "echo hi",
      on: ["done", "stalled"],
      timeoutSeconds: 2.5,
    });
  });

  it("rejects an empty command, unknown events and non-positive timeouts", () => {
    const bad = [
      "notify:\n  command: ''\n",
      "notify:\n  command: '   '\n",
      "notify:\n  command: echo\n  on: [done, nope]\n",
      "notify:\n  command: echo\n  on: done\n",
      "notify:\n  command: echo\n  timeoutSeconds: 0\n",
      "notify:\n  command: echo\n  timeoutSeconds: -1\n",
      "notify:\n  command: echo\n  timeoutSeconds: soon\n",
    ];
    for (const block of bad) {
      write(DEFAULT_CONFIG_YAML + "\n" + block);
      expect(codeOf(() => loadConfig(repo)).code).toBe("BAD_CONFIG");
    }
  });
});
