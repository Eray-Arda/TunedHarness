import { describe, it, expect, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CREDENTIAL_ENV_NAMES, type Profile } from "../src/config.js";
import { helperProcessStart, processCommand } from "../src/jobs.js";
import { buildNotifyEnv } from "../src/notify.js";
import { buildHelperLaunch } from "../src/profiles.js";
import { linuxSandboxArgs, runVerification } from "../src/verify.js";
import { removeTree } from "./remove-tree.js";
import { sandboxed } from "./sandboxed.js";

const dirs: string[] = [];
const savedPath = process.env.PATH;
afterEach(() => {
  process.env.PATH = savedPath;
  while (dirs.length) removeTree(dirs.pop()!);
});
function tmp(): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), "th-cred-")));
  dirs.push(d);
  return d;
}

// Dummy values only; the assertions look at names.
const env = {
  PATH: "/usr/bin:/bin", OTHER_TOKEN: "dummy", OPENCODE_API_KEY: "dummy", ANTHROPIC_EXTRA_API_KEY: "dummy",
  ANTHROPIC_OTHER_TOKEN: "dummy", CLAUDE_CODE_OAUTH_TOKEN: "dummy", OWN_TOKEN: "dummy", UNRELATED: "keep",
};
const names = ["OTHER_TOKEN", "OPENCODE_API_KEY", "OWN_TOKEN"];

function launch(profile: Profile, extra: Partial<Parameters<typeof buildHelperLaunch>[0]> = {}) {
  const root = tmp();
  // The user's own shared models allow a custom profile's variable for its server (envKeyAllowed).
  if (profile.backend === "custom") writeFileSync(join(root, "models.yaml"), JSON.stringify({ profiles: { shared: profile } }));
  const l = buildHelperLaunch({
    profileName: "p", profile, role: "coder", worktree: join(root, "wt"), prompt: "t", effort: "high",
    env: { ...env, HARNESS_HOME: root }, configRoot: join(root, "runs"), tokenEnvNames: names, ...extra,
  });
  const settings = JSON.parse(readFileSync(l.args[l.args.indexOf("--settings") + 1], "utf8"));
  return { env: l.env, settings, root };
}

