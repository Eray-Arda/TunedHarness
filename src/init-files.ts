import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig, mcpEnvNames } from "./config.js";
import { HarnessError } from "./errors.js";
import { assertNoShippedLinks, dirtyFiles, gitignoreState, isTracked } from "./git.js";
import {
  applyClaudePermissions, applyCodexPermissions, checkHostConfigs, readCodexConfig, readMcpJson, writeCodexConfig,
} from "./hostperms.js";
import { withLock } from "./lock.js";
import { harnessHome } from "./paths.js";
import { getMode, repoKey, setMode, type Mode } from "./state.js";
import { cleanText, stripAnsi } from "./text.js";

/** What `harness init` writes into a repo, and the mode change; used by the command line and the setup. */

export type Out = (line: string) => void;

const START = "<!-- harness:start -->";
const END = "<!-- harness:end -->";

/** Sanitize untrusted text for one line of terminal output: drop escapes/control/bidi and collapse whitespace. */
export function oneLine(value: unknown): string {
  return cleanText(stripAnsi(String(value ?? "")));
}

/** Mode changes for a repo are serialized so concurrent commands cannot interleave host/state writes. */
function modeLockPath(root: string): string {
  return join(harnessHome(), "locks", `${repoKey(root)}.mode.lock`);
}

function template(): string {
  return readFileSync(fileURLToPath(new URL("../templates/orchestrate.md", import.meta.url)), "utf8");
}

function writeIfChanged(file: string, content: string): void {
  mkdirSync(dirname(file), { recursive: true });
  if (existsSync(file) && readFileSync(file, "utf8") === content) return;
  writeFileSync(file, content);
}

/** Everything init creates, with a file that stands for each entry. */
const SETUP_IGNORES: [entry: string, path: string, probe: string][] = [
  ["/.mcp.json", ".mcp.json", ".mcp.json"],
  ["/AGENTS.md", "AGENTS.md", "AGENTS.md"],
  [".claude/skills/orchestrate/", ".claude/skills/orchestrate", ".claude/skills/orchestrate/SKILL.md"],
  [".claude/settings.local.json", ".claude/settings.local.json", ".claude/settings.local.json"],
  [".codex/config.toml", ".codex/config.toml", ".codex/config.toml"],
];

/**
 * Keep the setup files out of git. A tracked path, or one the user un-ignored with `!`, is left as it
 * is. Returns the entries added.
 */
function ensureGitignore(root: string): string[] {
  const wanted = (path: string, probe: string) => !isTracked(root, path) && gitignoreState(root, probe) === "unlisted";
  const missing: string[] = [];
  const config = ".harness/config.yaml";
  const jobs = ".harness/jobs/probe";
  const worktrees = ".harness/worktrees/probe";
  if (isTracked(root, ".harness") || gitignoreState(root, config) === "shared") {
    // The project shares files under .harness: ignore only what jobs write.
    if (wanted(".harness/jobs", jobs)) missing.push(".harness/jobs/");
    if (wanted(".harness/worktrees", worktrees)) missing.push(".harness/worktrees/");
  } else if ([config, jobs, worktrees].some((probe) => gitignoreState(root, probe) === "unlisted")) {
    missing.push("/.harness/");
  }
  missing.push(...SETUP_IGNORES.filter(([, path, probe]) => wanted(path, probe)).map(([entry]) => entry));
  if (missing.length === 0) return missing;
  const file = join(root, ".gitignore");
  const existing = existsSync(file) ? readFileSync(file, "utf8") : "";
  const eol = existing.includes("\r\n") ? "\r\n" : "\n";
  const sep = existing === "" || existing.endsWith("\n") ? "" : eol;
  appendFileSync(file, sep + missing.join(eol) + eol);
  return missing;
}

/** Adds the harness server, keeping anything the user set on an existing entry. */
function mergeMcpJson(root: string): string {
  const cfg = readMcpJson(root);
  cfg.mcpServers ??= {};
  const server = (cfg.mcpServers.harness ??= {});
  if (server.command === undefined && server.url === undefined) server.command = "harness-mcp";
  writeIfChanged(join(root, ".mcp.json"), JSON.stringify(cfg, null, 2) + "\n");
  return oneLine(server.command ?? server.url);
}

function writeCodexServer(root: string): void {
  const cfg = readCodexConfig(root);
  cfg.mcp_servers ??= {};
  cfg.mcp_servers.harness ??= {};
  const server = cfg.mcp_servers.harness;
  if (server.command === undefined && server.url === undefined) server.command = "harness-mcp";
  // Codex gives MCP servers a restricted env; forward these by NAME (never values).
  let tokenEnvs: string[] = [];
  // The default 60 s tool timeout is shorter than `wait` (default 300 s, max 600 s). A `merge` also runs the
  // verify command on the merged result (up to verify.timeoutMinutes), so leave room for it.
  let timeoutSec = 660;
  try {
    const cfg = loadConfig(root);
    tokenEnvs = [
      ...Object.values(cfg.profiles)
        .map((p) => p.tokenEnv)
        .filter((x): x is string => typeof x === "string"),
      ...mcpEnvNames(cfg.helper),
    ];
    if (cfg.verify) timeoutSec = Math.max(timeoutSec, Math.ceil(cfg.verify.timeoutMinutes * 60) + 120);
  } catch { /* config missing or invalid: forward the defaults only */ }
  const existing: unknown[] = Array.isArray(server.env_vars) ? server.env_vars : [];
  const nameOf = (e: any): string | undefined => (typeof e === "string" ? e : typeof e?.name === "string" ? e.name : undefined);
  const seen = new Set(existing.map(nameOf).filter((n): n is string => !!n));
  const merged = [...existing];
  for (const n of ["OPENCODE_API_KEY", "HARNESS_HOME", "HARNESS_CLAUDE_BIN", "HARNESS_DSH_NODE", "HARNESS_DSH_BIN", "HARNESS_HELPER_ENV", ...tokenEnvs]) {
    if (!seen.has(n)) { seen.add(n); merged.push(n); }
  }
  server.env_vars = merged;
  // A longer timeout set by the user is kept; a shorter one would cut off `wait` or a verified `merge`.
  server.tool_timeout_sec = Math.max(timeoutSec, Number(server.tool_timeout_sec) || 0);
  server.required ??= true;
  server.supports_parallel_tool_calls ??= true;
  writeCodexConfig(root, cfg);
}

