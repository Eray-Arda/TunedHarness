import { chmodSync, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { Alias, isAlias, isMap, isScalar, isSeq, Pair, Scalar, YAMLMap, YAMLSeq } from "yaml";
import { credentialName, parseConfig, parseProfiles, resolveRuntime, type Profile } from "./config.js";
import {
  configFile,
  docRaw,
  documentText,
  lockFileFor,
  parseYamlDoc,
  readConfigText,
  writeAtomic,
  type ParsedDoc,
} from "./config-editor.js";
import { HarnessError } from "./errors.js";
import { withLockSync } from "./lock.js";
import { destinationOf, modelKeySource, saveModelKey } from "./model-keys.js";
import { modelsFile } from "./shared-models.js";

/**
 * Moving a repo's models into the shared model file `$HARNESS_HOME/models.yaml` (Task 13 of
 * docs/superpowers/plans/2026-12-29-harness-settings.md). No user interface: `planMove` describes
 * what a move would do, `applyMove` performs it and returns report lines.
 *
 * Every repo model is classified against the shared models: a name the shared file does not have
 * is "move"d (copied there with its comments and removed from the repo), an identical one — or a
 * claude-code model whose shared copy only adds the inherited limits — is "drop-duplicate"d, and a
 * different one under the same name stays in the repo as an override.
 *
 * `applyMove` takes both files' locks in one fixed order (shared first, then the repo config),
 * re-reads and re-plans under them, refuses when an `expect` plan no longer matches (CHANGED),
 * validates BOTH results in memory — the shared file by itself, the repo config against the new
 * shared models — and only then writes shared first and the repo second. If the repo write fails
 * the models are in both files, which is harmless: the error says so and a second run drops them
 * as duplicates. Comments on and inside a moved model travel with it; every other comment and key
 * in both files stays byte for byte, via the config editor's line-preserving rewrite.
 *
 * A key value is never part of a plan, a report line or an error: `envKeys` carries names and
 * destinations only, and a key is read from the environment and saved through `saveModelKey` after
 * both files are written. A save failure becomes a report line naming the variable, never its value.
 */

/** What a move would do: every repo model's fate, the keys it could import, and inherited limits. */
export interface MovePlan {
  models: { name: string; action: "move" | "drop-duplicate" | "keep-override" }[];
  /**
   * Keys needed by moved models that are only in the environment; names and destinations, never values.
   * Once a model is shared its variable may be sent to that destination, so the screen shows both.
   */
  envKeys: { name: string; destination: string }[];
  /** Inherited CLAUDE_CODE_MAX_* values, offered only for limits a moved claude-code model lacks. */
  limits?: { contextWindow?: number; maxOutputTokens?: number };
}

interface MoveOptions {
  /** Save the environment keys of moved models into the model key store. */
  importKeys: boolean;
  /** Store the inherited limits on moved claude-code models that lack them. */
  storeLimits: boolean;
  /** The plan the user confirmed; when given and different under the locks: CHANGED, nothing written. */
  expect?: MovePlan;
}

/** Deep equality of plain values; object keys holding undefined count as absent. */
function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((v, i) => deepEqual(v, b[i]));
  }
  const ao = a as Record<string, unknown>;
  const bo = b as Record<string, unknown>;
  const ak = Object.keys(ao).filter((k) => ao[k] !== undefined);
  const bk = Object.keys(bo).filter((k) => bo[k] !== undefined);
  if (ak.length !== bk.length) return false;
  return ak.every((k) => Object.hasOwn(bo, k) && deepEqual(ao[k], bo[k]));
}

/** A positive whole number from an environment variable, or undefined for anything else. */
function positiveIntFromEnv(env: NodeJS.ProcessEnv, name: string): number | undefined {
  const raw = env[name];
  if (raw === undefined || !/^[0-9]+$/.test(raw)) return undefined;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 ? n : undefined;
}

/** Limit profile fields and the environment variables a claude-code model inherits them from. */
const INHERITED_LIMITS = [
  ["contextWindow", "CLAUDE_CODE_MAX_CONTEXT_TOKENS"],
  ["maxOutputTokens", "CLAUDE_CODE_MAX_OUTPUT_TOKENS"],
] as const;

/**
 * True when `shared` has the same effect as the repo's claude-code `profile`: it differs only by
 * contextWindow/maxOutputTokens that the repo model lacks and that equal the inherited env values.
 */
