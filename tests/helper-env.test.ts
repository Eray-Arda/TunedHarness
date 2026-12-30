import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HarnessConfig, Profile } from "../src/config.js";
import { HELPER_ENV_NAMES } from "../src/helper-env.js";
import { buildHelperLaunch } from "../src/profiles.js";
import { removeTree } from "./remove-tree.js";

/**
 * A Claude Code helper gets an allowlisted environment: a repo's config picks the server the helper
 * talks to, so whatever its shell can read, that server can read too. All values here are fake.
 */

const dirs: string[] = [];
let home: string;
beforeEach(() => { home = tmp(); });
afterEach(() => { while (dirs.length) removeTree(dirs.pop()!); });
function tmp(): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), "th-helper-env-")));
  dirs.push(d);
  return d;
}

const noKey: Profile = { backend: "custom", model: "m", baseUrl: "http://127.0.0.1:9" };
const anthropic: Profile = { backend: "anthropic", model: "m" };
type Servers = HarnessConfig["helper"]["mcpServers"];

function launch(vars: Record<string, string>, profile: Profile = noKey, mcpServers: Servers = {}, tokenEnvNames: string[] = []) {
  const l = buildHelperLaunch({
    profileName: "p", profile, role: "coder", worktree: join(home, "wt"), prompt: "t", effort: "high",
    env: { PATH: "/usr/bin:/bin", HARNESS_HOME: home, ...vars }, tokenEnvNames,
    helper: { allowedDomains: [], web: true, timeoutMinutes: 1, stallMinutes: 1, allowLocalBinding: false, mcpServers },
  });
  const settings = JSON.parse(readFileSync(l.args[l.args.indexOf("--settings") + 1], "utf8"));
  const denied: string[] = settings.sandbox.credentials.envVars.map((v: { name: string }) => v.name);
  const at = l.args.indexOf("--mcp-config");
  const mcp = at < 0 ? {} : JSON.parse(readFileSync(l.args[at + 1], "utf8")).mcpServers;
  return { l, env: l.env, denied, mcp };
}

function filesUnder(dir: string): string {
  if (!existsSync(dir)) return "";
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => readFileSync(join(e.parentPath, e.name), "utf8"))
    .join("\n");
}

describe("variables that must not reach a helper", () => {
  const secrets = {
    GITHUB_TOKEN: "leak-github", DATABASE_URL: "postgres://u:leak-db@h/db", FOO_SECRET: "leak-foo", foo_lower: "leak-lower",
    AWS_SECRET_ACCESS_KEY: "leak-aws", NPM_CONFIG__AUTH: "leak-npm", NODE_OPTIONS: "--leak-node", SSH_AUTH_SOCK: "/leak-ssh",
    GIT_CONFIG_VALUE_0: "leak-git", OTEL_EXPORTER_OTLP_HEADERS: "leak-otel", ANTHROPIC_ANYTHING: "leak-anthropic",
    // Inside an allowed prefix, but named like a secret.
    HARNESS_NATIVE_TOKEN: "leak-native", HARNESS_X_SECRET: "leak-hx", CLAUDE_CODE_MESSAGING_TOKEN: "leak-msg",
    CLAUDE_CODE_OAUTH_REFRESH_TOKEN: "leak-refresh", XDG_API_KEY: "leak-xdg",
  };

  it.each([["a custom profile without tokenEnv", noKey], ["an anthropic profile", anthropic]])("are nowhere in the launch of %s", (_n, profile) => {
    const { l } = launch(secrets, profile);
    const everything = JSON.stringify(l) + filesUnder(home);
    for (const [name, value] of Object.entries(secrets)) {
      expect(Object.keys(l.env), name).not.toContain(name);
      expect(everything, name).not.toContain(value);
    }
    expect(everything).not.toContain("leak-");
  });

  it("the profile's own key is sent as the backend token and not passed under its own name", () => {
    writeFileSync(join(home, "models.yaml"), JSON.stringify({ profiles: { mine: { ...noKey, tokenEnv: "MY_KEY" } } }));
    const { env, denied } = launch({ MY_KEY: "own-key" }, { ...noKey, tokenEnv: "MY_KEY" }, {}, ["MY_KEY"]);
    expect(env.ANTHROPIC_AUTH_TOKEN).toBe("own-key");
    expect(env).not.toHaveProperty("MY_KEY");
    expect(denied).toContain("MY_KEY");
  });
});