function writeAgentsSection(root: string, body: string): void {
  const file = join(root, "AGENTS.md");
  const section = `${START}\n${body.trim()}\n${END}`;
  let text = existsSync(file) ? readFileSync(file, "utf8") : "";
  const s = text.indexOf(START);
  const e = text.indexOf(END);
  if (s !== -1 && e > s) {
    text = text.slice(0, s) + section + text.slice(e + END.length);
  } else {
    text = text === "" ? section + "\n" : text.replace(/\n*$/, "\n\n") + section + "\n";
  }
  writeIfChanged(file, text);
}

/** Problems that must stop init before anything is written. */
export function checkInitFiles(root: string): void {
  assertNoShippedLinks(root, [".gitignore", ".harness/config.yaml", ...SETUP_IGNORES.map(([, , file]) => file)]);
  checkHostConfigs(root);
}

/** Write a config file that must not exist yet. */
export function writeNewConfig(root: string, text: string): void {
  const file = join(root, ".harness", "config.yaml");
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text, { flag: "wx" });
}

/** Everything init writes besides the config: host registration, instructions, .gitignore and permissions. */
export async function writeInitFiles(root: string, out: Out): Promise<void> {
  const tpl = template();
  const body = tpl.replace(/^---\n[\s\S]*?\n---\n/, "").trim();
  checkInitFiles(root);
  const ignored = ensureGitignore(root);
  const claudeCommand = mergeMcpJson(root);
  writeCodexServer(root);
  writeIfChanged(join(root, ".claude", "skills", "orchestrate", "SKILL.md"), tpl);
  writeAgentsSection(root, body);

  const mode = await withLock(modeLockPath(root), () => {
    const current = getMode(root);
    applyClaudePermissions(root, current);
    applyCodexPermissions(root, current);
    return current;
  });

  out(`Initialised TunedHarness in ${root} (mode: ${mode}).`);
  out(`Claude Code: registered in .mcp.json (command '${claudeCommand}'${claudeCommand === "harness-mcp" ? "; if your host cannot find it, run \`npm install -g tuned-harness\`" : ""}).`);
  out("Codex: registered in .codex/config.toml. Codex loads project config only for trusted projects: trust this project when Codex prompts, or add it under [projects.\"<path>\"] trust_level = \"trusted\" in ~/.codex/config.toml. For headless/throwaway use a temp CODEX_HOME rather than `codex --trust`, which writes your global config.");
  if (ignored.length > 0) out(`Added to .gitignore: ${ignored.join(", ")}`);
  out("The setup is local to this checkout: teammates, other clones and other git worktrees run `harness init` themselves. To share a file instead, remove its .gitignore entry and commit it.");
  // Ignored files never show up here, so this lists .gitignore and any tracked or shared file init changed.
  const pending = dirtyFiles(root, {
    untracked: true,
    paths: [".gitignore", ".harness/config.yaml", ...SETUP_IGNORES.map(([, , probe]) => probe)],
  });
  out(pending.length > 0 ? `Next: commit ${pending.join(", ")} before merging helper jobs.` : "Nothing new to commit.");
}

/** Change the mode and the host permissions that go with it, or leave both as they were. */
export async function applyMode(root: string, mode: Mode): Promise<{ perTool: boolean }> {
  const perTool = await withLock(modeLockPath(root), () => {
    const previous = getMode(root);
    let claudeChanged = false;
    let codexChanged = false;
    try {
      applyClaudePermissions(root, mode);
      claudeChanged = true;
      const { perTool: codexPerTool } = applyCodexPermissions(root, mode);
      codexChanged = true;
      // Commit state last: if any host write or the state write fails, roll back every host file
      // already changed so mode state and permissions never disagree.
      setMode(root, mode);
      return codexPerTool;
    } catch (e) {
      const rollbackErrors: string[] = [];
      if (codexChanged) {
        try { applyCodexPermissions(root, previous); } catch (err) {
          rollbackErrors.push(`Codex: ${(err instanceof Error ? err.message : String(err))}`);
        }
      }
      if (claudeChanged) {
        try { applyClaudePermissions(root, previous); } catch (err) {
          rollbackErrors.push(`Claude: ${(err instanceof Error ? err.message : String(err))}`);
        }
      }
      if (rollbackErrors.length > 0) {
        const code = e instanceof HarnessError ? e.code : "MODE_UPDATE_FAILED";
        const detail = e instanceof Error ? e.message : String(e);
        throw new HarnessError(
          code,
          `${detail}; rollback to ${previous} incomplete (${rollbackErrors.join("; ")})`,
        );
      }
      throw e;
    }
  });
  return { perTool };
}