function sharedAddsOnlyInheritedLimits(
  profile: Profile,
  shared: Profile,
  env: NodeJS.ProcessEnv,
): boolean {
  if (resolveRuntime(profile) !== "claude-code") return false;
  const repoRest: Record<string, unknown> = { ...profile };
  const sharedRest: Record<string, unknown> = { ...shared };
  for (const [field, envName] of INHERITED_LIMITS) {
    if (profile[field] !== undefined) continue;
    const inherited = positiveIntFromEnv(env, envName);
    if (shared[field] !== undefined && (inherited === undefined || shared[field] !== inherited)) {
      return false;
    }
    // The field is absent on both sides, or the shared value is exactly the inherited one.
    delete repoRest[field];
    delete sharedRest[field];
  }
  return deepEqual(repoRest, sharedRest);
}

function errorText(e: unknown): string {
  if (e instanceof Error && e.message) return e.message;
  return String(e);
}

/** Replace every occurrence of a secret value in a message, so no text can carry it. */
function redact(text: string, value: string | undefined): string {
  if (value === undefined || value === "") return text;
  return text.split(value).join("***");
}

/** The mapping pair for `key` in a YAML mapping node (keys compared as text), or undefined. */
function pairOf(mapNode: unknown, key: string): Pair<unknown, unknown> | undefined {
  if (!isMap(mapNode)) return undefined;
  for (const pair of mapNode.items) {
    if (isScalar(pair.key) && String(pair.key.value) === key) return pair;
  }
  return undefined;
}

/** Raw string metadata on a YAML node or document (comments, spaceBefore is boolean). */
function nodeString(node: unknown, key: string): string | undefined {
  if (typeof node !== "object" || node === null) return undefined;
  const value = (node as unknown as Record<string, unknown>)[key];
  return typeof value === "string" ? value : undefined;
}

function setNodeString(node: unknown, key: string, value: string | undefined): void {
  if (typeof node !== "object" || node === null) return;
  const record = node as unknown as Record<string, unknown>;
  if (value === undefined || value === "") delete record[key];
  else record[key] = value;
}

function setNodeFlag(node: unknown, key: string, value: boolean): void {
  if (typeof node !== "object" || node === null) return;
  (node as unknown as Record<string, unknown>)[key] = value;
}

/** True when a `#` comment follows `profiles:` on the same line of the repo config text. */
function commentFollowsKeyOnSameLine(text: string, keyNode: unknown): boolean {
  if (!isScalar(keyNode) || !keyNode.range) return false;
  const start = keyNode.range[1];
  const lineEnd = text.indexOf("\n", start);
  const rest = text.slice(start, lineEnd === -1 ? text.length : lineEnd);
  return /(^|[ \t:])#/.test(rest);
}

/** Comments of the repo's `profiles:` section, split into the parts that own them. */
interface ProfilesComments {
  /** A comment on the `profiles:` line itself; it describes the section key, never a model. */
  sameLine?: string;
  /** Earlier paragraphs describing the section. */
  section?: string;
  /** The last paragraph: the first model's own comment. */
  firstModel?: string;
}

/**
 * Split the `profiles` map's commentBefore. yaml attaches every leading comment to the map node:
 * the first line may be an inline comment after `profiles:`, and the last paragraph (after the last
 * blank line) belongs to the first model. Blank lines inside earlier paragraphs stay as "\n\n".
 */
function splitProfilesCommentBefore(
  commentBefore: string | undefined,
  sameLine: boolean,
): ProfilesComments {
  if (commentBefore === undefined || commentBefore === "") return {};
  const lines = commentBefore.split("\n");
  let sameLineText: string | undefined;
  if (sameLine && lines.length > 0) sameLineText = lines.shift();
  const paragraphs: string[] = [];
  let paragraph: string[] = [];
  for (const line of lines) {
    if (line === "") {
      if (paragraph.length > 0) {
        paragraphs.push(paragraph.join("\n"));
        paragraph = [];
      }
    } else {
      paragraph.push(line);
    }
  }
  if (paragraph.length > 0) paragraphs.push(paragraph.join("\n"));
  const parts: ProfilesComments = {};
  if (sameLineText !== undefined) parts.sameLine = sameLineText;
  if (paragraphs.length > 0) {
    parts.firstModel = paragraphs[paragraphs.length - 1];
    if (paragraphs.length > 1) parts.section = paragraphs.slice(0, -1).join("\n\n");
  }
  return parts;
}

/** The commentBefore left on the repo's profiles map after its first model leaves. */
function sectionCommentBefore(parts: ProfilesComments): string | undefined {
  const chunks: string[] = [];
  if (parts.sameLine !== undefined) chunks.push(parts.sameLine);
  if (parts.section !== undefined) chunks.push(parts.section);
  if (chunks.length === 0) return undefined;
  // A blank line after the section's paragraphs keeps them apart from the next model's comment.
  return parts.section !== undefined ? `${chunks.join("\n")}\n` : chunks.join("\n");
}

