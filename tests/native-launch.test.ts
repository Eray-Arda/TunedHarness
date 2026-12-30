import { afterEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildNativeLaunch, nativeBaseUrl, NATIVE_VERSION, type NativeLaunchInput } from "../src/runtime/native-launch.js";
import { buildHelperLaunch, removeHelperLaunchConfig } from "../src/profiles.js";
import { assertRuntimeBinding, bindRuntime } from "../src/runtime/binding.js";
import { resolveRuntime, type Profile } from "../src/config.js";
import { HarnessError } from "../src/errors.js";
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function fixture(): NativeLaunchInput {
  const root = mkdtempSync(join(tmpdir(), "tuned-native-launch-"));
  roots.push(root);
  const lib = join(root, "dsh", "lib");
  mkdirSync(lib, { recursive: true });
  const node = join(root, "node");
  writeFileSync(node, "#!/bin/sh\necho v24.22.3\n");
  chmodSync(node, 0o700);
  const dshBin = join(lib, "bin.js");
  writeFileSync(dshBin, "");
  writeFileSync(join(root, "dsh", "package.json"), JSON.stringify({ version: NATIVE_VERSION }));
  const worktree = join(root, "work");
  mkdirSync(worktree);
  return {
    profileName: "native", profile: { runtime: "deepseek-harness", backend: "opencode-go", model: "deepseek-v4.1-flash" },
    role: "coder", worktree, prompt: "implement", systemPrompt: "helper policy", effort: "high",
    env: { HARNESS_HOME: root, HARNESS_DSH_NODE: node, HARNESS_DSH_BIN: dshBin,
      OPENCODE_API_KEY: "private-go-token", OTHER_SECRET: "unrelated-secret", WEB_KEY: "web-secret" },
    helper: { timeoutMinutes: 10, stallMinutes: 5, allowedDomains: [], web: true, allowLocalBinding: false,
      mcpServers: { web: { command: "server", env: ["WEB_KEY"] }, reviewer: { command: "review", roles: ["reviewer"], env: ["REVIEW_KEY"] } } },
    configRoot: join(root, "job", "runtime"),
  };
}
describe("native launches", () => {
  it("keeps the Go provider, uses a system prompt, and writes no credential values", () => {
    const input = fixture();
    const launch = buildNativeLaunch(input);
    const config = JSON.parse(readFileSync(launch.args[2], "utf8"));
    const patch = readFileSync(config.patch, "utf8");
    expect(config.provider).toBe("tuned-go");
    expect(patch).toContain("https://opencode.ai/inference/go/openai/v1");
    expect(patch).toContain(config.sessionId);
    expect(patch).toContain("${credential:WEB_KEY}");
    expect(patch).not.toContain("reviewer");
    expect(launch.prompt).toBe("implement");
    expect(launch.env.DSH_SYSTEM_PROMPT).toBe("helper policy");
    expect(launch.env.OTHER_SECRET).toBeUndefined();
    expect(launch.env.REVIEW_KEY).toBeUndefined();
    for (const file of readdirSync(launch.configDir!, { withFileTypes: true }).filter(entry => entry.isFile())) {
      const text = readFileSync(join(launch.configDir!, file.name), "utf8");
      expect(text).not.toContain("private-go-token");
      expect(text).not.toContain("web-secret");
    }
    removeHelperLaunchConfig(launch);
  });
  it("preserves durable native session directory on follow-up", () => {
    const input = fixture();
    const first = buildNativeLaunch(input);
    const config = JSON.parse(readFileSync(first.args[2], "utf8"));
    writeFileSync(join(config.home, "session-test"), "persisted");
    removeHelperLaunchConfig(first);
    const resumed = buildNativeLaunch({ ...input, resumeSessionId: config.sessionId, effort: "max" });
    const next = JSON.parse(readFileSync(resumed.args[2], "utf8"));
    expect(next.sessionId).toBe(config.sessionId);
    expect(next.home).toBe(config.home);
    expect(next.resume).toBe(true);
    expect(next.effort).toBe("max");
    expect(readFileSync(join(next.home, "session-test"), "utf8")).toBe("persisted");
  });
  it("uses native system role through the existing helper launch entry point", () => {
    const input = fixture();
    const launch = buildHelperLaunch(input);
    expect(launch.prompt).toBe("implement");
    expect(launch.env.DSH_SYSTEM_PROMPT).toContain("isolated git worktree");
    expect(launch.env.DSH_SYSTEM_PROMPT).toContain("TunedHarness commits");
  });
  it("refuses unsupported policies and absent Go key before launch", () => {
    const input = fixture();
    expect(() => buildNativeLaunch({ ...input, helper: { ...input.helper, allowedDomains: ["example.com"] } })).toThrow("network-disabled");
    expect(() => buildNativeLaunch({ ...input, env: { ...input.env, OPENCODE_API_KEY: undefined } })).toThrow("OPENCODE_API_KEY");
  });
  it("refuses MCP env names that would override controlled native variables", () => {
    const reserved = [
      "HOME", "PATH", "TMPDIR", "TMP", "TEMP", "LANG", "LC_ALL", "SHELL", "USER",
      "DSH_HOME", "DSH_SYSTEM_PROMPT", "DSH_CUSTOM",
      "HARNESS_WORKTREE", "HARNESS_HOME", "HARNESS_CUSTOM",
      "NODE_OPTIONS", "ANTHROPIC_API_KEY", "CLAUDE_CONFIG_DIR",
      "OPENCODE_API_KEY", "DEEPSEEK_API_KEY",
    ];
    for (const name of reserved) {
      const input = fixture();
      input.helper = { ...input.helper, mcpServers: { web: { command: "server", env: [name] } } };
      input.env = { ...input.env, [name]: "untrusted-value" };
      expect(() => buildNativeLaunch(input), name).toThrow(/controlled native environment|cannot receive the inference credential/);
    }
  });
  const customFixture = (): NativeLaunchInput => {
    const input = fixture();
    input.profile = { runtime: "deepseek-harness", backend: "custom", model: "local-model", baseUrl: "http://host:1",
      tokenEnv: "LOCAL_TOKEN", native: { contextWindow: 262144, maxOutputTokens: 32768, thinkingFormat: "qwen" } };
    // A short, ordinary word: legal for a server that needs no key.
    input.env = { ...input.env, LOCAL_TOKEN: "zq-local" };
    // The user's own shared models allow the variable for this server (envKeyAllowed).
    writeFileSync(join(input.env.HARNESS_HOME!, "models.yaml"), JSON.stringify({ profiles: { local: input.profile } }));
    return input;
  };
  it("adds exactly one /v1 to a custom server address", () => {
    for (const url of ["http://host:1", "http://host:1/", "http://host:1/v1", "http://host:1/v1/"]) {
      expect(nativeBaseUrl(url), url).toBe("http://host:1/v1");
    }
    expect(nativeBaseUrl("https://host/api")).toBe("https://host/api/v1");
  });
  it("routes a custom server through its own provider without writing the token", () => {
    const launch = buildNativeLaunch(customFixture());
    const config = JSON.parse(readFileSync(launch.args[2], "utf8"));
    const patch = JSON.parse(readFileSync(config.patch, "utf8")) as { id?: string; disabled?: boolean; insert?: any[] }[];
    expect(config.provider).toBe("tuned-custom");
    expect(config.model).toBe("local-model");
    expect(config.maxOutputTokens).toBe(32768);
    expect(patch).toContainEqual({ id: "llm-deepseek", disabled: true });
    const rows = patch.find(row => row.insert)!.insert!;
    const provider = rows.find(row => row.name === "@deepseek-ai/dsh-llm-pi-ai").config.providers["tuned-custom"];
    expect(provider).toMatchObject({ apiKeyEnv: "HARNESS_NATIVE_TOKEN", api: "openai-completions",
      baseURL: "http://host:1/v1", compat: { thinkingFormat: "qwen" } });
    expect(provider.models[0]).toMatchObject({ id: "local-model", contextWindow: 262144, maxTokens: 32768 });
    expect(JSON.stringify(patch)).not.toContain("opencode");
    for (const file of readdirSync(launch.configDir!, { withFileTypes: true }).filter(entry => entry.isFile())) {
      expect(readFileSync(join(launch.configDir!, file.name), "utf8")).not.toContain("zq-local");
    }
  });
  it("keeps a custom token out of the always-redacted provider key names", () => {
    const launch = buildNativeLaunch(customFixture());
    const config = JSON.parse(readFileSync(launch.args[2], "utf8"));
    expect(launch.env.HARNESS_NATIVE_TOKEN).toBe("zq-local");
    // The bridge redacts values under these names whatever their length, which would blank ordinary words.
    expect(launch.env.DEEPSEEK_API_KEY).toBeUndefined();
    expect(launch.env.OPENCODE_API_KEY).toBeUndefined();
    expect(launch.env.LOCAL_TOKEN).toBeUndefined();
    expect(config.credentialNames).toContain("HARNESS_NATIVE_TOKEN");
  });
  it("sends no thinking switch to a custom server unless one is configured", () => {
    const input = customFixture();
    input.profile = { ...input.profile, native: { contextWindow: 262144, maxOutputTokens: 32768 } };
    const config = JSON.parse(readFileSync(buildNativeLaunch(input).args[2], "utf8"));
    expect(readFileSync(config.patch, "utf8")).not.toContain("thinkingFormat");
  });
  it("refuses a custom launch without its token or with the token shared to an MCP server", () => {
    const input = customFixture();
    expect(() => buildNativeLaunch({ ...input, env: { ...input.env, LOCAL_TOKEN: undefined } })).toThrow("LOCAL_TOKEN");
    input.helper = { ...input.helper, mcpServers: { web: { command: "server", env: ["LOCAL_TOKEN"] } } };
    expect(() => buildNativeLaunch(input)).toThrow("cannot receive the inference credential");
  });
  it("does not resume a session on a different custom server", () => {
    const { profileName, profile } = customFixture();
    const binding = bindRuntime(profileName, profile, false);
    expect(() => assertRuntimeBinding(binding, profileName, { ...profile, baseUrl: "http://other:1" }, false)).toThrow("saved runtime");
  });
  it("pins a session's runtime, model and role but permits effort overrides", () => {
    const input = fixture();
    const binding = bindRuntime(input.profileName, input.profile, false);
    expect(() => assertRuntimeBinding(binding, input.profileName, { ...input.profile, effort: "max" }, false)).not.toThrow();
    expect(() => assertRuntimeBinding(binding, input.profileName, { ...input.profile, model: "different" }, false)).toThrow("saved runtime");
    expect(() => assertRuntimeBinding({}, input.profileName, input.profile, false)).toThrow("saved runtime");
  });
  it("sends no-key to a custom server without tokenEnv on deepseek-harness", () => {
    const input = fixture();
    input.profile = { runtime: "deepseek-harness", backend: "custom", model: "local-model", baseUrl: "http://host:1",
      native: { contextWindow: 262144, maxOutputTokens: 32768 } };
    const launch = buildNativeLaunch(input);
    expect(launch.env.HARNESS_NATIVE_TOKEN).toBe("no-key");
    const config = JSON.parse(readFileSync(launch.args[2], "utf8"));
    expect(config.credentialNames).toContain("HARNESS_NATIVE_TOKEN");
    removeHelperLaunchConfig(launch);
  });
  it("still resumes a native job after its limits change", () => {
    const { profileName, profile } = customFixture();
    const binding = bindRuntime(profileName, profile, false);
    const changed = { ...profile, native: { ...profile.native!, contextWindow: 524288, maxOutputTokens: 65536 } };
    expect(() => assertRuntimeBinding(binding, profileName, changed, false)).not.toThrow();
    // The thinking format stays in the route: changing it still refuses a resume.
    expect(() => assertRuntimeBinding(binding, profileName, { ...profile, native: { ...profile.native!, thinkingFormat: "openai" } }, false)).toThrow("saved runtime");
  });
  it("still resumes a job recorded with the old fingerprint", () => {
    const { profileName, profile } = customFixture();
    // The pre-change bindRuntime hashed the full native config; such jobs must stay resumable.
    const old = createHash("sha256").update(JSON.stringify({
      profileName, runtime: resolveRuntime(profile), backend: profile.backend, model: profile.model,
      baseUrl: profile.baseUrl ?? null, tokenEnv: profile.tokenEnv ?? null, native: profile.native ?? null, readOnly: false,
    })).digest("hex");
    expect(() => assertRuntimeBinding({ runtime: resolveRuntime(profile), routeFingerprint: old, readOnly: false }, profileName, profile, false)).not.toThrow();
  });
  it("refuses a resume after the address or key name changes", () => {
    const { profileName, profile } = customFixture();
    const binding = bindRuntime(profileName, profile, false);
    const code = (fn: () => unknown): string => {
      try {
        fn();
      } catch (e) {
        expect(e).toBeInstanceOf(HarnessError);
        return (e as HarnessError).code;
      }
      throw new Error("expected throw");
    };
    expect(code(() => assertRuntimeBinding(binding, profileName, { ...profile, baseUrl: "http://other:1" }, false))).toBe("RUNTIME_BINDING_MISMATCH");
    expect(code(() => assertRuntimeBinding(binding, profileName, { ...profile, tokenEnv: "OTHER_TOKEN" }, false))).toBe("RUNTIME_BINDING_MISMATCH");
  });
  it("keeps today's fingerprint for claude-code profiles", () => {
    // Literal sha256 of the pre-change bindRuntime payload for this profile (same JSON field order).
    const literal = "690e0d96b5679681c6faa689ca5789b3e82c24f8ac7351562cd9a4213f1f6954";
    const profile: Profile = { backend: "opencode-go", model: "glm-5.3" };
    expect(bindRuntime("p1", profile, false).routeFingerprint).toBe(literal);
    // The per-model limits are not part of the route.
    expect(bindRuntime("p1", { ...profile, contextWindow: 524288, maxOutputTokens: 65536 }, false).routeFingerprint).toBe(literal);
  });
});
