import { chmodSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { isMap, parseDocument, type Document } from "yaml";
import { parseConfig, type McpCacheConfig } from "../config.js";
import { HarnessError } from "../errors.js";
import { withLockSync } from "../lock.js";
import { readSharedProfiles } from "../shared-models.js";

export type ServerEntry = {
  command: string;
  args?: string[];
  env?: string[];
  roles?: string[];
  /** `true`/`false` or a full cache config, as accepted in `.harness/config.yaml`. */
  cache?: McpCacheConfig | boolean;
};

type ParsedDoc = Document.Parsed;

const SERVER_NAME = /^[a-z0-9][a-z0-9_-]*$/;
const UNSAFE_SERVER_NAMES = new Set(["__proto__", "prototype", "constructor"]);

/** True when `name` is a usable name for a new server: lowercase, not "harness" or a prototype key. */
export function validServerName(name: string): boolean {
  return SERVER_NAME.test(name) && name !== "harness" && !UNSAFE_SERVER_NAMES.has(name);
}

function invalidServerName(name: string): HarnessError {
  return new HarnessError(
    "BAD_ARGS",
    `Invalid MCP server name '${name}'. Use lowercase letters, digits, '-' and '_' starting with a letter or digit; 'harness' is reserved.`,
  );
}

function assertServerName(name: string): void {
  if (!validServerName(name)) throw invalidServerName(name);
}

/** Own entry lookup that never falls through to Object.prototype properties. */
function ownServerEntry(
  servers: Record<string, ServerEntry>,
  name: string,
): ServerEntry | undefined {
  const desc = Object.getOwnPropertyDescriptor(servers, name);
  if (!desc || !("value" in desc)) return undefined;
  return desc.value as ServerEntry | undefined;
}

/** True when helper.mcpServers has an own entry named `name` (exact YAML mapping key). */
function hasServer(doc: ParsedDoc, raw: unknown, name: string): boolean {
  if (Object.hasOwn(rawServers(raw), name)) return true;
  if (!isMap(doc.contents)) return false;
  return doc.getIn(["helper", "mcpServers", name], true) !== undefined;
}

function configFile(repoRoot: string): string {
  return join(repoRoot, ".harness", "config.yaml");
}

function lockFile(repoRoot: string): string {
  return join(repoRoot, ".harness", "config.yaml.lock");
}

function readConfigText(repoRoot: string): { file: string; text: string } {
  const file = configFile(repoRoot);
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    throw new HarnessError("NO_CONFIG", `No config at ${file}. Run \`harness init\` to create one.`);
  }
  return { file, text };
}

function parseYamlDoc(text: string, file: string): ParsedDoc {
  let doc: ParsedDoc;
  try {
    doc = parseDocument(text);
  } catch (e) {
    throw new HarnessError("BAD_CONFIG", `${file}: invalid YAML: ${(e as Error).message}`);
  }
  if (doc.errors.length > 0) {
    throw new HarnessError("BAD_CONFIG", `${file}: invalid YAML: ${doc.errors[0]!.message}`);
  }
  return doc;
}

function docRaw(doc: ParsedDoc): unknown {
  return doc.contents === null ? null : doc.toJS();
}

function rawServers(raw: unknown): Record<string, ServerEntry> {
  if (raw === null || typeof raw !== "object") return {};
  const helper = (raw as { helper?: unknown }).helper;
  if (helper === null || typeof helper !== "object") return {};
  const servers = (helper as { mcpServers?: unknown }).mcpServers;
  if (servers === null || typeof servers !== "object") return {};
  return servers as Record<string, ServerEntry>;
}

function cleanEntry(entry: ServerEntry): Record<string, unknown> {
  const out: Record<string, unknown> = { command: entry.command };
  if (entry.args !== undefined) out.args = [...entry.args];
  if (entry.env !== undefined) out.env = [...entry.env];
  if (entry.roles !== undefined) out.roles = [...entry.roles];
  if (entry.cache !== undefined) {
    const value: unknown = entry.cache;
    if (typeof value === "boolean" || value === null) {
      out.cache = value;
    } else if (typeof value === "object") {
      const source = value as Partial<McpCacheConfig>;
      const cache: Record<string, unknown> = {};
      if (source.ttlHours !== undefined) cache.ttlHours = source.ttlHours;
      if (source.tools !== undefined) cache.tools = { ...source.tools };
      if (source.ignoreCaseArgs !== undefined) cache.ignoreCaseArgs = [...source.ignoreCaseArgs];
      out.cache = cache;
    }
  }
  return out;
}

function pruneEmptyBlockMap(doc: ParsedDoc, path: string[]): void {
  const node = doc.getIn(path, true);
  if (!isMap(node) || node.flow || node.items.length > 0) return;
  doc.deleteIn(path);
}

