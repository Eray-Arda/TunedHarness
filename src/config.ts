import { readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { parse } from "yaml";
import { z } from "zod";
import { HarnessError } from "./errors.js";
import { findPreset } from "./helper-mcp/presets.js";
import { readSharedProfiles } from "./shared-models.js";

export const BACKENDS = ["opencode-go", "anthropic", "custom", "deepseek"] as const;
export type Backend = (typeof BACKENDS)[number];
export const RUNTIMES = ["claude-code", "deepseek-harness"] as const;
export type Runtime = (typeof RUNTIMES)[number];
export const DEFAULT_RUNTIME: Runtime = "claude-code";
export const DEFAULT_CONTEXT_WINDOW = 1_000_000;
export const DEFAULT_MAX_OUTPUT_TOKENS = 49_152;
/** Ways the pinned DeepSeek runtime can ask an OpenAI-compatible server to think. */
export const THINKING_FORMATS = [
  "openai", "deepseek", "openrouter", "together", "baseten", "zai", "qwen", "chat-template",
  "qwen-chat-template", "string-thinking", "ant-ling",
] as const;
export type ThinkingFormat = (typeof THINKING_FORMATS)[number];
export type NotifyEvent = "done" | "failed" | "stalled";
export const EFFORT_LEVELS = ["high", "max"] as const;
export type Effort = (typeof EFFORT_LEVELS)[number];
export const DEFAULT_EFFORT: Effort = "high";

export interface NotifyConfig {
  /** Command run via `sh -c` when a job reaches a selected terminal event. */
  command: string;
  /** Events that trigger the command. Defaults to all three. */
  on: NotifyEvent[];
  /** Kill the command's process group after this many seconds. Defaults to 10. */
  timeoutSeconds: number;
}

export interface NativeConfig {
  /** Native deepseek-harness runtime: max context tokens (default 1,000,000). */
  contextWindow: number;
  /** Native deepseek-harness runtime: max output tokens (default 49,152); must not exceed contextWindow. */
  maxOutputTokens: number;
  /** Custom servers only: how to switch thinking on. Unset sends no switch and keeps the server's default. */
  thinkingFormat?: ThinkingFormat;
}

export interface Profile {
  backend: Backend;
  /** Helper launcher runtime; absent means "claude-code". Independent of backend. */
  runtime?: Runtime;
  model: string;
  baseUrl?: string;
  tokenEnv?: string;
  /** Helper reasoning effort (--effort): "high" (default) or "max"; a role's or dispatch's effort overrides this. */
  effort?: Effort;
  /** Native deepseek-harness runtime only; rejected on the claude-code runtime. */
  native?: NativeConfig;
  /** Max context tokens for this model. claude-code: sets CLAUDE_CODE_MAX_CONTEXT_TOKENS; deepseek-harness: folded into native.contextWindow when parsed. */
  contextWindow?: number;
  /** Max output tokens, must not exceed contextWindow. claude-code: sets CLAUDE_CODE_MAX_OUTPUT_TOKENS; deepseek-harness: folded into native.maxOutputTokens when parsed. */
  maxOutputTokens?: number;
}

/** Placeholder token sent to a custom server that declares no credential (no `tokenEnv`). */
export const NO_KEY_TOKEN = "no-key";

/**
 * The environment variable carrying this profile's credential, or undefined when the backend needs no
 * key: `OPENCODE_API_KEY` for opencode-go, undefined for anthropic and for custom without tokenEnv,
 * else the profile's tokenEnv.
 */
export function credentialName(profile: Profile): string | undefined {
  if (profile.backend === "opencode-go") return "OPENCODE_API_KEY";
  if (profile.backend === "anthropic") return undefined;
  return profile.tokenEnv || undefined;
}

export interface McpCacheConfig {
  ttlHours: number;
  tools: Record<string, number>;
  ignoreCaseArgs: string[];
}

export interface HelperMcpServer {
  command: string;
  args?: string[];
  env?: string[];
  /** Roles that get this server; absent means every role. */
  roles?: string[];
  cache?: McpCacheConfig;
}

export const DEFAULT_CACHE_TTL_HOURS = 168;

export function toolTtlHours(cache: McpCacheConfig, tool: string): number {
  return Object.hasOwn(cache.tools, tool) ? cache.tools[tool] : cache.ttlHours;
}

export interface HarnessConfig {
  maxParallel: number;
  roles: Record<string, { profile: string; readOnly?: boolean; findings?: boolean; instructions?: string; effort?: Effort }>;
  profiles: Record<string, Profile>;
  helper: {
    /** A helper still running after this many minutes is killed and marked failed. */
    timeoutMinutes: number;
    /** A helper that writes no stdout/stderr for this many minutes is treated as hung, killed and failed. */
    stallMinutes: number;
    /** Cap on agentic turns per job; no cap when unset. */
    maxTurns?: number;
    /** Pass --max-budget-usd to Claude Code (client-side estimate; may overshoot, pricing may be unknown). */
    maxBudgetUsd?: number;
    /** Domains sandboxed Bash may reach. Empty means no network. */
    allowedDomains: string[];
    /** Give helpers WebFetch; WebSearch is also allowed only on the anthropic backend (always disallowed elsewhere). */
    web: boolean;
    /** Let sandboxed Bash listen on / connect to localhost (needed by dev servers and some tests). */
    allowLocalBinding: boolean;
    /** Extra MCP servers passed to helpers; env lists variable names whose values stay in the server's env. */
    mcpServers: Record<string, HelperMcpServer>;
  };
  /** Optional user command run when a helper job reaches done, failed or stalled. */
  notify?: NotifyConfig;
  worktree: {
    setup?: string;
    /** Optional command run via `sh -c` inside the worktree just before it is removed. */
    teardown?: string;
    /** Paths symlinked from the main tree. A Claude Code helper's sandbox cannot read through the link. */
    link: string[];
    /** Paths copied from the main tree, so a helper can read and write its own copy. */
    copy: string[];
    /** Auto-prune merged/cancelled/failed jobs whose endedAt is older than this many days; unset disables. */
    retainDays?: number;
  };
  /** Find and use the repo's test command when there is no `verify`. */
  detectTests: boolean;
  /** Optional sandboxed command run in the worktree after a helper changes files. */
  verify?: {
    command: string;
    timeoutMinutes: number;
    /** Run it on the predicted merge result before a real merge and refuse (VERIFY_FAILED) if it fails. Default true. */
    preMerge: boolean;
    /** Also run it on the merge commit after each successful merge (skipped when preMerge already verified it). Default true. */
    postMerge: boolean;
    /** Run a failed check once more on the same code, within the same time limit, and accept a pass. Default false. */
    secondRun: boolean;
    /** Cache passing results by command string + git tree sha for clean worktrees. Default true. */
    cache: boolean;
  };
}

/** Backend/harness variables scrubbed from inherited helper env; also reserved against helper.mcpServers[].env. */
export const SCRUBBED_ENV_NAMES = [
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_API_KEY",
  "CLAUDE_CONFIG_DIR",
  "ANTHROPIC_SMALL_FAST_MODEL",
  "ANTHROPIC_CUSTOM_HEADERS",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  // Overrides the --effort flag passed to the helper.
  "CLAUDE_CODE_EFFORT_LEVEL",
  // Silently drops a headless helper out of bypassPermissions; sandbox.credentials hides the keys instead.
  "CLAUDE_CODE_SUBPROCESS_ENV_SCRUB",
  // Native DeepSeek runtime token; inherited values must not leak into helpers or verify/notify.
  "DEEPSEEK_API_KEY",
];

/** Credential variables denied to sandboxed helper Bash; also reserved against helper.mcpServers[].env. */
export const CREDENTIAL_ENV_NAMES = [
  "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY", "OPENCODE_API_KEY", "DEEPSEEK_API_KEY",
  // Kept in the env only for the anthropic backend (profiles.ts); never readable from a shell.
  "CLAUDE_CODE_OAUTH_TOKEN",
];

/** True when an MCP server env name collides with a harness/backend variable and would be scrubbed or overridden. */
export function isReservedMcpEnvName(name: string): boolean {
  return name.startsWith("ANTHROPIC_") || SCRUBBED_ENV_NAMES.includes(name) || CREDENTIAL_ENV_NAMES.includes(name);
}

/** Unique environment variable names listed by all configured helper MCP servers, in first-seen order. */
export function mcpEnvNames(
  helper: { mcpServers?: HarnessConfig["helper"]["mcpServers"] } | undefined,
): string[] {
  const servers = helper?.mcpServers;
  if (!servers) return [];
  return [...new Set(Object.values(servers).flatMap((s) => s.env ?? []))];
}

/** MCP servers a given role gets: unscoped servers plus those whose `roles` list includes it. */
export function serversForRole(
  helper: HarnessConfig["helper"],
  role: string,
): HarnessConfig["helper"]["mcpServers"] {
  const out: HarnessConfig["helper"]["mcpServers"] = {};
  for (const [name, server] of Object.entries(helper?.mcpServers ?? {})) {
    if (!server.roles || server.roles.includes(role)) out[name] = server;
  }
  return out;
}

const mcpEnvNameSchema = z
  .string()
  .regex(/^[A-Za-z_][A-Za-z0-9_]*$/)
  .refine((name) => !isReservedMcpEnvName(name), {
    message: "MCP env name is reserved by the harness and cannot be listed in helper.mcpServers[].env",
  });

const mcpCacheSchema = z
  .union([
    z.boolean(),
    z.object({
      ttlHours: z.number().nonnegative().optional(),
      tools: z.record(z.string(), z.number().nonnegative()).optional(),
      ignoreCaseArgs: z.array(z.string()).optional(),
    }),
  ])
  .optional()
  .transform((v): McpCacheConfig | undefined => {
    if (v === undefined || v === false) return undefined;
    if (v === true) return { ttlHours: DEFAULT_CACHE_TTL_HOURS, tools: {}, ignoreCaseArgs: [] };
    return {
      ttlHours: v.ttlHours ?? DEFAULT_CACHE_TTL_HOURS,
      tools: v.tools ?? {},
      ignoreCaseArgs: v.ignoreCaseArgs ?? [],
    };
  });

const nativeConfigSchema = z
  .object({
    contextWindow: z.number().int().positive().optional(),
    maxOutputTokens: z.number().int().positive().optional(),
    thinkingFormat: z.enum(THINKING_FORMATS).optional(),
  })
  .optional();

const profileSchema = z
  .object({
    backend: z.enum(BACKENDS),
    runtime: z.enum(RUNTIMES).default(DEFAULT_RUNTIME),
    model: z.string().min(1),
    baseUrl: z.string().optional(),
    tokenEnv: z.string().optional(),
    effort: z.enum(EFFORT_LEVELS).optional(),
    contextWindow: z.number().int().positive().optional(),
    maxOutputTokens: z.number().int().positive().optional(),
    native: nativeConfigSchema,
  })
  .superRefine((p, ctx) => {
    if (p.backend === "custom" && !p.baseUrl) {
      ctx.addIssue({
        code: "custom",
        path: ["backend"],
        message: "backend 'custom' requires baseUrl",
      });
    }
    if (p.backend === "deepseek" && !(p.tokenEnv && p.tokenEnv.trim() !== "")) {
      ctx.addIssue({
        code: "custom",
        path: ["tokenEnv"],
        message: "backend 'deepseek' requires tokenEnv",
      });
    }
    if (p.backend === "deepseek" && p.runtime !== "deepseek-harness") {
      ctx.addIssue({
        code: "custom",
        path: ["backend"],
        message: "backend 'deepseek' requires runtime 'deepseek-harness' (the 'claude-code' runtime does not support it)",
      });
    }
    if (p.runtime !== "deepseek-harness") {
      if (p.native !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["native"],
          message: "native config is only supported with runtime 'deepseek-harness' (not 'claude-code')",
        });
      }
      if (p.contextWindow !== undefined && p.maxOutputTokens !== undefined && p.maxOutputTokens > p.contextWindow) {
        ctx.addIssue({
          code: "custom",
          path: ["maxOutputTokens"],
          message: `maxOutputTokens must be <= contextWindow (${p.maxOutputTokens} > ${p.contextWindow})`,
        });
      }
    } else {
      if (p.backend === "anthropic") {
        ctx.addIssue({
          code: "custom",
          path: ["backend"],
          message: `runtime 'deepseek-harness' does not support backend '${p.backend}' yet`,
        });
      }
      if (p.native?.thinkingFormat !== undefined && p.backend !== "custom") {
        ctx.addIssue({
          code: "custom",
          path: ["native", "thinkingFormat"],
          message: `thinkingFormat is only supported with backend 'custom' (not '${p.backend}')`,
        });
      }
      if (p.contextWindow !== undefined && p.native?.contextWindow !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["contextWindow"],
          message: "contextWindow is set at the top level and under native; keep only one",
        });
      }
      if (p.maxOutputTokens !== undefined && p.native?.maxOutputTokens !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["maxOutputTokens"],
          message: "maxOutputTokens is set at the top level and under native; keep only one",
        });
      }
      const contextWindow = p.contextWindow ?? p.native?.contextWindow ?? DEFAULT_CONTEXT_WINDOW;
      const maxOutputTokens = p.maxOutputTokens ?? p.native?.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS;
      if (maxOutputTokens > contextWindow) {
        ctx.addIssue({
          code: "custom",
          path: ["native", "maxOutputTokens"],
          message: `maxOutputTokens must be <= contextWindow (${maxOutputTokens} > ${contextWindow})`,
        });
      }
    }
  })
  .transform((p): Profile => {
    if (p.runtime !== "deepseek-harness") {
      const { native: _native, ...legacy } = p;
      return legacy;
    }
    // Top-level limits mean the same as the native ones on this runtime; fold them in and drop them.
    const { contextWindow: topContextWindow, maxOutputTokens: topMaxOutputTokens, ...rest } = p;
    return {
      ...rest,
      native: {
        contextWindow: topContextWindow ?? p.native?.contextWindow ?? DEFAULT_CONTEXT_WINDOW,
        maxOutputTokens: topMaxOutputTokens ?? p.native?.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS,
        ...(p.native?.thinkingFormat ? { thinkingFormat: p.native.thinkingFormat } : {}),
      },
    };
  });

