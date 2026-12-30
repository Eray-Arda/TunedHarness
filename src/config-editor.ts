import { randomBytes } from "node:crypto";
import {
  chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync,
  statSync, writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { isMap, isScalar, isSeq, parse, parseDocument, type Document, type YAMLMap } from "yaml";
import { parseConfig, parseProfiles, type Profile } from "./config.js";
import { HarnessError } from "./errors.js";
import { withLockSync } from "./lock.js";
import { modelsFile, readSharedProfiles } from "./shared-models.js";
import { applySplices, linePreservingRewrite, scalarText, type Splice } from "./yaml-text.js";

/**
 * General locked, comment-keeping edits of the two YAML files the harness writes: the repo's
 * `.harness/config.yaml` ("repo") and the user's `$HARNESS_HOME/models.yaml` ("shared").
 *
 * Every write takes the file's lock, re-reads the file, validates it as it is, checks each edit's
 * `expect` against the value on disk, applies the edits, validates the whole result and replaces
 * the file atomically. Any failure leaves the file byte-identical.
 *
 * Scalar value replacements are applied as text splices at the parsed node's source range; structural
 * changes (new keys, deletions, collection values) are written as a line-preserving rewrite of the
 * original text. Every candidate text is re-parsed and must hold exactly the expected plain data
 * before it is written, so a value can never be misread (for example a bare comma inside a flow
 * collection) and untouched lines keep their bytes.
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

/**
 * Write text to `file` atomically (temp file + rename), keeping its mode; `mode` overrides.
 * A symlinked file is followed: the temp file is written beside the real file and renamed onto it,
 * so the link stays a link and the real file keeps its mode. A dangling link is BAD_CONFIG; a
 * missing file is created at `file` itself.
 */
export function writeAtomic(file: string, text: string, mode?: number): void {
  let real = file;
  let isLink = false;
  try {
    isLink = lstatSync(file).isSymbolicLink();
  } catch {
    /* the file does not exist yet; writing creates it at `file` */
  }
  if (isLink) {
    try {
      real = realpathSync(file);
    } catch (e) {
      throw new HarnessError("BAD_CONFIG", `${file}: broken symlink: ${(e as Error).message}`);
    }
  }
  let target = mode;
  if (target === undefined) {
    try {
      target = statSync(real).mode & 0o777;
    } catch {
      target = undefined;
    }
  }
  const tmp = `${real}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, text, target === undefined ? undefined : { mode: target });
    if (target !== undefined) chmodSync(tmp, target);
    renameSync(tmp, real);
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
export function deepEqual(a: unknown, b: unknown): boolean {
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
  const ao = a as Record<string, unknown>;
  const bo = b as Record<string, unknown>;
  const aKeys = Object.keys(ao);
  if (aKeys.length !== Object.keys(bo).length) return false;
  return aKeys.every((k) => Object.hasOwn(bo, k) && deepEqual(ao[k], bo[k]));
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

/** The mapping pair whose key equals `key` (compared as text), or undefined. */
function pairFor(mapNode: unknown, key: unknown) {
  if (!isMap(mapNode)) return undefined;
  const target = String(key);
  for (const pair of mapNode.items) {
    if (isScalar(pair.key) && String(pair.key.value) === target) return pair;
  }
  return undefined;
}

/**
 * Resolve each path segment to the existing mapping pair's real key. YAML resolves keys such as
 * `123:` to numbers, so the string edit path "123" would miss that pair and `setIn` would add a
 * second key beside it; comparing `String(key)` finds the pair and yields its real key value for
 * `getIn`/`setIn`/`deleteIn`. Segments with no existing pair (new keys) are kept as given.
 */
function resolvePath(doc: ParsedDoc, path: string[]): unknown[] {
  const resolved: unknown[] = [];
  let current: unknown = doc.contents;
  for (const segment of path) {
    const map = isMap(current) ? current : undefined;
    if (!map) {
      resolved.push(segment);
      current = undefined;
      continue;
    }
    const pair = map.items.find((p) => isScalar(p.key) && String(p.key.value) === segment);
    if (pair && isScalar(pair.key)) {
      resolved.push(pair.key.value);
      current = pair.value;
    } else {
      resolved.push(segment);
      current = undefined;
    }
  }
  return resolved;
}

function hasCommentText(node: unknown): boolean {
  if (!node || typeof node !== "object") return false;
  const c = node as { comment?: string | null; commentBefore?: string | null };
  return (
    (typeof c.comment === "string" && c.comment !== "") ||
    (typeof c.commentBefore === "string" && c.commentBefore !== "")
  );
}

/** True when the section at `sectionPath` (resolved) holds a comment of its own (key or value node). */
function sectionHoldsComments(doc: ParsedDoc, sectionPath: unknown[]): boolean {
  const valueNode = doc.getIn(sectionPath, true);
  if (hasCommentText(valueNode)) return true;
  if (sectionPath.length === 0) return false;
  const parentPath = sectionPath.slice(0, -1);
  const parentNode = parentPath.length === 0 ? doc.contents : doc.getIn(parentPath, true);
  const pair = pairFor(parentNode, sectionPath[sectionPath.length - 1]);
  if (!pair) return false;
  return hasCommentText(pair.key) || hasCommentText(pair.value);
}

/**
 * True when the section at `sectionPath` holds a comment of its own (on its key or value node), so
 * an emptied section must be kept rather than pruned. `sectionPath` is resolved like an edit path.
 * Shared by every pruner so all of them keep such sections.
 */
export function sectionHasOwnComment(doc: ParsedDoc, sectionPath: string[]): boolean {
  return sectionHoldsComments(doc, resolvePath(doc, sectionPath));
}

/**
 * Delete a section that became empty, walking up while sections empty out. Flow maps (`{}`) and
 * sections holding a comment of their own stay, so their bytes and comments survive.
 */
function pruneEmptySections(doc: ParsedDoc, deletedPath: string[]): void {
  for (let depth = deletedPath.length - 1; depth >= 1; depth--) {
    const sectionPath = resolvePath(doc, deletedPath.slice(0, depth));
    const node = doc.getIn(sectionPath, true);
    if (!isMap(node) || node.flow === true || node.items.length > 0) return;
    if (sectionHoldsComments(doc, sectionPath)) return;
    doc.deleteIn(sectionPath);
  }
}

/** True when the value at a resolved `path` sits inside a flow collection (any ancestor is flow). */
function inFlowContext(doc: ParsedDoc, resolved: unknown[]): boolean {
  for (let depth = 0; depth < resolved.length; depth++) {
    const node = depth === 0 ? doc.contents : doc.getIn(resolved.slice(0, depth), true);
    if (node !== null && typeof node === "object" && (node as { flow?: boolean }).flow === true) return true;
  }
  return false;
}

/**
 * Plan a scalar replacement as a text splice when both the stored value and the new value are
 * single-line scalars, so every byte outside the value (comments, alignment, blank lines) survives.
 * Anything else (new keys, deletions, collections, multi-line values, empty values) is structural.
 */
function splicePlanFor(text: string, doc: ParsedDoc, edit: ConfigEdit): Splice | undefined {
  if (edit.value === undefined) return undefined;
  const resolved = resolvePath(doc, edit.path);
  const node = doc.getIn(resolved, true);
  if (!isScalar(node)) return undefined;
  const range = node.range;
  if (!range || range[1] <= range[0]) return undefined;
  const original = text.slice(range[0], range[1]);
  if (original.includes("\n")) return undefined;
  const replacement = scalarText(edit.value, inFlowContext(doc, resolved));
  if (replacement === undefined) return undefined;
  return { start: range[0], end: range[1], text: replacement };
}

// ---------------------------------------------------------------------------
// Plain-data application of edits (the expected result every candidate text must reproduce).
// ---------------------------------------------------------------------------

/** Deep copy of plain YAML-derived data (objects, arrays, primitives, Dates). */
function plainCopy(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(plainCopy);
  if (value === null || typeof value !== "object") return value;
  if (value instanceof Date) return new Date(value.getTime());
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value)) {
    out[key] = plainCopy((value as Record<string, unknown>)[key]);
  }
  return out;
}

/** Assign `segment` on a plain-data container; a list only accepts an integer index within its length. */
function assignChild(container: unknown, segment: string, value: unknown): void {
  if (Array.isArray(container)) {
    const index = Number(segment);
    if (!Number.isInteger(index) || index < 0 || index >= container.length) {
      throw new HarnessError(
        "BAD_ARGS",
        `Invalid list index '${segment}' in config edit path: a list position must be an integer within the current length.`,
      );
    }
    container[index] = value;
    return;
  }
  if (container !== null && typeof container === "object") {
    (container as Record<string, unknown>)[segment] = value;
  }
}

/** Set a key in plain data, replacing null or absent parents along the way with a mapping. */
function setAtPath(root: unknown, path: string[], value: unknown): void {
  if (path.length === 0) return;
  let current: unknown = root;
  for (let i = 0; i < path.length - 1; i++) {
    const segment = path[i];
    let next = valueAtPath(current, [segment]);
    if (next === null || next === undefined || typeof next !== "object") {
      next = {};
      assignChild(current, segment, next);
    }
    current = next;
  }
  assignChild(current, path[path.length - 1], value);
}

/** Delete a key from plain data (own property, or an array element for numeric segments). */
function deleteAtPath(root: unknown, path: string[]): void {
  if (path.length === 0) return;
  const parent = valueAtPath(root, path.slice(0, -1));
  const last = path[path.length - 1];
  if (parent === null || typeof parent !== "object") return;
  if (Array.isArray(parent)) {
    const index = Number(last);
    if (Number.isInteger(index) && index >= 0 && index < parent.length) parent.splice(index, 1);
    return;
  }
  delete (parent as Record<string, unknown>)[last];
}

/**
 * Mirror of `pruneEmptySections` on plain data: after a delete, remove sections that became empty,
 * walking up, unless they are flow maps or hold a comment of their own (read from the document).
 */
function prunePlain(expected: unknown, deletedPath: string[], doc: ParsedDoc): void {
  for (let depth = deletedPath.length - 1; depth >= 1; depth--) {
    const sectionPath = deletedPath.slice(0, depth);
    const value = valueAtPath(expected, sectionPath);
    if (value === null || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length > 0) {
      return;
    }
    const resolved = resolvePath(doc, sectionPath);
    const node = doc.getIn(resolved, true);
    if (!isMap(node) || node.flow === true) return;
    if (sectionHoldsComments(doc, resolved)) return;
    deleteAtPath(expected, sectionPath);
  }
}

/**
 * Prepare a `setIn` target: replace any scalar parent along the path with an empty block map
 * (doc.setIn throws on those) and turn an empty flow map into a block map, so an added key is
 * written in block style. A null document becomes an empty mapping. A list parent refuses the
 * edit: BAD_ARGS naming the dotted key.
 */
function prepareForAdd(doc: ParsedDoc, path: string[]): void {
  const root = doc.contents;
  if (isScalar(root) && root.value === null) {
    // A YAML null document (~ or null) is an empty config: start a mapping, keeping its comments.
    const map = doc.createNode({}) as unknown as YAMLMap;
    map.commentBefore = [root.commentBefore, root.comment].filter(Boolean).join("\n") || undefined;
    (doc as unknown as { contents: YAMLMap }).contents = map;
  }
  const resolved = resolvePath(doc, path);
  for (let depth = 1; depth < resolved.length; depth++) {
    const node = doc.getIn(resolved.slice(0, depth), true);
    if (node === undefined) return; // absent intermediates are created by setIn itself
    if (isScalar(node)) {
      doc.setIn(resolved.slice(0, depth), doc.createNode({}));
    } else if (isSeq(node)) {
      throw new HarnessError(
        "BAD_ARGS",
        `Cannot add under the list at '${path.slice(0, depth).join(".")}'.`,
      );
    } else if (isMap(node) && node.flow === true && node.items.length === 0) {
      node.flow = false;
    }
  }
}

/** True when `candidate` parses and holds exactly `expected` plain data. */
function candidateDataMatches(candidate: string, expected: unknown): boolean {
  let doc: ParsedDoc;
  try {
    doc = parseDocument(candidate);
  } catch {
    return false;
  }
  if (doc.errors.length > 0) return false;
  return deepEqual(doc.contents === null ? null : doc.toJS(), expected);
}

/**
 * Text to write for an already-edited document: a line-preserving rewrite of `originalText` when
 * the untouched document's printing corresponds to it, else the edited document's own printing.
 * The result is re-parsed and must hold the edited document's plain data, else BAD_CONFIG.
 */
export function documentText(file: string, originalText: string, untouchedText: string, edited: ParsedDoc): string {
  const expected = docRaw(edited);
  const n1 = edited.toString({ lineWidth: 0 });
  for (const candidate of [linePreservingRewrite(originalText, untouchedText, n1), n1]) {
    if (candidate !== undefined && candidateDataMatches(candidate, expected)) return candidate;
  }
  throw new HarnessError("BAD_CONFIG", `${file}: the edited config could not be written safely; the file was left unchanged.`);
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
  if (target === "repo" && !existsSync(file)) {
    // Check before the lock is taken: a wrong repoRoot must not create any directory.
    throw new HarnessError("NO_CONFIG", `No config at ${file}. Run \`harness init\` to create one.`);
  }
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

    // Apply the edits to a copy of the plain data (the expected result) and decide each edit.
    // Splice plans are unique per path: when a path is edited twice, the last edit wins and only
    // its plan survives.
    let expected: unknown = plainCopy(raw);
    const decisions: { edit: ConfigEdit; apply: boolean }[] = [];
    const plansByKey = new Map<string, Splice>();
    let allSpliceable = true;
    let changed = 0;
    for (const edit of edits) {
      const key = JSON.stringify(edit.path);
      const onDisk = valueAtPath(expected, edit.path);
      if (edit.value === undefined) {
        const apply = onDisk !== undefined; // deleting an absent key is a no-op
        plansByKey.delete(key); // the path ends deleted: no splice may write a value there
        if (apply) {
          changed++;
          deleteAtPath(expected, edit.path);
          prunePlain(expected, edit.path, doc);
        }
        decisions.push({ edit, apply });
        continue;
      }
      const apply = !deepEqual(onDisk, edit.value); // setting the current value is a no-op
      if (apply) {
        changed++;
        const plan = splicePlanFor(text, doc, edit);
        if (plan) plansByKey.set(key, plan);
        else {
          plansByKey.delete(key);
          allSpliceable = false;
        }
        // An empty document has no root mapping yet; adding a key starts one (as doc.setIn does).
        if (expected === null || expected === undefined) expected = {};
        setAtPath(expected, edit.path, edit.value);
      }
      decisions.push({ edit, apply });
    }
    if (changed === 0) return;

    // Validate the whole intended result before any text is produced.
    validateResult(expected);

    // Apply the same edits to the document to print the edited document (the last-resort text).
    const untouched = doc.toString({ lineWidth: 0 });
    for (const { edit, apply } of decisions) {
      if (!apply) continue;
      if (edit.value === undefined) {
        doc.deleteIn(resolvePath(doc, edit.path));
        pruneEmptySections(doc, edit.path);
      } else {
        prepareForAdd(doc, edit.path);
        // Objects and arrays must become real YAML nodes: doc.setIn would otherwise store the raw
        // JS value, which a later edit of the same save cannot descend into. Scalars are set as they are.
        const value =
          typeof edit.value === "object" && edit.value !== null ? doc.createNode(edit.value) : edit.value;
        doc.setIn(resolvePath(doc, edit.path), value);
      }
    }
    const n1 = doc.toString({ lineWidth: 0 });

    // Write the first candidate that re-parses to exactly the expected data; splice first, then
    // the line-preserving rewrite, then the edited document's own printing. Splices are used only
    // when all edits are spliceable and no two planned ranges overlap.
    const plans = [...plansByKey.values()];
    let rangesOverlap = false;
    const byStart = [...plans].sort((a, b) => a.start - b.start);
    for (let i = 1; i < byStart.length; i++) {
      if (byStart[i].start < byStart[i - 1].end) {
        rangesOverlap = true;
        break;
      }
    }
    const candidates: (string | undefined)[] = [];
    if (allSpliceable && !rangesOverlap) candidates.push(applySplices(text, plans));
    candidates.push(linePreservingRewrite(text, untouched, n1));
    candidates.push(n1);
    for (const candidate of candidates) {
      if (candidate !== undefined && candidateDataMatches(candidate, expected)) {
        writeTarget(file, target, candidate);
        return;
      }
    }
    throw new HarnessError(
      "BAD_CONFIG",
      `${file}: the edited config could not be written safely; the file was left unchanged.`,
    );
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
