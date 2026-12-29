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
 * is "move"d (copied there with its comments and removed from the repo), an identical one is
 * "drop-duplicate"d, and a different one under the same name stays in the repo as an override.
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
  /** Keys needed by moved models that are only in the environment; names and destinations, never values. */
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

// ---------------------------------------------------------------------------
// Planning
// ---------------------------------------------------------------------------

/**
 * The plan for both files: every repo model classified against the shared models, the environment
 * keys the moved models need, and the inherited limits a moved claude-code model lacks. Pure: it
 * reads nothing, writes nothing, and never carries a key value.
 */
function computePlan(
  repoProfiles: Record<string, Profile>,
  sharedProfiles: Record<string, Profile>,
  env: NodeJS.ProcessEnv,
): MovePlan {
  const models: MovePlan["models"] = [];
  const envKeys: MovePlan["envKeys"] = [];
  const seenKeys = new Set<string>();
  let needsContextWindow = false;
  let needsMaxOutputTokens = false;
  for (const [name, profile] of Object.entries(repoProfiles)) {
    const shared = Object.hasOwn(sharedProfiles, name) ? sharedProfiles[name] : undefined;
    if (shared === undefined) {
      models.push({ name, action: "move" });
      // The moved model's key: only one that lives solely in the environment is offered for import.
      const credName = credentialName(profile);
      if (credName !== undefined && modelKeySource(profile, env) === "env") {
        const destination = destinationOf(profile);
        if (destination !== undefined && !seenKeys.has(`${credName}\u0000${destination}`)) {
          seenKeys.add(`${credName}\u0000${destination}`);
          envKeys.push({ name: credName, destination });
        }
      }
      if (resolveRuntime(profile) === "claude-code") {
        if (profile.contextWindow === undefined) needsContextWindow = true;
        if (profile.maxOutputTokens === undefined) needsMaxOutputTokens = true;
      }
    } else if (deepEqual(profile, shared)) {
      models.push({ name, action: "drop-duplicate" });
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

/** Both files read, parsed and validated as they are, with their profiles parsed like a load does. */
function readBoth(
  repoRoot: string,
  env: NodeJS.ProcessEnv,
): {
  repoFile: string;
  repoText: string;
  repoDoc: ParsedDoc;
  repoProfiles: Record<string, Profile>;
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
  return { repoFile, repoText, repoDoc, repoProfiles, sharedFile, sharedText, sharedDoc, sharedProfiles };
}

/**
 * What a move of this repo's models would do: nothing is written and no lock is taken. A missing
 * repo config is NO_CONFIG; an invalid config or shared file is BAD_CONFIG; a broken key store is
 * BAD_KEYS (the plan asks where each moved model's key lives).
 */
export function planMove(repoRoot: string, env: NodeJS.ProcessEnv = process.env): MovePlan {
  const { repoProfiles, sharedProfiles } = readBoth(repoRoot, env);
  return computePlan(repoProfiles, sharedProfiles, env);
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
 * name only, and only for keys really saved and limits really stored on every moved claude-code
 * model. A key value appears in no line, error or written file but the key store.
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
    repoFile, repoText, repoDoc, repoProfiles, sharedFile, sharedText, sharedDoc, sharedProfiles,
  } = readBoth(repoRoot, env);
  const plan = computePlan(repoProfiles, sharedProfiles, env);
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

  const limitLines: string[] = [];
  const storedLimitVars = new Set<"contextWindow" | "maxOutputTokens">();
  let limitsSkipped = false;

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
    const repoProfilesMap = pairOf(repoDoc.contents, "profiles")?.value;
    if (!isMap(repoProfilesMap)) {
      throw new HarnessError("BAD_CONFIG", `${repoFile}: the repo profiles section is not a mapping.`);
    }
    const limits = o.storeLimits ? plan.limits : undefined;
    for (const { name } of moved) {
      const pair = pairOf(repoProfilesMap, name);
      if (!pair) {
        throw new HarnessError("BAD_CONFIG", `${repoFile}: model '${name}' vanished from the repo config.`);
      }
      const valueNode = cloneNode(pair.value);
      if (limits !== undefined) {
        const { add, skip } = limitsForModel(repoProfiles[name], limits);
        if (skip !== undefined) {
          limitsSkipped = true;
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
      const movedPair = new Pair<unknown, unknown>(cloneNode(pair.key), valueNode);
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
    const profiles = pairOf(repoDoc.contents, "profiles")?.value;
    if (!isMap(profiles)) {
      throw new HarnessError("BAD_CONFIG", `${repoFile}: the repo profiles section is not a mapping.`);
    }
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
    if (profiles.items.length === 0) repoDoc.deleteIn(["profiles"]);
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
      throw new HarnessError(
        "IO_ERROR",
        sharedNewText !== undefined
          ? `${repoFile}: the repo config could not be updated after the models were shared (${errorText(e)}). ` +
            `The models are now in both files, which is harmless: run the move again to drop the duplicates.`
          : `${repoFile}: the repo config could not be updated (${errorText(e)}); the file was left unchanged.`,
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
          `Could not save key ${name} (${redact(errorText(e), value)}). The models were still moved; ` +
            `save the key later with \`harness settings\`.`,
        );
      }
    }
  }

  const modelLines = plan.models.map(({ name, action }) => {
    if (action === "move") return `Moved model '${name}' to the shared models file and removed it from the repo config.`;
    if (action === "drop-duplicate") return `Removed the identical duplicate '${name}' from the repo config.`;
    return `Kept '${name}' in the repo config as an override; it differs from the shared model.`;
  });
  const hintLines: string[] = [];
  for (const name of savedKeyNames) {
    if (!failedKeyNames.has(name)) {
      hintLines.push(`You can now remove ${name} from your shell profile or LaunchAgent if nothing else uses it.`);
    }
  }
  // The inherited limit variables may only go when no moved claude-code model was left behind.
  if (!limitsSkipped) {
    if (storedLimitVars.has("contextWindow")) {
      hintLines.push(
        "You can now remove CLAUDE_CODE_MAX_CONTEXT_TOKENS from your shell profile or LaunchAgent if nothing else uses it.",
      );
    }
    if (storedLimitVars.has("maxOutputTokens")) {
      hintLines.push(
        "You can now remove CLAUDE_CODE_MAX_OUTPUT_TOKENS from your shell profile or LaunchAgent if nothing else uses it.",
      );
    }
  }
  return [...modelLines, ...keyLines, ...limitLines, ...hintLines];
}
