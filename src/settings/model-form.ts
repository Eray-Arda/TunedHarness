import {
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_EFFORT,
  DEFAULT_MAX_OUTPUT_TOKENS,
  DEFAULT_RUNTIME,
  EFFORT_LEVELS,
  RUNTIMES,
  THINKING_FORMATS,
  credentialName,
  parseProfiles,
  resolveRuntime,
  type Backend,
  type Effort,
  type Profile,
  type ProfileSource,
  type Runtime,
  type ThinkingFormat,
} from "../config.js";
import type { ConfigEdit, EditTarget } from "../config-editor.js";
import { cleanSecret, editText, editSecret, maskedLine, textLine } from "./fields.js";
import { destinationOf, type ModelKeySource } from "../model-keys.js";
import type { ModelDraft } from "../model-check.js";
import { safeText, type Line, type Span, type Style } from "../watch-format.js";
import { displayWidth, padRight, truncate, wrap } from "../text.js";
import type { Key } from "../watch-state.js";
import type { Effect, ModelRow, SettingsData } from "./types.js";

/**
 * The model edit form (Task 10 of docs/superpowers/plans/2026-12-29-harness-settings.md): the
 * fields a profile has that a person edits, their in-memory validation with the profile schema,
 * and `toEdits`, which turns the typed values into the changed config keys with `expect` values.
 * The form is a plain state the Models tab holds while its `form` screen is open; a submitted
 * form goes to the list and stays as a draft the tab restores when an effect fails.
 */

// ---------------------------------------------------------------------------
// Fields
// ---------------------------------------------------------------------------

export type FieldId =
  | "model"
  | "address"
  | "key"
  | "contextWindow"
  | "maxOutputTokens"
  | "thinkingFormat"
  | "effort"
  | "runtime";

export interface FormField {
  id: FieldId;
  label: string;
  kind: "text" | "secret" | "number" | "pick";
  /** Pick options; thinking format starts with "(default)" for "the runtime's default". */
  options?: readonly string[];
}

/** The thinking-format pick value meaning "unset, keep the server's default". */
export const THINKING_DEFAULT = "(default)";

/**
 * The fields that apply to a backend and runtime, in edit order. Every backend except anthropic
 * has a key row (a custom server may gain a key); the thinking format applies only to custom
 * servers on the deepseek-harness runtime; the address only to custom servers.
 */
function fieldsFor(backend: Backend, runtime: Runtime): FormField[] {
  const fields: FormField[] = [{ id: "model", label: "model", kind: "text" }];
  if (backend === "custom") {
    fields.push({ id: "address", label: "address", kind: "text" });
  }
  if (backend !== "anthropic") {
    fields.push({ id: "key", label: "key", kind: "secret" });
  }
  fields.push({ id: "contextWindow", label: "context limit", kind: "number" });
  fields.push({ id: "maxOutputTokens", label: "output limit", kind: "number" });
  fields.push({ id: "effort", label: "effort", kind: "pick", options: EFFORT_LEVELS });
  fields.push({ id: "runtime", label: "runtime", kind: "pick", options: RUNTIMES });
  if (backend === "custom" && runtime === "deepseek-harness") {
    fields.push({
      id: "thinkingFormat",
      label: "thinking format",
      kind: "pick",
      options: [THINKING_DEFAULT, ...THINKING_FORMATS],
    });
  }
  return fields;
}

/** The fields a profile has that apply to its backend and runtime, in edit order. */
export function visibleFields(profile: Profile): FormField[] {
  return fieldsFor(profile.backend, resolveRuntime(profile));
}

function fieldKind(id: FieldId): FormField["kind"] {
  if (id === "model" || id === "address") return "text";
  if (id === "key") return "secret";
  if (id === "contextWindow" || id === "maxOutputTokens") return "number";
  return "pick";
}

function fieldOptions(id: FieldId): readonly string[] {
  if (id === "effort") return EFFORT_LEVELS;
  if (id === "runtime") return RUNTIMES;
  if (id === "thinkingFormat") return [THINKING_DEFAULT, ...THINKING_FORMATS];
  return [];
}

function fieldLabel(id: FieldId): string {
  switch (id) {
    case "model": return "model";
    case "address": return "address";
    case "key": return "key";
    case "contextWindow": return "context limit";
    case "maxOutputTokens": return "output limit";
    case "effort": return "effort";
    case "runtime": return "runtime";
    case "thinkingFormat": return "thinking format";
  }
}

function fieldIdOf(rowId: RowId): FieldId | undefined {
  if (rowId === "saveTo" || rowId === "save" || rowId === "test" || rowId === "removeOverride") {
    return undefined;
  }
  return rowId;
}

// ---------------------------------------------------------------------------
// Row display helpers (shared with the Models tab and reusable by the add wizard)
// ---------------------------------------------------------------------------

/** The provider or address a row shows: a fixed name for the fixed-address backends, host[:port] for custom. */
export function formatModelAddress(profile: Profile): string {
  if (profile.backend === "opencode-go") return "OpenCode Go";
  if (profile.backend === "anthropic") return "Claude";
  if (profile.backend === "deepseek") return "DeepSeek";
  if (profile.baseUrl === undefined) return "(no address)";
  try {
    const url = new URL(profile.baseUrl);
    const port = url.port !== "" ? `:${url.port}` : "";
    return `${url.hostname}${port}`;
  } catch {
    return safeText(profile.baseUrl);
  }
}

/** The key state wording of the list row. */
export function keyStateWord(source: ModelKeySource): string {
  switch (source) {
    case "saved": return "key saved";
    case "env": return "key from environment";
    case "env-refused": return "environment key not used";
    case "not-needed": return "key not needed";
    case "login": return "Claude login";
    case "missing": return "key missing";
  }
}

