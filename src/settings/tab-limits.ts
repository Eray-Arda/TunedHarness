import { configSchema } from "../config.js";
import { displayWidth, padRight, truncate, wrap } from "../text.js";
import { safeText, type Line, type Span, type Style } from "../watch-format.js";
import type { Key } from "../watch-state.js";
import { checkReduce, checkView, editText, textLine, type TextField } from "./fields.js";
import type { ConfigEdit, Effect, Mode, SettingsData, Tab } from "./types.js";

/**
 * The Limits tab: one grouped table of the repo config's scalar keys. Enter edits a row in place; an emptied
 * field returns to its default (deletes the key); a mode switch asks first. Every edit emits one
 * `edit` effect against the repo config with the value the user was looking at as `expect`.
 */

export type LimitsRowKind = "int" | "number" | "bool" | "text" | "list" | "events" | "mode";

export interface LimitsRow {
  group: string;
  /** Plain words, as in the spec ("parallel helpers", "time limit", ...); the unit follows the value. */
  label: string;
  /** Path to the key in the repo config; empty for the mode row (not a config key). */
  path: string[];
  kind: LimitsRowKind;
  /** True for the commands that run outside the sandbox (notify, teardown). */
  unsandboxed?: boolean;
  /** Unit shown after the value ("minutes", "days", ...). */
  unit?: string;
  /** What an unset value with no schema default shows ("no cap", "none"). */
  unsetText?: string;
}

/** The row table. The coverage test compares these paths with `configSchema`. */
export const limitsRows: LimitsRow[] = [
  { group: "Helpers", label: "parallel helpers", path: ["maxParallel"], kind: "int" },
  { group: "Helpers", label: "time limit", path: ["helper", "timeoutMinutes"], kind: "number", unit: "minutes" },
  { group: "Helpers", label: "stall limit", path: ["helper", "stallMinutes"], kind: "number", unit: "minutes" },
  { group: "Helpers", label: "turn cap", path: ["helper", "maxTurns"], kind: "int", unsetText: "no cap" },
  { group: "Helpers", label: "budget cap", path: ["helper", "maxBudgetUsd"], kind: "number", unsetText: "none" },
  { group: "Helpers", label: "web access", path: ["helper", "web"], kind: "bool" },
  { group: "Helpers", label: "allowed domains", path: ["helper", "allowedDomains"], kind: "list" },
  { group: "Helpers", label: "local ports", path: ["helper", "allowLocalBinding"], kind: "bool" },
  { group: "Checks", label: "command", path: ["verify", "command"], kind: "text" },
  { group: "Checks", label: "time limit", path: ["verify", "timeoutMinutes"], kind: "number", unit: "minutes" },
  { group: "Checks", label: "before merge", path: ["verify", "preMerge"], kind: "bool" },
  { group: "Checks", label: "after merge", path: ["verify", "postMerge"], kind: "bool" },
  { group: "Checks", label: "second run", path: ["verify", "secondRun"], kind: "bool" },
  { group: "Checks", label: "cache", path: ["verify", "cache"], kind: "bool" },
  { group: "Checks", label: "find tests", path: ["detectTests"], kind: "bool" },
  { group: "Notifications", label: "command", path: ["notify", "command"], kind: "text", unsandboxed: true },
  { group: "Notifications", label: "events", path: ["notify", "on"], kind: "events" },
  { group: "Notifications", label: "time limit", path: ["notify", "timeoutSeconds"], kind: "number", unit: "seconds" },
  { group: "Worktrees", label: "setup", path: ["worktree", "setup"], kind: "text" },
  { group: "Worktrees", label: "teardown", path: ["worktree", "teardown"], kind: "text", unsandboxed: true },
  { group: "Worktrees", label: "linked paths", path: ["worktree", "link"], kind: "list" },
  { group: "Worktrees", label: "copied paths", path: ["worktree", "copy"], kind: "list" },
  { group: "Worktrees", label: "days to keep", path: ["worktree", "retainDays"], kind: "number", unit: "days", unsetText: "none" },
  { group: "Mode", label: "mode", path: [], kind: "mode" },
];