/** The comment going on the first moved model: section paragraphs (if the section goes) then its own. */
function firstMovedComment(
  parts: ProfilesComments,
  sectionRemoved: boolean,
  includeFirstModel: boolean,
): string | undefined {
  const chunks: string[] = [];
  if (sectionRemoved && parts.section !== undefined) chunks.push(parts.section);
  if (includeFirstModel && parts.firstModel !== undefined) chunks.push(parts.firstModel);
  return chunks.length > 0 ? chunks.join("\n\n") : undefined;
}

/** Put `comment` above a model key, ahead of any comment the key already carries. */
function addCommentBefore(node: unknown, comment: string | undefined): void {
  if (comment === undefined || comment === "") return;
  const existing = nodeString(node, "commentBefore");
  const combined = existing !== undefined && existing !== "" ? `${comment}\n\n${existing}` : comment;
  setNodeString(node, "commentBefore", combined);
}

/** Attach a removed section's trailing comment before the next top-level key. */
function attachTrailingToKey(key: unknown, comment: string, hasPrevious: boolean): void {
  let text = comment;
  let leadingBlank = false;
  while (text.startsWith("\n")) {
    text = text.slice(1);
    leadingBlank = true;
  }
  if (leadingBlank && hasPrevious) setNodeFlag(key, "spaceBefore", true);
  if (text === "") return;
  const existing = nodeString(key, "commentBefore");
  const combined = existing !== undefined && existing !== "" ? `${text}\n${existing}` : text;
  setNodeString(key, "commentBefore", combined);
}

/** Attach a removed last section's trailing comment at the end of the repo document. */
function attachTrailingToDocument(doc: ParsedDoc, comment: string): void {
  if (comment === "") return;
  const existing = nodeString(doc, "comment");
  const combined = existing !== undefined && existing !== "" ? `${comment}\n${existing}` : comment;
  setNodeString(doc, "comment", combined);
}

// ---------------------------------------------------------------------------
// Planning
// ---------------------------------------------------------------------------

/**
 * The plan for both files: every repo model classified against the shared models, the environment
 * keys the moved models need, and the inherited limits a moved claude-code model lacks. Pure: it
 * reads nothing, writes nothing, and never carries a key value.
 */
function computePlan(
  repoEntries: readonly [string, Profile][],
  sharedProfiles: Record<string, Profile>,
  env: NodeJS.ProcessEnv,
): MovePlan {
  const models: MovePlan["models"] = [];
  const envKeys: MovePlan["envKeys"] = [];
  const seenKeys = new Set<string>();
  let needsContextWindow = false;
  let needsMaxOutputTokens = false;
  // The key of a model that leaves the repo: only one that lives solely in the environment is
  // offered, also when it may not be used for a repo model's address yet: the user confirms that
  // address here. An already shared model counts too, so a move repeated after a failed repo write
  // offers the key that the first run did not get to save.
  const offerKey = (profile: Profile): void => {
    const credName = credentialName(profile);
    if (credName === undefined) return;
    const source = modelKeySource(profile, env);
    if (source !== "env" && source !== "env-refused") return;
    const destination = destinationOf(profile);
    if (destination === undefined || seenKeys.has(`${credName}\u0000${destination}`)) return;
    seenKeys.add(`${credName}\u0000${destination}`);
    envKeys.push({ name: credName, destination });
  };
  for (const [name, profile] of repoEntries) {
    const shared = Object.hasOwn(sharedProfiles, name) ? sharedProfiles[name] : undefined;
    if (shared === undefined) {
      models.push({ name, action: "move" });
      offerKey(profile);
      if (resolveRuntime(profile) === "claude-code") {
        if (profile.contextWindow === undefined) needsContextWindow = true;
        if (profile.maxOutputTokens === undefined) needsMaxOutputTokens = true;
      }
    } else if (deepEqual(profile, shared) || sharedAddsOnlyInheritedLimits(profile, shared, env)) {
      models.push({ name, action: "drop-duplicate" });
      offerKey(profile);
    } else {
      models.push({ name, action: "keep-override" });
    }
  }
  const contextWindow = needsContextWindow ? positiveIntFromEnv(env, "CLAUDE_CODE_MAX_CONTEXT_TOKENS") : undefined;
  const maxOutputTokens = needsMaxOutputTokens
    ? positiveIntFromEnv(env, "CLAUDE_CODE_MAX_OUTPUT_TOKENS")
    : undefined;
  const plan: MovePlan = { models, envKeys };
  if (contextWindow !== undefined || maxOutputTokens !== undefined) {
    const limits: { contextWindow?: number; maxOutputTokens?: number } = {};
    if (contextWindow !== undefined) limits.contextWindow = contextWindow;
    if (maxOutputTokens !== undefined) limits.maxOutputTokens = maxOutputTokens;
    plan.limits = limits;
  }
  return plan;
}

/**
 * The repo profiles in the order their keys appear in the YAML map. Object.entries would put
 * numeric-looking names such as "10" before "20"; the first model's comment and moved order follow
 * the file.
 */