/** The source wording of the list row. */
export function modelSourceText(source: ProfileSource): string {
  if (source === "repo-override") return "this repo (over shared)";
  if (source === "repo") return "this repo";
  return "shared";
}

// ---------------------------------------------------------------------------
// Raw entries and edits
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The raw `profiles.<name>` entry of a raw config document, or undefined when absent. */
export function profileRawEntry(raw: unknown, name: string): Record<string, unknown> | undefined {
  if (!isRecord(raw)) return undefined;
  const profiles = raw.profiles;
  if (!isRecord(profiles)) return undefined;
  const entry = profiles[name];
  return isRecord(entry) ? entry : undefined;
}

/** The raw entry of the file the row lives in (shared file for shared rows, repo file otherwise). */
function rawEntryOfRow(data: SettingsData, row: ModelRow): Record<string, unknown> | undefined {
  if (row.source === "shared") return profileRawEntry(data.rawShared, row.name);
  return profileRawEntry(data.rawRepo, row.name);
}

/** A deep copy of a raw record, so a save never mutates the entry it read from disk. */
function cloneRecord(value: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, inner] of Object.entries(value)) {
    out[key] = isRecord(inner) ? cloneRecord(inner) : inner;
  }
  return out;
}

/**
 * The config edits that write `record` as `profiles.<name>` in the file being edited: when the
 * entry is brand new (`before` absent on disk) one structural edit writes it whole — the add
 * wizard produces a brand-new entry the same way — and otherwise only the keys that differ, each
 * with the value it holds on disk as `expect`.
 */
export function toEdits(name: string, before: unknown, record: Record<string, unknown>): ConfigEdit[] {
  const raw = isRecord(before) ? before : undefined;
  if (raw === undefined) {
    return [{ path: ["profiles", name], value: record, expect: { value: undefined } }];
  }
  const edits: ConfigEdit[] = [];
  diffRecord(["profiles", name], record, raw, edits);
  return edits;
}

function diffRecord(base: string[], next: Record<string, unknown>, before: Record<string, unknown>, edits: ConfigEdit[]): void {
  const keys = new Set([...Object.keys(next), ...Object.keys(before)]);
  for (const key of keys) {
    const path = [...base, key];
    const nextValue = next[key];
    const beforeValue = before[key];
    if (isRecord(nextValue) && isRecord(beforeValue)) {
      diffRecord(path, nextValue, beforeValue, edits);
      continue;
    }
    if (nextValue === beforeValue) continue;
    edits.push({ path, value: nextValue, expect: { value: beforeValue } });
  }
}

/**
 * Apply ONLY the fields the user changed against the form's snapshot to a clone of the raw entry
 * on disk, so a save never writes untouched fields back: after a failed save the file was reloaded
 * but the draft still holds the old text of every field, and writing them back would silently
 * revert what someone else changed. A limit stays where the entry has it (top level or `native`)
 * and a new one goes to the top level; switching away from deepseek-harness removes `native` and
 * moves its limits to the top level when they are not there; the thinking format lives under
 * `native` while it applies and "(default)" removes it; keys the form does not know stay untouched.
 */
function applyChangedFields(clone: Record<string, unknown>, form: ModelFormState, data: SettingsData): void {
  const textChanged = (id: FieldId): boolean => (form.texts[id] ?? "") !== (form.snapshotTexts[id] ?? "");
  const pickChanged = (id: FieldId): boolean => (form.picks[id] ?? "") !== (form.snapshotPicks[id] ?? "");

  // The runtime first: switching away from deepseek-harness removes native and moves its limits up.
  if (pickChanged("runtime") && form.picks.runtime !== undefined) {
    clone.runtime = form.picks.runtime;
    if (form.picks.runtime !== "deepseek-harness" && isRecord(clone.native)) {
      const native = clone.native;
      if (native.contextWindow !== undefined && clone.contextWindow === undefined) clone.contextWindow = native.contextWindow;
      if (native.maxOutputTokens !== undefined && clone.maxOutputTokens === undefined) clone.maxOutputTokens = native.maxOutputTokens;
      delete clone.native;
    }
  }

  if (textChanged("model")) {
    const model = (form.texts.model ?? "").trim();
    if (model === "") delete clone.model;
    else clone.model = model;
  }
  if (form.visible.includes("address") && textChanged("address")) {
    const address = (form.texts.address ?? "").trim();
    if (address === "") delete clone.baseUrl;
    else clone.baseUrl = address;
  }
  // The key: "no key" deletes the credential variable; a typed key on an entry without one adds a
  // generated name. An opencode-go key lives under OPENCODE_API_KEY, so its entry gains no tokenEnv.
  if (form.noKey) {
    delete clone.tokenEnv;
  } else if (form.typedKey !== undefined && form.backend !== "opencode-go" && form.origTokenEnv === undefined) {
    clone.tokenEnv = generateKeyName(form.rowName, takenNames(data, form.rowName));
  }
  if (textChanged("contextWindow")) setLimit(clone, "contextWindow", form.texts.contextWindow);
  if (textChanged("maxOutputTokens")) setLimit(clone, "maxOutputTokens", form.texts.maxOutputTokens);
  if (pickChanged("effort") && form.picks.effort !== undefined) {
    clone.effort = form.picks.effort;
  }
  if (form.visible.includes("thinkingFormat") && pickChanged("thinkingFormat")) {
    const thinking = form.picks.thinkingFormat;
    if (thinking !== undefined && thinking !== THINKING_DEFAULT) {
      const native = isRecord(clone.native) ? clone.native : {};
      native.thinkingFormat = thinking;
      clone.native = native;
    } else if (isRecord(clone.native)) {
      delete clone.native.thinkingFormat;
    }
  }
  // A native section left empty carries nothing: drop it.
  if (isRecord(clone.native) && Object.keys(clone.native).length === 0) delete clone.native;
}

