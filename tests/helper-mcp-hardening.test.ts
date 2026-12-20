import { describe, it, expect, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "smol-toml";
import { initCmd } from "../src/cli.js";
import { loadConfig, type HarnessConfig } from "../src/config.js";
import { doctorCmd } from "../src/doctor.js";
import { HarnessError } from "../src/errors.js";
import { buildNotifyEnv, notifyJob } from "../src/notify.js";
import { buildHelperLaunch } from "../src/profiles.js";
import { runConfiguredVerification, type runVerification } from "../src/verify.js";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function tempDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}
function writeConfig(repo: string, yaml: string): void {
  mkdirSync(join(repo, ".harness"), { recursive: true });
  writeFileSync(join(repo, ".harness", "config.yaml"), yaml);
}
function gitRepo(): string {
  const repo = tempDir("th-hard-repo-");
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
  execFileSync("git", ["config", "user.name", "T"], { cwd: repo });
  execFileSync("git", ["config", "user.email", "t@example.com"], { cwd: repo });
  execFileSync("git", ["config", "commit.gpgsign", "false"], { cwd: repo });
  writeFileSync(join(repo, "a.txt"), "a\n");
  execFileSync("git", ["add", "-A"], { cwd: repo });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repo });
  return repo;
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

const MCP_CONFIG_YAML = `helper:
  mcpServers:
    brave:
      command: npx
      args: ["-y", "@brave/brave-search-mcp-server@2.2.0", "--transport", "stdio"]
      env: [BRAVE_API_KEY]
`;

describe("verify secret scrubbing", () => {
  const verifyCfg = (): NonNullable<HarnessConfig["verify"]> => ({
    command: "true", timeoutMinutes: 10, preMerge: true, postMerge: true, cache: false,
  });

  it("passes helper.mcpServers env names to the scrub list", async () => {
    const cwd = tempDir("th-hard-verify-");
    let seen: Parameters<typeof runVerification>[0] | undefined;
    const fakeRun: typeof runVerification = async (input) => {
      seen = input;
      return { ok: true, exitCode: 0, signal: null, timedOut: false, output: "ok", durationMs: 1 };
    };
    const helper: HarnessConfig["helper"] = {
      timeoutMinutes: 30,
      stallMinutes: 15,
      allowedDomains: [],
      web: true,
      allowLocalBinding: false,
      mcpServers: {
        brave: { command: "npx", args: [], env: ["BRAVE_API_KEY", "BRAVE_API_KEY"] },
      },
    };
    const profiles: HarnessConfig["profiles"] = {
      gw: { backend: "custom", model: "m", baseUrl: "https://x.example/api", tokenEnv: "MY_TOKEN" },
    };
    await runConfiguredVerification(verifyCfg(), profiles, cwd, { run: fakeRun, helper });
    expect(seen?.secretEnvNames).toContain("BRAVE_API_KEY");
    expect(seen?.secretEnvNames).toContain("MY_TOKEN");
    expect(seen?.secretEnvNames?.filter((n) => n === "BRAVE_API_KEY")).toEqual(["BRAVE_API_KEY"]);
  });

  it("with only three args, discovers mcpServers env names from the repo config", async () => {
    const repo = gitRepo();
    writeConfig(repo, `roles: {}\nprofiles: {}\n${MCP_CONFIG_YAML}`);
    let seen: Parameters<typeof runVerification>[0] | undefined;
    const fakeRun: typeof runVerification = async (input) => {
      seen = input;
      return { ok: true, exitCode: 0, signal: null, timedOut: false, output: "ok", durationMs: 1 };
    };
    await runConfiguredVerification(verifyCfg(), {}, repo, { run: fakeRun });
    expect(seen?.secretEnvNames).toContain("BRAVE_API_KEY");
  });
});

describe("notify secret scrubbing", () => {
  const job = { id: "job-1", role: "coder", state: "done", branch: "b", summary: "s", error: "" } as any;

  it("buildNotifyEnv drops extra secret names while keeping others", () => {
    const env = { BRAVE_API_KEY: "test-key-123", OTHER_VAR: "visible", OPENCODE_API_KEY: "sk-opencode" };
    const out = buildNotifyEnv("/repo", job, "done", env as NodeJS.ProcessEnv, {}, ["BRAVE_API_KEY"]);
    expect(out.BRAVE_API_KEY).toBeUndefined();
    expect(out.OPENCODE_API_KEY).toBeUndefined();
    expect(out.OTHER_VAR).toBe("visible");
    expect(Object.values(out)).not.toContain("test-key-123");
  });

  it("buildNotifyEnv without the extra list keeps working", () => {
    const out = buildNotifyEnv("/repo", job, "done", { OTHER_VAR: "visible" } as NodeJS.ProcessEnv, {});
    expect(out.OTHER_VAR).toBe("visible");
    expect(out.HARNESS_EVENT).toBe("done");
  });

  it("notifyJob drops helper.mcpServers env names", async () => {
    const repo = tempDir("th-hard-notify-");
    const outFile = join(repo, "env.txt");
    const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
    const capture = `env > ${q(outFile + ".tmp")} && mv ${q(outFile + ".tmp")} ${q(outFile)}`;
    writeConfig(
      repo,
      `maxParallel: 1\nroles: {}\nprofiles: {}\nnotify:\n  command: ${JSON.stringify(capture)}\n${MCP_CONFIG_YAML}`,
    );
    const saved = process.env.BRAVE_API_KEY;
    process.env.BRAVE_API_KEY = "test-key-123";
    try {
      notifyJob(repo, job);
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline && !existsSync(outFile)) {
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(existsSync(outFile)).toBe(true);
      const text = readFileSync(outFile, "utf8");
      expect(text.split("\n").some((l) => l.startsWith("BRAVE_API_KEY="))).toBe(false);
      expect(text).not.toContain("test-key-123");
    } finally {
      if (saved === undefined) delete process.env.BRAVE_API_KEY;
      else process.env.BRAVE_API_KEY = saved;
    }
  });
});

