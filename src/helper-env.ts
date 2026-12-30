import { isReservedMcpEnvName } from "./config.js";

/**
 * The environment of a Claude Code helper is an allowlist. The repo's config chooses the server a helper
 * talks to, and the helper's shell output goes to that server, so an inherited variable is only as private
 * as this list. Anything not named here, by a prefix below, by this role's MCP servers or by the user in
 * HARNESS_HELPER_ENV stays out. Deliberately absent: NODE_OPTIONS and other variables that inject code,
 * *_TOKEN, *_KEY, DATABASE_URL, SSH_AUTH_SOCK, GIT_CONFIG_COUNT/KEY/VALUE and OTEL_* (may carry headers).
 */
export const HELPER_ENV_NAMES: readonly string[] = [
  // Shell and session.
  "PATH", "HOME", "USER", "LOGNAME", "SHELL", "TERM", "TERM_PROGRAM", "COLORTERM", "NO_COLOR", "FORCE_COLOR",
  "LANG", "LANGUAGE", "TZ", "TMPDIR", "TMP", "TEMP", "CI", "NODE_ENV",
  // Proxies (hidden from the shell when they carry user info, see hiddenFromShell) and certificates.
  "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy",
  "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS", "NODE_USE_SYSTEM_CA", "NODE_TLS_REJECT_UNAUTHORIZED",
  "REQUESTS_CA_BUNDLE", "CURL_CA_BUNDLE", "GIT_SSL_CAINFO", "PIP_CERT", "CARGO_HTTP_CAINFO",
  // Git identity and config locations, for the helper's own commits.
  "GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL",
  "GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM", "GIT_CONFIG_NOSYSTEM",
  // Toolchain locations.
  "JAVA_HOME", "JDK_HOME", "MAVEN_HOME", "M2_HOME", "GRADLE_HOME", "GRADLE_USER_HOME", "SDKMAN_DIR",
  "GOPATH", "GOROOT", "GOBIN", "GOCACHE", "GOMODCACHE",
  "CARGO_HOME", "CARGO_TARGET_DIR", "RUSTUP_HOME", "RUSTUP_TOOLCHAIN",
  "ANDROID_HOME", "ANDROID_SDK_ROOT", "ANDROID_NDK_HOME", "FLUTTER_ROOT",
  "NVM_DIR", "NVM_BIN", "FNM_DIR", "FNM_MULTISHELL_PATH", "PNPM_HOME", "VOLTA_HOME", "BUN_INSTALL", "DENO_DIR",
  "DENO_INSTALL", "COREPACK_HOME", "npm_config_cache", "PLAYWRIGHT_BROWSERS_PATH", "ASDF_DIR", "ASDF_DATA_DIR", "MISE_DATA_DIR",
  "PYENV_ROOT", "VIRTUAL_ENV", "CONDA_PREFIX", "CONDA_DEFAULT_ENV", "RBENV_ROOT", "GEM_HOME", "GEM_PATH",
  "DOTNET_ROOT", "HOMEBREW_PREFIX", "HOMEBREW_CELLAR", "HOMEBREW_REPOSITORY", "NIX_PATH", "NIX_PROFILES",
  "DEVELOPER_DIR", "SDKROOT", "MACOSX_DEPLOYMENT_TARGET",
  // Settings of the Claude Code CLI that do not start with CLAUDE_ or DISABLE_.
  "API_TIMEOUT_MS", "API_FORCE_IDLE_TIMEOUT", "BASH_DEFAULT_TIMEOUT_MS", "BASH_MAX_TIMEOUT_MS", "BASH_MAX_OUTPUT_LENGTH",
  "MAX_THINKING_TOKENS", "MAX_MCP_OUTPUT_TOKENS", "MAX_STRUCTURED_OUTPUT_RETRIES", "TASK_MAX_OUTPUT_LENGTH",
  "MCP_TIMEOUT", "MCP_TOOL_TIMEOUT", "MCP_CONNECT_TIMEOUT_MS", "MCP_CONNECTION_NONBLOCKING", "MCP_SERVER_CONNECTION_BATCH_SIZE",
  "ENABLE_TOOL_SEARCH", "ENABLE_PROMPT_CACHING_1H", "FORCE_PROMPT_CACHING_5M", "SLASH_COMMAND_TOOL_CHAR_BUDGET",
  "USE_BUILTIN_RIPGREP", "DO_NOT_TRACK",
  // The login (dropped again for other backends) and the CLI's client certificate; login and passphrase are hidden from the shell.
  "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_CLIENT_KEY", "CLAUDE_CODE_CLIENT_KEY_PASSPHRASE",
];

/** Name prefixes that pass too, unless the name ends like a secret (HARNESS_NATIVE_TOKEN). */
export const HELPER_ENV_PREFIXES: readonly string[] = ["LC_", "XDG_", "HARNESS_", "CLAUDE_", "DISABLE_"];
const SECRET_NAME = /(^|_)(TOKEN|KEY|SECRET|PASSWORD|PASSWD|PASSPHRASE|CREDENTIALS?|AUTH)$/i;

/** Names the user adds, comma-separated. Read from the environment only: a repo's config cannot set it. */
export const HELPER_ENV_EXTRA = "HARNESS_HELPER_ENV";

/** The part of `env` a helper may inherit. `mcpNames` are the variables its role's MCP servers list. */
export function helperEnv(env: NodeJS.ProcessEnv, mcpNames: Iterable<string>): Record<string, string> {
  const extra = (env[HELPER_ENV_EXTRA] ?? "").split(",").map((n) => n.trim()).filter((n) => n && !isReservedMcpEnvName(n));
  const names = new Set([...HELPER_ENV_NAMES, ...mcpNames, ...extra]);
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (names.has(name) || (HELPER_ENV_PREFIXES.some((p) => name.startsWith(p)) && !SECRET_NAME.test(name))) out[name] = value;
  }
  return out;
}

/** Variables the CLI needs but the helper's shell must not see: a proxy address with a user name or password in it. */
export function hiddenFromShell(env: Record<string, string>): string[] {
  return Object.keys(env).filter((n) =>
    n === "CLAUDE_CODE_CLIENT_KEY_PASSPHRASE" || (/^(https?|all)_proxy$/i.test(n) && env[n].includes("@")));
}