/** A limit value goes where the entry already has it; a new one goes to the top level; empty deletes it. */
function setLimit(clone: Record<string, unknown>, key: "contextWindow" | "maxOutputTokens", text: string | undefined): void {
  const parsed = parseLimitText(text);
  const native = isRecord(clone.native) ? clone.native : undefined;
  if (parsed.value === undefined) {
    if (native !== undefined) delete native[key];
    delete clone[key];
    return;
  }
  if (native !== undefined && native[key] !== undefined) native[key] = parsed.value;
  else clone[key] = parsed.value;
}

// ---------------------------------------------------------------------------
// Form state
// ---------------------------------------------------------------------------

export type ActionRowId = "saveTo" | "save" | "test" | "removeOverride";
export type RowId = FieldId | ActionRowId;

export interface KeyInputState {
  text: string;
  error?: string;
}

/**
 * An open picker (effort, runtime, thinking format, Save to). It opens on the current value, so
 * opening it and pressing enter changes nothing.
 */
export interface PickInputState {
  /** The row that opened it: a pick field or the Save-to row. */
  row: RowId;
  options: { value: string; label: string }[];
  /** Index of the current value in `options`. */
  at: number;
}

export interface ModelFormState {
  rowName: string;
  /** The backend at open: shown, never edited. */
  backend: Backend;
  source: ProfileSource;
  canUseRepo: boolean;
  visible: FieldId[];
  texts: Partial<Record<FieldId, string>>;
  picks: Partial<Record<FieldId, string>>;
  /** The values at open: what "changed" is measured against; a save never moves it. */
  snapshotTexts: Partial<Record<FieldId, string>>;
  snapshotPicks: Partial<Record<FieldId, string>>;
  /** The destination and tokenEnv the entry had at open, for the "key again" rule. */
  origDestination: string | undefined;
  origTokenEnv: string | undefined;
  keyStateAtOpen: ModelKeySource;
  cursor: number;
  editing: FieldId | null;
  /** The field text when editing started, so esc can restore it. */
  editingStart: string;
  keyInput: KeyInputState | null;
  /** An open picker; null when no picker is open. */
  pickInput: PickInputState | null;
  /** A key typed in this form session, waiting to be saved with the model. */
  typedKey: string | undefined;
  /**
   * The destination (`destinationOf`) the typed key was entered for. A key is only valid at the
   * destination it was typed for: changing the address to another destination drops it.
   */
  typedKeyDestination?: string;
  /** Set when a typed key was dropped because the address moved: the key must be entered again. */
  retypeRequired?: boolean;
  /** "no key" chosen on the key row of a custom server. */
  noKey: boolean;
  saveTo: "shared" | "repo";
  /** The Save-to choice the form opened with, so a changed choice counts as a change. */
  startSaveTo: "shared" | "repo";
  askLeave: boolean;
  error?: string;
  fieldErrors: Partial<Record<FieldId, string>>;
}

/** What the tab does with the form's decision; the form itself owns no screen transition. */
export type FormAction =
  | { kind: "leave" }
  | { kind: "test"; draft: ModelDraft }
  | { kind: "removeOverride" }
  | { kind: "submitted" };

/** The form's answer to a key: the next form state, any effects to run, and the screen decision. */
export interface FormReduceResult {
  state: ModelFormState;
  effects: Effect[];
  action?: FormAction;
}

const KEY_RETYPE_ERROR =
  "The server address changed: enter the key again on the key row, or choose 'no key' for a custom server.";
const KEY_RETYPE_FIELD_ERROR = "the key must be entered again";

/** The destination the form's committed address points at. */
function formDestination(form: Pick<ModelFormState, "backend" | "texts">): string | undefined {
  const baseUrl = (form.texts.address ?? "").trim();
  return destinationOf({ backend: form.backend, ...(baseUrl !== "" ? { baseUrl } : {}) });
}

/** The blockers a save or test must show instead of running: the key re-entry rule and the limit fields. */
function saveBlockers(form: ModelFormState, data: SettingsData): {
  error: string;
  fieldErrors: Partial<Record<FieldId, string>>;
} | null {
  if (keyRetypeNeeded(form, data)) {
    return {
      error: KEY_RETYPE_ERROR,
      fieldErrors: { ...form.fieldErrors, key: KEY_RETYPE_FIELD_ERROR },
    };
  }
  for (const id of form.visible) {
    if (fieldKind(id) === "number") {
      const parsed = parseLimitText(form.texts[id]);
      if (parsed.error !== undefined) {
        return {
          error: `${fieldLabel(id)} must be a positive whole number.`,
          fieldErrors: { ...form.fieldErrors, [id]: parsed.error },
        };
      }
    }
  }
  return null;
}

function takenNames(data: SettingsData, ownName: string): string[] {
  const names: string[] = [];
  for (const row of data.models) {
    if (row.name === ownName) continue;
    const cred = credentialName(row.profile);
    if (cred !== undefined) names.push(cred);
    if (typeof row.profile.tokenEnv === "string") names.push(row.profile.tokenEnv);
  }
  return names;
}

/** A credential variable name from a model's name: capitals, `_KEY`, unique among the entries. */
export function generateKeyName(name: string, taken: string[]): string {
  let core = name.toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  if (core === "") core = "MODEL";
  if (/^[0-9]/.test(core)) core = `K_${core}`;
  const used = new Set(taken);
  let candidate = `${core}_KEY`;
  let suffix = 2;
  while (used.has(candidate)) candidate = `${core}_KEY_${suffix++}`;
  return candidate;
}

/**
 * Parse a limit field: empty means the runtime's default (the key is deleted); any other text must
 * be a positive whole number, and anything else is an error shown under the field.
 */
