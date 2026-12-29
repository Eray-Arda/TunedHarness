import { existsSync } from "node:fs";
import { isMap } from "yaml";
import { parseConfig, type McpCacheConfig } from "../config.js";
import {
  configFile,
  deepEqual,
  docRaw,
  documentText,
  lockFileFor,
  parseYamlDoc,
  readConfigText,
  sectionHasOwnComment,
  writeAtomic,
  type ParsedDoc,
} from "../config-editor.js";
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

/**
 * The entry the UI loaded, in the shape `applyEdits` takes as `ConfigEdit.expect` (`undefined`
 * value = the entry must be absent). The settings screen passes the raw entry it loaded; the CLI
 * and MCP tool callers pass nothing and keep today's behaviour. Checked inside the lock, with the
 * same deep comparison and the same CHANGED error `applyEdits` throws, so nothing is written and
 * the UI can show the new value.
 */
export interface ServerExpect {
  value: unknown;
}

function assertEntryUnchanged(
  expect: ServerExpect | undefined,
  raw: unknown,
  name: string,
): void {
  if (expect === undefined) return;
  const current = ownServerEntry(rawServers(raw), name);
  if (!deepEqual(current, expect.value)) {
    throw new HarnessError(
      "CHANGED",
      `Value at 'helper.mcpServers.${name}' changed on disk; reload the config and try again.`,
    );
  }
}

/**
 * Pre-check for one settings effect list: every server the list will touch must still hold the
 * entry the UI loaded (`snapshot`). Reads the config file and throws CHANGED naming the first
 * entry that changed on disk, before the list writes anything, so a rename whose old entry
 * changed writes nothing at all — not even the new one. Entries the snapshot does not hold, or
 * that are gone from disk, are left to the in-lock `expect` checks (a removal that already
 * happened still reports NOT_FOUND from the remove itself). The in-lock checks stay authoritative.
 */
export function assertServersUnchanged(
  repoRoot: string,
  snapshot: unknown,
  names: readonly string[],
): void {
  if (names.length === 0) return;
  const { file, text } = readConfigText(repoRoot);
  const doc = parseYamlDoc(text, file);
  const raw = docRaw(doc);
  for (const name of names) {
    const expected = ownServerEntry(rawServers(snapshot), name);
    if (expected === undefined) continue;
    const current = ownServerEntry(rawServers(raw), name);
    if (current === undefined) continue;
    if (!deepEqual(expected, current)) {
      throw new HarnessError(
        "CHANGED",
        `Value at 'helper.mcpServers.${name}' changed on disk; reload the config and try again.`,
      );
    }
  }
}

function lockFile(repoRoot: string): string {
  return lockFileFor(configFile(repoRoot));
}

/** The repo config file, refusing a missing one before any lock or directory is created. */
function requireConfigFile(repoRoot: string): string {
  const file = configFile(repoRoot);
  if (!existsSync(file)) {
    throw new HarnessError("NO_CONFIG", `No config at ${file}. Run \`harness init\` to create one.`);
  }
  return file;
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
      // Empty tool/argument maps are not written; the schema fills its defaults on load.
      if (source.tools !== undefined && Object.keys(source.tools).length > 0) cache.tools = { ...source.tools };
      if (source.ignoreCaseArgs !== undefined && source.ignoreCaseArgs.length > 0) {
        cache.ignoreCaseArgs = [...source.ignoreCaseArgs];
      }
      out.cache = cache;
    }
  }
  return out;
}

/**
 * Delete a section that became empty, unless it holds a comment of its own: a section with the
 * user's comment is kept (as the config editor's pruner keeps it), even when empty.
 */