function orderedRepoEntries(doc: ParsedDoc, profiles: Record<string, Profile>): [string, Profile][] {
  const entries: [string, Profile][] = [];
  const seen = new Set<string>();
  const mapNode = pairOf(doc.contents, "profiles")?.value;
  if (isMap(mapNode)) {
    for (const pair of mapNode.items) {
      if (!isScalar(pair.key)) continue;
      const name = String(pair.key.value);
      if (seen.has(name) || !Object.hasOwn(profiles, name)) continue;
      seen.add(name);
      entries.push([name, profiles[name]!]);
    }
  }
  for (const [name, profile] of Object.entries(profiles)) {
    if (!seen.has(name)) entries.push([name, profile]);
  }
  return entries;
}

/** Both files read, parsed and validated as they are, with their profiles parsed like a load does. */
function readBoth(
  repoRoot: string,
  env: NodeJS.ProcessEnv,
): {
  repoFile: string;
  repoText: string;
  repoDoc: ParsedDoc;
  repoProfiles: Record<string, Profile>;
  repoEntries: [string, Profile][];
  sharedFile: string;
  sharedText: string;
  sharedDoc: ParsedDoc;
  sharedProfiles: Record<string, Profile>;
} {
  const { file: repoFile, text: repoText } = readConfigText(repoRoot);
  const repoDoc = parseYamlDoc(repoText, repoFile);
  const sharedFile = modelsFile(env);
  let sharedText: string;
  try {
    sharedText = readFileSync(sharedFile, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new HarnessError("BAD_CONFIG", `${sharedFile}: ${errorText(e)}`);
    }
    sharedText = "";
  }
  const sharedDoc = parseYamlDoc(sharedText, sharedFile);
  const sharedProfiles = parseProfiles(docRaw(sharedDoc), sharedFile);
  // Roles may name shared models, so the repo config validates against the merged profile set.
  const repoProfiles = parseConfig(docRaw(repoDoc) ?? {}, repoFile, sharedProfiles).profiles;
  const repoEntries = orderedRepoEntries(repoDoc, repoProfiles);
  return {
    repoFile, repoText, repoDoc, repoProfiles, repoEntries, sharedFile, sharedText, sharedDoc, sharedProfiles,
  };
}

/**
 * What a move of this repo's models would do: nothing is written and no lock is taken. A missing
 * repo config is NO_CONFIG; an invalid config or shared file is BAD_CONFIG; a broken key store is
 * BAD_KEYS (the plan asks where each moved model's key lives).
 */
export function planMove(repoRoot: string, env: NodeJS.ProcessEnv = process.env): MovePlan {
  const { repoEntries, sharedProfiles } = readBoth(repoRoot, env);
  return computePlan(repoEntries, sharedProfiles, env);
}

// ---------------------------------------------------------------------------
// Anchors and aliases
// ---------------------------------------------------------------------------

function collectAliases(node: unknown, out: Set<string>): void {
  if (isAlias(node)) {
    out.add(node.source);
    return;
  }
  if (isScalar(node)) return;
  if (isMap(node)) {
    for (const pair of node.items) {
      collectAliases(pair.key, out);
      collectAliases(pair.value, out);
    }
    return;
  }
  if (isSeq(node)) {
    for (const item of node.items) collectAliases(item, out);
  }
}

function anchorOf(node: unknown): string | undefined {
  if (typeof node !== "object" || node === null) return undefined;
  const anchor = (node as { anchor?: unknown }).anchor;
  return typeof anchor === "string" ? anchor : undefined;
}

function collectAnchorsAndAliases(node: unknown, anchors: Set<string>, aliases: Set<string>): void {
  if (isAlias(node)) {
    aliases.add(node.source);
    return;
  }
  const anchor = anchorOf(node);
  if (anchor !== undefined) anchors.add(anchor);
  if (isScalar(node)) return;
  if (isMap(node)) {
    for (const pair of node.items) {
      collectAnchorsAndAliases(pair.key, anchors, aliases);
      collectAnchorsAndAliases(pair.value, anchors, aliases);
    }
    return;
  }
  if (isSeq(node)) {
    for (const item of node.items) collectAnchorsAndAliases(item, anchors, aliases);
  }
}

/**
 * Refuse a move when a YAML anchor or alias points into or out of a model that would leave the repo
 * config: an alias inside a moved model would dangle in the shared file, and an anchor defined in a
 * moved model would dangle here once the model goes. Nothing is written when this throws.
 */
