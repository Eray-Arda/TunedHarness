import { describe, it, expect, beforeEach } from "vitest";
import { mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, isAbsolute } from "node:path";
import { buildHelperLaunch } from "../src/profiles.js";

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "harness-mcp-cache-launch-"));
});
function build(
  profile: any,
  env: Record<string, string>,
  prompt = "do it",
  name = "p1",
  extra: { helper?: any } = {},
) {
  return buildHelperLaunch({
    profileName: name,
    profile,
    role: "coder",
    worktree: "/wt/a b",
    prompt,
    env: { HARNESS_HOME: home, ...env } as NodeJS.ProcessEnv,
    ...extra,
    effort: "high",
  });
}
const goProfile = { backend: "opencode-go", model: "glm-5.3" };
const CACHE = { ttlHours: 168, tools: {}, ignoreCaseArgs: ["query"] };
const BRAVE = {
  command: "npx",
  args: ["-y", "@brave/brave-search-mcp-server@2.2.0"],
  env: ["BRAVE_API_KEY"],
};
function helperWith(mcpServers: Record<string, unknown>) {
  return {
    timeoutMinutes: 30,
    stallMinutes: 15,
    allowedDomains: [],
    web: true,
    allowLocalBinding: false,
    mcpServers,
  };
}
function mcpConfigOf(l: { args: string[] }) {
  const file = l.args[l.args.indexOf("--mcp-config") + 1];
  const text = readFileSync(file, "utf8");
  return { file, text, json: JSON.parse(text) };
}

describe("buildHelperLaunch cache-enabled MCP config", () => {
  it("cache-enabled entry is wrapped", () => {
    const l = build(goProfile, { OPENCODE_API_KEY: "k", BRAVE_API_KEY: "test-key-123" }, "do it", "p1", {
      helper: helperWith({ brave: { ...BRAVE, cache: CACHE } }),
    });
    const { json } = mcpConfigOf(l);
    const entry = json.mcpServers.brave;
    expect(entry.command).toBe(process.execPath);
    expect(isAbsolute(entry.args[0])).toBe(true);
    expect(entry.args[0].endsWith("mcp-cache.js")).toBe(true);
    expect(entry.args.slice(3)).toEqual([
      "--",
      "npx",
      "-y",
      "@brave/brave-search-mcp-server@2.2.0",
    ]);
    expect(entry.env).toEqual({ ANTHROPIC_AUTH_TOKEN: "", CLAUDE_CODE_OAUTH_TOKEN: "", BRAVE_API_KEY: "${BRAVE_API_KEY}" });
  });

  it("proxy config carries the absolute cache dir", () => {
    const l = build(goProfile, { OPENCODE_API_KEY: "k", BRAVE_API_KEY: "test-key-123" }, "do it", "p1", {
      helper: helperWith({ brave: { ...BRAVE, cache: CACHE } }),
    });
    const cfg = mcpConfigOf(l);
    const entry = cfg.json.mcpServers.brave;
    expect(entry.args[1]).toBe("--config");
    expect(basename(entry.args[2])).toBe("p1.mcp-cache.brave.json");
    expect(entry.args[2].startsWith(join(home, "profiles"))).toBe(true);
    expect(dirname(entry.args[2])).toBe(dirname(cfg.file));
    const proxy = JSON.parse(readFileSync(entry.args[2], "utf8"));
    expect(proxy).toEqual({
      server: "brave",
      cacheDir: join(home, "mcp-cache"),
      cache: CACHE,
      envNames: ["BRAVE_API_KEY"],
    });
  });

  it("no env value is written", () => {
    const l = build(
      goProfile,
      { OPENCODE_API_KEY: "k", BRAVE_API_KEY: "k-secret-123" },
      "do it",
      "p1",
      { helper: helperWith({ brave: { ...BRAVE, cache: CACHE } }) },
    );
    const { text, json } = mcpConfigOf(l);
    const proxyFile = json.mcpServers.brave.args[2];
    expect(text).not.toContain("k-secret-123");
    expect(readFileSync(proxyFile, "utf8")).not.toContain("k-secret-123");
  });

  it("entry without cache is unchanged", () => {
    const l = build(goProfile, { OPENCODE_API_KEY: "k", BRAVE_API_KEY: "test-key-123" }, "do it", "p1", {
      helper: helperWith({ brave: BRAVE }),
    });
    const { json } = mcpConfigOf(l);
    expect(json).toEqual({
      mcpServers: {
        brave: {
          command: "npx",
          args: ["-y", "@brave/brave-search-mcp-server@2.2.0"],
          env: { ANTHROPIC_AUTH_TOKEN: "", CLAUDE_CODE_OAUTH_TOKEN: "", BRAVE_API_KEY: "${BRAVE_API_KEY}" },
        },
      },
    });
    const file = l.args[l.args.indexOf("--mcp-config") + 1];
    expect(readdirSync(dirname(file)).sort()).toEqual(["p1.coder.mcp.json", "p1.json"]);
  });
});