/** The `profiles:` mapping, shared by repo configs and `$HARNESS_HOME/models.yaml`. */
const profilesRecordSchema = z.record(z.string(), profileSchema);

/**
 * A `worktree.link` entry, normalised to `a/b` form: a trailing slash or leading `./` would keep the
 * exclude pattern from matching the symlink, which then gets committed and replaces the real directory.
 */
const linkPath = z.string().transform((value, ctx) => {
  const path = posix.normalize(value).replace(/\/+$/, "");
  if (value === "" || path === "." || posix.isAbsolute(value) || value.split("/").includes("..")) {
    ctx.addIssue({
      code: "custom",
      message: `'${value}' must be a relative path inside the repository (not empty, absolute or containing '..')`,
    });
    return z.NEVER;
  }
  return path;
});

/** The whole repo config schema. Exported so the Limits tab's coverage test can walk it. */
export const configSchema = z.object({
  maxParallel: z.number().int().positive().default(3),
  roles: z
    .record(z.string(), z.object({
      profile: z.string(),
      readOnly: z.boolean().optional(),
      findings: z.boolean().optional(),
      instructions: z.string().optional(),
      effort: z.enum(EFFORT_LEVELS).optional(),
    }))
    .default({}),
  helper: z
    .object({
      timeoutMinutes: z.number().positive().default(30),
      stallMinutes: z.number().positive().default(15),
      maxTurns: z.number().int().positive().optional(),
      maxBudgetUsd: z.number().positive().optional(),
      allowedDomains: z.array(z.string()).default([]),
      web: z.boolean().default(true),
      allowLocalBinding: z.boolean().default(false),
      mcpServers: z
        .record(
          z.string(),
          z.object({
            command: z.string().trim().min(1),
            args: z.array(z.string()).optional(),
            env: z.array(mcpEnvNameSchema).optional(),
            roles: z.array(z.string().min(1)).min(1).optional(),
            cache: mcpCacheSchema,
          }),
        )
        .default({}),
    })
    .default({
      timeoutMinutes: 30,
      stallMinutes: 15,
      allowedDomains: [],
      web: true,
      allowLocalBinding: false,
      mcpServers: {},
    }),
  profiles: profilesRecordSchema.default({}),
  notify: z
    .object({
      command: z.string().trim().min(1),
      on: z.array(z.enum(["done", "failed", "stalled"])).default(["done", "failed", "stalled"]),
      timeoutSeconds: z.number().positive().default(10),
    })
    .optional(),
  /** Without `verify`: find the repo's test command and use it as the check once it has passed on unchanged code. */
  detectTests: z.boolean().default(true),
  verify: z
    .object({
      command: z.string().trim().min(1),
      timeoutMinutes: z.number().positive().default(10),
      preMerge: z.boolean().default(true),
      postMerge: z.boolean().default(true),
      secondRun: z.boolean().default(false),
      cache: z.boolean().default(true),
    })
    .optional(),
  worktree: z
    .object({
      setup: z.string().optional(),
      teardown: z.string().optional(),
      link: z.array(linkPath).default([]),
      copy: z.array(linkPath).default([]),
      retainDays: z.number().positive().optional(),
    })
    .superRefine((wt, ctx) => {
      const inside = (a: string, b: string) => a === b || a.startsWith(`${b}/`);
      for (const path of wt.copy) {
        if (wt.link.some((l) => inside(path, l) || inside(l, path))) {
          ctx.addIssue({ code: "custom", path: ["copy"], message: `'${path}' overlaps a worktree.link path; a path cannot be in both worktree.link and worktree.copy` });
        }
      }
    })
    .default({ link: [], copy: [] }),
});

