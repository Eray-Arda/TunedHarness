import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse, stringify } from "smol-toml";
import { ALWAYS_ALLOWED, HARNESS_TOOLS, type Mode } from "./state.js";

const PREFIX = "mcp__harness__";

/** Write via a temp file and rename so a crash never leaves a truncated settings file. */
function writeAtomic(file: string, text: string): void {
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, text);
    renameSync(tmp, file);
  } catch (e) {
    try { unlinkSync(tmp); } catch { /* best effort cleanup */ }
    throw e;
  }
}

function readJson(file: string): Record<string, any> {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch (e: any) {
    if (e?.code === "ENOENT") return {};
    throw e;
  }
}

/** Edits only permissions.allow in <repo>/.claude/settings.local.json. */
export function applyClaudePermissions(repoRoot: string, mode: Mode): void {
  const dir = join(repoRoot, ".claude");
  const file = join(dir, "settings.local.json");
  const settings = readJson(file);
  const permissions = (settings.permissions ??= {});
  const kept = ((permissions.allow ?? []) as unknown[]).filter(
    (e) => typeof e !== "string" || (e !== "mcp__harness" && !e.startsWith(PREFIX)),
  );
  const tools = mode === "autonomous" ? HARNESS_TOOLS : ALWAYS_ALLOWED;
  permissions.allow = [...kept, ...tools.map((t) => PREFIX + t)];
  mkdirSync(dir, { recursive: true });
  writeAtomic(file, JSON.stringify(settings, null, 2) + "\n");
}

/**
 * Codex supports per-MCP-tool approval (verified against the current docs):
 * `mcp_servers.<id>.default_tools_approval_mode` and
 * `mcp_servers.<id>.tools.<tool>.approval_mode`, values auto|prompt|writes|approve.
 * https://developers.openai.com/codex/mcp  (-> learn.chatgpt.com/docs/extend/mcp)
 * https://developers.openai.com/codex/config-reference
 * Project-scoped <repo>/.codex/config.toml is read only for trusted projects.
 */
export function applyCodexPermissions(repoRoot: string, mode: Mode): { perTool: boolean } {
  const dir = join(repoRoot, ".codex");
  const file = join(dir, "config.toml");
  let cfg: Record<string, any> = {};
  try {
    cfg = parse(readFileSync(file, "utf8"));
  } catch (e: any) {
    if (e?.code !== "ENOENT") throw e;
  }
  const servers = (cfg.mcp_servers ??= {});
  const server = (servers.harness ??= {});
  server.default_tools_approval_mode = "prompt";
  const approved = new Set<string>(mode === "autonomous" ? HARNESS_TOOLS : ALWAYS_ALLOWED);
  // Rewrite only the managed harness tool entries; keep extra fields on known tools and all
  // unrelated server/config settings. Unknown harness tool entries are dropped (not authorized).
  const existingTools: Record<string, any> =
    server.tools && typeof server.tools === "object" && !Array.isArray(server.tools)
      ? (server.tools as Record<string, any>)
      : {};
  const tools: Record<string, any> = {};
  for (const t of HARNESS_TOOLS) {
    const prev = existingTools[t];
    const entry: Record<string, any> =
      prev && typeof prev === "object" && !Array.isArray(prev) ? (prev as Record<string, any>) : {};
    tools[t] = { ...entry, approval_mode: approved.has(t) ? "approve" : "prompt" };
  }
  server.tools = tools;
  mkdirSync(dir, { recursive: true });
  writeAtomic(file, stringify(cfg) + "\n");
  return { perTool: true };
}
