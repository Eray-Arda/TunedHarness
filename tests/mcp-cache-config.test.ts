import { describe, it, expect, beforeEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, DEFAULT_CACHE_TTL_HOURS, toolTtlHours, type HarnessConfig } from "../src/config.js";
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
function withBrave(cacheYaml: string): HarnessConfig {
  write(`${DEFAULT_CONFIG_YAML}
helper:
  mcpServers:
    brave:
      command: npx
${cacheYaml}
`);
  return loadConfig(repo);
}

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), "harness-mcp-cache-cfg-"));
});

describe("helper MCP server cache config", () => {
  it("cache absent and false resolve to undefined", () => {
    expect(withBrave("").helper.mcpServers.brave.cache).toBeUndefined();
    expect(withBrave("      cache: false").helper.mcpServers.brave.cache).toBeUndefined();
  });

  it("cache true and {} resolve to defaults", () => {
    const expected = { ttlHours: 168, tools: {}, ignoreCaseArgs: [] };
    expect(DEFAULT_CACHE_TTL_HOURS).toBe(168);
    expect(withBrave("      cache: true").helper.mcpServers.brave.cache).toEqual(expected);
    expect(withBrave("      cache: {}").helper.mcpServers.brave.cache).toEqual(expected);
  });

  it("object form fills omitted fields", () => {
    const cfg = withBrave(`      cache:
        tools:
          brave_news_search: 2`);
    expect(cfg.helper.mcpServers.brave.cache).toEqual({
      ttlHours: 168,
      tools: { brave_news_search: 2 },
      ignoreCaseArgs: [],
    });
  });

  it("ttlHours 0 is valid", () => {
    const cfg = withBrave("      cache:\n        ttlHours: 0");
    expect(cfg.helper.mcpServers.brave.cache?.ttlHours).toBe(0);
  });

  it("negative TTLs are rejected", () => {
    expect(codeOf(() => withBrave("      cache:\n        ttlHours: -1")).code).toBe("BAD_CONFIG");
    expect(codeOf(() => withBrave("      cache:\n        tools:\n          x: -1")).code).toBe("BAD_CONFIG");
  });

  it("toolTtlHours uses the override then the default", () => {
    const cache = {
      ttlHours: 168,
      tools: { brave_news_search: 2, brave_summarizer: 0 },
      ignoreCaseArgs: [],
    };
    expect(toolTtlHours(cache, "brave_news_search")).toBe(2);
    expect(toolTtlHours(cache, "brave_summarizer")).toBe(0);
    expect(toolTtlHours(cache, "brave_web_search")).toBe(168);
  });

  it("toolTtlHours ignores inherited object keys", () => {
    const cache = { ttlHours: 168, tools: {}, ignoreCaseArgs: [] };
    expect(toolTtlHours(cache, "constructor")).toBe(168);
    expect(toolTtlHours(cache, "toString")).toBe(168);
  });
});