/** Paths the harness puts in a worktree from the main tree: never committed or merged, whether linked or copied. */
export function sharedWorktreePaths(worktree: Pick<HarnessConfig["worktree"], "link" | "copy">): string[] {
  return [...worktree.link, ...worktree.copy];
}

/** Where a profile came from when repo and shared `models.yaml` are merged. */
export type ProfileSource = "shared" | "repo" | "repo-override";

/**
 * Validate the `profiles` mapping of a `$HARNESS_HOME/models.yaml` document. The file allows exactly
 * one top-level key, `profiles`; a null document (empty or comment-only) or a null `profiles` value
 * means no shared models. Any other invalidity is BAD_CONFIG naming `file`.
 */
export function parseProfiles(raw: unknown, file: string): Record<string, Profile> {
  if (raw === null || raw === undefined) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new HarnessError("BAD_CONFIG", `${file}: expected a mapping with an optional \`profiles\` key`);
  }
  const extra = Object.keys(raw).filter((key) => key !== "profiles");
  if (extra.length > 0) {
    throw new HarnessError(
      "BAD_CONFIG",
      `${file}: unknown top-level key${extra.length > 1 ? "s" : ""} '${extra.join("', '")}'; models.yaml allows only \`profiles\``,
    );
  }
  const profiles = (raw as { profiles?: unknown }).profiles;
  if (profiles === null || profiles === undefined) return {};
  const parsed = profilesRecordSchema.safeParse(profiles);
  if (!parsed.success) {
    const detail = parsed.error.issues
      .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
      .join("; ");
    throw new HarnessError("BAD_CONFIG", `${file}: ${detail}`);
  }
  return parsed.data;
}

