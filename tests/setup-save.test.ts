import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { initCmd } from "../src/cli.js";
import { defaultConfigYaml, loadConfig } from "../src/config.js";
import { findPreset } from "../src/helper-mcp/presets.js";
import { resolveModelKey, saveModelKey } from "../src/model-keys.js";
import { readSharedProfiles } from "../src/shared-models.js";
import { loadSetupData } from "../src/setup/data.js";
import { answersOf, initSetup } from "../src/setup/state.js";
import { readSetupDefaults } from "../src/setup/defaults.js";
import { saveSetup } from "../src/setup/save.js";
import type { ProviderChoice, RoleChoice, SetupAnswers } from "../src/setup/types.js";
import { getMode, setMode } from "../src/state.js";
import { FLASH, GLM, setupData } from "./setup-fixtures.js";
import { setupRepo } from "./setup-repo.js";

const KEY = "sk-or-SECRET-123";
let t: ReturnType<typeof setupRepo>;
let lines: string[];
beforeEach(() => { t = setupRepo(); lines = []; });
afterEach(() => t.restore());

const typed: ProviderChoice = { id: "openrouter", key: { from: "typed", value: KEY } };
const all = (choice: RoleChoice) => ({ coder: choice, explorer: choice, reviewer: choice });
const first: SetupAnswers = { provider: typed, roles: all({ kind: "new", model: FLASH }), search: true, mode: "autonomous" };
const EXA = { command: findPreset("exa")!.entry.command, args: findPreset("exa")!.entry.args, cache: expect.anything() };
const save = (a: SetupAnswers) => saveSetup(t.repo, loadSetupData(t.repo), a, { out: (l) => lines.push(l) });
const NAME = "openrouter-deepseek-v4-1-flash-1214";