/** The `notify.on` choices: the config schema's enum values. A test checks these match the schema. */
export const NOTIFY_EVENTS = ["done", "failed", "stalled"] as const;

/** One open edit form: a text field (int/number/text/list) or a checkbox list (events). */
export interface LimitsForm {
  rowIndex: number;
  kind: "field" | "checks";
  field: TextField;
  ticked: string[];
  checkCursor: number;
  /** Shown in the form: a multiline command or another "edited in the file" note. */
  note?: string;
  /** Validation or parse message, under the field. */
  error?: string;
  /** A stored multiline command is read-only here, so a save can never flatten it. */
  readOnly?: boolean;
}

/** One open confirmation: a mode switch or removing a whole section. */
export interface LimitsQuestion {
  rowIndex: number;
  kind: "mode" | "deleteSection";
  title: string;
  detail: string;
  /** Target mode for a mode question. */
  mode?: Mode;
  /** Section path for a delete question (["verify"] / ["notify"]). */
  section?: string[];
}

export interface LimitsState {
  cursor: number;
  /** Inline list message ("set a command first", "edited in the file only", a schema error). */
  notice?: string;
  form?: LimitsForm;
  question?: LimitsQuestion;
  /** The form as it was when last submitted, so `failed` can reopen it with the typed text. */
  draft?: { rowIndex: number; form: LimitsForm };
}

function span(text: string, style?: Style): Span {
  return style === undefined ? { text } : { text, style };
}

/** Own-property lookup in plain YAML-derived data; undefined when the path is absent. */
function valueAtPath(raw: unknown, path: string[]): unknown {
  let current: unknown = raw;
  for (const segment of path) {
    if (current === null || current === undefined || typeof current !== "object") return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

/** Deep copy of plain YAML-derived data (objects, arrays, primitives). */
function clonePlain(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(clonePlain);
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) out[key] = clonePlain(child);
    return out;
  }
  return value;
}

/** A copy of `raw` with `path` set to `value` (undefined deletes the key), for schema validation. */
function withEdit(raw: unknown, path: string[], value: unknown): unknown {
  const root = clonePlain(raw);
  if (root === null || typeof root !== "object" || Array.isArray(root)) return root;
  let current = root as Record<string, unknown>;
  for (let i = 0; i < path.length - 1; i++) {
    const next = current[path[i]!];
    if (next !== null && typeof next === "object" && !Array.isArray(next)) {
      current = next as Record<string, unknown>;
    } else {
      const created: Record<string, unknown> = {};
      current[path[i]!] = created;
      current = created;
    }
  }
  const last = path[path.length - 1]!;
  if (value === undefined) delete current[last];
  else current[last] = value;
  return root;
}

/**
 * Validate a candidate value for `path` by rebuilding the raw config in memory and running the
 * whole schema over it, so no range is duplicated by hand. Returns the schema's own message for
 * that path (or the first issue when none matches), or undefined when the candidate is valid.
 */
function validateCandidate(raw: unknown, path: string[], value: unknown): string | undefined {
  const parsed = configSchema.safeParse(withEdit(raw, path, value));
  if (parsed.success) return undefined;
  const issues = parsed.error.issues;
  const target = path.join(".");
  const pathOf = (issue: (typeof issues)[number]): string =>
    Array.isArray(issue.path) ? issue.path.map(String).join(".") : String(issue.path);
  for (const issue of issues) {
    if (pathOf(issue) === target) return issue.message;
  }
  for (const issue of issues) {
    const p = pathOf(issue);
    if (p.startsWith(`${target}.`) || target.startsWith(`${p}.`)) return issue.message;
  }
  return issues[0]?.message ?? "Invalid value";
}

/**
 * The text a field opens with: the raw value when the key is set, else empty. An unset key opens
 * empty (not with its default) so pressing enter without typing never writes the default into the
 * file; the hint under the field says what emptying does.
 */
