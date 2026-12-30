import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { credentialName, isReservedMcpEnvName, NO_KEY_TOKEN, type Effort, type HarnessConfig, type NativeConfig, type Profile, type ThinkingFormat, serversForRole } from "../config.js";
import { HarnessError } from "../errors.js";
import { envModelKey, modelKeyError } from "../model-keys.js";
import { harnessHome } from "../paths.js";
import type { HelperLaunch } from "../profiles.js";
import type { McpCacheProxyConfig } from "../mcp-cache.js";
import { VERSION } from "../version.js";

export const NATIVE_VERSION = "0.3.0-rc.4";
const GO_URL = "https://opencode.ai/inference/go/openai/v1";
const RUNTIME_PROVIDER = "tuned-go";
const CUSTOM_PROVIDER = "tuned-custom";
/**
 * Carries a custom server's token inside the runtime process. Not DEEPSEEK_API_KEY: the bridge redacts
 * values under provider key names whatever their length, and a keyless server's token may be a plain word.
 */
const CUSTOM_TOKEN_ENV = "HARNESS_NATIVE_TOKEN";

export interface NativeLaunchConfig {
  node: string;
  dshBin: string;
  cwd: string;
  home: string;
  patch: string;
  sessionId: string;
  resume: boolean;
  provider: string;
  model: string;
  effort: Effort;
  maxOutputTokens: number;
  maxTurns?: number;
  credentialNames: string[];
  readOnly: boolean;
  serverNames: string[];
}

export interface NativeLaunchInput {
  profileName: string;
  profile: Profile & { native?: Partial<NativeConfig> };
  role: string;
  worktree: string;
  prompt: string;
  systemPrompt: string;
  env: NodeJS.ProcessEnv;
  /** Resolved key for this profile's credential (saved store or environment). Sent only to the native route variable, never under the credential's own name. */
  modelKey?: string;
  helper: HarnessConfig["helper"];
  readOnly?: boolean;
  gitCommonDir?: string;
  effort: Effort;
  resumeSessionId?: string;
  validateOnly?: boolean;
  configRoot?: string;
}

const modulePath = (name: string) => fileURLToPath(new URL(name, import.meta.url));
const runtimeMissing = (message: string) => new HarnessError("NATIVE_RUNTIME_UNAVAILABLE", message);

const CONTROLLED_NATIVE_ENV_NAMES = new Set([
  "HOME", "PATH", "TMPDIR", "TMP", "TEMP", "PWD", "OLDPWD",
  "LANG", "TERM", "TZ", "USER", "LOGNAME", "SHELL",
]);

/** True when an MCP server env name could override a launch-controlled native variable. */
function isControlledNativeEnvName(name: string): boolean {
  return CONTROLLED_NATIVE_ENV_NAMES.has(name) || isReservedMcpEnvName(name) ||
    name.startsWith("DSH_") || name.startsWith("HARNESS_") || name.startsWith("LC_") ||
    name.startsWith("NODE_") || name.startsWith("CLAUDE_") || name.startsWith("XDG_");
}

export function resolveNativeInstallation(env: NodeJS.ProcessEnv): { node: string; dshBin: string } {
  const root = join(harnessHome(env), "native-runtime", "node_modules");
  const node = resolve(env.HARNESS_DSH_NODE ?? join(root, ".bin", "node"));
  const dshBin = resolve(env.HARNESS_DSH_BIN ?? join(root, "@deepseek-ai", "dsh", "lib", "bin.js"));
  if (!existsSync(node) || !existsSync(dshBin)) {
    throw runtimeMissing("DeepSeek runtime is not installed. Install the pinned runtime or set HARNESS_DSH_NODE and HARNESS_DSH_BIN (see docs/NATIVE_RUNTIME.md).");
  }
  let manifest: { version?: string };
  try {
    manifest = JSON.parse(readFileSync(join(dirname(realpathSync(dshBin)), "..", "package.json"), "utf8"));
  } catch {
    throw runtimeMissing("Cannot verify the DeepSeek runtime package version.");
  }
  if (manifest.version !== NATIVE_VERSION) throw runtimeMissing(`Expected DeepSeek runtime ${NATIVE_VERSION}; found ${manifest.version ?? "unknown"}.`);
  let version: string;
  try { version = execFileSync(node, ["--version"], { encoding: "utf8", timeout: 3000 }).trim(); }
  catch { throw runtimeMissing("Cannot execute the native runtime's Node binary."); }
  const [major, minor, patch] = version.replace(/^v/, "").split(".").map(Number);
  if (!(major === 24 && (minor > 22 || minor === 22 && patch >= 3) || major === 26 && (minor > 13 || minor === 13 && patch >= 1) || major > 26)) {
    throw runtimeMissing(`DeepSeek runtime requires Node 24.22.3 or 26.13.1+; found ${version}.`);
  }
  return { node, dshBin };
}