/** Read the repo config and merge `$HARNESS_HOME/models.yaml` into it, reporting each profile's source. */
export function loadConfigWithSources(
  repoRoot: string,
  env: NodeJS.ProcessEnv = process.env,
): { config: HarnessConfig; sources: Record<string, ProfileSource> } {
  const file = join(repoRoot, ".harness", "config.yaml");
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    throw new HarnessError("NO_CONFIG", `No config at ${file}. Run \`harness init\` to create one.`);
  }
  let raw: unknown;
  try {
    raw = parse(text) ?? {};
  } catch (e) {
    throw new HarnessError("BAD_CONFIG", `${file}: invalid YAML: ${(e as Error).message}`);
  }
  const shared = readSharedProfiles(env);
  const cfg = parseConfig(raw, file, shared);
  const sources: Record<string, ProfileSource> = {};
  for (const name of Object.keys(shared)) sources[name] = "shared";
  for (const name of Object.keys(cfg.profiles)) {
    sources[name] = Object.hasOwn(shared, name) ? "repo-override" : "repo";
  }
  return { config: { ...cfg, profiles: { ...shared, ...cfg.profiles } }, sources };
}

export function loadConfig(repoRoot: string, env: NodeJS.ProcessEnv = process.env): HarnessConfig {
  return loadConfigWithSources(repoRoot, env).config;
}