describe("codex env forwarding", () => {
  it("forwards helper.mcpServers env names by name only, once", async () => {
    const repo = gitRepo();
    writeConfig(
      repo,
      `roles:\n  coder: { profile: c }\nprofiles:\n  c: { backend: opencode-go, model: m }\n${MCP_CONFIG_YAML}`,
    );
    const saved = {
      HARNESS_HOME: process.env.HARNESS_HOME,
      HARNESS_SKIP_MODEL_PROBE: process.env.HARNESS_SKIP_MODEL_PROBE,
      OPENCODE_API_KEY: process.env.OPENCODE_API_KEY,
    };
    process.env.HARNESS_HOME = tempDir("th-hard-home-");
    process.env.HARNESS_SKIP_MODEL_PROBE = "1";
    try {
      await initCmd(repo, () => {});
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
    const cfg: any = parse(readFileSync(join(repo, ".codex/config.toml"), "utf8"));
    const envVars = cfg.mcp_servers.harness.env_vars;
    const names = envVars.map((e: any) => (typeof e === "string" ? e : e.name));
    expect(names.filter((n: string) => n === "BRAVE_API_KEY")).toHaveLength(1);
  });
});

describe("config and launch hardening", () => {
  it("a partial helper block gets mcpServers: {}", () => {
    const repo = tempDir("th-hard-cfg-");
    writeConfig(repo, `roles: {}\nprofiles: {}\nhelper:\n  web: false\n`);
    const cfg = loadConfig(repo);
    expect(cfg.helper.web).toBe(false);
    expect(cfg.helper.mcpServers).toEqual({});
  });

  it("rejects reserved names in helper.mcpServers[].env", () => {
    const repo = tempDir("th-hard-cfg-");
    for (const name of ["ANTHROPIC_API_KEY", "OPENCODE_API_KEY", "CLAUDE_CONFIG_DIR", "ANTHROPIC_DEFAULT_OPUS_MODEL"]) {
      writeConfig(
        repo,
        `roles: {}\nprofiles: {}\nhelper:\n  mcpServers:\n    brave:\n      command: npx\n      env: [${name}]\n`,
      );
      const e = codeOf(() => loadConfig(repo));
      expect(e.code).toBe("BAD_CONFIG");
      expect(e.message).toContain("reserved");
    }
  });

  it("buildHelperLaunch keeps the variable in launch.env while denying it to sandboxed Bash", () => {
    const home = tempDir("th-hard-home-");
    const l = buildHelperLaunch({
      profileName: "p1",
      profile: { backend: "opencode-go", model: "m" },
      role: "coder",
      worktree: "/wt",
      prompt: "do it",
      env: { HARNESS_HOME: home, OPENCODE_API_KEY: "k", BRAVE_API_KEY: "test-key-123" } as NodeJS.ProcessEnv,
      effort: "high",
      helper: {
        timeoutMinutes: 30,
        stallMinutes: 15,
        allowedDomains: [],
        web: true,
        allowLocalBinding: false,
        mcpServers: { brave: { command: "npx", args: [], env: ["BRAVE_API_KEY"] } },
      },
    });
    expect(l.env.BRAVE_API_KEY).toBe("test-key-123");
    const settingsFile = l.args[l.args.indexOf("--settings") + 1];
    const settings = JSON.parse(readFileSync(settingsFile, "utf8"));
    const denyNames = settings.sandbox.credentials.envVars.map((e: any) => e.name);
    expect(denyNames).toContain("BRAVE_API_KEY");
    const mcpFile = l.args[l.args.indexOf("--mcp-config") + 1];
    expect(readFileSync(mcpFile, "utf8")).not.toContain("test-key-123");
  });
});

describe("doctor MCP env check", () => {
  it("reports a missing helper.mcpServers env variable by name without printing values", () => {
    const repo = gitRepo();
    writeConfig(repo, `roles: {}\nprofiles: {}\n${MCP_CONFIG_YAML}`);
    const home = tempDir("th-hard-home-");
    let lines: string[] = [];
    const out = (s: string) => lines.push(s);

    const missing = doctorCmd(repo, out, { probeBins: false, env: { HARNESS_HOME: home } });
    expect(missing.warnings).toBeGreaterThan(0);
    const missingLine = lines.find((l) => l.includes("BRAVE_API_KEY"));
    expect(missingLine).toBeDefined();
    expect(missingLine).toMatch(/missing/i);

    lines = [];
    doctorCmd(repo, out, { probeBins: false, env: { HARNESS_HOME: home, BRAVE_API_KEY: "test-key-123" } });
    const presentLine = lines.find((l) => l.includes("BRAVE_API_KEY"));
    expect(presentLine).toBeDefined();
    expect(presentLine).toMatch(/set/i);
    expect(lines.join("\n")).not.toContain("test-key-123");
  });
});