function prefillText(row: LimitsRow, data: SettingsData): string {
  const raw = valueAtPath(data.rawRepo, row.path);
  if (raw === undefined) return "";
  if (Array.isArray(raw)) return raw.map(String).join(", ");
  return String(raw);
}

function isSectionCommand(row: LimitsRow): boolean {
  return (row.path[0] === "verify" || row.path[0] === "notify") && row.path[1] === "command";
}

/** The group's name in the singular, for the section questions ("Checks" -> "check"). */
function sectionName(group: string): string {
  return group.toLowerCase().replace(/s$/, "");
}

/** True when `a` and `b` are the same value: arrays compare as sets, primitives with ===. */
function sameValue(a: unknown, b: unknown): boolean {
  if (Array.isArray(a) && Array.isArray(b)) {
    const sa = a.map(String).sort();
    const sb = b.map(String).sort();
    return sa.length === sb.length && sa.every((v, i) => v === sb[i]);
  }
  return a === b;
}

/**
 * The value a row takes when its key is absent: the schema's default. For a verify/notify row the
 * probe carries that section's (required) command so the section parses; required command keys have
 * no default and are handled by callers before this matters.
 */
function rowDefault(row: LimitsRow): unknown {
  const section = row.path[0];
  const probe = section === "verify" || section === "notify" ? { [section]: { command: "probe" } } : {};
  return valueAtPath(configSchema.parse(probe), row.path);
}

/** Format a default value for the "Empty = default (...)" hint, with the row's unit. */
function formatDefault(row: LimitsRow, def: unknown): string {
  if (row.kind === "list") {
    const items = Array.isArray(def) ? def : [];
    return items.length === 0 ? "none" : items.map(String).join(", ");
  }
  if (row.kind === "text") return String(def);
  const num = String(Number(def));
  return row.unit !== undefined ? `${num} ${row.unit}` : num;
}

/**
 * What emptying the field does, shown under it: the default the key returns to, or that the key is
 * removed. Undefined for rows with no field (bool, events, mode).
 */
function emptyHint(row: LimitsRow): string | undefined {
  if (row.kind === "bool" || row.kind === "events" || row.kind === "mode") return undefined;
  if (isSectionCommand(row)) return "Empty = remove the section";
  const def = rowDefault(row);
  if (def !== undefined && !(Array.isArray(def) && def.length === 0)) {
    return `Empty = default (${formatDefault(row, def)})`;
  }
  return `Empty = ${row.unsetText ?? "none"}`;
}

/** True when the verify/notify section exists (its command is set). */
function sectionPresent(data: SettingsData, section: string): boolean {
  return valueAtPath(data.config, [section]) !== undefined;
}

/** The list value text for a row, including "(default)", "none"/"no cap" and "set a command first". */
function rowValueText(row: LimitsRow, data: SettingsData): string {
  if (row.kind === "mode") return data.mode ?? "unknown";
  const section = row.path[0];
  if ((section === "verify" || section === "notify") && row.path[1] !== "command" && !sectionPresent(data, section)) {
    return "set a command first";
  }
  const effective = valueAtPath(data.config, row.path);
  const isSet = valueAtPath(data.rawRepo, row.path) !== undefined;
  if (row.kind === "bool") {
    if (effective === undefined) return row.unsetText ?? "none";
    const text = effective ? "yes" : "no";
    return isSet ? text : `${text} (default)`;
  }
  if (row.kind === "list" || row.kind === "events") {
    const items = Array.isArray(effective) ? (effective as unknown[]) : [];
    const text = items.length === 0 ? "none" : items.map(String).join(", ");
    return isSet ? text : `${text} (default)`;
  }
  if (row.kind === "text") {
    if (effective === undefined) return "none";
    const text = String(effective);
    if (text.includes("\n")) return `${text.split("\n")[0]}…`;
    return text;
  }
  // int / number
  if (effective === undefined) return row.unsetText ?? "none";
  const numText = String(Number(effective));
  const withUnit = row.unit !== undefined ? `${numText} ${row.unit}` : numText;
  return isSet ? withUnit : `${withUnit} (default)`;
}