/**
 * Validate an already-parsed config document (schema, role/profile links and MCP server roles).
 * `shared` (profiles from `$HARNESS_HOME/models.yaml`) joins the repo profiles when roles are
 * checked; the returned config keeps only the repo's own profiles.
 */
export function parseConfig(raw: unknown, file: string, shared: Record<string, Profile> = {}): HarnessConfig {
  const parsed = configSchema.safeParse(raw);
  if (!parsed.success) {
    const detail = parsed.error.issues
      .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
      .join("; ");
    throw new HarnessError("BAD_CONFIG", `${file}: ${detail}`);
  }
  const cfg = parsed.data as HarnessConfig;
  const known = { ...shared, ...cfg.profiles };
  for (const [role, { profile }] of Object.entries(cfg.roles)) {
    if (!known[profile]) {
      throw new HarnessError(
        "BAD_CONFIG",
        `${file}: role '${role}' refers to unknown profile '${profile}' (profiles: ${Object.keys(known).join(", ") || "none"}); add it with \`harness settings\``,
      );
    }
  }
  for (const [server, entry] of Object.entries(cfg.helper.mcpServers)) {
    for (const role of entry.roles ?? []) {
      if (!Object.hasOwn(cfg.roles, role)) {
        throw new HarnessError(
          "BAD_CONFIG",
          `${file}: MCP server '${server}' refers to unknown role '${role}' (roles: ${Object.keys(cfg.roles).join(", ") || "none"})`,
        );
      }
    }
  }
  return cfg;
}

