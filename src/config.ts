import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { z } from "zod";
import { HarnessError } from "./errors.js";

export type Backend = "opencode-go" | "anthropic" | "custom";

export interface Profile {
  backend: Backend;
  model: string;
  baseUrl?: string;
  tokenEnv?: string;
}

export interface HarnessConfig {
  maxParallel: number;
  roles: Record<string, { profile: string }>;
  profiles: Record<string, Profile>;
  worktree: { setup?: string; link: string[] };
}

const profileSchema = z
  .object({
    backend: z.enum(["opencode-go", "anthropic", "custom"]),
    model: z.string().min(1),
    baseUrl: z.string().optional(),
    tokenEnv: z.string().optional(),
  })
  .refine((p) => p.backend !== "custom" || (p.baseUrl && p.tokenEnv), {
    message: "backend 'custom' requires both baseUrl and tokenEnv",
  });

const configSchema = z.object({
  maxParallel: z.number().int().positive().default(3),
  roles: z.record(z.string(), z.object({ profile: z.string() })).default({}),
  profiles: z.record(z.string(), profileSchema).default({}),
  worktree: z
    .object({
      setup: z.string().optional(),
      link: z.array(z.string()).default([]),
    })
    .default({ link: [] }),
});

export function loadConfig(repoRoot: string): HarnessConfig {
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
  const parsed = configSchema.safeParse(raw);
  if (!parsed.success) {
    const detail = parsed.error.issues
      .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
      .join("; ");
    throw new HarnessError("BAD_CONFIG", `${file}: ${detail}`);
  }
  const cfg = parsed.data as HarnessConfig;
  for (const [role, { profile }] of Object.entries(cfg.roles)) {
    if (!cfg.profiles[profile]) {
      throw new HarnessError(
        "BAD_CONFIG",
        `${file}: role '${role}' refers to unknown profile '${profile}' (profiles: ${Object.keys(cfg.profiles).join(", ") || "none"})`,
      );
    }
  }
  return cfg;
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

export const DEFAULT_CONFIG_YAML = `maxParallel: 3
roles:                      # what the orchestrator asks for
  coder:    { profile: go-glm }
  explorer: { profile: go-minimax }
  reviewer: { profile: go-kimi }
profiles:                   # how a helper is run
  go-glm:
    backend: opencode-go    # opencode-go | anthropic | custom
    model: glm-5.3
  go-kimi:
    backend: opencode-go
    model: kimi-k3
  go-minimax:
    backend: opencode-go
    model: minimax-m3
  claude-sonnet:
    backend: anthropic      # uses your normal Claude login/config
    model: sonnet
# worktree:
#   setup: npm ci           # run via sh -c inside each new worktree
#   link: [node_modules]    # paths symlinked from the main tree
`;
