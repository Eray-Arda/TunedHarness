import { randomBytes } from "node:crypto";
import {
  chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { isMap, isScalar, parse, parseDocument, stringify, type Document } from "yaml";
import { parseConfig, parseProfiles, type Profile } from "./config.js";
import { HarnessError } from "./errors.js";
import { withLockSync } from "./lock.js";
import { modelsFile, readSharedProfiles } from "./shared-models.js";

/**
 * General locked, comment-keeping edits of the two YAML files the harness writes: the repo's
 * `.harness/config.yaml` ("repo") and the user's `$HARNESS_HOME/models.yaml` ("shared").
 *
 * Every write takes the file's lock, re-reads the file, validates it as it is, checks each edit's
 * `expect` against the value on disk, applies the edits, validates the whole result and replaces
 * the file atomically. Any failure leaves the file byte-identical.
 *
 * Scalar value replacements are applied as text splices at the parsed node's source range, so
 * every byte outside the edited value survives: hand-aligned flow maps, trailing comments in their
 * column, blank lines between sections. Structural changes (new keys, deletions, collection
 * values) fall back to a full re-serialization of the document, which keeps comments but may
 * normalize spacing and quoting of untouched lines.
 */

export type EditTarget = "repo" | "shared";

export interface ConfigEdit {
  /** Path segments to the edited key, e.g. ["roles", "coder", "profile"]. */
  path: string[];
  /** New value; undefined deletes the key. */
  value: unknown;
  /** Value the user was looking at (undefined = absent). When given and different on disk: CHANGED. */
  expect?: { value: unknown };
}

export type ParsedDoc = Document.Parsed;

const UNSAFE_KEY_SEGMENTS = new Set(["__proto__", "constructor", "prototype"]);

// ---------------------------------------------------------------------------
// Shared reading, parsing, locking and writing helpers (reused by helper-mcp/config-edit.ts).
// ---------------------------------------------------------------------------

/** Path of the repo config file. */
export function configFile(repoRoot: string): string {
  return join(repoRoot, ".harness", "config.yaml");
}

/** Lock file guarding writes to `file` (config.yaml.lock / models.yaml.lock). */
export function lockFileFor(file: string): string {
  return `${file}.lock`;
}

/** Read the repo config text; NO_CONFIG when the file is missing. */
export function readConfigText(repoRoot: string): { file: string; text: string } {
  const file = configFile(repoRoot);
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    throw new HarnessError("NO_CONFIG", `No config at ${file}. Run \`harness init\` to create one.`);
  }
  return { file, text };
}

/** Parse YAML text into a document; BAD_CONFIG on syntax errors. */
export function parseYamlDoc(text: string, file: string): ParsedDoc {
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

/** Plain JS data of a parsed document (null for an empty document). */
export function docRaw(doc: ParsedDoc): unknown {
  return doc.contents === null ? null : doc.toJS();
}

/** Write text to `file` atomically (temp file + rename), keeping its mode; `mode` overrides. */
export function writeAtomic(file: string, text: string, mode?: number): void {
  let target = mode;
  if (target === undefined) {
    try {
      target = statSync(file).mode & 0o777;
    } catch {
      target = undefined;
    }
  }
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, text, target === undefined ? undefined : { mode: target });
    if (target !== undefined) chmodSync(tmp, target);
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

// ---------------------------------------------------------------------------
// applyEdits / readRaw
// ---------------------------------------------------------------------------

function assertSafePath(path: string[]): void {
  if (path.length === 0) {
    throw new HarnessError("BAD_ARGS", "Config edit path must not be empty.");
  }
  for (const segment of path) {
    if (UNSAFE_KEY_SEGMENTS.has(segment)) {
      throw new HarnessError("BAD_ARGS", `Invalid config key '${segment}' in edit path.`);
    }
  }
}

function targetFile(target: EditTarget, repoRoot: string | undefined, env: NodeJS.ProcessEnv): string {
  if (target === "repo") {
    if (!repoRoot) {
      throw new HarnessError("BAD_ARGS", "repoRoot is required to edit the repo config (.harness/config.yaml).");
    }
    return configFile(repoRoot);
  }
  return modelsFile(env);
}

/** Create $HARNESS_HOME privately (0700) when missing; an existing directory is left alone. */
function ensureSharedDir(dir: string): void {
  if (existsSync(dir)) return;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
}

/** models.yaml is private: create with 0600, keep an existing file at most 0600. */
function writeTarget(file: string, target: EditTarget, text: string): void {
  if (target !== "shared") {
    writeAtomic(file, text);
    return;
  }
  let mode = 0o600;
  try {
    mode = statSync(file).mode & 0o777 & 0o600;
  } catch {
    mode = 0o600;
  }
  writeAtomic(file, text, mode);
}

/** Read the file text; repo config must exist (NO_CONFIG), a missing models.yaml starts empty. */
function readTargetText(file: string, target: EditTarget): string {
  try {
    return readFileSync(file, "utf8");
  } catch (e) {
    if (target === "repo") {
      throw new HarnessError("NO_CONFIG", `No config at ${file}. Run \`harness init\` to create one.`);
    }
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new HarnessError("BAD_CONFIG", `${file}: ${(e as Error).message}`);
    }
    return "";
  }
}