/** Effective helper runtime: the profile's runtime, else "claude-code". */
export function resolveRuntime(profile: { runtime?: Runtime } | undefined): Runtime {
  return profile?.runtime ?? DEFAULT_RUNTIME;
}

/** Effective helper effort: the dispatch/requested effort, else the role's, else the profile's, else "high". */
export function resolveEffort(
  role: { effort?: Effort } | undefined,
  profile: { effort?: Effort } | undefined,
  requested?: Effort,
): Effort {
  return requested ?? role?.effort ?? profile?.effort ?? DEFAULT_EFFORT;
}

/** Structured findings are on by default for read-only roles and off for writable ones. */
export function roleFindings(role: { readOnly?: boolean; findings?: boolean }): boolean {
  return role.findings ?? role.readOnly === true;
}

export function resolveRole(
  cfg: HarnessConfig,
  role: string,
): { profileName: string; profile: Profile } {
  const entry = cfg.roles[role];
  if (!entry) {
    throw new HarnessError(
      "UNKNOWN_ROLE",
      `Unknown role '${role}'. Configured roles: ${Object.keys(cfg.roles).join(", ")}`,
    );
  }
  return { profileName: entry.profile, profile: cfg.profiles[entry.profile] };
}

/**
 * Quote a value for YAML when it is not a safe plain scalar: plain scalars start with a letter
 * and contain only letters, digits, '.', '_', '/' and '-'; anything else (a trailing space, ',',
 * ':', '#', hex/octal or decimal numbers, ...) would be misread or trimmed, so it is quoted.
 * Reserved words stay quoted whatever their shape.
 */
function yamlScalar(value: string): string {
  const plain = /^[A-Za-z][A-Za-z0-9._\/-]*$/.test(value)
    && !/^(?:true|false|yes|no|on|off|null|y|n)$/i.test(value);
  return plain ? value : JSON.stringify(value);
}

/** One model as the lines of a `profiles` entry. */
function profileLines(name: string, p: Profile): string {
  const fields: [string, string | number | undefined][] = [
    ["backend", p.backend], ["model", p.model], ["baseUrl", p.baseUrl], ["tokenEnv", p.tokenEnv],
    ["contextWindow", p.contextWindow], ["maxOutputTokens", p.maxOutputTokens],
  ];
  const text = fields.filter(([, v]) => v !== undefined)
    .map(([k, v]) => `    ${k}: ${typeof v === "string" ? yamlScalar(v) : v}\n`).join("");
  return `  ${yamlScalar(name)}:\n${text}`;
}

