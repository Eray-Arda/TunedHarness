import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Profile } from "./config.js";
import { HarnessError } from "./errors.js";
import { harnessHome } from "./paths.js";

export interface HelperLaunch {
  bin: string;
  args: string[];
  /** The COMPLETE environment for the child process. */
  env: Record<string, string>;
}

export const HELPER_PREAMBLE = [
  "You are a helper working on one task in an isolated git worktree.",
  "Work only inside the current directory; do not read or modify files outside it.",
  "Commit all of your work on the current branch before you finish.",
  "Finish with a short summary of what changed and anything left undone.",
].join("\n");

const OPENCODE_GO_URL = "https://opencode.ai/inference/go/anthropic";

// Inherited vars that would override (or leak into) the helper's backend config.
const SCRUBBED = [
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_API_KEY",
  "CLAUDE_CONFIG_DIR",
  "ANTHROPIC_SMALL_FAST_MODEL",
  "ANTHROPIC_CUSTOM_HEADERS",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
];

function confineHookCommand(): string {
  const hookPath = fileURLToPath(new URL("./hooks/confine.js", import.meta.url));
  return `"${process.execPath}" "${hookPath}"`;
}

export function buildHelperLaunch(input: {
  profileName: string;
  profile: Profile;
  worktree: string;
  prompt: string;
  env: NodeJS.ProcessEnv;
}): HelperLaunch {
  const { profileName, profile, worktree, prompt } = input;
  const home = harnessHome(input.env);

  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(input.env)) {
    if (v === undefined) continue;
    if (SCRUBBED.includes(k) || /^ANTHROPIC_DEFAULT_.*_MODEL$/.test(k)) continue;
    env[k] = v;
  }
  env.HARNESS_WORKTREE = worktree;

  let baseUrl: string | undefined;
  if (profile.backend !== "anthropic") {
    const tokenVar = profile.backend === "opencode-go" ? "OPENCODE_API_KEY" : profile.tokenEnv!;
    const token = input.env[tokenVar];
    if (!token) {
      throw new HarnessError(
        "MISSING_TOKEN",
        `Profile '${profileName}' needs the environment variable ${tokenVar} to be set.`,
      );
    }
    baseUrl = profile.backend === "opencode-go" ? OPENCODE_GO_URL : profile.baseUrl!;
    const configDir = join(home, "claude-home", profileName);
    mkdirSync(configDir, { recursive: true });
    env.CLAUDE_CONFIG_DIR = configDir;
    env.ANTHROPIC_AUTH_TOKEN = token;
    env.ANTHROPIC_BASE_URL = baseUrl; // inherited env beats settings env, so set both
  }

  const settings = {
    env: {
      ...(baseUrl ? { ANTHROPIC_BASE_URL: baseUrl } : {}),
      ANTHROPIC_DEFAULT_OPUS_MODEL: profile.model,
      ANTHROPIC_DEFAULT_SONNET_MODEL: profile.model,
      ANTHROPIC_DEFAULT_HAIKU_MODEL: profile.model,
      ANTHROPIC_SMALL_FAST_MODEL: profile.model,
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
    },
  };
  const profilesDir = join(home, "profiles");
  mkdirSync(profilesDir, { recursive: true });
  const settingsFile = join(profilesDir, `${profileName}.json`);
  // Sibling helpers read this file while we rewrite it: write a temp file and rename (atomic).
  const tmpFile = `${settingsFile}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmpFile, JSON.stringify(settings, null, 2) + "\n");
  renameSync(tmpFile, settingsFile);

  return {
    bin: input.env.HARNESS_CLAUDE_BIN ?? "claude",
    args: [
      "-p", HELPER_PREAMBLE + "\n\n" + prompt,
      "--settings", settingsFile,
      "--model", profile.model,
      "--output-format", "stream-json",
      "--verbose",
      "--permission-mode", "bypassPermissions",
    ],
    env,
  };
}
