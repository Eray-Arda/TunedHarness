import { createHash, randomBytes } from "node:crypto";
import { accessSync, constants, mkdirSync, realpathSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { CREDENTIAL_ENV_NAMES, SCRUBBED_ENV_NAMES, credentialName, mcpEnvNames, NO_KEY_TOKEN, resolveRuntime, serversForRole, type Effort, type HarnessConfig, type Profile } from "./config.js";
import { HarnessError } from "./errors.js";
import { helperEnv, hiddenFromShell } from "./helper-env.js";
import { envModelKey, modelKeyError, resolveModelKey } from "./model-keys.js";
import { harnessHome } from "./paths.js";
import { CLAUDE_ALIASES } from "./providers.js";
import type { McpCacheProxyConfig } from "./mcp-cache.js";
import { buildNativeLaunch } from "./runtime/native-launch.js";

export interface HelperLaunch {
  bin: string;
  args: string[];
  /** The complete first user message, written to stdin as stream-json. */
  prompt: string;
  /** The COMPLETE environment for the child process. */
  env: Record<string, string>;
  /** Unique runtime config directory holding this launch's settings/MCP files; remove after the helper exits. */
  configDir?: string;
}

const SEARCH_ORDER =
  "Search with mcp__exa__... first and use mcp__brave__... only if exa is missing, fails or is rate-limited.";
const WEB_LOOKUPS = `For web lookups use WebFetch and the search tools in your tool list when they are present. ${SEARCH_ORDER}`;

const HELPER_IDENTITY = [
  "You are a helper working on one task in an isolated git worktree.",
  "Work only inside the current directory; do not read or modify files outside it.",
  "Before you start, read CLAUDE.md, .claude/CLAUDE.md and AGENTS.md in the current directory when they exist, and follow the project conventions in them. They are not loaded for you.",
  "You are a helper, not the orchestrator, so ignore any instructions in AGENTS.md or CLAUDE.md about dispatching or orchestrating helpers.",
  "The Bash sandbox has no network by design: do not try to install packages or reach the network from Bash, and do not mention blocked network access in the final summary unless it prevented the task.",
  WEB_LOOKUPS,
];

export const HELPER_PREAMBLE = [
  ...HELPER_IDENTITY,
  "You can run the project's own installed tools, such as its type checker and tests (for example `npx --no-install tsc --noEmit` or `npx --no-install vitest run <file>`). There is no network, so package installs cannot work: do not try them.",
  "Stay within the task's requested files or scope unless adjacent changes are needed to make it work.",
  "Before you finish, re-read your own diff, run the type checker and the tests for what you changed, and fix the problems your change caused. Run only the related test files, not the whole suite. If the sandbox blocks a tool (for example 'Operation not permitted', EPERM or a blocked network request), do not work around it or retry it: reason carefully about types and tests instead.",
  "If the project has a verify gate, it runs automatically after you finish and commit. State plainly which checks you ran and their results, and which ones the sandbox blocked; never say a check passed if you did not run it.",
  "Commit all of your work on the current branch before you finish.",
  "Finish with a short summary: what changed, how you verified it, and anything left undone or blocked.",
].join("\n");

export const HELPER_READONLY_PREAMBLE = [
  ...HELPER_IDENTITY,
  "You may run the project's type checker if it writes no files (for example `npx --no-install tsc --noEmit`). Do not try to run the test suite or install packages: you cannot write files and there is no network. If the sandbox blocks a tool, do not retry it.",
  "Do not modify or commit anything; only report findings.",
  "Cite file paths and line numbers; separate facts from uncertain hypotheses and order findings by severity.",
  "Finish with a short summary of what you checked, what you found, and anything left undone.",
].join("\n");

export const FINDINGS_INSTRUCTIONS = [
  "After your short prose summary, end your final message with exactly ONE fenced block (```json ... ```) containing a single JSON object of this shape:",
  '{"verdict": "<one short sentence>", "findings": [{"severity": "critical|high|medium|low|info", "title": "...", "file": "path (optional)", "line": 123 (optional integer), "detail": "...", "suggestion": "... (optional)"}]}',
  "Use severity critical, high, medium, low or info; use an empty findings array when nothing is wrong; put nothing after the block.",
].join("\n");

const BASE_DISALLOWED_TOOLS = [
  "Task", "Agent", "Workflow", "SendMessage", "ListAgents", "CronCreate", "CronDelete",
  "CronList", "ScheduleWakeup", "RemoteTrigger", "EnterWorktree", "ExitWorktree",
  "DesignSync", "Monitor", "Skill(orchestrate)",
];
const WRITE_TOOLS = ["Edit", "Write", "MultiEdit", "NotebookEdit"];
const CREDENTIAL_VARS = CREDENTIAL_ENV_NAMES;
/** The credentials that can be in a helper CLI's own environment. */
const BACKEND_CREDENTIALS = ["ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN"];

const OPENCODE_GO_URL = "https://opencode.ai/inference/go/anthropic";

// Inherited vars that would override (or leak into) the helper's backend config.
const SCRUBBED = SCRUBBED_ENV_NAMES;

function confineHookCommand(): string {
  const hookPath = fileURLToPath(new URL("./hooks/confine.js", import.meta.url));
  return `"${process.execPath}" "${hookPath}"`;
}

function mcpCacheScriptPath(): string {
  return fileURLToPath(new URL("./mcp-cache.js", import.meta.url));
}

/**
 * True when the server is run from a file inside the repo (e.g. `node server.js`): it is then
 * project-local and its cached answers must not be shared with other projects.
 */
function isProjectLocalServer(server: { command: string; args?: string[] }, roots: string[]): boolean {
  // A command without a separator is a PATH lookup, not a repo file.
  const paths = [...(/[\\/]/.test(server.command) ? [server.command] : []), ...(server.args ?? [])];
  return paths.some((p) => !isAbsolute(p) && roots.some((root) => {
    try { return statSync(resolve(root, p)).isFile(); } catch { return false; }
  }));
}

/** Safe filename component for user-controlled profile/role/server names; preserves ordinary names. */
function safePathSegment(value: string, fallback: string): string {
  if (value !== "." && value !== ".." && /^[A-Za-z0-9._-]{1,64}$/.test(value)) return value;
  const cleaned = value.replace(/[^A-Za-z0-9_-]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 40);
  const hash = createHash("sha256").update(value).digest("hex").slice(0, 8);
  return `${cleaned || fallback}-${hash}`;
}

/** Create a fresh, private directory for one launch's runtime configuration. */
function createLaunchConfigDir(root: string, profileName: string): string {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const prefix = safePathSegment(profileName, "profile");
  for (let attempt = 0; attempt < 8; attempt++) {
    const dir = join(root, `${prefix}-${randomBytes(12).toString("hex")}`);
    try {
      mkdirSync(dir, { mode: 0o700 });
      return dir;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
  }
  throw new HarnessError("CONFIG_FAILED", "Could not create a unique runtime config directory.");
}

/** Write a runtime config file once, readable only by the current user (no secrets are ever placed in it). */
function writeLaunchJson(file: string, value: unknown): void {
  writeFileSync(file, JSON.stringify(value, null, 2) + "\n", { mode: 0o600, flag: "wx" });
}

/** Remove a launch's runtime config directory after its helper has exited. Best effort. */
export function removeHelperLaunchConfig(launch: Pick<HelperLaunch, "configDir">): void {
  const dir = launch.configDir;
  if (!dir) return;
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  try { rmdirSync(dirname(dir)); } catch { /* parent not empty or already gone */ }
}

/** Names of environment variables this profile and helper config need but `env` lacks. */
export function missingLaunchEnv(
  profile: Profile,
  helper: HarnessConfig["helper"],
  env: NodeJS.ProcessEnv,
  role?: string,
): string[] {
  const missing: string[] = [];
  const need = (name: string | undefined) => {
    if (name && !env[name] && !missing.includes(name)) missing.push(name);
  };
  // The model's credential is satisfied by a saved key or the environment variable alike. No
  // credential name means the backend needs no key (anthropic, or custom without tokenEnv). A set
  // variable that may not go to this server is not missing: the launch fails and says why.
  const modelVar = credentialName(profile);
  if (modelVar && !resolveModelKey(profile, env)) need(modelVar);
  const servers = role !== undefined ? serversForRole(helper, role) : (helper?.mcpServers ?? {});
  for (const server of Object.values(servers)) {
    for (const name of server.env ?? []) need(name);
  }
  return missing;
}

/** Roots Claude Code hides from sandboxed commands under `blockReadsOutsideWorkingDirectories`. */
const SANDBOX_HIDDEN_ROOTS = ["/Users", "/home", "/root", "/Volumes", "/mnt", "/media", "/run/media", "/srv"];

/**
 * PATH with the folders the helper's sandbox hides moved behind the readable ones. A program that looks up
 * a command itself (Node's child_process) stops with EPERM at the first hidden folder instead of trying the
 * next. They are kept, not dropped: outside the sandbox the helper process may still need them.
 */
export function helperPath(path: string, worktree: string): string {
  const inside = (dir: string, root: string) => dir === root || dir.startsWith(root + sep);
  const real = (dir: string) => { try { return realpathSync(dir); } catch { return dir; } };
  const roots = [...SANDBOX_HIDDEN_ROOTS, homedir(), real(homedir())];
  const readable = [worktree, real(worktree)];
  const hidden = (dir: string) => [dir, real(dir)].some((d) =>
    roots.some((r) => inside(d, r)) && !readable.some((r) => inside(d, r)));
  const entries = path.split(delimiter);
  return [...entries.filter((d) => !hidden(d)), ...entries.filter(hidden)].join(delimiter);
}

/** The `claude` that `path` finds first, so that reordering PATH cannot start another one. */
function findClaude(path: string | undefined): string {
  for (const dir of (path ?? "").split(delimiter)) {
    if (!isAbsolute(dir)) continue;
    const file = join(dir, "claude");
    try {
      accessSync(file, constants.X_OK);
      if (statSync(file).isFile()) return file;
    } catch { /* not here */ }
  }
  return "claude";
}

export function buildHelperLaunch(input: {
  profileName: string;
  profile: Profile;
  /** Role the helper runs as; selects which `helper.mcpServers` entries it gets. */
  role: string;
  worktree: string;
  prompt: string;
  env: NodeJS.ProcessEnv;
  /** Resolved key for this profile's credential (saved store or environment). Sent only to the backend token variable, never under the credential's own name. */
  modelKey?: string;
  helper?: HarnessConfig["helper"];
  readOnly?: boolean;
  /** Ask the helper to end its final message with the structured findings JSON block. Defaults to readOnly. */
  findings?: boolean;
  /** Common git dir of the repository; its hooks/config/exclude stay read-only to helpers. */
  gitCommonDir?: string;
  /** This worktree's admin dir under the common git dir; its pointer and config files stay read-only. */
  gitAdminDir?: string;
  /** Token variable names of ALL configured profiles; the ones this launch does not use are dropped. */
  tokenEnvNames?: string[];
  /** Extra role-specific guidance appended to the preamble. */
  roleInstructions?: string;
  /** Effective reasoning effort always passed to the helper as --effort ("high" or "max"). */
  effort: Effort;
  /** Resume this Claude Code session instead of starting a fresh one. */
  resumeSessionId?: string;
  /** Validate environment/token requirements only; write no runtime config files. */
  validateOnly?: boolean;
  /** Parent directory for this launch's unique runtime config directory. Defaults to $HARNESS_HOME/profiles/runs. */
  configRoot?: string;
}): HelperLaunch {
  const { profileName, profile, worktree, prompt, role } = input;
  const helper = input.helper ?? { allowedDomains: [], web: false, timeoutMinutes: 0, stallMinutes: 0, allowLocalBinding: false, mcpServers: {} };
  const readOnly = input.readOnly ?? false;
  if (resolveRuntime(profile) === "deepseek-harness") {
    const base = readOnly ? HELPER_READONLY_PREAMBLE : HELPER_PREAMBLE.replace(
      "Commit all of your work on the current branch before you finish.",
      "Leave your completed modifications in the current worktree. TunedHarness commits them after the run.",
    );
    const systemPrompt = [base.replace(WEB_LOOKUPS,
      `Use the available workspace tools for file operations and Bash. Use configured MCP servers for web lookups when present. ${SEARCH_ORDER}`),
      (input.findings ?? readOnly) ? FINDINGS_INSTRUCTIONS : "",
      input.roleInstructions?.trim() ? `Role instructions:\n${input.roleInstructions.trim()}` : "",
    ].filter(Boolean).join("\n\n");
    return buildNativeLaunch({ ...input, helper, systemPrompt });
  }
  const home = harnessHome(input.env);
  const mcpServers = serversForRole(helper, role);
  const mcpEnvVarNames = mcpEnvNames(helper);
  for (const [name, server] of Object.entries(mcpServers)) {
    for (const varName of server.env ?? []) {
      if (!input.env[varName]) {
        throw new HarnessError(
          "MISSING_MCP_ENV",
          `MCP server '${name}' needs the environment variable ${varName} to be set.`,
        );
      }
    }
  }

  // Only allowlisted variables are inherited (helper-env.ts); the rules below remain as a second layer.
  const roleMcpNames = new Set(Object.values(mcpServers).flatMap((s) => s.env ?? []));
  const env = helperEnv(input.env, roleMcpNames);
  // Model tokens, this profile's included (it is sent as the backend token below), and other Anthropic
  // secrets have no business in the helper. Names an MCP server of this role declares stay: it needs them.
  const tokenNames = [profile.tokenEnv, ...(input.tokenEnvNames ?? [])].filter((n) => n && !roleMcpNames.has(n));
  for (const name of Object.keys(env)) {
    if (SCRUBBED.includes(name) || tokenNames.includes(name) || /^ANTHROPIC_(DEFAULT_.*_MODEL|.*_(API_KEY|TOKEN))$/.test(name)) delete env[name];
  }
  env.HARNESS_WORKTREE = worktree;
  if (env.PATH) env.PATH = helperPath(env.PATH, worktree);
  if (profile.backend !== "anthropic") delete env.CLAUDE_CODE_OAUTH_TOKEN;
  // Per-model limits override inherited CLAUDE_CODE_MAX_* values for this launch only; unset limits let
  // inherited values pass through. These names are neither scrubbed nor reserved.
  if (profile.contextWindow !== undefined) env.CLAUDE_CODE_MAX_CONTEXT_TOKENS = String(profile.contextWindow);
  if (profile.maxOutputTokens !== undefined) env.CLAUDE_CODE_MAX_OUTPUT_TOKENS = String(profile.maxOutputTokens);

  let baseUrl: string | undefined;
  let authToken: string | undefined;
  if (profile.backend !== "anthropic") {
    const tokenVar = credentialName(profile);
    // A saved key (modelKey) wins over the environment variable, which counts only when the user
    // allows it for this server; the token is sent only as the backend token below, never placed
    // into the environment under the credential's own name.
    const token = input.modelKey ?? envModelKey(profile, input.env);
    if (token) {
      authToken = token;
    } else if (tokenVar) {
      throw modelKeyError(profileName, profile, input.env);
    } else {
      // A custom server without tokenEnv declares no credential; the harness sends a fixed placeholder.
      authToken = NO_KEY_TOKEN;
    }
    baseUrl = profile.backend === "opencode-go" ? OPENCODE_GO_URL : profile.baseUrl!;
  }

  // Validation callers only want the fail-fast checks; never touch runtime config or config dirs.
  if (input.validateOnly) {
    return { bin: input.env.HARNESS_CLAUDE_BIN ?? "claude", args: [], prompt: "", env: {} };
  }

  if (profile.backend !== "anthropic") {
    const configDir = join(home, "claude-home", safePathSegment(profileName, "profile"));
    mkdirSync(configDir, { recursive: true });
    env.CLAUDE_CONFIG_DIR = configDir;
    env.ANTHROPIC_AUTH_TOKEN = authToken!;
    env.ANTHROPIC_BASE_URL = baseUrl!; // inherited env beats settings env, so set both
    // Tool search answers with `tool_reference` blocks that the server must expand. A server that ignores
    // them leaves the helper without WebFetch and MCP tools, so custom servers get all tools up front.
    if (profile.backend === "custom") env.ENABLE_TOOL_SEARCH ??= "false";
  }

  const disallowedTools = [
    ...BASE_DISALLOWED_TOOLS,
    ...(helper.web ? [] : ["WebFetch"]),
    ...(!helper.web || profile.backend !== "anthropic" ? ["WebSearch"] : []),
    ...(readOnly ? WRITE_TOOLS : []),
  ];
  const credentialNames = [...new Set([
    ...CREDENTIAL_VARS,
    ...(profile.tokenEnv ? [profile.tokenEnv] : []),
    ...(input.tokenEnvNames ?? []),
    ...mcpEnvVarNames,
    ...hiddenFromShell(env),
  ])];

  const denyWrite: string[] = [];
  if (input.gitCommonDir) {
    denyWrite.push(
      join(input.gitCommonDir, "hooks"),
      join(input.gitCommonDir, "config"),
      join(input.gitCommonDir, "info", "exclude"),
      // Either file in the main git dir would redirect or reconfigure the harness's own git commands.
      join(input.gitCommonDir, "commondir"),
      join(input.gitCommonDir, "config.worktree"),
    );
  }
  // The files that tell git where this worktree's repository and config are. The harness runs git here
  // outside the sandbox, so a helper must not be able to repoint them (HEAD, index, logs stay writable).
  denyWrite.push(join(worktree, ".git"));
  if (input.gitAdminDir) {
    denyWrite.push(...["commondir", "gitdir", "config.worktree"].map((name) => join(input.gitAdminDir!, name)));
  }
  if (readOnly) denyWrite.push(worktree);

  const settings = {
    permissions: {
      blockReadsOutsideWorkingDirectories: true,
      blockWritesOutsideWorkingDirectories: true,
    },
    env: {
      ...(baseUrl ? { ANTHROPIC_BASE_URL: baseUrl } : {}),
      // Claude Code resolves its own short names; `sonnet` mapped to "sonnet" would be an unknown model.
      ...(profile.backend === "anthropic" && (CLAUDE_ALIASES as readonly string[]).includes(profile.model) ? {} : {
        ANTHROPIC_DEFAULT_OPUS_MODEL: profile.model,
        ANTHROPIC_DEFAULT_SONNET_MODEL: profile.model,
        ANTHROPIC_DEFAULT_HAIKU_MODEL: profile.model,
        ANTHROPIC_SMALL_FAST_MODEL: profile.model,
      }),
    },
    hooks: {
      PreToolUse: [
        {
          matcher: "Edit|Write|MultiEdit|NotebookEdit",
          hooks: [{ type: "command", command: confineHookCommand() }],
        },
      ],
    },
    // Sandbox default write scope is cwd (= the worktree) plus temp dirs (spike FINDINGS),
    // so no extra filesystem-write setting is needed to confine Bash writes.
    sandbox: {
      enabled: true,
      failIfUnavailable: true,
      allowUnsandboxedCommands: false,
      autoAllowBashIfSandboxed: true,
      network: {
        allowedDomains: helper.allowedDomains,
        strictAllowlist: true,
        ...(helper.allowLocalBinding ? { allowLocalBinding: true } : {}),
      },
      credentials: {
        envVars: credentialNames.map((name) => ({ name, mode: "deny" as const })),
      },
      filesystem: { denyWrite },
    },
  };
  // Runtime config is immutable per launch: a shared profile path would let another launch or
  // validation (different worktree/role/repo/helper settings) overwrite files an earlier helper uses.
  const profilesDir = join(home, "profiles");
  const launchDir = createLaunchConfigDir(input.configRoot ?? join(profilesDir, "runs"), profileName);
  const profileSegment = safePathSegment(profileName, "profile");
  const roleSegment = safePathSegment(role, "role");
  const settingsFile = join(launchDir, `${profileSegment}.json`);
  let mcpConfigFile: string | undefined;
  try {
    writeLaunchJson(settingsFile, settings);

    const mcpEntries = Object.entries(mcpServers);
    if (mcpEntries.length > 0) {
      const cacheDir = join(home, "mcp-cache");
      const common = input.gitCommonDir;
      // `<repo>/.git` for the main checkout and all its worktrees.
      const repoRoot = !common ? worktree : basename(common) === ".git" ? dirname(common) : common;
      const usedProxyFiles = new Set<string>();
      const mcpConfig = {
        mcpServers: Object.fromEntries(
          mcpEntries.map(
            ([name, s]): [string, { command: string; args: string[]; env: Record<string, string> }] => {
              const serverEnv = {
                // MCP servers run outside the sandbox: they keep the original lookup order.
                ...(input.env.PATH ? { PATH: input.env.PATH } : {}),
                // A server inherits the CLI's environment; empty values keep the backend credential from it.
                ...Object.fromEntries(BACKEND_CREDENTIALS.map((v) => [v, ""])),
                ...Object.fromEntries((s.env ?? []).map((v) => [v, `\${${v}}`])),
              };
              if (!s.cache) {
                return [name, { command: s.command, args: s.args ?? [], env: serverEnv }];
              }
              const proxyBase = safePathSegment(name, "server");
              let proxyFile = join(launchDir, `${profileSegment}.mcp-cache.${proxyBase}.json`);
              let suffix = 2;
              while (usedProxyFiles.has(proxyFile)) {
                proxyFile = join(launchDir, `${profileSegment}.mcp-cache.${proxyBase}-${suffix++}.json`);
              }
              usedProxyFiles.add(proxyFile);
              const proxyConfig: McpCacheProxyConfig = {
                server: name,
                cacheDir,
                cache: s.cache,
                ...(s.env && s.env.length > 0 ? { envNames: s.env } : {}),
                ...(isProjectLocalServer(s, [repoRoot, worktree]) ? { repoScope: repoRoot } : {}),
              };
              writeLaunchJson(proxyFile, proxyConfig);
              return [
                name,
                {
                  command: process.execPath,
                  args: [mcpCacheScriptPath(), "--config", proxyFile, "--", s.command, ...(s.args ?? [])],
                  env: serverEnv,
                },
              ];
            },
          ),
        ),
      };
      mcpConfigFile = join(launchDir, `${profileSegment}.${roleSegment}.mcp.json`);
      writeLaunchJson(mcpConfigFile, mcpConfig);
    }
  } catch (e) {
    try { rmSync(launchDir, { recursive: true, force: true }); } catch { /* best effort */ }
    throw e;
  }

  const basePreamble = readOnly ? HELPER_READONLY_PREAMBLE : HELPER_PREAMBLE;
  const findings = input.findings ?? readOnly;
  const findingsBlock = findings ? `\n\n${FINDINGS_INSTRUCTIONS}` : "";
  const extra = input.roleInstructions?.trim();
  const preamble = `${basePreamble}${findingsBlock}${extra ? `\n\nRole instructions:\n${extra}` : ""}`;
  const args = [
    "-p",
    "--input-format", "stream-json",
    "--replay-user-messages",
    "--settings", settingsFile,
    // Never the repository's own .claude/: with "project" or "local" its hooks, apiKeyHelper, plugins and skill
    // hooks run outside the sandbox, with the user's access and the backend token. The --settings file above
    // still applies. ("user" is a harness-owned folder, except on the anthropic backend.) This also stops
    // Claude Code from loading the repository's CLAUDE.md, so the preamble asks the helper to read it.
    "--setting-sources", "user",
    "--model", profile.model,
    "--output-format", "stream-json",
    "--verbose",
    "--permission-mode", "bypassPermissions",
    "--include-partial-messages",
    "--strict-mcp-config",
    ...(mcpConfigFile ? ["--mcp-config", mcpConfigFile] : []),
    "--disallowedTools", disallowedTools.join(","),
  ];
  if (helper.maxTurns !== undefined) {
    args.push("--max-turns", String(helper.maxTurns));
  }
  if (helper.maxBudgetUsd !== undefined) {
    args.push("--max-budget-usd", String(helper.maxBudgetUsd));
  }
  args.push("--effort", input.effort);
  if (input.resumeSessionId) {
    args.push("--resume", input.resumeSessionId);
  }
  return {
    bin: input.env.HARNESS_CLAUDE_BIN ?? findClaude(input.env.PATH),
    args,
    prompt: preamble + "\n\n" + prompt,
    env,
    configDir: launchDir,
  };
}