// ---------------------------------------------------------------------------
// Opening forms and questions
// ---------------------------------------------------------------------------

function openFieldForm(state: LimitsState, rowIndex: number, row: LimitsRow, data: SettingsData): LimitsState {
  const form: LimitsForm = {
    rowIndex,
    kind: "field",
    field: { text: prefillText(row, data) },
    ticked: [],
    checkCursor: 0,
  };
  return { ...state, form, notice: undefined, draft: undefined };
}

function openReadOnlyForm(state: LimitsState, rowIndex: number, row: LimitsRow, stored: string): LimitsState {
  const form: LimitsForm = {
    rowIndex,
    kind: "field",
    field: { text: stored.split("\n")[0] ?? "" },
    ticked: [],
    checkCursor: 0,
    note: "This command has several lines; edit it in the file.",
    readOnly: true,
  };
  return { ...state, form, notice: undefined, draft: undefined };
}

function openChecksForm(state: LimitsState, rowIndex: number, data: SettingsData): LimitsState {
  const row = limitsRows[rowIndex]!;
  const raw = valueAtPath(data.rawRepo, row.path);
  const effective = valueAtPath(data.config, row.path);
  const current = Array.isArray(raw)
    ? raw.map(String)
    : Array.isArray(effective)
      ? effective.map(String)
      : [];
  const form: LimitsForm = {
    rowIndex,
    kind: "checks",
    field: { text: "" },
    ticked: current,
    checkCursor: 0,
  };
  return { ...state, form, notice: undefined, draft: undefined };
}

function openModeQuestion(state: LimitsState, rowIndex: number, data: SettingsData): LimitsState {
  const target: Mode = data.mode === "autonomous" ? "supervised" : "autonomous";
  const detail = target === "autonomous"
    ? "All harness tools are pre-approved; the orchestrator acts on its own."
    : "dispatch, followUp, message, merge, revert and cancel each need your approval.";
  const question: LimitsQuestion = {
    rowIndex,
    kind: "mode",
    title: `Switch to ${target}?`,
    detail,
    mode: target,
  };
  return { ...state, question, notice: undefined, draft: undefined };
}

function openDeleteQuestion(state: LimitsState, rowIndex: number, row: LimitsRow, data: SettingsData): LimitsState {
  const section = row.path[0]!;
  // Name what actually goes: the group's other rows that are set in the file.
  const gone = limitsRows
    .filter((r) => r.path[0] === section && r.path[1] !== "command" && valueAtPath(data.rawRepo, r.path) !== undefined)
    .map((r) => r.label);
  const detail = gone.length > 0
    ? `This also removes: ${gone.join(", ")}.`
    : "This removes the command.";
  const question: LimitsQuestion = {
    rowIndex,
    kind: "deleteSection",
    title: `Remove the ${sectionName(row.group)} command?`,
    detail,
    section: [section],
  };
  return { ...state, question, notice: undefined, form: undefined, draft: undefined };
}

// ---------------------------------------------------------------------------
// Reducers
// ---------------------------------------------------------------------------

function toggleBool(state: LimitsState, row: LimitsRow, data: SettingsData): { state: LimitsState; effects: Effect[] } {
  const section = row.path[0];
  if ((section === "verify" || section === "notify") && row.path[1] !== "command" && !sectionPresent(data, section)) {
    return { state: { ...state, notice: "set a command first" }, effects: [] };
  }
  const effective = valueAtPath(data.config, row.path);
  const next = effective !== true;
  const error = validateCandidate(data.rawRepo, row.path, next);
  if (error !== undefined) return { state: { ...state, notice: error }, effects: [] };
  const edit: ConfigEdit = { path: row.path, value: next, expect: { value: valueAtPath(data.rawRepo, row.path) } };
  return {
    state: { ...state, notice: undefined },
    effects: [{ type: "edit", target: "repo", edits: [edit], done: `Saved ${row.group}: ${row.label}` }],
  };
}