/** Deep equality of plain YAML-derived values (primitives, arrays, plain objects, Dates). */
function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a === "number" && typeof b === "number") return Number.isNaN(a) && Number.isNaN(b);
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
  if (a instanceof Date || b instanceof Date) {
    return a instanceof Date && b instanceof Date && a.getTime() === b.getTime();
  }
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    const bb = b as unknown[];
    return a.length === bb.length && a.every((v, i) => deepEqual(v, bb[i]));
  }
  const bo = b as Record<string, unknown>;
  const aKeys = Object.keys(a);
  if (aKeys.length !== Object.keys(bo).length) return false;
  return aKeys.every((k) => Object.hasOwn(bo, k) && deepEqual(a[k], bo[k]));
}

/** Own-property lookup in plain JS data; undefined when the path is absent. */
function valueAtPath(raw: unknown, path: string[]): unknown {
  let current: unknown = raw;
  for (const segment of path) {
    if (current === null || current === undefined || typeof current !== "object") return undefined;
    if (Array.isArray(current)) {
      const index = Number(segment);
      if (!Number.isInteger(index) || index < 0 || index >= current.length) return undefined;
      current = current[index];
    } else {
      const desc = Object.getOwnPropertyDescriptor(current, segment);
      if (!desc || !("value" in desc)) return undefined;
      current = desc.value;
    }
  }
  return current;
}

/** The mapping pair whose key equals `key`, or undefined. */
function pairFor(mapNode: unknown, key: string) {
  if (!isMap(mapNode)) return undefined;
  for (const pair of mapNode.items) {
    if (isScalar(pair.key) && String(pair.key.value) === key) return pair;
  }
  return undefined;
}

function hasCommentText(node: unknown): boolean {
  if (!node || typeof node !== "object") return false;
  const c = node as { comment?: string | null; commentBefore?: string | null };
  return (
    (typeof c.comment === "string" && c.comment !== "") ||
    (typeof c.commentBefore === "string" && c.commentBefore !== "")
  );
}

/** True when the section at `sectionPath` holds a comment of its own (on its key or value node). */
function sectionHoldsComments(doc: ParsedDoc, sectionPath: string[]): boolean {
  const valueNode = doc.getIn(sectionPath, true);
  if (hasCommentText(valueNode)) return true;
  if (sectionPath.length === 0) return false;
  const parentPath = sectionPath.slice(0, -1);
  const parentNode = parentPath.length === 0 ? doc.contents : doc.getIn(parentPath, true);
  const pair = pairFor(parentNode, sectionPath[sectionPath.length - 1]!);
  if (!pair) return false;
  return hasCommentText(pair.key) || hasCommentText(pair.value);
}

/**
 * Delete a section that became empty, walking up while sections empty out. Flow maps (`{}`) and
 * sections holding a comment of their own stay, so their bytes and comments survive.
 */
function pruneEmptySections(doc: ParsedDoc, deletedPath: string[]): void {
  for (let depth = deletedPath.length - 1; depth >= 1; depth--) {
    const sectionPath = deletedPath.slice(0, depth);
    const node = doc.getIn(sectionPath, true);
    if (!isMap(node) || node.flow === true || node.items.length > 0) return;
    if (sectionHoldsComments(doc, sectionPath)) return;
    doc.deleteIn(sectionPath);
  }
}

interface SplicePlan {
  start: number;
  end: number;
  text: string;
}

/**
 * Plan a scalar replacement as a text splice when both the stored value and the new value are
 * single-line scalars, so every byte outside the value (comments, alignment, blank lines) survives.
 * Anything else (new keys, deletions, collections, multi-line values, empty values) is structural.
 */
function splicePlanFor(text: string, doc: ParsedDoc, edit: ConfigEdit): SplicePlan | undefined {
  if (edit.value === undefined) return undefined;
  const node = doc.getIn(edit.path, true);
  if (!isScalar(node)) return undefined;
  const range = node.range;
  if (!range || range[1] <= range[0]) return undefined;
  const original = text.slice(range[0], range[1]);
  if (original.includes("\n")) return undefined;
  const replacement = stringify(edit.value).replace(/\n$/, "");
  if (replacement.includes("\n")) return undefined;
  return { start: range[0], end: range[1], text: replacement };
}

/** Apply splices right-to-left so earlier ranges stay valid. */
function spliceText(text: string, plans: SplicePlan[]): string {
  const sorted = [...plans].sort((a, b) => b.start - a.start);
  let out = text;
  for (const plan of sorted) {
    out = out.slice(0, plan.start) + plan.text + out.slice(plan.end);
  }
  return out;
}

/**
 * When a shared edit is given a repoRoot, check whether the repo config currently uses the shared
 * models: only then must it stay valid against the new shared models (a model a role here uses
 * cannot be removed). An unreadable or already-invalid repo config simply skips the check.
 */