/** The credential variable for this profile, or undefined when the server needs no key (custom without tokenEnv). */
export function nativeCredentialName(profile: Profile): string | undefined {
  if (profile.backend === "opencode-go") return "OPENCODE_API_KEY";
  if (profile.backend === "custom") return credentialName(profile);
  if (profile.backend === "deepseek" && profile.tokenEnv) return profile.tokenEnv;
  throw new HarnessError("UNSUPPORTED_RUNTIME_PROVIDER", "Native runtime supports opencode-go, deepseek and custom backends.");
}

/** Provider id and in-process token variable for each supported backend. */
function nativeRoute(backend: string): { provider: string; tokenEnv: string } {
  if (backend === "opencode-go") return { provider: RUNTIME_PROVIDER, tokenEnv: "OPENCODE_API_KEY" };
  if (backend === "custom") return { provider: CUSTOM_PROVIDER, tokenEnv: CUSTOM_TOKEN_ENV };
  return { provider: "deepseek-official", tokenEnv: "DEEPSEEK_API_KEY" };
}

/** A profile's baseUrl is the server root on every runtime; the chat-completions API lives under /v1. */
export function nativeBaseUrl(baseUrl: string): string {
  const root = baseUrl.replace(/\/+$/, "");
  return root.endsWith("/v1") ? root : `${root}/v1`;
}

const disabledRows = [
  "session-log-deepseek", "plugin-package-inventory-deepseek", "tool-fs",
  "persistent-bash", "persistent-pwsh", "terminal-bash", "terminal-pwsh",
];

export function createNativeComposition(config: {
  sessionId: string; model: string; contextWindow: number; maxOutputTokens: number;
  backend: string; toolConfig: string; node: string; serverRows: Record<string, unknown>[];
  workspace: string; maxTurns?: number; baseUrl?: string; thinkingFormat?: ThinkingFormat;
}): unknown[] {
  const go = config.backend === "opencode-go";
  const custom = config.backend === "custom";
  const rows: Record<string, unknown>[] = [{
    id: "tuned-control", name: modulePath("./native-control.js"), config: { maxTurns: config.maxTurns },
  }, {
    id: "tuned-workspace", name: "@deepseek-ai/dsh-mcp-client",
    config: {
      serverName: "tuned_workspace", transport: "stdio", command: config.node,
      args: [modulePath("./native-mcp-wrapper.js"), config.toolConfig],
      cwd: config.workspace, failOnStartupError: true, reconnect: { enabled: false },
      toolCallTimeoutMs: 300_000, startupTimeoutMs: 30_000,
    },
  }, ...config.serverRows];
  if (config.serverRows.length) rows.unshift({ id: "tuned-credentials", name: "@deepseek-ai/dsh-credentials-local" });
  if (go) rows.push({
    id: "tuned-go", name: "@deepseek-ai/dsh-llm-pi-ai",
    config: { providers: { [RUNTIME_PROVIDER]: {
      apiKeyEnv: "OPENCODE_API_KEY", api: "openai-completions", baseURL: GO_URL,
      headers: { "x-opencode-session": config.sessionId, "user-agent": `TunedHarness/${VERSION}` },
      compat: { thinkingFormat: "deepseek" },
      models: [{ id: config.model, contextWindow: config.contextWindow, maxTokens: config.maxOutputTokens,
        reasoningEfforts: { high: "high", max: "max" } }],
    } } },
  });
  if (custom) rows.push({
    id: "tuned-custom", name: "@deepseek-ai/dsh-llm-pi-ai",
    config: { providers: { [CUSTOM_PROVIDER]: {
      apiKeyEnv: CUSTOM_TOKEN_ENV, api: "openai-completions", baseURL: nativeBaseUrl(config.baseUrl!),
      ...(config.thinkingFormat ? { compat: { thinkingFormat: config.thinkingFormat } } : {}),
      models: [{ id: config.model, contextWindow: config.contextWindow, maxTokens: config.maxOutputTokens,
        reasoningEfforts: { high: "high", max: "max" } }],
    } } },
  });
  return [
    ...disabledRows.map(id => ({ id, disabled: true })),
    ...(go || custom ? [{ id: "llm-deepseek", disabled: true }] : []),
    { id: "sandbox-policy", config: { mode: "read-only", workspaceRoot: config.workspace } },
    { insert: rows },
  ];
}

