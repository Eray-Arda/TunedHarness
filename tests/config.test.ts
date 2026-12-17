import { describe, it, expect, beforeEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, resolveEffort, resolveRole, resolveThinking, EFFORT_LEVELS, DEFAULT_CONFIG_YAML } from "../src/config.js";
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
    expect(cfg.worktree).toEqual({ link: [] });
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

  it("parses effort on profiles and roles and rejects unknown values", () => {
    write(DEFAULT_CONFIG_YAML + "\n");
    write(DEFAULT_CONFIG_YAML.replace("model: deepseek-v4.1-flash", "model: deepseek-v4.1-flash\n    effort: low")
      .replace("coder:    { profile: go-deepseek }", "coder:    { profile: go-deepseek, effort: medium }"));
    const cfg = loadConfig(repo);
    expect(cfg.profiles["go-deepseek"].effort).toBe("low");
    expect(cfg.roles.coder.effort).toBe("medium");
    for (const effort of EFFORT_LEVELS) {
      write(`roles:\n  coder: { profile: p, effort: ${effort} }\nprofiles:\n  p: { backend: anthropic, model: m, effort: ${effort} }\n`);
      const c = loadConfig(repo);
      expect(c.roles.coder.effort).toBe(effort);
      expect(c.profiles.p.effort).toBe(effort);
    }
    write(DEFAULT_CONFIG_YAML.replace("model: deepseek-v4.1-flash", "model: deepseek-v4.1-flash\n    effort: turbo"));
    expect(codeOf(() => loadConfig(repo)).code).toBe("BAD_CONFIG");
    write(DEFAULT_CONFIG_YAML.replace("coder:    { profile: go-deepseek }", "coder:    { profile: go-deepseek, effort: turbo }"));
    expect(codeOf(() => loadConfig(repo)).code).toBe("BAD_CONFIG");
    expect(DEFAULT_CONFIG_YAML).toContain("effort");
  });

  it("resolveEffort prefers the role's effort, then the profile's", () => {
    expect(resolveEffort({ effort: "low" }, { effort: "max" })).toBe("low");
    expect(resolveEffort({}, { effort: "high" })).toBe("high");
    expect(resolveEffort(undefined, { effort: "medium" })).toBe("medium");
    expect(resolveEffort({}, {})).toBeUndefined();
    expect(resolveEffort(undefined, undefined)).toBeUndefined();
  });

  it("parses thinking on profiles and roles and rejects non-booleans", () => {
    write(DEFAULT_CONFIG_YAML.replace("model: deepseek-v4.1-flash", "model: deepseek-v4.1-flash\n    thinking: false")
      .replace("coder:    { profile: go-deepseek }", "coder:    { profile: go-deepseek, thinking: true }"));
    const cfg = loadConfig(repo);
    expect(cfg.profiles["go-deepseek"].thinking).toBe(false);
    expect(cfg.roles.coder.thinking).toBe(true);
    write(DEFAULT_CONFIG_YAML.replace("model: deepseek-v4.1-flash", "model: deepseek-v4.1-flash\n    thinking: 'no'"));
    expect(codeOf(() => loadConfig(repo)).code).toBe("BAD_CONFIG");
    write(DEFAULT_CONFIG_YAML.replace("coder:    { profile: go-deepseek }", "coder:    { profile: go-deepseek, thinking: 1 }"));
    expect(codeOf(() => loadConfig(repo)).code).toBe("BAD_CONFIG");
    expect(DEFAULT_CONFIG_YAML).toContain("thinking");
  });

  it("resolveThinking prefers the role's thinking, then the profile's", () => {
    expect(resolveThinking({ thinking: false }, { thinking: true })).toBe(false);
    expect(resolveThinking({ thinking: true }, { thinking: false })).toBe(true);
    expect(resolveThinking({}, { thinking: false })).toBe(false);
    expect(resolveThinking(undefined, { thinking: true })).toBe(true);
    expect(resolveThinking({}, {})).toBeUndefined();
    expect(resolveThinking(undefined, undefined)).toBeUndefined();
  });

  it("role pointing to unknown profile", () => {
    write("roles:\n  coder: { profile: ghost }\nprofiles:\n  real: { backend: anthropic, model: sonnet }\n");
    const e = codeOf(() => loadConfig(repo));
    expect(e.code).toBe("BAD_CONFIG");
    expect(e.message).toContain("coder");
    expect(e.message).toContain("ghost");
  });

  it("custom without tokenEnv", () => {
    write("roles:\n  coder: { profile: c }\nprofiles:\n  c: { backend: custom, model: m, baseUrl: 'http://x' }\n");
    expect(codeOf(() => loadConfig(repo)).code).toBe("BAD_CONFIG");
  });

  it("parses verify.command with a default timeout and rejects an empty command", () => {
    write(DEFAULT_CONFIG_YAML + "\nverify:\n  command: npm test\n");
    const cfg = loadConfig(repo);
    expect(cfg.verify).toEqual({ command: "npm test", timeoutMinutes: 10, postMerge: true, preMerge: true, cache: true });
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