function parseLimitText(text: string | undefined): { value?: number; error?: string } {
  const t = (text ?? "").trim();
  if (t === "") return {};
  if (!/^\d+$/.test(t)) return { error: "must be a positive whole number" };
  const n = Number(t);
  if (!Number.isSafeInteger(n) || n <= 0) return { error: "must be a positive whole number" };
  return { value: n };
}

/** The profile the typed values describe. Limits stay top-level; `native` carries only the thinking format. */
export function buildProfile(form: ModelFormState, data: SettingsData): Profile {
  const runtime = (form.picks.runtime ?? DEFAULT_RUNTIME) as Runtime;
  const profile: Profile = {
    backend: form.backend,
    runtime,
    model: (form.texts.model ?? "").trim(),
  };
  if (form.visible.includes("address")) {
    const address = (form.texts.address ?? "").trim();
    if (address !== "") profile.baseUrl = address;
  }
  if (!form.noKey) {
    let tokenEnv = form.origTokenEnv;
    // An opencode-go key lives under OPENCODE_API_KEY; its entry never gains a tokenEnv.
    if (tokenEnv === undefined && form.typedKey !== undefined && form.backend !== "opencode-go") {
      tokenEnv = generateKeyName(form.rowName, takenNames(data, form.rowName));
    }
    if (tokenEnv !== undefined) profile.tokenEnv = tokenEnv;
  }
  if (form.picks.effort !== undefined) profile.effort = form.picks.effort as Effort;
  const ctx = parseLimitText(form.texts.contextWindow);
  if (ctx.value !== undefined) profile.contextWindow = ctx.value;
  const out = parseLimitText(form.texts.maxOutputTokens);
  if (out.value !== undefined) profile.maxOutputTokens = out.value;
  // A hidden thinking format is never written: only the visible runtime carries it.
  if (runtime === "deepseek-harness" && form.visible.includes("thinkingFormat")) {
    const thinking = form.picks.thinkingFormat;
    if (thinking !== undefined && thinking !== THINKING_DEFAULT) {
      profile.native = {
        contextWindow: profile.contextWindow ?? DEFAULT_CONTEXT_WINDOW,
        maxOutputTokens: profile.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS,
        thinkingFormat: thinking as ThinkingFormat,
      };
    }
  }
  return profile;
}

export function createForm(row: ModelRow, data: SettingsData): ModelFormState {
  const raw = rawEntryOfRow(data, row);
  const profile = row.profile;
  const fields = fieldsFor(profile.backend, resolveRuntime(profile));
  const texts: Partial<Record<FieldId, string>> = { model: profile.model };
  if (fields.some((f) => f.id === "address")) texts.address = profile.baseUrl ?? "";
  const rawNative = isRecord(raw?.native) ? raw.native : undefined;
  const rawContext = raw !== undefined
    ? (typeof raw.contextWindow === "number" ? raw.contextWindow : rawNative?.contextWindow)
    : (profile.contextWindow ?? profile.native?.contextWindow);
  const rawOutput = raw !== undefined
    ? (typeof raw.maxOutputTokens === "number" ? raw.maxOutputTokens : rawNative?.maxOutputTokens)
    : (profile.maxOutputTokens ?? profile.native?.maxOutputTokens);
  texts.contextWindow = typeof rawContext === "number" ? String(rawContext) : "";
  texts.maxOutputTokens = typeof rawOutput === "number" ? String(rawOutput) : "";
  const picks: Partial<Record<FieldId, string>> = {
    effort: profile.effort ?? DEFAULT_EFFORT,
    runtime: resolveRuntime(profile),
  };
  if (fields.some((f) => f.id === "thinkingFormat")) {
    const thinking = rawNative?.thinkingFormat;
    picks.thinkingFormat = typeof thinking === "string" ? thinking : THINKING_DEFAULT;
  }
  const canUseRepo = data.repoRoot !== undefined && data.repoName !== undefined;
  const saveTo: "shared" | "repo" = row.source === "shared" ? "shared" : "repo";
  return {
    rowName: row.name,
    backend: profile.backend,
    source: row.source,
    canUseRepo,
    visible: fields.map((f) => f.id),
    texts,
    picks,
    snapshotTexts: { ...texts },
    snapshotPicks: { ...picks },
    origTokenEnv: typeof raw?.tokenEnv === "string" ? raw.tokenEnv : profile.tokenEnv,
    origDestination: destinationOf(profile),
    keyStateAtOpen: row.key,
    cursor: 0,
    editing: null,
    editingStart: "",
    keyInput: null,
    pickInput: null,
    typedKey: undefined,
    noKey: false,
    saveTo,
    startSaveTo: saveTo,
    askLeave: false,
    fieldErrors: {},
  };
}

/** The rows the form shows, in order: the visible fields, then the action rows. */
export function formRows(form: ModelFormState): RowId[] {
  const rows: RowId[] = [...form.visible];
  rows.push("saveTo", "save", "test");
  if (form.source === "repo-override" && form.canUseRepo) rows.push("removeOverride");
  return rows;
}

/** True when the Save-to row can switch between the shared file and this repo. */
export function canCycleSaveTo(form: ModelFormState): boolean {
  return form.source === "shared" && form.canUseRepo;
}

/** True when the typed values differ from what the form opened with; a changed Save-to counts. */
export function formChanged(form: ModelFormState): boolean {
  if (form.typedKey !== undefined) return true;
  if (form.noKey && form.origTokenEnv !== undefined) return true;
  if (form.saveTo !== form.startSaveTo) return true;
  for (const id of form.visible) {
    if ((form.texts[id] ?? "") !== (form.snapshotTexts[id] ?? "")) return true;
    if ((form.picks[id] ?? "") !== (form.snapshotPicks[id] ?? "")) return true;
  }
  return false;
}