function submitField(
  state: LimitsState,
  form: LimitsForm,
  row: LimitsRow,
  data: SettingsData,
): { state: LimitsState; effects: Effect[] } {
  const text = form.field.text.trim();
  const rawValue = valueAtPath(data.rawRepo, row.path);
  if (text === "") {
    // An emptied field deletes the key; a section command asks first and removes the whole section.
    if (isSectionCommand(row)) return { state: openDeleteQuestion(state, form.rowIndex, row, data), effects: [] };
    if (rawValue === undefined) return { state: { ...state, form: undefined }, effects: [] }; // already absent
    const error = validateCandidate(data.rawRepo, row.path, undefined);
    if (error !== undefined) return { state: { ...state, form: { ...form, error } }, effects: [] };
    const edit: ConfigEdit = { path: row.path, value: undefined, expect: { value: rawValue } };
    return {
      state: { ...state, form: undefined, draft: { rowIndex: form.rowIndex, form } },
      effects: [{ type: "edit", target: "repo", edits: [edit], done: `Removed ${row.group}: ${row.label}` }],
    };
  }
  let value: unknown;
  if (row.kind === "int") {
    if (!/^[+-]?\d+$/.test(text)) return { state: { ...state, form: { ...form, error: "Enter a whole number" } }, effects: [] };
    value = parseInt(text, 10);
  } else if (row.kind === "number") {
    const n = Number(text);
    if (!Number.isFinite(n)) return { state: { ...state, form: { ...form, error: "Enter a number" } }, effects: [] };
    value = n;
  } else if (row.kind === "text") {
    value = text;
  } else if (row.kind === "list") {
    value = text.split(",").map((s) => s.trim()).filter((s) => s !== "");
  } else {
    return { state, effects: [] };
  }
  // Nothing changed (same value as in the file): close the form, emit nothing.
  if (sameValue(value, rawValue)) return { state: { ...state, form: undefined }, effects: [] };
  const error = validateCandidate(data.rawRepo, row.path, value);
  if (error !== undefined) return { state: { ...state, form: { ...form, error } }, effects: [] };
  const edit: ConfigEdit = { path: row.path, value, expect: { value: rawValue } };
  return {
    state: { ...state, form: undefined, draft: { rowIndex: form.rowIndex, form } },
    effects: [{ type: "edit", target: "repo", edits: [edit], done: `Saved ${row.group}: ${row.label}` }],
  };
}

function submitChecks(
  state: LimitsState,
  form: LimitsForm,
  row: LimitsRow,
  data: SettingsData,
): { state: LimitsState; effects: Effect[] } {
  const value = NOTIFY_EVENTS.filter((event) => form.ticked.includes(event));
  const rawValue = valueAtPath(data.rawRepo, row.path);
  // Nothing changed (the ticked events are what the config already has, including when they come
  // from the default): close the form, emit nothing.
  if (sameValue(value, valueAtPath(data.config, row.path))) return { state: { ...state, form: undefined }, effects: [] };
  const error = validateCandidate(data.rawRepo, row.path, value);
  if (error !== undefined) return { state: { ...state, form: { ...form, error } }, effects: [] };
  const edit: ConfigEdit = { path: row.path, value, expect: { value: rawValue } };
  return {
    state: { ...state, form: undefined, draft: { rowIndex: form.rowIndex, form } },
    effects: [{ type: "edit", target: "repo", edits: [edit], done: `Saved ${row.group}: ${row.label}` }],
  };
}