function pruneEmptyBlockMap(doc: ParsedDoc, path: string[]): void {
  const node = doc.getIn(path, true);
  if (!isMap(node) || node.flow || node.items.length > 0) return;
  if (sectionHasOwnComment(doc, path)) return;
  doc.deleteIn(path);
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
 * `opts.expect` carries the raw entry the UI loaded (undefined value = it must be absent): when
 * it differs from what is on disk, CHANGED is thrown inside the lock and nothing is written.
 */
export function upsertServer(
  repoRoot: string,
  name: string,
  entry: ServerEntry,
  opts: { replace?: boolean; expect?: ServerExpect } = {},
): void {
  requireConfigFile(repoRoot); // a missing config is refused before the lock creates directories
  withLockSync(lockFile(repoRoot), () => {
    const { file, text } = readConfigText(repoRoot);
    const doc = parseYamlDoc(text, file);
    const raw = docRaw(doc);
    // Roles may name shared models, so validate against the merged profile set.
    const shared = readSharedProfiles();
    parseConfig(raw ?? {}, file, shared);
    assertEntryUnchanged(opts.expect, raw, name);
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
    const untouched = doc.toString({ lineWidth: 0 });
    doc.setIn(["helper", "mcpServers", name], doc.createNode(cleanEntry(entry)));
    parseConfig(docRaw(doc) ?? {}, file, shared);
    writeAtomic(file, documentText(file, text, untouched, doc));
  });
}

/** Remove one `helper.mcpServers.<name>` entry, keeping all other keys and comments. */
export function removeServer(repoRoot: string, name: string, expect?: ServerExpect): void {
  requireConfigFile(repoRoot); // a missing config is refused before the lock creates directories
  withLockSync(lockFile(repoRoot), () => {
    const { file, text } = readConfigText(repoRoot);
    const doc = parseYamlDoc(text, file);
    const raw = docRaw(doc);
    // Roles may name shared models, so validate against the merged profile set.
    const shared = readSharedProfiles();
    parseConfig(raw ?? {}, file, shared);
    assertEntryUnchanged(expect, raw, name);
    if (!hasServer(doc, raw, name)) {
      assertServerName(name);
      throw new HarnessError("NOT_FOUND", `MCP server '${name}' not found in ${file}.`);
    }
    const untouched = doc.toString({ lineWidth: 0 });
    doc.deleteIn(["helper", "mcpServers", name]);
    pruneEmptyBlockMap(doc, ["helper", "mcpServers"]);
    pruneEmptyBlockMap(doc, ["helper"]);
    parseConfig(docRaw(doc) ?? {}, file, shared);
    writeAtomic(file, documentText(file, text, untouched, doc));
  });
}

/** Set a server's roles, or remove its `roles` key (every role) when `roles` is undefined. */
export function setServerRoles(
  repoRoot: string,
  name: string,
  roles: string[] | undefined,
  expect?: ServerExpect,
): void {
  requireConfigFile(repoRoot); // a missing config is refused before the lock creates directories
  withLockSync(lockFile(repoRoot), () => {
    const { file, text } = readConfigText(repoRoot);
    const doc = parseYamlDoc(text, file);
    const raw = docRaw(doc);
    // Roles may name shared models, so validate against the merged profile set.
    const shared = readSharedProfiles();
    parseConfig(raw ?? {}, file, shared);
    assertEntryUnchanged(expect, raw, name);
    const servers = rawServers(raw);
    if (!hasServer(doc, raw, name)) {
      assertServerName(name);
      throw new HarnessError("NOT_FOUND", `MCP server '${name}' not found in ${file}.`);
    }
    const untouched = doc.toString({ lineWidth: 0 });
    if (roles === undefined) {
      if (doc.getIn(["helper", "mcpServers", name, "roles"], true) === undefined) return;
      doc.deleteIn(["helper", "mcpServers", name, "roles"]);
    } else {
      const current = ownServerEntry(servers, name)?.roles;
      if (current !== undefined && JSON.stringify(current) === JSON.stringify(roles)) return;
      doc.setIn(["helper", "mcpServers", name, "roles"], doc.createNode([...roles]));
    }
    parseConfig(docRaw(doc) ?? {}, file, shared);
    writeAtomic(file, documentText(file, text, untouched, doc));
  });
}