/**
 * True when the address changed so `destinationOf` differs: the saved key belongs to the old
 * destination, so the key must be typed again (or "no key" chosen on the key row of a custom
 * server) before saving or testing. A typed key belongs to the destination it was typed for: at
 * another destination it is not valid and must be entered again. A path-only change keeps the
 * origin and does not ask. A saved key already bound to the new destination (data.keys) removes
 * the ask.
 */
export function keyRetypeNeeded(form: ModelFormState, data: SettingsData): boolean {
  if (form.noKey) return false;
  if (form.retypeRequired === true) return true;
  const after = buildProfile(form, data);
  const cred = credentialName(after);
  if (cred === undefined) return false;
  const dest = destinationOf(after);
  if (form.typedKey !== undefined) {
    return form.typedKeyDestination !== undefined && form.typedKeyDestination !== dest;
  }
  if (dest === undefined || dest === form.origDestination) return false;
  // A key already saved for this name and the new destination: nothing to ask for.
  const savedAtDestination = data.keys.some(
    (k) => k.kind === "model" && k.name === cred && k.destination === dest && k.state === "saved",
  );
  return !savedAtDestination;
}

const FIELD_OF_PATH: Record<string, FieldId> = {
  model: "model",
  baseUrl: "address",
  tokenEnv: "key",
  effort: "effort",
  runtime: "runtime",
  contextWindow: "contextWindow",
  maxOutputTokens: "maxOutputTokens",
  "native.contextWindow": "contextWindow",
  "native.maxOutputTokens": "maxOutputTokens",
  "native.thinkingFormat": "thinkingFormat",
};

/**
 * Split a `parseProfiles` message into per-field messages and one general message. The issues are
 * relative to the `profiles:` mapping, so a field path starts with `<model name>.`
 */
function mapValidationErrors(message: string, name: string): {
  byField: Partial<Record<FieldId, string>>;
  general?: string;
} {
  const byField: Partial<Record<FieldId, string>> = {};
  let general: string | undefined;
  for (const part of message.split("; ")) {
    const cut = part.indexOf(": ");
    const path = cut === -1 ? part : part.slice(0, cut);
    const text = cut === -1 ? part : part.slice(cut + 2);
    // The issues are relative to the `profiles:` mapping: a field path starts with `<model name>.`
    // (and a single-entry document leaves no other entry's path to misattribute).
    const rest = path.startsWith(`${name}.`) ? path.slice(name.length + 1) : path;
    const field = FIELD_OF_PATH[rest];
    if (field !== undefined && byField[field] === undefined) byField[field] = text;
    else if (general === undefined) general = text;
  }
  return { byField, general };
}

// ---------------------------------------------------------------------------
// The form reducer
// ---------------------------------------------------------------------------

function reduceKeyInput(form: ModelFormState, key: Key): FormReduceResult {
  const input = form.keyInput!;
  const edited = editSecret(input, key);
  if (edited !== undefined) {
    return { state: { ...form, keyInput: { text: edited.text } }, effects: [] };
  }
  if (key.name === "enter") {
    const cleaned = cleanSecret(input.text);
    if (cleaned === "") {
      return { state: { ...form, keyInput: { text: input.text, error: "the key cannot be empty" } }, effects: [] };
    }
    const fieldErrors = { ...form.fieldErrors };
    delete fieldErrors.key;
    return {
      state: {
        ...form,
        keyInput: null,
        typedKey: cleaned,
        typedKeyDestination: formDestination(form),
        retypeRequired: false,
        noKey: false,
        error: undefined,
        fieldErrors,
      },
      effects: [],
    };
  }
  if (key.name === "escape") {
    return { state: { ...form, keyInput: null }, effects: [] };
  }
  return { state: form, effects: [] };
}

function reduceFieldEdit(form: ModelFormState, key: Key): FormReduceResult {
  const id = form.editing!;
  const edited = editText({ text: form.texts[id] ?? "" }, key);
  if (edited !== undefined) {
    const fieldErrors = { ...form.fieldErrors };
    delete fieldErrors[id];
    return { state: { ...form, texts: { ...form.texts, [id]: edited.text }, fieldErrors }, effects: [] };
  }
  if (key.name === "enter") {
    const text = (form.texts[id] ?? "").trim();
    if (fieldKind(id) === "number") {
      const parsed = parseLimitText(text);
      if (parsed.error !== undefined) {
        return {
          state: { ...form, fieldErrors: { ...form.fieldErrors, [id]: parsed.error } },
          effects: [],
        };
      }
    }
    const rows = formRows(form);
    let next: ModelFormState = {
      ...form,
      editing: null,
      cursor: Math.min(form.cursor + 1, rows.length - 1),
      texts: { ...form.texts, [id]: text },
    };
    // A typed key belongs to the destination it was entered for. When a committed address points
    // at another destination, drop the typed key and require entering it again (same address
    // written differently keeps the same origin, so the key stays).
    if (id === "address" && next.typedKey !== undefined && formDestination(next) !== next.typedKeyDestination) {
      next = {
        ...next,
        typedKey: undefined,
        typedKeyDestination: undefined,
        retypeRequired: true,
        error: KEY_RETYPE_ERROR,
        fieldErrors: { ...next.fieldErrors, key: KEY_RETYPE_FIELD_ERROR },
      };
    }
    return { state: next, effects: [] };
  }
  if (key.name === "escape") {
    const fieldErrors = { ...form.fieldErrors };
    delete fieldErrors[id];
    return {
      state: { ...form, editing: null, texts: { ...form.texts, [id]: form.editingStart }, fieldErrors },
      effects: [],
    };
  }
  return { state: form, effects: [] };
}