const HELPER_COMMENTS = `#   timeoutMinutes: 30      # kill a helper that runs longer
#   stallMinutes: 15        # kill a helper that prints nothing for this long (hung process); long silent tool calls count
#   maxTurns: 60            # cap on agentic turns (unset: no cap)
#   maxBudgetUsd: 2         # --max-budget-usd cap (client-side estimate; optional)
#   allowedDomains: []      # hosts sandboxed Bash may reach, e.g. registry.npmjs.org
#   web: true               # WebFetch (and WebSearch on the anthropic backend only); false keeps helpers offline
#   allowLocalBinding: false # true lets sandboxed Bash bind/connect to localhost (dev servers/tests)
`;
const SERVER_COMMENTS = `#     brave:                # tools appear to the helper as mcp__brave__*; optional roles: [explorer, reviewer] limits it (absent = every role)
#       command: npx
#       args: ["-y", "@brave/brave-search-mcp-server@2.2.0", "--transport", "stdio"]
#       env: [BRAVE_API_KEY] # values come from harness settings (Keys tab), harness mcp key set BRAVE_API_KEY ($HARNESS_HOME/secrets.env) or the environment
#       cache:                 # optional; answer repeated searches from a machine-wide cache
#         ttlHours: 168        # default cache lifetime in hours for this server's tools
#         tools:               # optional per-tool overrides (0 = never cache)
#           brave_news_search: 2
#           brave_summarizer: 0
#         ignoreCaseArgs: [query] # arguments compared without letter case
`;
/** Move comment lines of a commented-out section into a real one: `#   x` becomes `  # x`. */
const inside = (comments: string): string => comments.replace(/^#( +)/gm, (_, s: string) => `${s.slice(1)}# `);

/**
 * The config text `harness init` writes. Without `roles` no model is set up yet; without `profiles`
 * the roles name shared models. It never contains a model of its own choosing.
 */
export function defaultConfigYaml(o: {
  roles?: Record<"coder" | "explorer" | "reviewer", string>;
  profiles?: Record<string, Profile>;
  exa: boolean;
}): string {
  const roles = o.roles
    ? `roles:                      # what the orchestrator asks for
  coder:    { profile: ${yamlScalar(o.roles.coder)} }
  explorer: { profile: ${yamlScalar(o.roles.explorer)}, readOnly: true }
  reviewer: { profile: ${yamlScalar(o.roles.reviewer)}, readOnly: true }
`
    : "# No model is set up yet, so there are no roles: run `harness init` in a terminal.\n";
  const profiles = o.profiles
    ? `profiles:                   # how a helper is run; edit with \`harness settings\` (shared models live in $HARNESS_HOME/models.yaml)
${Object.entries(o.profiles).map(([name, p]) => profileLines(name, p)).join("")}`
    : "# Models are shared: they live in $HARNESS_HOME/models.yaml and are managed with `harness settings`.\n";
  const servers = "mcpServers:             # extra MCP servers given to every helper; manage with harness settings or harness mcp / harness mcp add ...; env lists variable NAMES";
  const exa = findPreset("exa")!.entry;
  const helper = o.exa
    ? `helper:
${inside(HELPER_COMMENTS)}  ${servers}
    exa:                    # web search without a key; searches go to exa.ai, whose free limit is not published
      command: ${exa.command}
      args: ${JSON.stringify(exa.args)}
      cache: true           # answer repeated searches from a machine-wide cache
${inside(SERVER_COMMENTS)}`
    : `# helper:
${HELPER_COMMENTS}#   ${servers}
${SERVER_COMMENTS}`;
  return `# Change these settings with \`harness settings\` in a terminal.
maxParallel: 3
${roles}# roles also accept: instructions: "..." (extra helper guidance), findings: true|false
#   (structured JSON findings block; default: true for readOnly roles, false otherwise),
#   and effort: high|max (overrides the profile's effort)
${profiles}${helper}# detectTests: true         # without verify: find this repo's test command, try it once, and use it as the check if it passes (default true)
# verify:                   # optional sandboxed check run after a helper commits changes
#   command: npm test       # failure/timeout fails the job with the output tail
#   timeoutMinutes: 10
#   preMerge: true          # verify the predicted merge result BEFORE merging; a failure refuses the merge (VERIFY_FAILED) and merges nothing (default true; false skips)
#   postMerge: true         # with preMerge: false, run it on the merged result after each merge instead (default true; false skips)
#   secondRun: false        # true: run a failed check once more on the same code, within timeoutMinutes; a pass counts and is marked (default false)
#   cache: true             # cache passing results by command + git tree sha for clean worktrees (default true; false disables)
# notify:                   # optional command run when a job reaches done, failed or stalled (not sandboxed; your user's privileges)
#   command: osascript -e "display notification \\"$HARNESS_EVENT $HARNESS_JOB_ID\\" with title \\"TunedHarness\\""
#   on: [done, failed, stalled] # events that trigger it (default: all three)
#   timeoutSeconds: 10      # kill the command's process group after this long (default 10)
# worktree:
#   setup: npm ci           # run via sh -c inside each new worktree
#   teardown: rm -rf ./dist # optional; runs UNSANDBOXED in a tree the helper edited, before removal (2 min timeout; failures logged to teardown.log, never block removal)
#   copy: [node_modules]    # gitignored paths copied from the main tree, so helpers can run tools from them; verify always gets a fresh copy
#   link: [big-assets]      # paths symlinked from the main tree; Claude Code helpers cannot read them, verify can
#   retainDays: 30          # optional; auto-prune merged/cancelled/failed jobs ended longer ago (unset: nothing is auto-deleted)
`;
}