function reduceList(state: LimitsState, key: Key, data: SettingsData): { state: LimitsState; effects: Effect[] } {
  if (key.name === "up" || key.name === "down") {
    const delta = key.name === "up" ? -1 : 1;
    const cursor = Math.min(Math.max(state.cursor + delta, 0), limitsRows.length - 1);
    return { state: { ...state, cursor, notice: undefined }, effects: [] };
  }
  const row = limitsRows[state.cursor]!;
  if (row.kind === "bool" && (key.name === "enter" || (key.name === "char" && key.ch === " "))) {
    return toggleBool(state, row, data);
  }
  if (key.name !== "enter") return { state, effects: [] };
  if (row.kind === "mode") return { state: openModeQuestion(state, state.cursor, data), effects: [] };
  const section = row.path[0];
  if ((section === "verify" || section === "notify") && row.path[1] !== "command" && !sectionPresent(data, section)) {
    return { state: { ...state, notice: "set a command first" }, effects: [] };
  }
  if (row.kind === "list") {
    const stored = valueAtPath(data.rawRepo, row.path);
    const items = Array.isArray(stored) ? (stored as unknown[]) : [];
    if (items.some((item) => String(item).includes(","))) {
      return { state: { ...state, notice: "edited in the file only" }, effects: [] };
    }
    return { state: openFieldForm(state, state.cursor, row, data), effects: [] };
  }
  if (row.kind === "text") {
    const stored = valueAtPath(data.rawRepo, row.path);
    if (typeof stored === "string" && stored.includes("\n")) {
      return { state: openReadOnlyForm(state, state.cursor, row, stored), effects: [] };
    }
    return { state: openFieldForm(state, state.cursor, row, data), effects: [] };
  }
  if (row.kind === "events") return { state: openChecksForm(state, state.cursor, data), effects: [] };
  return { state: openFieldForm(state, state.cursor, row, data), effects: [] };
}

function reduceForm(state: LimitsState, key: Key, data: SettingsData): { state: LimitsState; effects: Effect[] } {
  const form = state.form!;
  const row = limitsRows[form.rowIndex]!;
  if (form.kind === "checks") {
    if (key.name === "up" || key.name === "down") {
      const delta = key.name === "up" ? -1 : 1;
      const checkCursor = Math.min(Math.max(form.checkCursor + delta, 0), NOTIFY_EVENTS.length - 1);
      return { state: { ...state, form: { ...form, checkCursor } }, effects: [] };
    }
    if (key.name === "char" && key.ch === " ") {
      const r = checkReduce(form.ticked, form.checkCursor, key, [...NOTIFY_EVENTS]);
      return { state: { ...state, form: { ...form, ticked: r.ticked, checkCursor: r.cursor } }, effects: [] };
    }
    if (key.name === "enter") {
      if (form.ticked.length === 0) {
        return { state: { ...state, form: { ...form, error: "Tick at least one event" } }, effects: [] };
      }
      return submitChecks(state, form, row, data);
    }
    if (key.name === "escape") return { state: { ...state, form: undefined }, effects: [] };
    return { state, effects: [] };
  }
  if (form.readOnly !== true) {
    const edited = editText(form.field, key);
    if (edited !== undefined) {
      return { state: { ...state, form: { ...form, field: edited, error: undefined } }, effects: [] };
    }
  }
  if (key.name === "enter") {
    if (form.readOnly === true) return { state: { ...state, form: undefined }, effects: [] };
    return submitField(state, form, row, data);
  }
  if (key.name === "escape") return { state: { ...state, form: undefined }, effects: [] };
  return { state, effects: [] };
}

