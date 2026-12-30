import { describe, it, expect, beforeEach } from "vitest";
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { buildHelperLaunch, HELPER_PREAMBLE, HELPER_READONLY_PREAMBLE } from "../src/profiles.js";
import { HarnessError } from "../src/errors.js";

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "harness-mcp-home-"));
});
/** The user's own shared model that lets a variable go to this server (see envKeyAllowed). */
function shareModel(baseUrl: string, tokenEnv: string): void {
  writeFileSync(join(home, "models.yaml"), JSON.stringify({ profiles: { shared: { backend: "custom", model: "m", baseUrl, tokenEnv } } }));
}
function build(
  profile: any,
  env: Record<string, string>,
  prompt = "do it",
  name = "p1",
  extra: { helper?: any; readOnly?: boolean; gitCommonDir?: string; roleInstructions?: string; resumeSessionId?: string } = {},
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
const BASE_DISALLOWED = [
  "Task", "Agent", "Workflow", "SendMessage", "ListAgents", "CronCreate", "CronDelete",
  "CronList", "ScheduleWakeup", "RemoteTrigger", "EnterWorktree", "ExitWorktree",
  "DesignSync", "Monitor", "Skill(orchestrate)",
];
function disallowedOf(l: { args: string[] }): string {
  const i = l.args.indexOf("--disallowedTools");
  expect(i).toBeGreaterThan(-1);
  return l.args[i + 1];
}
function settingsOf(l: { args: string[] }) {
  const f = l.args[l.args.indexOf("--settings") + 1];
  return { file: f, text: readFileSync(f, "utf8"), json: JSON.parse(readFileSync(f, "utf8")) };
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

const goProfile = { backend: "opencode-go", model: "glm-5.3" };
const anthropicProfile = { backend: "anthropic", model: "sonnet" };
const BRAVE = {
  command: "npx",
  args: ["-y", "@brave/brave-search-mcp-server@2.2.0", "--transport", "stdio"],
  env: ["BRAVE_API_KEY"],
};
function helperWith(extra: Record<string, unknown> = {}, mcpServers: Record<string, unknown> = { brave: BRAVE }) {
  return {
    timeoutMinutes: 30,
    stallMinutes: 15,
    allowedDomains: [],
    web: true,
    allowLocalBinding: false,
    mcpServers,
    ...extra,
  };
}

describe("buildHelperLaunch MCP config", () => {
  it("no mcpServers -> no --mcp-config, strict flag kept", () => {
    const l = build(goProfile, { OPENCODE_API_KEY: "k" });
    expect(l.args).toContain("--strict-mcp-config");
    expect(l.args).not.toContain("--mcp-config");
    const settingsFile = l.args[l.args.indexOf("--settings") + 1];
    expect(basename(settingsFile)).toBe("p1.json");
    expect(settingsFile.startsWith(join(home, "profiles"))).toBe(true);
    expect(readdirSync(dirname(settingsFile))).toEqual(["p1.json"]);

    const l2 = build(goProfile, { OPENCODE_API_KEY: "k" }, "do it", "p1", { helper: helperWith({}, {}) });
    expect(l2.args).toContain("--strict-mcp-config");
    expect(l2.args).not.toContain("--mcp-config");
  });

  it("brave configured -> --mcp-config points at profiles/<name>.<role>.mcp.json whose JSON has command, args and env {BRAVE_API_KEY: \"${BRAVE_API_KEY}\"}", () => {
    const l = build(goProfile, { OPENCODE_API_KEY: "k", BRAVE_API_KEY: "test-key-123" }, "do it", "p1", {
      helper: helperWith(),
    });
    const strict = l.args.indexOf("--strict-mcp-config");
    const mcp = l.args.indexOf("--mcp-config");
    expect(strict).toBeGreaterThan(-1);
    expect(mcp).toBe(strict + 1);
    const file = l.args[mcp + 1];
    expect(basename(file)).toBe("p1.coder.mcp.json");
    expect(dirname(file)).toBe(dirname(settingsOf(l).file));
    const text = readFileSync(file, "utf8");
    expect(JSON.parse(text)).toEqual({
      mcpServers: {
        brave: {
          command: "npx",
          args: ["-y", "@brave/brave-search-mcp-server@2.2.0", "--transport", "stdio"],
          env: { ANTHROPIC_AUTH_TOKEN: "", CLAUDE_CODE_OAUTH_TOKEN: "", BRAVE_API_KEY: "${BRAVE_API_KEY}" },
        },
      },
    });
    expect(readdirSync(dirname(file)).sort()).toEqual(["p1.coder.mcp.json", "p1.json"]);
  });

  it("mcp file text does not contain the key value", () => {
    const l = build(goProfile, { OPENCODE_API_KEY: "k", BRAVE_API_KEY: "test-key-123" }, "do it", "p1", {
      helper: helperWith(),
    });
    const file = l.args[l.args.indexOf("--mcp-config") + 1];
    const text = readFileSync(file, "utf8");
    expect(text).not.toContain("test-key-123");
    expect(settingsOf(l).text).not.toContain("test-key-123");
  });

  it("unset variable -> MISSING_MCP_ENV naming server and variable", () => {
    const e = codeOf(() =>
      build(goProfile, { OPENCODE_API_KEY: "k" }, "do it", "p1", { helper: helperWith() }),
    );
    expect(e.code).toBe("MISSING_MCP_ENV");
    expect(e.message).toContain("brave");
    expect(e.message).toContain("BRAVE_API_KEY");
  });

  it("empty-string variable -> MISSING_MCP_ENV", () => {
    const e = codeOf(() =>
      build(goProfile, { OPENCODE_API_KEY: "k", BRAVE_API_KEY: "" }, "do it", "p1", { helper: helperWith() }),
    );
    expect(e.code).toBe("MISSING_MCP_ENV");
    expect(e.message).toContain("brave");
    expect(e.message).toContain("BRAVE_API_KEY");
  });

  it("credential deny list gains BRAVE_API_KEY, no duplicates when it is already listed", () => {
    const go = build(goProfile, { OPENCODE_API_KEY: "k", BRAVE_API_KEY: "test-key-123" }, "do it", "p1", {
      helper: helperWith(),
    });
    const goNames = settingsOf(go).json.sandbox.credentials.envVars.map((e: any) => e.name);
    expect(goNames).toContain("BRAVE_API_KEY");

    shareModel("https://x.example/api", "BRAVE_API_KEY");
    const custom = build(
      { backend: "custom", model: "m", baseUrl: "https://x.example/api", tokenEnv: "BRAVE_API_KEY" },
      { BRAVE_API_KEY: "test-key-123" },
      "do it",
      "p2",
      { helper: helperWith() },
    );
    const names = settingsOf(custom).json.sandbox.credentials.envVars.map((e: any) => e.name);
    expect(names).toContain("BRAVE_API_KEY");
    expect(names.filter((n: string) => n === "BRAVE_API_KEY")).toEqual(["BRAVE_API_KEY"]);
  });

  it("resumeSessionId launch still has --mcp-config", () => {
    const l = build(
      goProfile,
      { OPENCODE_API_KEY: "k", BRAVE_API_KEY: "test-key-123" },
      "do more",
      "p1",
      { helper: helperWith(), resumeSessionId: "sess-123" },
    );
    const mcp = l.args.indexOf("--mcp-config");
    expect(mcp).toBe(l.args.indexOf("--strict-mcp-config") + 1);
    const mcpFile = l.args[mcp + 1];
    expect(basename(mcpFile)).toBe("p1.coder.mcp.json");
    expect(dirname(mcpFile)).toBe(dirname(settingsOf(l).file));
    expect(l.args).toContain("--resume");
  });

  it("opencode-go backend disallows WebSearch but not WebFetch when helper.web is true", () => {
    const l = build(goProfile, { OPENCODE_API_KEY: "k" }, "do it", "p1", { helper: helperWith({}, {}) });
    const d = disallowedOf(l).split(",");
    expect(d).toContain("WebSearch");
    expect(d).not.toContain("WebFetch");
  });

  it("anthropic backend with web true disallows neither", () => {
    const l = build(anthropicProfile, {}, "do it", "p1", { helper: helperWith({}, {}) });
    const d = disallowedOf(l).split(",");
    expect(d).not.toContain("WebSearch");
    expect(d).not.toContain("WebFetch");
    expect(d).toEqual(BASE_DISALLOWED);
  });

  it("anthropic backend with web false disallows both", () => {
    const l = build(anthropicProfile, {}, "do it", "p1", { helper: helperWith({ web: false }, {}) });
    const d = disallowedOf(l).split(",");
    expect(d).toContain("WebSearch");
    expect(d).toContain("WebFetch");
    expect(d).toEqual([...BASE_DISALLOWED, "WebFetch", "WebSearch"]);
  });

  it("preamble tells helpers to search with exa first and brave only as a fallback", () => {
    for (const p of [HELPER_PREAMBLE, HELPER_READONLY_PREAMBLE]) {
      expect(p).toMatch(/search with mcp__exa__\.\.\. first/i);
      expect(p).toMatch(/mcp__brave__\.\.\. only if exa is missing, fails or is rate-limited/i);
    }
  });

  it("preamble mentions WebFetch and mcp__brave__ and keeps the existing no-network sentence", () => {
    for (const p of [HELPER_PREAMBLE, HELPER_READONLY_PREAMBLE]) {
      expect(p).toContain("WebFetch");
      expect(p).toContain("mcp__brave__");
      expect(p).toMatch(/no network by design/i);
      expect(p).toMatch(/do not try to install packages or reach the network/i);
      expect(p).toMatch(/do not mention blocked network access in the final summary unless it prevented the task/i);
    }
  });
});