describe("variables that a helper keeps", () => {
  it("passes shell, locale, certificate, toolchain and CLI settings", () => {
    const kept = {
      HOME: "/h", USER: "u", LOGNAME: "u", SHELL: "/bin/zsh", TERM: "xterm", COLORTERM: "truecolor", LANG: "C", LC_ALL: "C", LC_CTYPE: "C",
      TZ: "UTC", TMPDIR: "/t", XDG_CACHE_HOME: "/x", SSL_CERT_FILE: "/c", NODE_EXTRA_CA_CERTS: "/c", CI: "1", JAVA_HOME: "/j", GOPATH: "/g",
      GOROOT: "/g", CARGO_HOME: "/c", RUSTUP_HOME: "/r", ANDROID_HOME: "/a", NVM_DIR: "/n", PNPM_HOME: "/p", VOLTA_HOME: "/v", PYENV_ROOT: "/p",
      VIRTUAL_ENV: "/v", DEVELOPER_DIR: "/d", SDKROOT: "/s", HARNESS_CLAUDE_BIN: "/b", CLAUDE_CODE_MAX_OUTPUT_TOKENS: "9", CLAUDE_CODE_DISABLE_CRON: "1",
      API_TIMEOUT_MS: "5", ENABLE_TOOL_SEARCH: "auto", MCP_TIMEOUT: "5", BASH_MAX_TIMEOUT_MS: "5", DISABLE_TELEMETRY: "1",
      GIT_AUTHOR_NAME: "n", GIT_CONFIG_GLOBAL: "/dev/null",
    };
    expect(launch(kept).env).toMatchObject(kept);
  });

  it("lists no secret-looking name except the Claude login", () => {
    expect(HELPER_ENV_NAMES.filter((n) => /_TOKEN$|SECRET|PASSWORD|API_KEY/.test(n))).toEqual(["CLAUDE_CODE_OAUTH_TOKEN"]);
    expect(HELPER_ENV_NAMES).not.toContain("NODE_OPTIONS");
  });

  it("keeps the Claude login for the anthropic backend only", () => {
    const vars = { CLAUDE_CODE_OAUTH_TOKEN: "login" };
    expect(launch(vars, anthropic).env.CLAUDE_CODE_OAUTH_TOKEN).toBe("login");
    expect(launch(vars, anthropic).denied).toContain("CLAUDE_CODE_OAUTH_TOKEN");
    expect(launch(vars).env).not.toHaveProperty("CLAUDE_CODE_OAUTH_TOKEN");
  });

  it("passes what this role's MCP servers list, and nothing another role's servers list", () => {
    const { env, denied } = launch({ MINE: "a", THEIRS: "b" }, noKey, {
      mine: { command: "x", env: ["MINE"] }, theirs: { command: "x", env: ["THEIRS"], roles: ["reviewer"] },
    } as Servers);
    expect(env.MINE).toBe("a");
    expect(env).not.toHaveProperty("THEIRS");
    expect(denied).toEqual(expect.arrayContaining(["MINE", "THEIRS"]));
  });
});

describe("proxy variables", () => {
  it.each(["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "ALL_PROXY"])("%s with user info reaches the CLI but not the shell", (name) => {
    for (const value of ["http://user:pw@proxy.test:8080", "user:pw@proxy.test:8080", "http://token@proxy.test"]) {
      const { env, denied } = launch({ [name]: value });
      expect(env[name]).toBe(value);
      expect(denied).toContain(name);
    }
  });

  it("without user info is not hidden", () => {
    const { env, denied } = launch({ HTTPS_PROXY: "http://proxy.test:8080", NO_PROXY: "localhost" });
    expect(env).toMatchObject({ HTTPS_PROXY: "http://proxy.test:8080", NO_PROXY: "localhost" });
    expect(denied).not.toContain("HTTPS_PROXY");
  });

  it("the passphrase of a client certificate is hidden from the shell as well", () => {
    const { env, denied } = launch({ CLAUDE_CODE_CLIENT_KEY: "/k.pem", CLAUDE_CODE_CLIENT_KEY_PASSPHRASE: "pp" });
    expect(env).toMatchObject({ CLAUDE_CODE_CLIENT_KEY: "/k.pem", CLAUDE_CODE_CLIENT_KEY_PASSPHRASE: "pp" });
    expect(denied).toContain("CLAUDE_CODE_CLIENT_KEY_PASSPHRASE");
  });
});

describe("HARNESS_HELPER_ENV", () => {
  it("passes the names the user lists, ignoring spaces and empty entries", () => {
    const { env } = launch({ HARNESS_HELPER_ENV: " BUILD_FLAVOR, ,OTHER_VAR,NOT_SET", BUILD_FLAVOR: "x", OTHER_VAR: "y", UNLISTED: "z" });
    expect(env).toMatchObject({ BUILD_FLAVOR: "x", OTHER_VAR: "y" });
    expect(env).not.toHaveProperty("UNLISTED");
    expect(env).not.toHaveProperty("NOT_SET");
  });

  it("does not open the scrub list, the credential list or a profile's token", () => {
    const refused = ["ANTHROPIC_API_KEY", "ANTHROPIC_CUSTOM_HEADERS", "ANTHROPIC_FOO", "OPENCODE_API_KEY", "DEEPSEEK_API_KEY",
      "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CONFIG_DIR", "CLAUDE_CODE_SUBPROCESS_ENV_SCRUB", "THEIR_TOKEN"];
    const vars = Object.fromEntries(refused.map((n) => [n, `refused-${n}`]));
    const { env } = launch({ ...vars, HARNESS_HELPER_ENV: refused.join(",") }, noKey, {}, ["THEIR_TOKEN"]);
    expect(Object.values(env).filter((v) => v.startsWith("refused-"))).toEqual([]);
  });
});

describe("MCP servers of a helper", () => {
  it.each([["direct", undefined], ["cached", { ttlHours: 1 }]])("a %s server gets empty backend credentials", (_n, cache) => {
    const { mcp } = launch({ MINE: "a" }, noKey, { s: { command: "x", env: ["MINE"], ...(cache ? { cache } : {}) } } as Servers);
    expect(mcp.s.env).toEqual({ PATH: "/usr/bin:/bin", ANTHROPIC_AUTH_TOKEN: "", CLAUDE_CODE_OAUTH_TOKEN: "", MINE: "${MINE}" });
  });
});
