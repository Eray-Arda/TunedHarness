import { describe, it, expect, beforeEach, afterAll } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, loadConfigWithSources, parseProfiles, resolveRole } from "../src/config.js";
import { DEFAULT_CONFIG_YAML } from "./fixtures/default-config.js";
import { modelsFile, readSharedProfiles } from "../src/shared-models.js";
import { upsertServer } from "../src/helper-mcp/config-edit.js";
import { HarnessError } from "../src/errors.js";

const homes: string[] = [];
const prevHome = process.env.HARNESS_HOME;
let repo: string;
let home: string;

function writeRepo(yaml: string) {
  mkdirSync(join(repo, ".harness"), { recursive: true });
  writeFileSync(join(repo, ".harness", "config.yaml"), yaml);
}
function writeModels(yaml: string) {
  writeFileSync(modelsFile({ HARNESS_HOME: home }), yaml);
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
  repo = mkdtempSync(join(tmpdir(), "harness-shared-repo-"));
  home = mkdtempSync(join(tmpdir(), "harness-shared-home-"));
  homes.push(home);
  process.env.HARNESS_HOME = home;
});

afterAll(() => {
  for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true });
  // Leave HARNESS_HOME as this file found it (tests/setup-home.ts points it at its own temp dir).
  if (prevHome === undefined) delete process.env.HARNESS_HOME;
  else process.env.HARNESS_HOME = prevHome;
});

describe("shared models", () => {
  it("adds shared models to a repo that has none of its own", () => {
    writeRepo("roles:\n  coder: { profile: go }\nprofiles: {}\n");
    writeModels("profiles:\n  go:\n    backend: anthropic\n    model: sonnet\n");
    const { config, sources } = loadConfigWithSources(repo);
    expect(sources.go).toBe("shared");
    expect(config.profiles.go).toEqual({ backend: "anthropic", runtime: "claude-code", model: "sonnet" });
    expect(resolveRole(config, "coder").profile.model).toBe("sonnet");
    expect(loadConfig(repo).profiles.go).toEqual(config.profiles.go);
  });

  it("lets a repo entry replace the whole shared entry", () => {
    writeModels(
      "profiles:\n" +
        "  m:\n" +
        "    backend: custom\n" +
        "    baseUrl: 'http://x.example:8080'\n" +
        "    tokenEnv: T\n" +
        "    model: a\n" +
        "    effort: max\n",
    );
    writeRepo("roles: {}\nprofiles:\n  m: { backend: anthropic, model: b }\n");
    const { config, sources } = loadConfigWithSources(repo);
    expect(config.profiles.m).toEqual({ backend: "anthropic", runtime: "claude-code", model: "b" });
    expect(sources.m).toBe("repo-override");
  });

  it("behaves as before without models.yaml", () => {
    writeRepo(DEFAULT_CONFIG_YAML);
    const { config, sources } = loadConfigWithSources(repo);
    expect(sources).toEqual({ "go-deepseek": "repo" });
    expect(config.profiles["go-deepseek"].model).toBe("deepseek-v4.1-flash");
    expect(readSharedProfiles()).toEqual({});
  });

  it.each(["", "# only a comment\n", "profiles:\n"])("treats an empty models.yaml as no shared models", (text) => {
    writeRepo(DEFAULT_CONFIG_YAML);
    writeModels(text);
    expect(readSharedProfiles()).toEqual({});
    const { config, sources } = loadConfigWithSources(repo);
    expect(sources).toEqual({ "go-deepseek": "repo" });
    expect(config.profiles["go-deepseek"].model).toBe("deepseek-v4.1-flash");
  });

  it("reports an invalid models.yaml by its own path", () => {
    writeRepo(DEFAULT_CONFIG_YAML);
    writeModels("profiles:\n  p:\n    backend: nope\n    model: m\n");
    const e = codeOf(() => loadConfig(repo));
    expect(e.code).toBe("BAD_CONFIG");
    expect(e.message).toContain(modelsFile({ HARNESS_HOME: home }));
    expect(codeOf(() => readSharedProfiles()).message).toContain(modelsFile({ HARNESS_HOME: home }));
    // Invalid YAML in models.yaml is reported the same way.
    writeModels("profiles: [oops\n");
    const e2 = codeOf(() => loadConfig(repo));
    expect(e2.code).toBe("BAD_CONFIG");
    expect(e2.message).toContain(modelsFile({ HARNESS_HOME: home }));
  });

  it("rejects unknown top-level keys in models.yaml", () => {
    writeRepo(DEFAULT_CONFIG_YAML);
    writeModels("keys:\n  a: 1\nprofiles:\n  p: { backend: anthropic, model: m }\n");
    const e = codeOf(() => loadConfig(repo));
    expect(e.code).toBe("BAD_CONFIG");
    expect(e.message).toContain(modelsFile({ HARNESS_HOME: home }));
    expect(codeOf(() => readSharedProfiles()).code).toBe("BAD_CONFIG");
  });

  it("names harness settings when a role's model is unknown", () => {
    writeRepo("roles:\n  coder: { profile: gone }\nprofiles: {}\n");
    const e = codeOf(() => loadConfig(repo));
    expect(e.code).toBe("BAD_CONFIG");
    expect(e.message).toContain("unknown profile 'gone'");
    expect(e.message).toContain("harness settings");
  });

  it("lets a role in the repo use a shared model when an MCP server is edited", () => {
    writeRepo("roles:\n  coder: { profile: shared-only }\nprofiles: {}\n");
    writeModels("profiles:\n  shared-only:\n    backend: anthropic\n    model: sonnet\n");
    upsertServer(repo, "explorer", { command: "npx" });
    const text = readFileSync(join(repo, ".harness", "config.yaml"), "utf8");
    expect(text).toContain("explorer");
    expect(text).toContain("npx");
    // The repo config still validates with the shared model in the merged set.
    const { config } = loadConfigWithSources(repo);
    expect(resolveRole(config, "coder").profile.model).toBe("sonnet");
  });
});

describe("parseProfiles", () => {
  it("returns {} for a null document and validates the profiles mapping", () => {
    expect(parseProfiles(null, "models.yaml")).toEqual({});
    expect(parseProfiles(undefined, "models.yaml")).toEqual({});
    expect(parseProfiles({ profiles: null }, "models.yaml")).toEqual({});
    const profiles = parseProfiles(
      { profiles: { p: { backend: "anthropic", model: "m" } } },
      "models.yaml",
    );
    expect(profiles.p).toEqual({ backend: "anthropic", runtime: "claude-code", model: "m" });
  });
});
