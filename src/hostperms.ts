import { mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parse, stringify } from "smol-toml";
import { HarnessError } from "./errors.js";
import { assertNoShippedLinks } from "./git.js";
import { ALWAYS_ALLOWED, HARNESS_TOOLS, type Mode } from "./state.js";

const PREFIX = "mcp__harness__";
const CLAUDE_SETTINGS = ".claude/settings.local.json";
const CODEX_CONFIG = ".codex/config.toml";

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

function readText(file: string): string | undefined {
  try {
    return readFileSync(file, "utf8");
  } catch (e: any) {
    if (e?.code === "ENOENT") return undefined;
    throw e;
  }
}

function isTable(v: unknown): v is Record<string, any> {
  return typeof v === "object" && v !== null && !Array.isArray(v) && !(v instanceof Date);
}

/** Throws unless every value found along each dotted path is an object (absent is fine). */
function requireTables(root: unknown, paths: string[], code: string, file: string): void {
  for (const path of ["", ...paths]) {
    let value: any = root;
    for (const key of path ? path.split(".") : []) value = value?.[key];
    if (value !== undefined && !isTable(value)) {
      throw new HarnessError(code, `${file}: ${path || "the top level"} must be an object`);
    }
  }
}

/** Parsed JSON object, or {} when absent. Errors never quote the file, which may hold secrets. */
function readJson(file: string, code: string, tables: string[]): Record<string, any> {
  const text = readText(file);
  if (text === undefined) return {};
  let value: any;
  try {
    value = JSON.parse(text);
  } catch (e) {
    const reason = (e as Error).message.replace(/,\s*(\.\.\.)?".*/s, "");
    throw new HarnessError(code, `${file} is not valid JSON: ${reason}`);
  }
  requireTables(value, tables, code, file);
  return value;
}

export function readMcpJson(root: string): Record<string, any> {
  return readJson(join(root, ".mcp.json"), "BAD_MCP_JSON", ["mcpServers", "mcpServers.harness"]);
}

function readClaudeSettings(root: string): Record<string, any> {
  const file = join(root, ".claude", "settings.local.json");
  const settings = readJson(file, "BAD_CLAUDE_SETTINGS", ["permissions"]);
  const allow = settings.permissions?.allow;
  if (allow !== undefined && !Array.isArray(allow)) {
    throw new HarnessError("BAD_CLAUDE_SETTINGS", `${file}: permissions.allow must be an array`);
  }
  return settings;
}

export function readCodexConfig(root: string): Record<string, any> {
  const file = join(root, ".codex", "config.toml");
  let cfg: Record<string, any>;
  try {
    cfg = parse(readText(file) ?? "");
  } catch (e: any) {
    if (typeof e?.line !== "number") throw e;
    // Only the first line: the rest of a TomlError message quotes the file.
    const reason = String(e.message).split("\n")[0];
    throw new HarnessError("BAD_CODEX_CONFIG", `${file} is not valid TOML: ${reason} (line ${e.line}, column ${e.column})`);
  }
  requireTables(cfg, ["mcp_servers", "mcp_servers.harness"], "BAD_CODEX_CONFIG", file);
  return cfg;
}

/** Fail before writing anything if a host file that would be edited cannot be read. */
export function checkHostConfigs(root: string): void {
  readMcpJson(root);
  readCodexConfig(root);
  readClaudeSettings(root);
}

const TABLE_HEADER = /^\s*\[/;
const HARNESS_HEADER = /^\s*\[\[?\s*(mcp_servers|"mcp_servers"|'mcp_servers')\s*\.\s*(harness|"harness"|'harness')\s*[.\]]/;

/** The text without the harness tables. Comments leading into the next table stay. */
function withoutHarnessTables(text: string): string {
  const kept: string[] = [];
  let skipping = false;
  let trailing: string[] = [];
  for (const line of text.split(/(?<=\n)/)) {
    if (TABLE_HEADER.test(line)) {
      kept.push(...trailing);
      trailing = [];
      skipping = HARNESS_HEADER.test(line);
    }
    if (!skipping) kept.push(line);
    else if (/^\s*(#.*)?$/.test(line.trimEnd())) trailing.push(line);
    else trailing = [];
  }
  return [...kept, ...trailing].join("");
}

/**
 * Save .codex/config.toml, rewriting only the [mcp_servers.harness] tables so the user's comments
 * and formatting survive. Layouts that cannot be edited that way (inline tables, dotted keys,
 * table-like lines in multi-line strings) are detected by re-parsing and rewritten in full.
 */
export function writeCodexConfig(root: string, cfg: Record<string, any>): void {
  assertNoShippedLinks(root, [CODEX_CONFIG]);
  const file = join(root, CODEX_CONFIG);
  const original = readText(file);
  const full = stringify(cfg) + "\n";
  const intended = parse(full);
  const matches = (text: string): boolean => {
    try { return isDeepStrictEqual(parse(text), intended); } catch { return false; }
  };
  if (original !== undefined && matches(original)) return;
  let next = full;
  if (original !== undefined) {
    const rest = withoutHarnessTables(original).trimEnd();
    const tables = stringify({ mcp_servers: { harness: cfg.mcp_servers?.harness ?? {} } }).trimEnd();
    const edited = `${rest ? `${rest}\n\n` : ""}${tables}\n`;
    if (matches(edited)) next = edited;
  }
  mkdirSync(dirname(file), { recursive: true });
  // Follow a symlinked config instead of replacing the link with a regular file.
  writeAtomic(original === undefined ? file : realpathSync(file), next);
}

/** Edits only permissions.allow in <repo>/.claude/settings.local.json. */
export function applyClaudePermissions(repoRoot: string, mode: Mode): void {
  const dir = join(repoRoot, ".claude");
  const file = join(dir, "settings.local.json");
  assertNoShippedLinks(repoRoot, [CLAUDE_SETTINGS]);
  const settings = readClaudeSettings(repoRoot);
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
  const cfg = readCodexConfig(repoRoot);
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
  writeCodexConfig(repoRoot, cfg);
  return { perTool: true };
}