/** The Save-to picker: opens on the current choice, so open + enter changes nothing. */
function saveToPicker(form: ModelFormState): PickInputState {
  const options = [
    { value: "shared", label: "shared (all repos)" },
    { value: "repo", label: form.source === "shared" ? "only this repo" : "this repo" },
  ];
  const at = Math.max(0, options.findIndex((o) => o.value === form.saveTo));
  return { row: "saveTo", options, at };
}

/** The picker of a pick field: opens on the current value. */
function fieldPicker(form: ModelFormState, id: FieldId): PickInputState {
  const options = fieldOptions(id).map((value) => ({ value, label: value }));
  const current = form.picks[id] ?? options[0]?.value ?? "";
  const at = Math.max(0, options.findIndex((o) => o.value === current));
  return { row: id, options, at };
}

function reducePickInput(form: ModelFormState, key: Key): FormReduceResult {
  const picker = form.pickInput!;
  if (key.name === "up" || key.name === "down") {
    const delta = key.name === "up" ? -1 : 1;
    const at = Math.min(Math.max(picker.at + delta, 0), Math.max(0, picker.options.length - 1));
    return { state: { ...form, pickInput: { ...picker, at } }, effects: [] };
  }
  if (key.name === "enter") {
    const choice = picker.options[picker.at];
    if (choice === undefined) return { state: { ...form, pickInput: null }, effects: [] };
    if (picker.row === "saveTo") {
      return { state: { ...form, pickInput: null, saveTo: choice.value === "repo" ? "repo" : "shared" }, effects: [] };
    }
    const id = fieldIdOf(picker.row);
    if (id === undefined) return { state: { ...form, pickInput: null }, effects: [] };
    let picks = { ...form.picks, [id]: choice.value };
    // Changing the runtime recomputes which fields apply; a hidden field is never written.
    if (id === "runtime") {
      const runtime = choice.value as Runtime;
      const visible = fieldsFor(form.backend, runtime);
      // A field that becomes visible with the runtime starts on its default, never blank.
      if (visible.some((f) => f.id === "thinkingFormat") && picks.thinkingFormat === undefined) {
        picks = { ...picks, thinkingFormat: THINKING_DEFAULT };
      }
      const nextForm: ModelFormState = { ...form, pickInput: null, picks, visible: visible.map((f) => f.id) };
      const rowCount = formRows(nextForm).length;
      return { state: { ...nextForm, cursor: Math.min(form.cursor, rowCount - 1) }, effects: [] };
    }
    return { state: { ...form, pickInput: null, picks }, effects: [] };
  }
  if (key.name === "escape") return { state: { ...form, pickInput: null }, effects: [] };
  return { state: form, effects: [] };
}

function attemptSave(form: ModelFormState, data: SettingsData): FormReduceResult {
  const blockers = saveBlockers(form, data);
  if (blockers !== null) {
    return {
      state: { ...form, error: blockers.error, fieldErrors: blockers.fieldErrors },
      effects: [],
    };
  }
  if (form.saveTo === "repo" && !form.canUseRepo) {
    return { state: { ...form, error: "This repo has no harness config to save to." }, effects: [] };
  }
  const target: EditTarget = form.saveTo === "repo" && form.canUseRepo ? "repo" : "shared";
  const rawBefore = target === "shared"
    ? profileRawEntry(data.rawShared, form.rowName)
    : profileRawEntry(data.rawRepo, form.rowName);
  // The clone starts from the entry on disk; a new repo entry of a shared model starts from the
  // shared entry and is written whole into this repo. Only the fields the user changed against the
  // snapshot are applied, so a save never writes untouched fields back.
  const base = rawBefore !== undefined ? rawBefore : profileRawEntry(data.rawShared, form.rowName);
  const clone = base !== undefined ? cloneRecord(base) : {};
  applyChangedFields(clone, form, data);
  try {
    parseProfiles({ profiles: { [form.rowName]: clone } }, "model");
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    const detail = message.startsWith("model: ") ? message.slice("model: ".length) : message;
    const { byField, general } = mapValidationErrors(detail, form.rowName);
    return {
      state: { ...form, error: general ?? "This model is not valid.", fieldErrors: byField },
      effects: [],
    };
  }
  const edits = toEdits(form.rowName, rawBefore, clone);
  const after = buildProfile(form, data);
  const cred = credentialName(after);
  const dest = destinationOf(after);
  const effects: Effect[] = [];
  if (form.typedKey !== undefined && cred !== undefined && dest !== undefined) {
    // The key is saved first, bound to the new destination; then the model edit.
    effects.push({
      type: "saveKey",
      kind: "model",
      name: cred,
      destination: dest,
      value: form.typedKey,
      done: `saved key ${cred}`,
    });
  }
  if (edits.length > 0) {
    effects.push({ type: "edit", target, edits, done: `saved model '${form.rowName}'` });
  }
  if (effects.length === 0) {
    // Nothing changed and no key to save: not an error; the form goes back to the list.
    return {
      state: {
        ...form,
        editing: null,
        keyInput: null,
        pickInput: null,
        askLeave: false,
        typedKey: undefined,
        typedKeyDestination: undefined,
      },
      effects: [],
      action: { kind: "leave" },
    };
  }
  // The save is on its way: the form closes to the list and stays as a draft; the tab restores
  // it when an effect fails. The secret is carried by the effect and dropped from the state right
  // away; failed()/clearSecrets also clear it.
  return {
    state: {
      ...form,
      editing: null,
      keyInput: null,
      pickInput: null,
      askLeave: false,
      typedKey: undefined,
      typedKeyDestination: undefined,
    },
    effects,
    action: { kind: "submitted" },
  };
}