function writePrivate(file: string, value: unknown): void {
  writeFileSync(file, JSON.stringify(value, null, 2) + "\n", { mode: 0o600, flag: "wx" });
}

export function buildNativeLaunch(input: NativeLaunchInput): HelperLaunch {
  const credential = nativeCredentialName(input.profile);
  // A saved key (modelKey) wins over the environment variable, which counts only when the user
  // allows it for this server; the token is sent only to the route variable below, never placed
  // into the environment under the credential's own name.
  const token = input.modelKey ?? envModelKey(input.profile, input.env);
  if (credential && !token) throw modelKeyError(input.profileName, input.profile, input.env);
  const servers = serversForRole(input.helper, input.role);
  for (const [name, server] of Object.entries(servers)) {
    for (const key of server.env ?? []) {
      if (credential !== undefined && key === credential) throw new HarnessError("BAD_CONFIG", `MCP server '${name}' cannot receive the inference credential.`);
      if (isControlledNativeEnvName(key)) {
        throw new HarnessError("BAD_CONFIG", `MCP server '${name}' cannot override controlled native environment variable ${key}.`);
      }
      if (!input.env[key]) throw new HarnessError("MISSING_MCP_ENV", `MCP server '${name}' needs ${key}.`);
    }
    if (!/^[A-Za-z0-9_-]{1,32}$/.test(name) || name === "tuned_workspace" || name === "tuned_web") {
      throw new HarnessError("BAD_CONFIG", `Invalid or reserved native MCP server name: ${name}`);
    }
  }
  if (input.helper.allowedDomains.length || input.helper.allowLocalBinding) {
    throw new HarnessError("UNSUPPORTED_NATIVE_POLICY", "Native shell currently requires network-disabled policy (empty allowedDomains, allowLocalBinding false).");
  }
  if (input.helper.maxBudgetUsd !== undefined) {
    throw new HarnessError("UNSUPPORTED_NATIVE_POLICY", "Native helpers cannot enforce maxBudgetUsd on subscription billing.");
  }
  if (process.platform !== "darwin" && process.platform !== "linux") {
    throw new HarnessError("NATIVE_SANDBOX_UNAVAILABLE", "Native helper sandbox is supported on macOS and Linux.");
  }
  if (process.platform === "darwin" && !existsSync("/usr/bin/sandbox-exec") ||
    process.platform === "linux" && !["/usr/bin/bwrap", "/bin/bwrap"].some(existsSync)) {
    throw new HarnessError("NATIVE_SANDBOX_UNAVAILABLE", "Native helper requires sandbox-exec on macOS or bubblewrap on Linux.");
  }
  const { node, dshBin } = resolveNativeInstallation(input.env);
  if (input.validateOnly) return { bin: process.execPath, args: [], prompt: "", env: {} };
  if (!input.configRoot) throw new HarnessError("CONFIG_FAILED", "Native helpers require a job-owned runtime directory.");
  const root = resolve(input.configRoot);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const configDir = mkdtempSync(join(root, "native-"));
  try {
    const nativeHome = join(dirname(root), "native-home");
    mkdirSync(nativeHome, { recursive: true, mode: 0o700 });
    const tmp = join(configDir, "tmp");
    mkdirSync(tmp, { mode: 0o700 });
    const sessionId = input.resumeSessionId ?? randomUUID();
    const workspaceConfig = join(configDir, "workspace.json");
    writePrivate(workspaceConfig, { worktree: input.worktree, readOnly: input.readOnly === true, tempDir: tmp,
      gitCommonDir: input.gitCommonDir });
    const toolConfig = join(configDir, "workspace-wrapper.json");
    writePrivate(toolConfig, { bin: process.execPath, args: [modulePath("./native-tool-server.js"), workspaceConfig],
      credentialNames: [], cwd: input.worktree, tempDir: tmp });
    const env: Record<string, string> = {};
    for (const key of ["PATH", "LANG", "LC_ALL", "TERM", "TZ", "USER", "LOGNAME", "SHELL"]) {
      if (input.env[key] !== undefined) env[key] = input.env[key]!;
    }
    env.PATH = [dirname(node), env.PATH ?? "/usr/bin:/bin"].join(delimiter);
    env.HOME = nativeHome;
    env.TMPDIR = tmp;
    env.DSH_HOME = nativeHome;
    env.DSH_SYSTEM_PROMPT = input.systemPrompt;
    env.DSH_CONTEXT_WINDOW = String(input.profile.native?.contextWindow ?? 1_000_000);
    env.HARNESS_WORKTREE = input.worktree;
    const route = nativeRoute(input.profile.backend);
    // A custom server without tokenEnv declares no credential; send the fixed placeholder instead.
    env[route.tokenEnv] = token ?? NO_KEY_TOKEN;
    const credentialNames = new Set([...(credential ? [credential] : []), route.tokenEnv, "OPENCODE_API_KEY", "DEEPSEEK_API_KEY"]);
    const serverRows: Record<string, unknown>[] = [];
    for (const [name, server] of Object.entries(servers)) {
      const keys = server.env ?? [];
      for (const key of keys) { env[key] = input.env[key]!; credentialNames.add(key); }
      let bin = server.command;
      let args = server.args ?? [];
      if (server.cache) {
        const proxyConfig = join(configDir, `cache-${name}.json`);
        // Native caches are separated by configured server and its job-owned home
        // to avoid cross-account result sharing through the legacy cache key.
        const cache: McpCacheProxyConfig = { server: name, cacheDir: join(nativeHome, "mcp-cache", name), cache: server.cache };
        writePrivate(proxyConfig, cache);
        args = [modulePath("../mcp-cache.js"), "--config", proxyConfig, "--", bin, ...args];
        bin = process.execPath;
      }
      const wrapper = join(configDir, `mcp-${name}.json`);
      writePrivate(wrapper, { bin, args, credentialNames: keys, cwd: input.worktree, tempDir: tmp });
      // The wrapper receives only explicit credential references. DSH loads
      // this trusted YAML expression rather than persisting key values.
      serverRows.push({ id: `mcp-${name}`, name: "@deepseek-ai/dsh-mcp-client", config: {
        serverName: name, transport: "stdio", command: node, args: [modulePath("./native-mcp-wrapper.js"), wrapper],
        cwd: input.worktree, failOnStartupError: true, reconnect: { enabled: false },
        expandTemplates: keys.length > 0,
        env: Object.fromEntries(keys.map(key => [key, "${credential:" + key + "}"])),
      } });
    }
    if (input.helper.web) {
      const wrapper = join(configDir, "web-wrapper.json");
      writePrivate(wrapper, { bin: process.execPath, args: [modulePath("./native-web-server.js")],
        credentialNames: [], cwd: input.worktree, tempDir: tmp });
      serverRows.push({ id: "tuned-web", name: "@deepseek-ai/dsh-mcp-client", config: {
        serverName: "tuned_web", transport: "stdio", command: node,
        args: [modulePath("./native-mcp-wrapper.js"), wrapper], cwd: input.worktree,
        failOnStartupError: true, reconnect: { enabled: false },
      } });
    }
    const patch = join(configDir, "composition.json");
    const native = input.profile.native;
    const contextWindow = native?.contextWindow ?? 1_000_000;
    const maxOutputTokens = native?.maxOutputTokens ?? 49_152;
    writePrivate(patch, createNativeComposition({ sessionId, model: input.profile.model, contextWindow, maxOutputTokens,
      backend: input.profile.backend, toolConfig, node, serverRows, workspace: input.worktree, maxTurns: input.helper.maxTurns,
      baseUrl: input.profile.baseUrl, thinkingFormat: native?.thinkingFormat }));
    const launch: NativeLaunchConfig = { node, dshBin, cwd: input.worktree, home: nativeHome, patch, sessionId,
      resume: input.resumeSessionId !== undefined, provider: route.provider,
      model: input.profile.model, effort: input.effort, maxOutputTokens, maxTurns: input.helper.maxTurns,
      credentialNames: [...credentialNames], readOnly: input.readOnly === true,
      serverNames: [...Object.keys(servers), ...(input.helper.web ? ["tuned_web"] : [])] };
    const file = join(configDir, "launch.json");
    writePrivate(file, launch);
    return { bin: process.execPath, args: [modulePath("./native-bridge.js"), "--native-launch", file], prompt: input.prompt, env, configDir };
  } catch (e) {
    rmSync(configDir, { recursive: true, force: true });
    throw e;
  }
}