function writeAtomic(file: string, text: string): void {
  let mode: number | undefined;
  try {
    mode = statSync(file).mode & 0o777;
  } catch {
    mode = undefined;
  }
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, text, mode === undefined ? undefined : { mode });
    if (mode !== undefined) chmodSync(tmp, mode);
    renameSync(tmp, file);
  } catch (e) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      /* ignore cleanup failure */
    }
    throw e;
  }
}

/** Configured helper MCP servers in file order, read from `.harness/config.yaml`. */
export function listServers(repoRoot: string): { name: string; entry: ServerEntry }[] {
  const { file, text } = readConfigText(repoRoot);
  const doc = parseYamlDoc(text, file);
  const raw = docRaw(doc);
  // Roles may name shared models, so validate against the merged profile set.
  parseConfig(raw ?? {}, file, readSharedProfiles());
  return Object.entries(rawServers(raw)).map(([name, entry]) => ({ name, entry }));
}

/**
 * Add or replace one `helper.mcpServers.<name>` entry. Comments and unrelated keys are kept;
 * the whole result must validate before it is written atomically under the config lock.
 */
export function upsertServer(
  repoRoot: string,
  name: string,
  entry: ServerEntry,
  opts: { replace?: boolean } = {},
): void {
  withLockSync(lockFile(repoRoot), () => {
    const { file, text } = readConfigText(repoRoot);
    const doc = parseYamlDoc(text, file);
    const raw = docRaw(doc);
    // Roles may name shared models, so validate against the merged profile set.
    const shared = readSharedProfiles();
    parseConfig(raw ?? {}, file, shared);
    if (hasServer(doc, raw, name)) {
      // Existing entries are addressed by exact YAML mapping key, so any legacy name may be replaced.
      if (!opts.replace) {
        throw new HarnessError(
          "EXISTS",
          `MCP server '${name}' already exists in ${file}. Use --force/--replace to overwrite it.`,
        );
      }
    } else {
      assertServerName(name);
    }
    if ((raw ?? null) === null && doc.contents !== null && !isMap(doc.contents)) {
      // A YAML null document (~ or null) is an empty config; replace it with a mapping.
      (doc as unknown as { contents: null }).contents = null;
    }
    doc.setIn(["helper", "mcpServers", name], doc.createNode(cleanEntry(entry)));
    parseConfig(docRaw(doc) ?? {}, file, shared);
    writeAtomic(file, doc.toString());
  });
}

/** Remove one `helper.mcpServers.<name>` entry, keeping all other keys and comments. */
export function removeServer(repoRoot: string, name: string): void {
  withLockSync(lockFile(repoRoot), () => {
    const { file, text } = readConfigText(repoRoot);
    const doc = parseYamlDoc(text, file);
    const raw = docRaw(doc);
    // Roles may name shared models, so validate against the merged profile set.
    const shared = readSharedProfiles();
    parseConfig(raw ?? {}, file, shared);
    if (!hasServer(doc, raw, name)) {
      assertServerName(name);
      throw new HarnessError("NOT_FOUND", `MCP server '${name}' not found in ${file}.`);
    }
    doc.deleteIn(["helper", "mcpServers", name]);
    pruneEmptyBlockMap(doc, ["helper", "mcpServers"]);
    pruneEmptyBlockMap(doc, ["helper"]);
    parseConfig(docRaw(doc) ?? {}, file, shared);
    writeAtomic(file, doc.toString());
  });
}

/** Set a server's roles, or remove its `roles` key (every role) when `roles` is undefined. */
export function setServerRoles(repoRoot: string, name: string, roles: string[] | undefined): void {
  withLockSync(lockFile(repoRoot), () => {
    const { file, text } = readConfigText(repoRoot);
    const doc = parseYamlDoc(text, file);
    const raw = docRaw(doc);
    // Roles may name shared models, so validate against the merged profile set.
    const shared = readSharedProfiles();
    parseConfig(raw ?? {}, file, shared);
    const servers = rawServers(raw);
    if (!hasServer(doc, raw, name)) {
      assertServerName(name);
      throw new HarnessError("NOT_FOUND", `MCP server '${name}' not found in ${file}.`);
    }
    if (roles === undefined) {
      if (doc.getIn(["helper", "mcpServers", name, "roles"], true) === undefined) return;
      doc.deleteIn(["helper", "mcpServers", name, "roles"]);
    } else {
      const current = ownServerEntry(servers, name)?.roles;
      if (current !== undefined && JSON.stringify(current) === JSON.stringify(roles)) return;
      doc.setIn(["helper", "mcpServers", name, "roles"], doc.createNode([...roles]));
    }
    parseConfig(docRaw(doc) ?? {}, file, shared);
    writeAtomic(file, doc.toString());
  });
}