function repoUsageCheck(
  repoRoot: string | undefined,
  oldShared: Record<string, Profile>,
): { file: string; raw: unknown } | undefined {
  if (!repoRoot) return undefined;
  const file = configFile(repoRoot);
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
  let raw: unknown;
  try {
    raw = parse(text) ?? null;
  } catch {
    return undefined;
  }
  try {
    parseConfig(raw ?? {}, file, oldShared);
  } catch {
    return undefined;
  }
  return { file, raw };
}

/**
 * Apply edits to a harness config file under its lock: read, parse, validate the file as it is
 * (BAD_CONFIG, nothing written, when already invalid), check every edit's `expect` against the
 * value on disk (CHANGED naming the dotted key, never its value), apply the edits, validate the
 * whole result, then replace the file atomically. Any failure leaves the file byte-identical.
 * Deleting an absent key is a no-op; when all edits are no-ops nothing is written.
 */
export function applyEdits(
  target: EditTarget,
  repoRoot: string | undefined,
  edits: ConfigEdit[],
  env: NodeJS.ProcessEnv = process.env,
): void {
  for (const edit of edits) assertSafePath(edit.path);
  const file = targetFile(target, repoRoot, env);
  if (target === "shared") ensureSharedDir(dirname(file));
  withLockSync(lockFileFor(file), () => {
    const text = readTargetText(file, target);
    const doc = parseYamlDoc(text, file);
    const raw = docRaw(doc);

    // Validate the file as it is, and build the validator for the result.
    let validateResult: (next: unknown) => void;
    if (target === "repo") {
      // Roles may name shared models, so validate against the merged profile set.
      const shared = readSharedProfiles(env);
      parseConfig(raw ?? {}, file, shared);
      validateResult = (next) => parseConfig(next ?? {}, file, shared);
    } else {
      // parseProfiles validates the file as it is and yields the old shared models.
      const oldShared = parseProfiles(raw, file);
      const repoCheck = repoUsageCheck(repoRoot, oldShared);
      validateResult = (next) => {
        const shared = parseProfiles(next, file);
        if (repoCheck) parseConfig(repoCheck.raw ?? {}, repoCheck.file, shared);
      };
    }

    // Check every edit's expect against the value on disk before anything is applied.
    for (const edit of edits) {
      if (edit.expect === undefined) continue;
      if (!deepEqual(valueAtPath(raw, edit.path), edit.expect.value)) {
        throw new HarnessError(
          "CHANGED",
          `Value at '${edit.path.join(".")}' changed on disk; reload the config and try again.`,
        );
      }
    }

    // Classify edits: no-ops write nothing; single-line scalar replacements splice; rest rewrites.
    const plans: SplicePlan[] = [];
    let structural = false;
    let changed = 0;
    for (const edit of edits) {
      const onDisk = valueAtPath(raw, edit.path);
      if (edit.value === undefined) {
        if (onDisk === undefined) continue; // deleting an absent key is a no-op
        changed++;
        structural = true;
        continue;
      }
      if (deepEqual(onDisk, edit.value)) continue; // setting the current value is a no-op
      changed++;
      const plan = splicePlanFor(text, doc, edit);
      if (plan) plans.push(plan);
      else structural = true;
    }
    if (changed === 0) return;

    if (!structural) {
      const spliced = spliceText(text, plans);
      const splicedDoc = parseDocument(spliced);
      if (splicedDoc.errors.length === 0) {
        validateResult(splicedDoc.contents === null ? null : splicedDoc.toJS());
        writeTarget(file, target, spliced);
        return;
      }
      // The spliced text did not parse: fall through to the structural rewrite below.
    }

    for (const edit of edits) {
      const onDisk = valueAtPath(raw, edit.path);
      if (edit.value === undefined) {
        if (onDisk === undefined) continue;
        doc.deleteIn(edit.path);
        pruneEmptySections(doc, edit.path);
      } else {
        if (deepEqual(onDisk, edit.value)) continue;
        doc.setIn(edit.path, edit.value);
      }
    }
    validateResult(docRaw(doc));
    writeTarget(file, target, doc.toString());
  });
}

/**
 * Plain JS data of a config file, validated like `loadConfig`/`readSharedProfiles` do. A missing
 * or empty models.yaml reads as `{}`; a missing repo config is NO_CONFIG; an invalid file is
 * BAD_CONFIG.
 */
export function readRaw(
  target: EditTarget,
  repoRoot: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): unknown {
  const file = targetFile(target, repoRoot, env);
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (e) {
    if (target === "repo") {
      throw new HarnessError("NO_CONFIG", `No config at ${file}. Run \`harness init\` to create one.`);
    }
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new HarnessError("BAD_CONFIG", `${file}: ${(e as Error).message}`);
    }
    return {};
  }
  const doc = parseYamlDoc(text, file);
  const raw = docRaw(doc);
  if (target === "repo") {
    parseConfig(raw ?? {}, file, readSharedProfiles(env));
  } else {
    parseProfiles(raw, file);
  }
  return raw ?? {};
}