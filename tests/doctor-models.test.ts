import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { doctorCmd } from "../src/doctor.js";
import { setKey } from "../src/helper-mcp/keys.js";
import { modelKeysFile, saveModelKey } from "../src/model-keys.js";
import { modelsFile } from "../src/shared-models.js";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

function makeRepo(): string {
  const d = mkdtempSync(join(tmpdir(), "th-docmodels-"));
  const repo = join(d, "repo");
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

/**
 * A repo with its own models and a shared models.yaml:
 * - local-qwen: shared only, custom without tokenEnv -> "shared, key not needed"
 * - claude-login: shared only, anthropic -> "shared, uses your Claude login"
 * - shared-thing: in both -> "this repo, overrides shared"
 * - go-deepseek: repo only, opencode-go, key in the environment -> "this repo, key from environment"
 * - saved-key: repo only, custom with tokenEnv and a saved key -> "this repo, key saved"
 * - missing-key: repo only, custom with tokenEnv and nothing anywhere -> key missing
 */
function setup() {
  const repo = makeRepo();
  const home = mkdtempSync(join(tmpdir(), "th-docmodels-home-"));
  writeFileSync(modelsFile({ HARNESS_HOME: home }), `profiles:
  local-qwen:
    backend: custom
    baseUrl: http://localhost:8081
    model: qwen4
  claude-login:
    backend: anthropic
    model: sonnet
  shared-thing:
    backend: custom
    baseUrl: http://localhost:8082
    model: shared-model
`);
  mkdirSync(join(repo, ".harness"), { recursive: true });
  writeFileSync(join(repo, ".harness", "config.yaml"), `roles:
  coder: { profile: go-deepseek }
profiles:
  go-deepseek:
    backend: opencode-go
    model: deepseek-v4.1-flash
  saved-key:
    backend: custom
    baseUrl: http://localhost:8083
    model: m
    tokenEnv: MY_TOKEN
  missing-key:
    backend: custom
    baseUrl: http://localhost:8084
    model: m
    tokenEnv: NOPE_TOKEN
  shared-thing:
    backend: custom
    baseUrl: http://localhost:8085
    model: repo-model
`);
  saveModelKey({ name: "MY_TOKEN", destination: "http://localhost:8083" }, "saved-value-do-not-print", { HARNESS_HOME: home });
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HARNESS_HOME: home,
    OPENCODE_API_KEY: "sk-env-key",
  };
  return { repo, env };
}

describe("doctor models", () => {
  it("doctor lists each model with source and key state", () => {
    const { repo, env } = setup();
    const lines: string[] = [];
    doctorCmd(repo, (l) => lines.push(l), { env, probeBins: false });
    expect(lines).toContain("     model local-qwen: shared, key not needed");
    expect(lines).toContain("     model claude-login: shared, uses your Claude login");
    expect(lines).toContain("     model shared-thing: this repo, overrides shared, key not needed");
    expect(lines).toContain("     model go-deepseek: this repo, key from environment");
    expect(lines).toContain("     model saved-key: this repo, key saved");
    expect(lines).toContain("     model missing-key: this repo, key missing (run `harness settings`)");
    // The saved key's value is never shown.
    expect(lines.join("\n")).not.toContain("saved-value-do-not-print");
  });

  it("doctor makes no network request", () => {
    const { repo, env } = setup();
    const realFetch = globalThis.fetch;
    const calls: unknown[][] = [];
    globalThis.fetch = ((...args: unknown[]) => {
      calls.push(args);
      return Promise.resolve(new Response("{}"));
    }) as typeof fetch;
    try {
      doctorCmd(repo, () => {}, { env, probeBins: false });
    } finally {
      globalThis.fetch = realFetch;
    }
    expect(calls).toHaveLength(0);
  });

  it("doctor survives a damaged model key store", () => {
    const { repo, env } = setup();
    writeFileSync(modelKeysFile(env), "{ not json");
    const lines: string[] = [];
    const result = doctorCmd(repo, (l) => lines.push(l), { env, probeBins: false });
    const text = lines.join("\n");
    expect(result.failures).toBeGreaterThan(0);
    expect(text).toContain("model-keys.json");
    expect(text).toMatch(/\[fail\] model keys/);
    // It continues: the summary and the remaining checks are still printed.
    expect(text).toMatch(/\[ok\] summary/);
    expect(text).toContain("[ok] repo");
    // Model lines still show the source; the key state is unknown.
    expect(text).toContain("model local-qwen: shared");
    expect(text).toContain("model go-deepseek: this repo");
  });

  it("counts a token held only in the MCP key store as present", () => {
    const repo = makeRepo();
    const home = mkdtempSync(join(tmpdir(), "th-docmodels-home-"));
    mkdirSync(join(repo, ".harness"), { recursive: true });
    writeFileSync(join(repo, ".harness", "config.yaml"), `roles:
  coder: { profile: mcp-token }
profiles:
  mcp-token:
    backend: custom
    baseUrl: http://localhost:8086
    model: m
    tokenEnv: MCP_SHARED_TOKEN
helper:
  mcpServers:
    thing:
      command: npx
      env: [MCP_SHARED_TOKEN]
`);
    // The user's own shared models send this variable to the same server.
    writeFileSync(modelsFile({ HARNESS_HOME: home }), `profiles:
  mine:
    backend: custom
    baseUrl: http://localhost:8086
    model: m
    tokenEnv: MCP_SHARED_TOKEN
`);
    setKey("MCP_SHARED_TOKEN", "stored-token-value", { HARNESS_HOME: home });
    const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HARNESS_HOME: home };
    const lines: string[] = [];
    doctorCmd(repo, (l) => lines.push(l), { env, probeBins: false });
    // The model line agrees with the tokens line: the stored key counts as an environment key.
    expect(lines).toContain("     model mcp-token: this repo, key from environment");
    expect(lines.join("\n")).not.toMatch(/missing from this environment/);
    expect(lines.join("\n")).not.toContain("stored-token-value");
  });
});