function refuseAnchorsOrAliases(
  repoDoc: ParsedDoc,
  removedNames: Set<string>,
  repoFile: string,
): void {
  if (removedNames.size === 0) return;
  const aliasesAnywhere = new Set<string>();
  collectAliases(repoDoc.contents, aliasesAnywhere);
  const profiles = pairOf(repoDoc.contents, "profiles")?.value;
  if (!isMap(profiles)) return;
  for (const pair of profiles.items) {
    if (!isScalar(pair.key)) continue;
    const name = String(pair.key.value);
    if (!removedNames.has(name)) continue;
    const anchors = new Set<string>();
    const aliases = new Set<string>();
    collectAnchorsAndAliases(pair.key, anchors, aliases);
    collectAnchorsAndAliases(pair.value, anchors, aliases);
    if (aliases.size > 0) {
      throw new HarnessError(
        "BAD_CONFIG",
        `${repoFile}: model '${name}' uses a YAML alias or merge key, so it cannot be moved to the shared ` +
          `models file. Write its value out in full and try again.`,
      );
    }
    for (const anchor of anchors) {
      if (aliasesAnywhere.has(anchor)) {
        throw new HarnessError(
          "BAD_CONFIG",
          `${repoFile}: model '${name}' defines the YAML anchor '${anchor}', which another part of the repo ` +
            `config uses, so it cannot be moved to the shared models file. Remove the anchor and try again.`,
        );
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Node copying
// ---------------------------------------------------------------------------

/** Node properties worth carrying with a moved model (anchors and source ranges deliberately not). */
const NODE_META_KEYS = ["comment", "commentBefore", "spaceBefore", "type", "format", "flow"] as const;
const COMMENT_META_KEYS = ["comment", "commentBefore", "spaceBefore"] as const;

/**
 * Copy comment and style properties from one YAML AST node (or pair) to another. Done by property
 * name so it works whether a comment is attached to a scalar, a collection or a pair.
 */
function copyNodeMeta(
  from: unknown,
  to: unknown,
  keys: readonly string[] = NODE_META_KEYS,
): void {
  if (typeof from !== "object" || from === null || typeof to !== "object" || to === null) return;
  const src = from as unknown as Record<string, unknown>;
  const dst = to as unknown as Record<string, unknown>;
  for (const key of keys) {
    const value = src[key];
    if (value !== undefined) dst[key] = value;
  }
}

/**
 * A deep copy of a YAML node carrying its comments (before and inline), quoting style and flow
 * style, so a moved model prints in the shared file as commented in the repo. Anchors are not
 * copied: a move only happens when no anchor or alias points into or out of the model.
 */
function cloneNode(node: unknown): unknown {
  if (isScalar(node)) {
    const copy = new Scalar(node.value);
    copyNodeMeta(node, copy);
    return copy;
  }
  if (isMap(node)) {
    const copy = new YAMLMap();
    copyNodeMeta(node, copy);
    for (const pair of node.items) copy.items.push(clonePair(pair));
    return copy;
  }
  if (isSeq(node)) {
    const copy = new YAMLSeq();
    copyNodeMeta(node, copy);
    for (const item of node.items) copy.items.push(cloneNode(item));
    return copy;
  }
  if (isAlias(node)) {
    // Unreachable for a move (aliases are refused); kept so a copy never crashes on one.
    const copy = new Alias(node.source);
    copyNodeMeta(node, copy);
    return copy;
  }
  throw new HarnessError("BAD_CONFIG", "Unexpected YAML node inside a model; the move was refused.");
}

function clonePair(pair: Pair<unknown, unknown>): Pair<unknown, unknown> {
  const copy = new Pair<unknown, unknown>(cloneNode(pair.key), cloneNode(pair.value));
  copyNodeMeta(pair, copy);
  return copy;
}

// ---------------------------------------------------------------------------
// Limits
// ---------------------------------------------------------------------------

/**
 * Which inherited limits a moved claude-code model should take, and why it takes none. A model that
 * already has a limit keeps it; the result is invalid when the output limit would exceed the
 * context limit, whether the context comes from the model or from the environment.
 */
function limitsForModel(
  profile: Profile,
  limits: { contextWindow?: number; maxOutputTokens?: number } | undefined,
): { add: { contextWindow?: number; maxOutputTokens?: number }; skip?: string } {
  if (limits === undefined || resolveRuntime(profile) !== "claude-code") return { add: {} };
  const addContext = limits.contextWindow !== undefined && profile.contextWindow === undefined;
  const addOutput = limits.maxOutputTokens !== undefined && profile.maxOutputTokens === undefined;
  if (!addContext && !addOutput) return { add: {} };
  const context = profile.contextWindow ?? limits.contextWindow;
  const output = profile.maxOutputTokens ?? limits.maxOutputTokens;
  if (output !== undefined && context !== undefined && output > context) {
    return { add: {}, skip: `maxOutputTokens ${output} would exceed contextWindow ${context}` };
  }
  const add: { contextWindow?: number; maxOutputTokens?: number } = {};
  if (addContext) add.contextWindow = limits.contextWindow;
  if (addOutput) add.maxOutputTokens = limits.maxOutputTokens;
  return { add };
}

/** Add the missing limit keys to a moved model's copied mapping node. */
function addLimitPairs(
  valueNode: unknown,
  add: { contextWindow?: number; maxOutputTokens?: number },
): void {
  if (!isMap(valueNode)) {
    throw new HarnessError("BAD_CONFIG", "A moved model is not a mapping; its limits could not be stored.");
  }
  if (add.contextWindow !== undefined) {
    valueNode.items.push(new Pair<unknown, unknown>(new Scalar("contextWindow"), new Scalar(add.contextWindow)));
  }
  if (add.maxOutputTokens !== undefined) {
    valueNode.items.push(
      new Pair<unknown, unknown>(new Scalar("maxOutputTokens"), new Scalar(add.maxOutputTokens)),
    );
  }
}

// ---------------------------------------------------------------------------
// Applying
// ---------------------------------------------------------------------------

/** Create $HARNESS_HOME privately (0700) when missing, before its lock file lands there. */
function ensurePrivateDir(dir: string): void {
  if (existsSync(dir)) return;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
}

/** models.yaml is private: create with 0600, keep an existing file at most 0600. */
function writeSharedFile(file: string, text: string): void {
  let mode = 0o600;
  try {
    mode = statSync(file).mode & 0o777 & 0o600;
  } catch {
    mode = 0o600;
  }
  writeAtomic(file, text, mode);
}

/**
 * Move this repo's models into `$HARNESS_HOME/models.yaml` and return one report line per fact:
 * which models were moved, dropped as identical duplicates or kept as overrides, which keys were
 * saved, which limits were stored, and finally what the user may now remove by hand — by variable
 * name only, and only for keys really saved and for each limit that was really stored and that
 * every claude-code model left in the repo config or shared file (kept overrides included) has. A
 * key value appears in no line, error or written file but the key store.
 *
 * Under both locks the plan is recomputed; a given `expect` that no longer matches throws CHANGED
 * and writes nothing. The shared file is written first and the repo config second: a failed repo
 * write leaves the models in both files, which is harmless — the error says so, and a second run
 * drops them as duplicates.
 */
export function applyMove(
  repoRoot: string,
  o: MoveOptions,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const repoFile = configFile(repoRoot);
  if (!existsSync(repoFile)) {
    throw new HarnessError("NO_CONFIG", `No config at ${repoFile}. Run \`harness init\` to create one.`);
  }
  const sharedFile = modelsFile(env);
  ensurePrivateDir(dirname(sharedFile));
  // One fixed lock order: shared first, then the repo config. The config editor takes one lock per
  // call and never holds two, so this order cannot deadlock with it; two moves take it the same way.
  return withLockSync(lockFileFor(sharedFile), () =>
    withLockSync(lockFileFor(repoFile), () => applyMoveLocked(repoRoot, o, env)));
}

function applyMoveLocked(repoRoot: string, o: MoveOptions, env: NodeJS.ProcessEnv): string[] {
  // Re-read and validate both files under the locks, then plan again.
  const {
    repoFile, repoText, repoDoc, repoProfiles, repoEntries, sharedFile, sharedText, sharedDoc, sharedProfiles,
  } = readBoth(repoRoot, env);
  const plan = computePlan(repoEntries, sharedProfiles, env);
  if (o.expect !== undefined && !deepEqual(plan, o.expect)) {
    throw new HarnessError(
      "CHANGED",
      "The models or the shared models file changed since the move was planned; nothing was written. " +
        "Reload and try again.",
    );
  }

  const moved = plan.models.filter((m) => m.action === "move");
  const removed = new Set(plan.models.filter((m) => m.action !== "keep-override").map((m) => m.name));
  refuseAnchorsOrAliases(repoDoc, removed, repoFile);

  // The repo profiles section's comments belong either to the section, to its first model, or
  // (a trailing map comment) to the lines after it. Decide their owners before anything moves.
  const profilesPair = pairOf(repoDoc.contents, "profiles");
  const repoProfilesMap = profilesPair?.value;
  let firstModelName: string | undefined;
  let firstModelLeaves = false;
  let sectionRemoved = false;
  let profilesComments: ProfilesComments = {};
  if (isMap(repoProfilesMap)) {
    const firstPair = repoProfilesMap.items[0];
    const firstKey = firstPair?.key;
    if (isScalar(firstKey)) firstModelName = String(firstKey.value);
    firstModelLeaves = firstModelName !== undefined && removed.has(firstModelName);
    if (removed.size > 0) {
      sectionRemoved = !repoProfilesMap.items.some((pair) => {
        const name = isScalar(pair.key) ? String(pair.key.value) : undefined;
        return name === undefined || !removed.has(name);
      });
      if (profilesPair !== undefined) {
        const sameLine = commentFollowsKeyOnSameLine(repoText, profilesPair.key);
        profilesComments = splitProfilesCommentBefore(
          nodeString(repoProfilesMap, "commentBefore"),
          sameLine,
        );
      }
    }
  }

  const limitLines: string[] = [];
  const storedLimitVars = new Set<"contextWindow" | "maxOutputTokens">();

  // The shared file: every moved model is copied in with its comments; stored limits join it here.
  let sharedNewText: string | undefined;
  let newSharedProfiles = sharedProfiles;
  if (moved.length > 0) {
    const untouchedShared = sharedDoc.toString({ lineWidth: 0 });
    let profilesMap: unknown = pairOf(sharedDoc.contents, "profiles")?.value;
    if (!isMap(profilesMap)) {
      // A missing or value-less `profiles:` starts a block mapping; any other shared file is invalid.
      const previous: unknown = profilesMap;
      sharedDoc.setIn(["profiles"], sharedDoc.createNode({}));
      profilesMap = pairOf(sharedDoc.contents, "profiles")?.value;
      if (isMap(profilesMap) && previous !== undefined && previous !== null) {
        copyNodeMeta(previous, profilesMap, COMMENT_META_KEYS);
      }
    }
    if (!isMap(profilesMap)) {
      throw new HarnessError(
        "BAD_CONFIG",
        `${sharedFile}: could not add the moved models; \`profiles\` is not a mapping.`,
      );
    }
    // An empty flow `profiles: {}` becomes a block map when the first model joins it, as edits do.
    const targetProfiles = profilesMap;
    if (targetProfiles.flow === true && targetProfiles.items.length === 0) targetProfiles.flow = false;
    if (!isMap(repoProfilesMap)) {
      throw new HarnessError("BAD_CONFIG", `${repoFile}: the repo profiles section is not a mapping.`);
    }
    const limits = o.storeLimits ? plan.limits : undefined;
    const firstMovedName = moved[0]?.name;
    for (const { name } of moved) {
      const pair = pairOf(repoProfilesMap, name);
      if (!pair) {
        throw new HarnessError("BAD_CONFIG", `${repoFile}: model '${name}' vanished from the repo config.`);
      }
      const valueNode = cloneNode(pair.value);
      if (limits !== undefined) {
        const { add, skip } = limitsForModel(repoProfiles[name], limits);
        if (skip !== undefined) {
          limitLines.push(`Skipped the inherited limits on model '${name}': ${skip}.`);
        } else if (add.contextWindow !== undefined || add.maxOutputTokens !== undefined) {
          addLimitPairs(valueNode, add);
          const stored: string[] = [];
          if (add.contextWindow !== undefined) {
            storedLimitVars.add("contextWindow");
            stored.push(`contextWindow ${add.contextWindow}`);
          }
          if (add.maxOutputTokens !== undefined) {
            storedLimitVars.add("maxOutputTokens");
            stored.push(`maxOutputTokens ${add.maxOutputTokens}`);
          }
          limitLines.push(`Stored limits on model '${name}': ${stored.join(", ")}.`);
        }
      }
      const keyNode = cloneNode(pair.key);
      if (name === firstMovedName) {
        addCommentBefore(
          keyNode,
          firstMovedComment(
            profilesComments,
            sectionRemoved,
            firstModelLeaves && name === firstModelName,
          ),
        );
      }
      const movedPair = new Pair<unknown, unknown>(keyNode, valueNode);
      copyNodeMeta(pair, movedPair);
      targetProfiles.items.push(movedPair);
    }
    sharedNewText = documentText(sharedFile, sharedText, untouchedShared, sharedDoc);
    // The shared file by itself must validate before anything is written.
    newSharedProfiles = parseProfiles(docRaw(parseYamlDoc(sharedNewText, sharedFile)), sharedFile);
  }

  // The repo config: the moved and dropped models leave it; an emptied `profiles:` key goes too.
  let repoNewText: string | undefined;
  if (removed.size > 0) {
    const untouchedRepo = repoDoc.toString({ lineWidth: 0 });
    const profiles = repoProfilesMap;
    if (!isMap(profiles)) {
      throw new HarnessError("BAD_CONFIG", `${repoFile}: the repo profiles section is not a mapping.`);
    }
    const rootMap = repoDoc.contents;
    const rootProfilesIndex =
      isMap(rootMap) && profilesPair !== undefined ? rootMap.items.findIndex((item) => item === profilesPair) : -1;
    const nextTopPair =
      isMap(rootMap) && rootProfilesIndex >= 0 ? rootMap.items[rootProfilesIndex + 1] : undefined;
    const hasPreviousTop = rootProfilesIndex > 0;
    for (const name of removed) {
      const at = profiles.items.findIndex((pair) => isScalar(pair.key) && String(pair.key.value) === name);
      if (at === -1) {
        throw new HarnessError(
          "BAD_CONFIG",
          `${repoFile}: model '${name}' could not be removed from the repo config.`,
        );
      }
      profiles.items.splice(at, 1);
    }
    if (profiles.items.length === 0) {
      const trailing = nodeString(profiles, "comment");
      repoDoc.deleteIn(["profiles"]);
      if (trailing !== undefined && trailing !== "") {
        if (nextTopPair !== undefined) attachTrailingToKey(nextTopPair.key, trailing, hasPreviousTop);
        else attachTrailingToDocument(repoDoc, trailing);
      }
    } else if (firstModelLeaves) {
      // The first model left: its paragraph goes with it, never above the next model.
      setNodeString(profiles, "commentBefore", sectionCommentBefore(profilesComments));
    }
    repoNewText = documentText(repoFile, repoText, untouchedRepo, repoDoc);
    // The repo config against the new shared models must validate before anything is written.
    parseConfig(docRaw(parseYamlDoc(repoNewText, repoFile)) ?? {}, repoFile, newSharedProfiles);
  }

  // Write shared first, then the repo. A failed repo write after the shared write leaves the
  // models in both files, which is harmless; the error must say so.
  if (sharedNewText !== undefined) writeSharedFile(sharedFile, sharedNewText);
  if (repoNewText !== undefined) {
    try {
      writeAtomic(repoFile, repoNewText);
    } catch (e) {
      // The advice comes first: a narrow screen cuts the end of a long message.
      const keyNote = o.importKeys && plan.envKeys.length > 0
        ? " No key was saved; the next move offers it again."
        : "";
      const cause = `${repoFile}: ${errorText(e)}`;
      throw new HarnessError(
        "IO_ERROR",
        sharedNewText !== undefined
          ? `The models are shared now, but are still in the repo config too, which is harmless. ` +
            `Move again to finish.${keyNote} (${cause})`
          : `The repo config could not be updated and was left unchanged.${keyNote} (${cause})`,
      );
    }
  }

  // Import the keys after both files are written; a save failure does not undo the move and never
  // carries the value, only the variable name.
  const keyLines: string[] = [];
  const savedKeyNames = new Set<string>();
  const failedKeyNames = new Set<string>();
  if (o.importKeys) {
    for (const { name, destination } of plan.envKeys) {
      const value = env[name];
      try {
        saveModelKey({ name, destination }, value ?? "", env);
        savedKeyNames.add(name);
        keyLines.push(`Saved key ${name} for ${destination}.`);
      } catch (e) {
        failedKeyNames.add(name);
        keyLines.push(
          `Could not save key ${name} (${redact(errorText(e), value)}). The rest of the move was completed; ` +
            `save the key later with \`harness settings\`.`,
        );
      }
    }
  }

  const modelLines = plan.models.map(({ name, action }) => {
    if (action === "move") return `Moved model '${name}' to the shared models file and removed it from the repo config.`;
    if (action === "drop-duplicate") return `Removed '${name}' from the repo config; it is already shared.`;
    return `Kept '${name}' in the repo config as an override; it differs from the shared model.`;
  });
  const hintLines: string[] = [];
  for (const name of savedKeyNames) {
    if (!failedKeyNames.has(name)) {
      hintLines.push(`You can now remove ${name} from your shell profile or LaunchAgent if nothing else uses it.`);
    }
  }
  // Each inherited limit variable may go only when every claude-code model remaining in the repo
  // config or the shared file (kept overrides included) already has that limit.
  const remainingClaudeCode: Profile[] = [
    ...plan.models
      .filter(({ action }) => action === "keep-override")
      .map(({ name }) => repoProfiles[name]),
    ...Object.values(newSharedProfiles),
  ].filter((profile) => resolveRuntime(profile) === "claude-code");
  const allHave = (field: "contextWindow" | "maxOutputTokens"): boolean =>
    remainingClaudeCode.every((profile) => profile[field] !== undefined);
  if (storedLimitVars.has("contextWindow") && allHave("contextWindow")) {
    hintLines.push(
      "You can now remove CLAUDE_CODE_MAX_CONTEXT_TOKENS from your shell profile or LaunchAgent if nothing else uses it.",
    );
  }
  if (storedLimitVars.has("maxOutputTokens") && allHave("maxOutputTokens")) {
    hintLines.push(
      "You can now remove CLAUDE_CODE_MAX_OUTPUT_TOKENS from your shell profile or LaunchAgent if nothing else uses it.",
    );
  }
  return [...modelLines, ...keyLines, ...limitLines, ...hintLines];
}