function reduceEnter(form: ModelFormState, rowId: RowId, data: SettingsData): FormReduceResult {
  if (rowId === "saveTo") {
    if (!canCycleSaveTo(form)) return { state: form, effects: [] };
    return { state: { ...form, pickInput: saveToPicker(form) }, effects: [] };
  }
  if (rowId === "save") return attemptSave(form, data);
  if (rowId === "test") {
    // The Test row follows the same rules as the save: the key re-entry rule and the limit fields.
    const blockers = saveBlockers(form, data);
    if (blockers !== null) {
      return {
        state: { ...form, error: blockers.error, fieldErrors: blockers.fieldErrors },
        effects: [],
      };
    }
    const draft: ModelDraft = { profile: buildProfile(form, data) };
    if (form.typedKey !== undefined) draft.key = form.typedKey;
    return { state: form, effects: [], action: { kind: "test", draft } };
  }
  if (rowId === "removeOverride") {
    return { state: form, effects: [], action: { kind: "removeOverride" } };
  }
  const id = rowId;
  const kind = fieldKind(id);
  if (kind === "secret") {
    return { state: { ...form, keyInput: { text: form.typedKey ?? "" } }, effects: [] };
  }
  if (kind === "pick") {
    return { state: { ...form, pickInput: fieldPicker(form, id) }, effects: [] };
  }
  // text or number: start editing it in place.
  return { state: { ...form, editing: id, editingStart: form.texts[id] ?? "" }, effects: [] };
}

export function reduceForm(form: ModelFormState, key: Key, data: SettingsData): FormReduceResult {
  if (form.keyInput !== null) return reduceKeyInput(form, key);
  if (form.pickInput !== null) return reducePickInput(form, key);
  if (form.editing !== null) return reduceFieldEdit(form, key);
  if (form.askLeave) {
    if (key.name === "char" && key.ch === "y") return { state: form, effects: [], action: { kind: "leave" } };
    if (key.name === "char" && key.ch === "n" || key.name === "escape") {
      return { state: { ...form, askLeave: false }, effects: [] };
    }
    return { state: form, effects: [] };
  }
  if (key.name === "escape") {
    if (formChanged(form)) return { state: { ...form, askLeave: true }, effects: [] };
    return { state: form, effects: [], action: { kind: "leave" } };
  }
  if (key.name === "up" || key.name === "down") {
    const rows = formRows(form);
    const delta = key.name === "up" ? -1 : 1;
    const cursor = Math.min(Math.max(form.cursor + delta, 0), rows.length - 1);
    return { state: { ...form, cursor }, effects: [] };
  }
  if (key.name === "char" && key.ch === "n") {
    // "no key" works only on the key row of a custom server; n again undoes it.
    const rows = formRows(form);
    if (rows[form.cursor] !== "key" || form.backend !== "custom") return { state: form, effects: [] };
    if (form.noKey) return { state: { ...form, noKey: false }, effects: [] };
    const fieldErrors = { ...form.fieldErrors };
    delete fieldErrors.key;
    return {
      state: {
        ...form,
        noKey: true,
        typedKey: undefined,
        typedKeyDestination: undefined,
        retypeRequired: false,
        error: undefined,
        fieldErrors,
      },
      effects: [],
    };
  }
  if (key.name === "enter") {
    const rows = formRows(form);
    const rowId = rows[form.cursor];
    if (rowId === undefined) return { state: form, effects: [] };
    return reduceEnter(form, rowId, data);
  }
  return { state: form, effects: [] };
}

// ---------------------------------------------------------------------------
// The form view
// ---------------------------------------------------------------------------

function span(text: string, style?: Style): Span {
  return style === undefined ? { text } : { text, style };
}

/** The key row's value: its state, never its value. */
function keyValueText(form: ModelFormState, data: SettingsData): string {
  if (form.noKey) return "no key (n to undo)";
  if (form.typedKey !== undefined && !keyRetypeNeeded(form, data)) return "typed (saved with the model)";
  if (keyRetypeNeeded(form, data)) {
    return form.backend === "custom"
      ? "enter it again (the address changed)  (n: no key)"
      : "enter it again (the address changed)";
  }
  const row = data.models.find((r) => r.name === form.rowName);
  const state = row?.key ?? form.keyStateAtOpen;
  const cred = form.origTokenEnv ?? (form.backend === "opencode-go" ? "OPENCODE_API_KEY" : undefined);
  const where = cred !== undefined ? ` (${safeText(cred)})` : "";
  return `${keyStateWord(state)}${where}`;
}

/** The widest label ("Save to" included), so the form reads as a "label  value" table. */
function labelWidth(form: ModelFormState): number {
  let widest = displayWidth("Save to");
  for (const id of form.visible) {
    widest = Math.max(widest, displayWidth(fieldLabel(id)));
  }
  return widest;
}

/** One form row as text, style and whether the view keeps its end when it is too long. */
function rowText(
  form: ModelFormState,
  rowId: RowId,
  focused: boolean,
  data: SettingsData,
): { text: string; style?: Style; endCut: boolean } {
  const pad = labelWidth(form);
  if (rowId === "saveTo") {
    const where = form.saveTo === "shared"
      ? "shared (all repos)"
      : form.source === "shared" ? "only this repo" : "this repo";
    return { text: `${padRight("Save to", pad)}  ${where}`, style: focused ? "bold" : undefined, endCut: false };
  }
  if (rowId === "save") return { text: "Save", style: focused ? "accent" : "bold", endCut: false };
  if (rowId === "test") return { text: "Test", style: focused ? "bold" : undefined, endCut: false };
  if (rowId === "removeOverride") {
    return { text: "Remove the override", style: focused ? "bold" : undefined, endCut: false };
  }
  const id = fieldIdOf(rowId)!;
  const label = padRight(fieldLabel(id), pad);
  if (id === "key") {
    return { text: `${label}  ${keyValueText(form, data)}`, style: focused ? "bold" : undefined, endCut: false };
  }
  const kind = fieldKind(id);
  if (kind === "pick") {
    return {
      text: `${label}  ${safeText(form.picks[id] ?? "")}`,
      style: focused ? "bold" : undefined,
      endCut: false,
    };
  }
  // A text field longer than the terminal shows its end, with a leading "…".
  return { text: `${label}  ${safeText(form.texts[id] ?? "")}`, style: focused ? "bold" : undefined, endCut: true };
}