function reduceQuestion(state: LimitsState, key: Key, data: SettingsData): { state: LimitsState; effects: Effect[] } {
  const question = state.question!;
  if (key.name === "char" && (key.ch === "y" || key.ch === "Y")) {
    if (question.kind === "mode" && question.mode !== undefined) {
      return { state: { ...state, question: undefined }, effects: [{ type: "setMode", mode: question.mode }] };
    }
    if (question.kind === "deleteSection" && question.section !== undefined) {
      const error = validateCandidate(data.rawRepo, question.section, undefined);
      if (error !== undefined) return { state: { ...state, question: undefined, notice: error }, effects: [] };
      const section = question.section[0]!;
      const group = limitsRows.find((r) => r.path[0] === section)?.group ?? section;
      const edit: ConfigEdit = {
        path: question.section,
        value: undefined,
        expect: { value: valueAtPath(data.rawRepo, question.section) },
      };
      return {
        state: { ...state, question: undefined },
        effects: [{ type: "edit", target: "repo", edits: [edit], done: `Removed the ${sectionName(group)} command` }],
      };
    }
    return { state: { ...state, question: undefined }, effects: [] };
  }
  if (key.name === "char" && (key.ch === "n" || key.ch === "N")) {
    return { state: { ...state, question: undefined }, effects: [] };
  }
  if (key.name === "escape") return { state: { ...state, question: undefined }, effects: [] };
  return { state, effects: [] };
}

// ---------------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------------

interface ListEntry {
  kind: "heading" | "row";
  name?: string;
  index?: number;
}

function listEntries(): ListEntry[] {
  const entries: ListEntry[] = [];
  let lastGroup: string | undefined;
  limitsRows.forEach((row, index) => {
    if (row.group !== lastGroup) {
      entries.push({ kind: "heading", name: row.group });
      lastGroup = row.group;
    }
    entries.push({ kind: "row", index });
  });
  return entries;
}

function viewList(state: LimitsState, data: SettingsData, width: number, height: number): Line[] {
  const lines: Line[] = [];
  // The notice goes on top so it stays visible even when the list fills the screen.
  if (state.notice !== undefined) lines.push([span(safeText(state.notice), "warn")]);
  const budget = height - lines.length;
  const entries = listEntries();
  const cursorEntry = entries.findIndex((e) => e.kind === "row" && e.index === state.cursor);
  let start = 0;
  if (entries.length > budget && cursorEntry >= 0) {
    start = Math.max(0, Math.min(cursorEntry - Math.floor(budget / 2), entries.length - budget));
  }
  const shown = entries.slice(start, start + budget);
  const maxLabel = Math.max(...limitsRows.map((r) => displayWidth(r.label)));
  // Alignment is decided once for the whole list: the longest label plus 12 columns of value must
  // fit (indent + marker + gap take 6), or no row aligns. Deciding per row mixes aligned and
  // unaligned rows on a narrow terminal, which reads as broken.
  const aligned = maxLabel + 12 + 6 <= width;
  for (const entry of shown) {
    if (entry.kind === "heading") {
      lines.push([span(safeText(entry.name ?? ""), "bold")]);
      continue;
    }
    const row = limitsRows[entry.index!]!;
    const focused = entry.index === state.cursor;
    const marker = focused ? "▸ " : "  ";
    const label = safeText(row.label);
    // The columns left for the value: after indent, marker, label and the two-space gap.
    const valueRoom = Math.max(1, width - 6 - (aligned ? maxLabel : displayWidth(label)));
    let value = safeText(rowValueText(row, data));
    if (row.unsandboxed === true) {
      const suffix = "  runs outside the sandbox";
      if (displayWidth(value) + displayWidth(suffix) <= valueRoom) value += suffix;
    }
    value = truncate(value, valueRoom);
    lines.push([
      span("  "),
      span(marker, focused ? "accent" : undefined),
      span(aligned ? padRight(label, maxLabel) : label, focused ? "bold" : undefined),
      span("  "),
      span(value, focused ? undefined : "dim"),
    ]);
  }
  return lines.slice(0, height);
}

function viewForm(form: LimitsForm, width: number, height: number): Line[] {
  const row = limitsRows[form.rowIndex]!;
  const lines: Line[] = [[span(`${row.group}: ${row.label}`, "bold")]];
  if (row.unsandboxed === true) lines.push([span("runs outside the sandbox", "dim")]);
  if (form.kind === "checks") {
    lines.push(...checkView(form.ticked, form.checkCursor, [...NOTIFY_EVENTS], width));
  } else {
    // textLine shows the END of a long field (where typing happens), never wider than the screen.
    lines.push(textLine(row.label, form.field.text, width));
    const hint = emptyHint(row);
    if (hint !== undefined) lines.push([span(safeText(hint), "dim")]);
  }
  if (form.error !== undefined) lines.push([span(safeText(form.error), "err")]);
  if (form.note !== undefined) lines.push([span(safeText(form.note), "dim")]);
  return lines.slice(0, height);
}