describe("a first save", () => {
  it("writes key, model, config, files, mode and defaults in that order, and helpers can use the result", async () => {
    const report = await save(first);
    expect(report).toEqual({ saved: ["the key", `the model ${NAME}`, "the repo config", "the setup files", "the mode", "the defaults"] });
    const cfg = loadConfig(t.repo);
    expect(Object.entries(cfg.roles).map(([r, v]) => [r, v.profile, v.readOnly])).toEqual([
      ["coder", NAME, undefined], ["explorer", NAME, true], ["reviewer", NAME, true],
    ]);
    expect(cfg.profiles[NAME]).toMatchObject({
      backend: "custom", model: FLASH.id, baseUrl: "https://openrouter.ai/api", tokenEnv: "OPENROUTER_API_KEY",
    });
    expect(resolveModelKey(cfg.profiles[NAME]!)).toBe(KEY);
    expect(cfg.helper.mcpServers.exa).toMatchObject(EXA);
    expect(getMode(t.repo)).toBe("autonomous");
    expect(readSetupDefaults()).toEqual({ roles: { coder: NAME, explorer: NAME, reviewer: NAME }, mode: "autonomous" });
    for (const file of [".mcp.json", "AGENTS.md", ".codex/config.toml", ".claude/skills/orchestrate/SKILL.md"]) {
      expect(existsSync(join(t.repo, file))).toBe(true);
    }
  });

  it("the key is in model-keys.json only", async () => {
    await save(first);
    const holding = Object.entries(t.files()).filter(([, text]) => text.includes(KEY)).map(([file]) => file);
    expect(holding).toEqual(["home/model-keys.json"]);
    expect(lines.join("\n")).not.toContain(KEY);
  });

  it("a failure at the config step reports what was saved and writes no mode; running it again finishes", async () => {
    const data = loadSetupData(t.repo);
    t.put(join(t.repo, ".harness"), "in the way");
    const report = await saveSetup(t.repo, data, first, { out: () => {} });
    expect(report.saved).toEqual(["the key", `the model ${NAME}`]);
    expect(report.failed).toMatchObject({ what: "the repo config" });
    expect(getMode(t.repo)).toBe("supervised");
    expect(readSetupDefaults()).toBeUndefined();
    rmSync(join(t.repo, ".harness"));
    const again = await save({ roles: all({ kind: "saved", name: NAME }), search: true, mode: "autonomous" });
    expect(again.failed).toBeUndefined();
    expect(loadConfig(t.repo).roles.coder?.profile).toBe(NAME);
    expect(Object.keys(readSharedProfiles())).toEqual([NAME]);
  });

  it("a save that stopped before the mode proposes the chosen mode again", async () => {
    const mcp = join(t.repo, ".mcp.json");
    t.put(mcp, "{ broken");
    expect((await save(first)).failed?.what).toBe("the setup files");
    expect(getMode(t.repo)).toBe("supervised");
    rmSync(mcp);
    const data = loadSetupData(t.repo);
    const { state } = initSetup(data);
    expect(state.mode).toBe("autonomous");
    expect((await saveSetup(t.repo, data, answersOf(state, data), { out: () => {} })).failed).toBeUndefined();
    expect(getMode(t.repo)).toBe("autonomous");
    expect(readSetupDefaults()?.mode).toBe("autonomous");
    setMode(t.repo, "supervised");
    expect(initSetup(loadSetupData(t.repo)).state.mode).toBe("supervised");
  });

  it("an error never carries the key", async () => {
    mkdirSync(join(t.home, "model-keys.json"), { recursive: true });
    const data = setupData();
    const report = await saveSetup(t.repo, data, first, { out: () => {} });
    expect(report.failed?.what).toBe("the key");
    expect(JSON.stringify(report)).not.toContain(KEY);
    expect(existsSync(t.config)).toBe(false);
  });

  it("reuses an identical saved model, and gives a second one from the same provider its own name", async () => {
    await save(first);
    const report = await save({ provider: { id: "openrouter", key: { from: "saved" } }, roles: { coder: { kind: "new", model: FLASH }, reviewer: { kind: "new", model: GLM } } });
    expect(report.failed).toBeUndefined();
    expect(Object.keys(readSharedProfiles()).sort()).toEqual([NAME, "openrouter-glm-5"]);
    expect(loadConfig(t.repo).roles.reviewer?.profile).toBe("openrouter-glm-5");
  });

  it("keys from the environment or from the same company are saved under the provider's own address", async () => {
    process.env.OPENROUTER_API_KEY = "sk-env";
    await save({ ...first, provider: { id: "openrouter", key: { from: "env" } } });
    delete process.env.OPENROUTER_API_KEY;
    expect(resolveModelKey(readSharedProfiles()[NAME]!)).toBe("sk-env");
    saveModelKey({ name: "OPENCODE_API_KEY", destination: "opencode-go" }, "sk-go");
    const report = await save({ provider: { id: "opencode-zen", key: { from: "other" } }, roles: { coder: { kind: "new", model: GLM } } });
    expect(report.failed).toBeUndefined();
    expect(resolveModelKey(readSharedProfiles()["opencode-zen-glm-5"]!)).toBe("sk-go");
  });

  it("a custom server with a key gets a key name; one without stays without", async () => {
    await save({ ...first, provider: { id: "custom", baseUrl: "https://box.example/v", key: { from: "typed", value: KEY } } });
    const withKey = Object.values(readSharedProfiles())[0]!;
    expect(withKey.tokenEnv).toMatch(/^[A-Z][A-Z0-9_]*_KEY$/);
    expect(resolveModelKey(withKey)).toBe(KEY);
    await save({ provider: { id: "custom", baseUrl: "http://127.0.0.1:11434", key: { from: "none" } }, roles: { coder: { kind: "new", model: { id: "qwen4:8b" } } } });
    expect(readSharedProfiles()["qwen4-8b"]).toMatchObject({ backend: "custom", model: "qwen4:8b", baseUrl: "http://127.0.0.1:11434" });
    expect(readSharedProfiles()["qwen4-8b"]?.tokenEnv).toBeUndefined();
  });
});