describe("helper environment", () => {
  it("drops model tokens, stray Anthropic secrets and variables nobody listed", () => {
    const { env: out, settings } = launch({ backend: "custom", model: "m", baseUrl: "https://x.test", tokenEnv: "OWN_TOKEN" });
    for (const name of ["OTHER_TOKEN", "OPENCODE_API_KEY", "ANTHROPIC_EXTRA_API_KEY", "ANTHROPIC_OTHER_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "UNRELATED"]) {
      expect(Object.keys(out), name).not.toContain(name);
    }
    // The profile's own key is sent as the backend token, not under its own name as well.
    expect(out).toMatchObject({ PATH: env.PATH, ANTHROPIC_AUTH_TOKEN: "dummy" });
    expect(out).not.toHaveProperty("OWN_TOKEN");
    const denied = settings.sandbox.credentials.envVars.map((v: { name: string }) => v.name);
    expect(denied).toEqual(expect.arrayContaining(["OTHER_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"]));
  });

  it("keeps the OAuth token for the anthropic backend only, unreadable from the shell", () => {
    const { env: out, settings } = launch({ backend: "anthropic", model: "m" });
    expect(Object.keys(out)).toContain("CLAUDE_CODE_OAUTH_TOKEN");
    expect(settings.sandbox.credentials.envVars).toContainEqual({ name: "CLAUDE_CODE_OAUTH_TOKEN", mode: "deny" });
  });

  it("is scrubbed from notify commands", () => {
    expect(CREDENTIAL_ENV_NAMES).toContain("CLAUDE_CODE_OAUTH_TOKEN");
    const job = { id: "j", role: "coder", state: "done", branch: "harness/j" } as Parameters<typeof buildNotifyEnv>[1];
    expect(buildNotifyEnv("/r", job, "done", env, {})).not.toHaveProperty("CLAUDE_CODE_OAUTH_TOKEN");
  });

  it("keeps the worktree's git pointer files read-only, leaving commits possible", () => {
    const { settings, root } = launch(
      { backend: "anthropic", model: "m" },
      { gitCommonDir: "/repo/.git", gitAdminDir: "/repo/.git/worktrees/j" },
    );
    const denied: string[] = settings.sandbox.filesystem.denyWrite;
    expect(denied).toEqual(expect.arrayContaining([
      join(root, "wt", ".git"), "/repo/.git/worktrees/j/commondir", "/repo/.git/worktrees/j/gitdir",
      "/repo/.git/worktrees/j/config.worktree", "/repo/.git/commondir",
    ]));
    for (const open of ["/repo/.git/worktrees/j", "/repo/.git/worktrees/j/HEAD", "/repo/.git/worktrees/j/index", "/repo/.git/objects"]) {
      expect(denied).not.toContain(open);
    }
  });
});

describe("verify", () => {
  it.skipIf(sandboxed)("scrubs the OAuth token", async () => {
    if (process.platform !== "darwin" && process.platform !== "linux") return;
    const cwd = tmp();
    const r = await runVerification({
      command: "env | cut -d= -f1", cwd, timeoutMs: 20_000,
      env: { PATH: "/usr/bin:/bin", CLAUDE_CODE_OAUTH_TOKEN: "dummy", UNRELATED: "keep" },
    });
    expect(r.output).toContain("UNRELATED");
    expect(r.output).not.toContain("CLAUDE_CODE_OAUTH_TOKEN");
  });

  it("mounts the read-only root before /proc, /dev and the writable binds", () => {
    const args = linuxSandboxArgs("true", "/w", "/t", ["--tmpfs", "/secret"]);
    const at = (...seq: string[]) => args.findIndex((_, i) => seq.every((v, k) => args[i + k] === v));
    const root = at("--ro-bind", "/", "/");
    expect(root).toBeGreaterThanOrEqual(0);
    expect(at("--proc", "/proc")).toBeGreaterThan(root);
    expect(at("--dev", "/dev")).toBeGreaterThan(root);
    expect(at("--bind", "/w", "/w")).toBeGreaterThan(at("--dev", "/dev"));
    expect(at("--tmpfs", "/secret")).toBeGreaterThan(at("--bind", "/t", "/t"));
  });

  it.runIf(process.platform === "linux")("can write to /dev/null", async () => {
    const r = await runVerification({ command: "echo x > /dev/null", cwd: tmp(), timeoutMs: 20_000 });
    expect(r.ok).toBe(true);
  });
});

describe("process identity without a usable ps", () => {
  function fakeProc(): string {
    const root = tmp();
    mkdirSync(join(root, "42"));
    writeFileSync(join(root, "42", "cmdline"), "node\0/x/dist/runner.js\0/job\0");
    writeFileSync(join(root, "42", "stat"), `42 (a b) S ${Array(18).fill("0").join(" ")} 9876 0\n`);
    return root;
  }
  function brokenPs(): void {
    const bin = tmp();
    writeFileSync(join(bin, "ps"), "#!/bin/sh\nexit 1\n");
    chmodSync(join(bin, "ps"), 0o755);
    process.env.PATH = bin;
  }

  it("reads the command line and start tick from /proc on Linux", () => {
    const root = fakeProc();
    brokenPs();
    expect(processCommand(42, "linux", root)).toBe("node /x/dist/runner.js /job");
    expect(helperProcessStart(42, "linux", root)).toBe("proc:9876");
  });

  it.skipIf(sandboxed)("falls back to ps elsewhere or when /proc has no entry", () => {
    const own = execFileSync("ps", ["-o", "command=", "-p", String(process.pid)], { encoding: "utf8" });
    expect(processCommand(process.pid, "linux", tmp())).toBe(own);
    expect(processCommand(process.pid, "darwin", fakeProc())).toBe(own);
  });
});