function viewQuestion(question: LimitsQuestion, width: number, height: number): Line[] {
  const lines: Line[] = [[span(safeText(question.title), "bold")]];
  for (const part of wrap(safeText(question.detail), Math.max(1, width))) {
    lines.push([span(part)]);
  }
  // The y/n/esc keys belong to the footer hints; the body does not repeat them.
  return lines.slice(0, height);
}

export const limitsTab: Tab<LimitsState> = {
  id: "limits",
  title: "Limits",
  needsRepo: true,

  init(): LimitsState {
    return { cursor: 0 };
  },

  /** Keeps the selection and any open form or question across a reload. */
  refresh(state: LimitsState, _data: SettingsData): LimitsState {
    const cursor = Math.min(Math.max(state.cursor, 0), limitsRows.length - 1);
    return { ...state, cursor };
  },

  reduce(state: LimitsState, key: Key, data: SettingsData): { state: LimitsState; effects: Effect[] } {
    if (state.form !== undefined) return reduceForm(state, key, data);
    // On the list or a question no form is being submitted, so a draft from an earlier submit is
    // stale; drop it so a later failed() cannot reopen the wrong form.
    const base = state.draft !== undefined ? { ...state, draft: undefined } : state;
    if (state.question !== undefined) return reduceQuestion(base, key, data);
    return reduceList(base, key, data);
  },

  /** True while a field or a question is open: tab switching is off. */
  busy(state: LimitsState): boolean {
    return state.form !== undefined || state.question !== undefined;
  },

  view(state: LimitsState, data: SettingsData, size: { width: number; height: number }): Line[] {
    const width = Math.max(1, Math.floor(size.width));
    const height = Math.max(0, Math.floor(size.height));
    if (height <= 0) return [];
    if (state.form !== undefined) return viewForm(state.form, width, height);
    if (state.question !== undefined) return viewQuestion(state.question, width, height);
    return viewList(state, data, width, height);
  },

  hints(state: LimitsState): string[] {
    if (state.form !== undefined) {
      if (state.form.readOnly === true) return ["enter or esc back"];
      return state.form.kind === "checks"
        ? ["space toggle  enter save  esc back"]
        : ["enter save  esc back"];
    }
    if (state.question !== undefined) return ["y yes  n no  esc back"];
    // Longest first: the full action list, then the same without row movement, then the shortest.
    // "tab next tab" stays in the longer hints; "space toggle" joins the longest hint only when the
    // selected row is a yes/no row.
    const row = limitsRows[state.cursor];
    const longest = row !== undefined && row.kind === "bool"
      ? "enter edit  space toggle  up/down move  tab next tab  esc quit"
      : "enter edit  up/down move  tab next tab  esc quit";
    return [longest, "enter edit  tab next tab  esc quit", "enter edit  esc quit"];
  },

  /**
   * A failed effect reopens the submitted form with the typed text, except when the file changed
   * outside (CHANGED): then the form returns to the list, which shows the reloaded value. The
   * message is not put into the form: the shell already shows it in red above the footer, so
   * showing it here too would duplicate it. `form.error` stays for the tab's own validation
   * messages.
   */
  failed(state: LimitsState, _message: string, _data: SettingsData, code?: string): LimitsState {
    if (code === "CHANGED") {
      return { ...state, form: undefined, question: undefined, draft: undefined };
    }
    if (state.draft !== undefined) {
      return { ...state, form: { ...state.draft.form }, question: undefined };
    }
    return { ...state, form: undefined, question: undefined };
  },
};