/** A rendered form row: one pre-built line (an editing row or a dimmed note), or text cut at its end or start. */
type RenderedRow =
  | { kind: "spans"; line: Line }
  | { kind: "text"; text: string; style?: Style; endCut: boolean };

/**
 * The form: the name and backend (shown, not edited), the visible fields as a "label  value"
 * table, the action rows, field errors under their row, the typed key as bullets only, and the
 * leave question. Hint lines live in the footer, not the body.
 */
export function formView(
  form: ModelFormState,
  data: SettingsData,
  size: { width: number; height: number },
): Line[] {
  const width = Math.max(1, Math.floor(size.width));
  const height = Math.max(0, Math.floor(size.height));
  if (height <= 0) return [];
  const rows = formRows(form);
  const header: Line[] = [
    [span(`Edit model '${safeText(form.rowName)}'`, "bold")],
    [span(`name: ${safeText(form.rowName)}   backend: ${safeText(form.backend)}`, "dim")],
  ];
  const messages: Line[] = [];
  if (form.error !== undefined) {
    for (const part of wrap(safeText(form.error), width).slice(0, 2)) messages.push([span(part, "err")]);
  }
  if (form.askLeave) {
    messages.push([span("Unsaved changes. y leave, n stay.", "warn")]);
  }
  const rowLines: RenderedRow[] = [];
  let cursorLine = 0;
  rows.forEach((rowId, i) => {
    const focused = i === form.cursor;
    const marker = focused ? "▸ " : "  ";
    const fieldId = fieldIdOf(rowId);
    if (fieldId !== undefined && form.editing === fieldId && (fieldKind(fieldId) === "text" || fieldKind(fieldId) === "number")) {
      // While editing, the shared text line: the END of a long text and the insertion mark. The
      // padded label plus one space keeps the value in its column, as in the rest of the table.
      rowLines.push({
        kind: "spans",
        line: [
          span(marker),
          ...textLine(padRight(fieldLabel(fieldId), labelWidth(form)) + " ", form.texts[fieldId] ?? "", Math.max(1, width - 2)),
        ],
      });
    } else if (fieldId !== undefined && fieldKind(fieldId) === "number" && (form.texts[fieldId] ?? "") === "") {
      // An unset number field, not editing: "Empty = default", dimmed, cut at a narrow width.
      const labelPart = `${marker}${padRight(fieldLabel(fieldId), labelWidth(form))}  `;
      rowLines.push({
        kind: "spans",
        line: [
          span(labelPart, focused ? "bold" : undefined),
          span(truncate("Empty = default", Math.max(1, width - displayWidth(labelPart))), "dim"),
        ],
      });
    } else {
      const row = rowText(form, rowId, focused, data);
      rowLines.push({ kind: "text", text: marker + row.text, style: row.style, endCut: row.endCut });
    }
    if (focused) cursorLine = rowLines.length - 1;
    const error = fieldId !== undefined ? form.fieldErrors[fieldId] : undefined;
    if (error !== undefined) {
      for (const part of wrap(safeText(error), width).slice(0, 2)) {
        rowLines.push({ kind: "text", text: `  ${part}`, style: "err", endCut: false });
      }
    }
  });
  // The masked key input keeps two lines, an open picker keeps its label plus its list.
  const reserved = (form.keyInput !== null ? 2 : 0)
    + (form.pickInput !== null ? form.pickInput.options.length + 1 : 0);
  const budget = Math.max(0, height - header.length - messages.length - reserved);
  let start = 0;
  if (rowLines.length > budget) {
    start = Math.min(Math.max(cursorLine - Math.floor(budget / 2), 0), Math.max(0, rowLines.length - budget));
  }
  const lines: Line[] = [...header, ...messages];
  for (const row of rowLines.slice(start, start + budget)) {
    if (row.kind === "spans") {
      lines.push(row.line);
      continue;
    }
    const shown = row.endCut ? cutEnd(row.text, width) : truncate(row.text, width);
    lines.push([span(shown, row.style)]);
  }
  if (form.pickInput !== null) {
    const picker = form.pickInput;
    const label = picker.row === "saveTo" ? "Save to" : fieldLabel(fieldIdOf(picker.row)!);
    lines.push([span(`${label}:`, "dim")]);
    picker.options.forEach((option, i) => {
      const focused = i === picker.at;
      lines.push([
        span(focused ? "▸ " : "  ", focused ? "accent" : undefined),
        span(truncate(option.label, width), focused ? "bold" : undefined),
      ]);
    });
  }
  if (form.keyInput !== null) {
    lines.push(maskedLine("Key (never shown): ", form.keyInput.text, width));
    if (form.keyInput.error !== undefined) lines.push([span(safeText(form.keyInput.error), "err")]);
  }
  return lines.slice(0, height);
}

/** Cut a line to `width` columns keeping its END, with a leading "…" when anything is cut. */
function cutEnd(text: string, width: number): string {
  if (displayWidth(text) <= width) return text;
  if (width <= 1) return "…";
  const chars = Array.from(text);
  let kept = "";
  let w = 0;
  for (let i = chars.length - 1; i >= 0; i--) {
    const cw = displayWidth(chars[i]!);
    if (w + cw > width - 1) break;
    kept = chars[i]! + kept;
    w += cw;
  }
  return "…" + kept;
}