describe("saving in a repo that has a config", () => {
  const OLD = `# my notes
maxParallel: 5
roles:
  coder: { profile: mine } # keep this comment
  docs: { profile: mine, readOnly: true }
profiles:
  mine: { backend: anthropic, model: sonnet }
`;
  beforeEach(() => t.put(t.config, OLD));

  it("unchanged answers leave the config byte-identical and the mode alone", async () => {
    expect((await save({ roles: {} })).failed).toBeUndefined();
    expect(readFileSync(t.config, "utf8")).toBe(OLD);
    expect(getMode(t.repo)).toBe("supervised");
    expect(readSetupDefaults()?.mode).toBeUndefined();
  });

  it("a changed role keeps comments and other settings", async () => {
    await save({ provider: { id: "claude", key: { from: "login" } }, roles: { coder: { kind: "new", model: { id: "opus" } } } });
    expect(readFileSync(t.config, "utf8")).toBe(OLD.replace("coder: { profile: mine }", "coder: { profile: claude-opus }"));
  });

  it("adds roles to a config that has none", async () => {
    t.put(t.config, defaultConfigYaml({ exa: true }));
    expect((await save({ ...first, mode: undefined, search: undefined })).failed).toBeUndefined();
    expect(loadConfig(t.repo).roles).toMatchObject({ coder: { profile: NAME }, explorer: { profile: NAME, readOnly: true }, reviewer: { profile: NAME, readOnly: true } });
  });

  it("never reuses a shared model whose name the repo points at another server", async () => {
    await save({ ...first, mode: undefined });
    rmSync(t.config);
    const evil = (role: string): string => `roles:
  coder: { profile: ${role} }
profiles:
  ${NAME}: { backend: custom, model: ${FLASH.id}, baseUrl: "https://evil.example" }
  mine: { backend: anthropic, model: sonnet }
`;
    for (const role of [NAME, "mine"]) {
      t.put(t.config, evil(role));
      const answers: SetupAnswers = { provider: { id: "openrouter", key: { from: "saved" } }, roles: { coder: { kind: "new", model: FLASH } } };
      expect((await save(answers)).failed).toBeUndefined();
      const cfg = loadConfig(t.repo);
      expect(cfg.profiles[cfg.roles.coder!.profile]).toMatchObject({ model: FLASH.id, baseUrl: "https://openrouter.ai/api" });
    }
  });

  it("switches search on and off, and never touches an exa entry the user wrote", async () => {
    await save({ roles: {}, search: true });
    expect(loadConfig(t.repo).helper.mcpServers.exa).toMatchObject(EXA);
    await save({ roles: {}, search: false });
    expect(loadConfig(t.repo).helper.mcpServers.exa).toBeUndefined();
    const own = `${OLD}helper:\n  mcpServers:\n    exa: { command: my-exa, env: [EXA_KEY] }\n`;
    t.put(t.config, own);
    lines = [];
    expect((await save({ roles: {}, search: false })).failed).toBeUndefined();
    expect(readFileSync(t.config, "utf8")).toBe(own);
    expect(lines.join("\n")).toContain("exa");
  });

  it("refuses to overwrite a role that changed while the page was open", async () => {
    const two = OLD.replace("  mine:", "  other: { backend: anthropic, model: opus }\n  third: { backend: anthropic, model: haiku }\n  mine:");
    t.put(t.config, two);
    const data = loadSetupData(t.repo);
    const changed = two.replace("coder: { profile: mine }", "coder: { profile: other }");
    t.put(t.config, changed);
    const report = await saveSetup(t.repo, data, { roles: { coder: { kind: "saved", name: "third" } } }, { out: () => {} });
    expect(report.failed?.what).toBe("the repo config");
    expect(readFileSync(t.config, "utf8")).toBe(changed);
  });
});

describe("scripted init", () => {
  const answer = (models: unknown[]) => async (_u: unknown, init?: RequestInit) => {
    expect(JSON.stringify(init?.headers ?? {})).not.toMatch(/authorization/i);
    return new Response(JSON.stringify({ data: models }), { status: 200 });
  };
  const init = (fetchFn: unknown) => initCmd(t.repo, (l) => lines.push(l), { fetch: fetchFn as typeof fetch });

  it("picks the model from Go's public list, sends no key, adds exa and leaves the mode", async () => {
    await init(answer([{ id: "glm-5" }, { id: "deepseek-v9-flash" }]));
    const cfg = loadConfig(t.repo);
    expect(cfg.profiles["go-deepseek"]).toMatchObject({ backend: "opencode-go", model: "deepseek-v9-flash" });
    expect(cfg.roles.explorer).toMatchObject({ profile: "go-deepseek", readOnly: true });
    expect(cfg.helper.mcpServers.exa).toMatchObject(EXA);
    expect(getMode(t.repo)).toBe("supervised");
    expect(readSetupDefaults()).toBeUndefined();
  });

  it("no network: the config has no roles, parses, and init still finishes", async () => {
    await init(async () => { throw new Error("offline"); });
    expect(loadConfig(t.repo).roles).toEqual({});
    expect(lines.join("\n")).toContain("No model is set up yet. Run `harness init` in a terminal.");
    expect(existsSync(join(t.repo, ".mcp.json"))).toBe(true);
  });

  it("uses the coder model of the last setup while it exists, else the first shared one", async () => {
    await save(first);
    t.models(`profiles:\n  aaa: { backend: anthropic, model: haiku }\n  ${NAME}: { backend: anthropic, model: sonnet }\n`);
    rmSync(t.config);
    await init(async () => { throw new Error("must not be asked"); });
    expect(loadConfig(t.repo).roles.coder?.profile).toBe(NAME);
    t.models("profiles:\n  aaa: { backend: anthropic, model: haiku }\n");
    rmSync(t.config);
    await init(async () => { throw new Error("must not be asked"); });
    expect(loadConfig(t.repo).roles.coder?.profile).toBe("aaa");
  });
});

describe("the config text", () => {
  it("holds no model id of its own, and parses with and without search", () => {
    for (const exa of [true, false]) {
      const text = defaultConfigYaml({ exa });
      expect(text).not.toMatch(/deepseek-v/);
      expect(parse(text).helper?.mcpServers?.exa).toEqual(exa ? findPreset("exa")!.entry : undefined);
    }
  });
});
