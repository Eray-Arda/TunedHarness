import { describe, it, expect, beforeEach } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config.js";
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
  repo = mkdtempSync(join(tmpdir(), "harness-mcp-cfg-"));
});

describe("helper.mcpServers config", () => {
  it("defaults mcpServers to {}", () => {
    write(DEFAULT_CONFIG_YAML);
    expect(loadConfig(repo).helper.mcpServers).toEqual({});
    expect(DEFAULT_CONFIG_YAML).toContain("mcpServers:");
    expect(DEFAULT_CONFIG_YAML).toContain("brave:");
    expect(DEFAULT_CONFIG_YAML).toContain("@brave/brave-search-mcp-server@2.2.0");
  });

  it("parses a brave server with command, args and env names", () => {
    write(
      DEFAULT_CONFIG_YAML +
        "\nhelper:\n  mcpServers:\n    brave:\n      command: npx\n      args: [\"-y\", \"@brave/brave-search-mcp-server@2.2.0\", \"--transport\", \"stdio\"]\n      env: [BRAVE_API_KEY]\n",
    );
    const cfg = loadConfig(repo);
    expect(cfg.helper.mcpServers).toEqual({
      brave: {
        command: "npx",
        args: ["-y", "@brave/brave-search-mcp-server@2.2.0", "--transport", "stdio"],
        env: ["BRAVE_API_KEY"],
      },
    });
  });

  it("rejects a server with an empty command", () => {
    for (const bad of ["''", "'   '"]) {
      write(DEFAULT_CONFIG_YAML + `\nhelper:\n  mcpServers:\n    brave:\n      command: ${bad}\n`);
      expect(codeOf(() => loadConfig(repo)).code).toBe("BAD_CONFIG");
    }
  });

  it("rejects env entries that are not strings", () => {
    for (const bad of ["123", "true"]) {
      write(DEFAULT_CONFIG_YAML + `\nhelper:\n  mcpServers:\n    brave:\n      command: npx\n      env: [${bad}]\n`);
      expect(codeOf(() => loadConfig(repo)).code).toBe("BAD_CONFIG");
    }
  });

  it("rejects an env name that is not a valid variable name", () => {
    for (const bad of ["1BAD", "bad-name", "has space", "lower$"]) {
      write(DEFAULT_CONFIG_YAML + `\nhelper:\n  mcpServers:\n    brave:\n      command: npx\n      env: ["${bad}"]\n`);
      expect(codeOf(() => loadConfig(repo)).code).toBe("BAD_CONFIG");
    }
  });
});
