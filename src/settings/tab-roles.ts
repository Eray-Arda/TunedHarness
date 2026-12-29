import { EFFORT_LEVELS, roleFindings, type HarnessConfig, type Profile } from "../config.js";
import { displayWidth, padRight, truncate, wrap } from "../text.js";
import { safeText, type Line, type Span, type Style } from "../watch-format.js";
import type { Key } from "../watch-state.js";
import { editText, initialPick, pickReduce, pickView, type PickList, type TextField } from "./fields.js";
import type { Effect, SettingsData, Tab } from "./types.js";

/**
 * The Roles tab: one row per role (role, model, effort, read-only, findings), a row form that
 * edits a role's model, effort, read-only, findings and instructions, and add/delete. Every
 * confirmed change is saved at once as a single `edit` effect against the repo config, carrying
 * only that key's path and the raw value the user was looking at as `expect`.
 *
 * Inheritance follows the code that launches a helper (src/config.ts): effort is the role's, else
 * the model's, else "high" (`resolveEffort`); findings are the role's, else the read-only default
 * (`roleFindings`); read-only has no inheritance source. Whether a key is set in the file is read
 * from `data.rawRepo`, which is also where each edit's `expect` value comes from.
 */

type RoleEntry = HarnessConfig["roles"][string];

/** The open form or question; `undefined` means the list screen. */
export type RolesOpen =
  | { kind: "edit"; role: string; row: number }
  | { kind: "instructions"; role: string; field: TextField }
  | { kind: "model-pick"; role: string; pick: PickList }
  | { kind: "effort-pick"; role: string; cursor: number }
  | { kind: "add-name"; field: TextField }
  | { kind: "add-model"; name: string; pick: PickList }
  | { kind: "confirm-delete"; role: string };

/** The screens a submit leaves behind as a draft: the instructions field and the new role's picker. */
export type RolesDraft = Extract<RolesOpen, { kind: "instructions" } | { kind: "add-model" }>;

export interface RolesState {
  /** The selected role, by name; survives `refresh`. */
  selected?: string;
  /** The open form or question; `undefined` on the list screen. */
  open?: RolesOpen;
  /**
   * The screen a submit left behind while its save runs. `failed()` restores it with everything
   * typed; `refresh()` keeps it, because it runs before `failed()`; a key handled on another
   * screen drops it.
   */
  draft?: RolesDraft;
  /** One-line message on the list (a refusal, or "no models yet"); the next key clears it. */
  notice?: string;
}

/** The row form's rows, in order. */
const EDIT_ROWS = ["Model", "Effort", "Read-only", "Findings", "Instructions"] as const;
const LAST_ROW = EDIT_ROWS.length - 1;

/**
 * The rows `x` can clear back to the inherited value: Effort (1), Read-only (2) and Findings (3),
 * with their config key and the label the status line uses.
 */
function clearableOf(row: number): { key: string; label: string } | undefined {
  if (row === 1) return { key: "effort", label: "effort" };
  if (row === 2) return { key: "readOnly", label: "read-only" };
  if (row === 3) return { key: "findings", label: "findings" };
  return undefined;
}

/** True when the row's key is set in the file, so `x` has something to delete. */
function rowClearable(open: Extract<RolesOpen, { kind: "edit" }>, data: SettingsData): boolean {
  const c = clearableOf(open.row);
  return c !== undefined && rawAt(data.rawRepo, ["roles", open.role, c.key]) !== undefined;
}

/** True when `open` is the very screen `draft` came from (same kind and same role/name). */
function isDraftScreen(open: RolesOpen, draft: RolesDraft): boolean {
  if (open.kind !== draft.kind) return false;
  const idOf = (o: RolesOpen): string =>
    o.kind === "instructions" ? o.role : o.kind === "add-model" ? o.name : "";
  return idOf(open) === idOf(draft);
}

/** Effort choices: the two stored levels, plus "from the model", which deletes the role's key. */
const EFFORT_CHOICES: string[] = [...EFFORT_LEVELS, "from the model"];

/** A role name must match this and be unique; see the config editor's refused key segments. */
const ROLE_NAME_RE = /^[a-z0-9][a-z0-9_-]*$/;
/** The object names `src/config-editor.ts` refuses as key segments (UNSAFE_KEY_SEGMENTS). */
const RESERVED_ROLE_NAMES = new Set(["__proto__", "constructor", "prototype"]);

function span(text: string, style?: Style): Span {
  return style === undefined ? { text } : { text, style };
}

/** The end of `text` in at most `max` columns, prefixed with "…" when cut: typing happens at the end. */
function tailText(text: string, max: number): string {
  if (max <= 0) return "";
  if (displayWidth(text) <= max) return text;
  if (max === 1) return "…";
  const chars = Array.from(text);
  let out = "";
  let w = 0;
  for (let i = chars.length - 1; i >= 0; i--) {
    const cw = displayWidth(chars[i]!);
    if (w + cw > max - 1) break; // reserve the leading "…"
    out = chars[i]! + out;
    w += cw;
  }
  return `…${out}`;
}

/**
 * One line for a text field: the label, then the text's end (where typing happens) when it is
 * longer than the room left. Never wider than `width`; a shared version arrives from another branch.
 */
function textLine(label: string, text: string, width: number): Line {
  const safeLabel = safeText(label);
  const labelW = displayWidth(safeLabel);
  if (labelW > width) {
    // The label alone does not fit: show as much of the line as fits.
    return [span(truncate(safeLabel + safeText(text), Math.max(1, width)))];
  }
  const shown = tailText(safeText(text), Math.max(0, width - labelW));
  const line: Line = [];
  if (safeLabel !== "") line.push(span(safeLabel, "accent"));
  line.push(span(shown));
  return line;
}

/** The value at `path` in plain YAML-derived data (`data.rawRepo`); undefined when absent. */
function rawAt(raw: unknown, path: string[]): unknown {
  let current: unknown = raw;
  for (const segment of path) {
    if (current === null || typeof current !== "object" || Array.isArray(current)) return undefined;
    const desc = Object.getOwnPropertyDescriptor(current as object, segment);
    if (desc === undefined || !("value" in desc)) return undefined;
    current = desc.value;
  }
  return current;
}

function roleEntry(data: SettingsData, name: string): RoleEntry | undefined {
  return data.roles.find((r) => r.name === name)?.role;
}

/** The merged model names (shared and repo), in the order `data.models` lists them. */
function modelNames(data: SettingsData): string[] {
  return data.models.map((m) => m.name);
}

/** The effort a helper runs with: the role's, else the model's, else "high". */
function effortText(role: RoleEntry, profile: Profile | undefined): string {
  if (role.effort !== undefined) return role.effort;
  if (profile?.effort !== undefined) return `${profile.effort} (from model)`;
  return "high (default)";
}

/** Findings: the role's, else on for a read-only role, else off. */
function findingsText(role: RoleEntry): string {
  if (role.findings !== undefined) return role.findings ? "on" : "off";
  if (role.readOnly === true) return "on (read-only)";
  return "off (default)";
}

/** The instructions row: a multi-line value shows its first line and is edited in the file. */
function instructionsRow(role: RoleEntry): { text: string; multiline: boolean } {
  const t = role.instructions;
  if (t === undefined || t === "") return { text: "(none)", multiline: false };
  if (t.includes("\n")) return { text: `${t.split("\n")[0] ?? ""}…`, multiline: true };
  return { text: t, multiline: false };
}

/** One `edit` effect: a single key under the role, with the raw on-disk value as `expect`. */
function keyEdit(data: SettingsData, role: string, key: string, value: unknown, done: string): Effect {
  return {
    type: "edit",
    target: "repo",
    edits: [{ path: ["roles", role, key], value, expect: { value: rawAt(data.rawRepo, ["roles", role, key]) } }],
    done,
  };
}

/**
 * The MCP servers whose `roles` list names this role. This is the only config-level reference to a
 * role name (the schema has no other role references), so it is the only delete refusal besides
 * "the last role"; a deleted role would otherwise make the config invalid.
 */
function serversUsingRole(data: SettingsData, role: string): string[] {
  const servers = data.config?.helper.mcpServers ?? {};
  return Object.entries(servers)
    .filter(([, entry]) => entry.roles?.includes(role))
    .map(([name]) => name);
}

function validateRoleName(name: string, data: SettingsData): string | undefined {
  if (name === "") return "Enter a name.";
  if (RESERVED_ROLE_NAMES.has(name)) return `The name '${name}' is reserved and cannot be a role.`;
  if (!ROLE_NAME_RE.test(name)) {
    return "Names start with a letter or digit and use lowercase letters, digits, '-' and '_'.";
  }
  if (data.roles.some((r) => r.name === name)) return `A role named '${name}' already exists.`;
  return undefined;
}

function moveSelection(state: RolesState, data: SettingsData, delta: number): RolesState {
  const names = data.roles.map((r) => r.name);
  if (names.length === 0) return state;
  const current = state.selected !== undefined ? names.indexOf(state.selected) : -1;
  const next = current < 0
    ? (delta > 0 ? 0 : names.length - 1)
    : Math.min(Math.max(current + delta, 0), names.length - 1);
  return { ...state, selected: names[next] };
}

/** `d` on the list: refuse before asking, then confirm. */
function deletePrompt(state: RolesState, data: SettingsData): { state: RolesState; effects: Effect[] } {
  const role = state.selected;
  if (role === undefined) return { state, effects: [] };
  if (data.roles.length <= 1) {
    return { state: { ...state, notice: "This is the last role; the config needs at least one." }, effects: [] };
  }
  const servers = serversUsingRole(data, role);
  if (servers.length > 0) {
    const names = servers.map((s) => `'${s}'`).join(", ");
    return {
      state: {
        ...state,
        notice: `Role '${role}' is used by MCP server${servers.length > 1 ? "s" : ""} ${names}; change the server's roles first.`,
      },
      effects: [],
    };
  }
  return { state: { ...state, open: { kind: "confirm-delete", role } }, effects: [] };
}

function listReduce(state: RolesState, key: Key, data: SettingsData): { state: RolesState; effects: Effect[] } {
  if (key.name === "up" || key.name === "down") {
    return { state: moveSelection(state, data, key.name === "up" ? -1 : 1), effects: [] };
  }
  if (key.name === "enter") {
    if (state.selected === undefined || roleEntry(data, state.selected) === undefined) {
      return { state, effects: [] };
    }
    return { state: { ...state, open: { kind: "edit", role: state.selected, row: 0 } }, effects: [] };
  }
  if (key.name === "char") {
    if (key.ch === "a") {
      if (modelNames(data).length === 0) {
        return { state: { ...state, notice: "No models yet: add one in the Models tab first." }, effects: [] };
      }
      return { state: { ...state, open: { kind: "add-name", field: { text: "" } } }, effects: [] };
    }
    if (key.ch === "d") return deletePrompt(state, data);
  }
  return { state, effects: [] };
}

function editFormReduce(
  state: RolesState,
  open: Extract<RolesOpen, { kind: "edit" }>,
  key: Key,
  data: SettingsData,
): { state: RolesState; effects: Effect[] } {
  if (key.name === "escape") return { state: { ...state, open: undefined }, effects: [] };
  if (key.name === "up" || key.name === "down") {
    const row = Math.min(Math.max(open.row + (key.name === "up" ? -1 : 1), 0), LAST_ROW);
    return { state: { ...state, open: { ...open, row } }, effects: [] };
  }
  if (key.name === "char" && key.ch === "x") {
    // `x` deletes the row's key, back to the inherited value; only when the key is set.
    const c = clearableOf(open.row);
    if (c === undefined || rawAt(data.rawRepo, ["roles", open.role, c.key]) === undefined) {
      return { state, effects: [] };
    }
    return { state, effects: [keyEdit(data, open.role, c.key, undefined, `Cleared ${c.label} for ${open.role}`)] };
  }
  const change = key.name === "enter" || (key.name === "char" && key.ch === " ");
  if (!change) return { state, effects: [] };
  const role = roleEntry(data, open.role);
  if (role === undefined) return { state: { ...state, open: undefined }, effects: [] };
  switch (open.row) {
    case 0: {
      // Open the picker with the cursor on the role's current model and an empty filter.
      const names = modelNames(data);
      const cursor = Math.max(0, names.indexOf(role.profile));
      return {
        state: { ...state, open: { kind: "model-pick", role: open.role, pick: { filter: "", cursor } } },
        effects: [],
      };
    }
    case 1: {
      // Open on the value set in the file, or on "from the model" when it is unset.
      const cursor = Math.max(0, EFFORT_CHOICES.indexOf(role.effort ?? "from the model"));
      return { state: { ...state, open: { kind: "effort-pick", role: open.role, cursor } }, effects: [] };
    }
    case 2: {
      // Read-only has no inheritance source: the toggle writes the explicit opposite.
      const next = !(role.readOnly === true);
      if (rawAt(data.rawRepo, ["roles", open.role, "readOnly"]) === next) return { state, effects: [] };
      return { state, effects: [keyEdit(data, open.role, "readOnly", next, `Saved read-only for ${open.role}`)] };
    }
    case 3: {
      // Findings: when unset and inherited from read-only, the toggle writes the explicit opposite.
      const next = !roleFindings(role);
      if (rawAt(data.rawRepo, ["roles", open.role, "findings"]) === next) return { state, effects: [] };
      return { state, effects: [keyEdit(data, open.role, "findings", next, `Saved findings for ${open.role}`)] };
    }
    case 4: {
      // A multi-line value is edited in the file; the single-line field can never flatten it.
      if (role.instructions !== undefined && role.instructions.includes("\n")) return { state, effects: [] };
      return {
        state: { ...state, open: { kind: "instructions", role: open.role, field: { text: role.instructions ?? "" } } },
        effects: [],
      };
    }
    default:
      return { state, effects: [] };
  }
}

function instructionsReduce(
  state: RolesState,
  open: Extract<RolesOpen, { kind: "instructions" }>,
  key: Key,
  data: SettingsData,
): { state: RolesState; effects: Effect[] } {
  const back = { ...state, open: { kind: "edit" as const, role: open.role, row: LAST_ROW } };
  // A submit keeps the field as a draft, so a failed save restores it with everything typed.
  const submitted = { ...back, draft: open };
  if (key.name === "escape") return { state: back, effects: [] };
  if (key.name === "enter") {
    const raw = rawAt(data.rawRepo, ["roles", open.role, "instructions"]);
    const text = open.field.text;
    if (text === "") {
      if (raw === undefined) return { state: back, effects: [] };
      return {
        state: submitted,
        effects: [keyEdit(data, open.role, "instructions", undefined, `Removed instructions for ${open.role}`)],
      };
    }
    if (raw === text) return { state: back, effects: [] };
    return { state: submitted, effects: [keyEdit(data, open.role, "instructions", text, `Saved instructions for ${open.role}`)] };
  }
  const next = editText(open.field, key);
  if (next !== undefined) return { state: { ...state, open: { ...open, field: next } }, effects: [] };
  return { state, effects: [] };
}

function modelPickReduce(
  state: RolesState,
  open: Extract<RolesOpen, { kind: "model-pick" }>,
  key: Key,
  data: SettingsData,
): { state: RolesState; effects: Effect[] } {
  const back = { ...state, open: { kind: "edit" as const, role: open.role, row: 0 } };
  if (key.name === "escape") return { state: back, effects: [] };
  const result = pickReduce(open.pick, key, modelNames(data));
  if (result.chosen !== undefined) {
    if (result.chosen === rawAt(data.rawRepo, ["roles", open.role, "profile"])) return { state: back, effects: [] };
    return { state: back, effects: [keyEdit(data, open.role, "profile", result.chosen, `Saved model for ${open.role}`)] };
  }
  return { state: { ...state, open: { ...open, pick: result.pick } }, effects: [] };
}

function effortPickReduce(
  state: RolesState,
  open: Extract<RolesOpen, { kind: "effort-pick" }>,
  key: Key,
  data: SettingsData,
): { state: RolesState; effects: Effect[] } {
  const back = { ...state, open: { kind: "edit" as const, role: open.role, row: 1 } };
  if (key.name === "escape") return { state: back, effects: [] };
  if (key.name === "up" || key.name === "down") {
    const cursor = Math.min(Math.max(open.cursor + (key.name === "up" ? -1 : 1), 0), EFFORT_CHOICES.length - 1);
    return { state: { ...state, open: { ...open, cursor } }, effects: [] };
  }
  if (key.name === "enter") {
    const choice = EFFORT_CHOICES[open.cursor] ?? EFFORT_CHOICES[0]!;
    const raw = rawAt(data.rawRepo, ["roles", open.role, "effort"]);
    if (choice === "from the model") {
      if (raw === undefined) return { state: back, effects: [] };
      return {
        state: back,
        effects: [keyEdit(data, open.role, "effort", undefined, `Effort for ${open.role} now comes from the model`)],
      };
    }
    if (raw === choice) return { state: back, effects: [] };
    return { state: back, effects: [keyEdit(data, open.role, "effort", choice, `Saved effort for ${open.role}`)] };
  }
  return { state, effects: [] };
}

function addNameReduce(
  state: RolesState,
  open: Extract<RolesOpen, { kind: "add-name" }>,
  key: Key,
  data: SettingsData,
): { state: RolesState; effects: Effect[] } {
  if (key.name === "escape") return { state: { ...state, open: undefined }, effects: [] };
  if (key.name === "enter") {
    const error = validateRoleName(open.field.text, data);
    if (error !== undefined) {
      return { state: { ...state, open: { ...open, field: { ...open.field, error } } }, effects: [] };
    }
    return { state: { ...state, open: { kind: "add-model", name: open.field.text, pick: initialPick() } }, effects: [] };
  }
  const next = editText(open.field, key);
  if (next !== undefined) return { state: { ...state, open: { ...open, field: next } }, effects: [] };
  return { state, effects: [] };
}

function addModelReduce(
  state: RolesState,
  open: Extract<RolesOpen, { kind: "add-model" }>,
  key: Key,
  data: SettingsData,
): { state: RolesState; effects: Effect[] } {
  // Esc goes back one step to the name, with the name kept, not to the list.
  if (key.name === "escape") {
    return { state: { ...state, open: { kind: "add-name", field: { text: open.name } } }, effects: [] };
  }
  const result = pickReduce(open.pick, key, modelNames(data));
  if (result.chosen !== undefined) {
    const effect: Effect = {
      type: "edit",
      target: "repo",
      // The whole role at once; expect undefined means the role must not exist yet.
      edits: [{ path: ["roles", open.name], value: { profile: result.chosen }, expect: { value: undefined } }],
      done: `Added role '${open.name}'`,
    };
    // Keep the picker as a draft, so a failed save restores it with the name.
    return { state: { ...state, open: undefined, selected: open.name, draft: open }, effects: [effect] };
  }
  return { state: { ...state, open: { ...open, pick: result.pick } }, effects: [] };
}

function confirmDeleteReduce(
  state: RolesState,
  open: Extract<RolesOpen, { kind: "confirm-delete" }>,
  key: Key,
  data: SettingsData,
): { state: RolesState; effects: Effect[] } {
  if (key.name === "escape" || (key.name === "char" && key.ch === "n")) {
    return { state: { ...state, open: undefined }, effects: [] };
  }
  if (key.name === "char" && key.ch === "y") {
    const effect: Effect = {
      type: "edit",
      target: "repo",
      edits: [{ path: ["roles", open.role], value: undefined, expect: { value: rawAt(data.rawRepo, ["roles", open.role]) } }],
      done: `Removed role '${open.role}'`,
    };
    return { state: { ...state, open: undefined }, effects: [effect] };
  }
  return { state, effects: [] };
}

function formReduce(
  state: RolesState,
  open: RolesOpen,
  key: Key,
  data: SettingsData,
): { state: RolesState; effects: Effect[] } {
  switch (open.kind) {
    case "edit":
      return editFormReduce(state, open, key, data);
    case "instructions":
      return instructionsReduce(state, open, key, data);
    case "model-pick":
      return modelPickReduce(state, open, key, data);
    case "effort-pick":
      return effortPickReduce(state, open, key, data);
    case "add-name":
      return addNameReduce(state, open, key, data);
    case "add-model":
      return addModelReduce(state, open, key, data);
    case "confirm-delete":
      return confirmDeleteReduce(state, open, key, data);
  }
}

// ---------------------------------------------------------------------------
// View
// ---------------------------------------------------------------------------

interface RoleRow {
  name: string;
  model: string;
  effort: string;
  readOnly: string;
  findings: string;
}

interface TableCol {
  label: string;
  get: (r: RoleRow) => string;
}

/** The role list as a table; a narrow terminal drops findings, then read-only, then effort. */
function roleTableLines(state: RolesState, data: SettingsData, width: number, height: number): Line[] {
  if (height <= 0) return [];
  const rows: RoleRow[] = data.roles.map(({ name, role }) => ({
    name,
    model: role.profile,
    effort: effortText(role, data.config?.profiles[role.profile]),
    readOnly: role.readOnly === true ? "on" : "off",
    findings: findingsText(role),
  }));
  if (rows.length === 0) {
    return [[span("(no roles)", "dim")], [span("a adds a role", "dim")]].slice(0, height);
  }
  const cols: TableCol[] = [
    { label: "role", get: (r) => r.name },
    { label: "model", get: (r) => r.model },
    { label: "effort", get: (r) => r.effort },
    { label: "read-only", get: (r) => r.readOnly },
    { label: "findings", get: (r) => r.findings },
  ];
  // Widths come from the safeText version, because that is what gets drawn.
  const colWidth = (i: number): number =>
    Math.max(
      displayWidth(safeText(cols[i]!.label)),
      ...rows.map((r) => displayWidth(safeText(cols[i]!.get(r)))),
    );
  const totalWidth = (n: number): number => {
    let w = 2; // the cursor marker
    for (let i = 0; i < n; i++) w += colWidth(i) + (i > 0 ? 2 : 0);
    return w;
  };
  // Drop the least important columns first until the table fits (role and model always stay).
  let count = cols.length;
  while (count > 2 && totalWidth(count) > width) count--;
  const widths: number[] = [];
  for (let i = 0; i < count; i++) widths.push(colWidth(i));

  const lines: Line[] = [];
  const header = "  " + cols.slice(0, count).map((c, i) => padRight(safeText(c.label), widths[i]!)).join("  ");
  lines.push([span(truncate(header, width), "dim")]);

  // Scroll so the cursor stays visible, like the pick list.
  const listHeight = Math.max(0, height - 1);
  const cursorIndex = state.selected !== undefined ? rows.findIndex((r) => r.name === state.selected) : -1;
  const needMore = rows.length > listHeight;
  const rowsHeight = needMore ? Math.max(0, listHeight - 1) : listHeight;
  let start = Math.max(0, cursorIndex - Math.floor(rowsHeight / 2));
  start = Math.min(start, Math.max(0, rows.length - rowsHeight));
  rows.slice(start, start + rowsHeight).forEach((row, i) => {
    const index = start + i;
    const focused = index === cursorIndex;
    const cells = cols
      .slice(0, count)
      .map((c, ci) => padRight(truncate(safeText(c.get(row)), widths[ci]!), widths[ci]!));
    const text = (focused ? "▸ " : "  ") + cells.join("  ");
    lines.push([span(truncate(text, width), focused ? "bold" : undefined)]);
  });
  if (needMore) lines.push([span(`  ${rows.length - rowsHeight} more`, "dim")]);
  return lines.slice(0, height);
}

function listLines(state: RolesState, data: SettingsData, width: number, height: number): Line[] {
  const lines: Line[] = [];
  if (state.notice !== undefined) {
    for (const part of wrap(safeText(state.notice), Math.max(1, width)).slice(0, 2)) {
      lines.push([span(part, "warn")]);
    }
  }
  lines.push(...roleTableLines(state, data, width, Math.max(0, height - lines.length)));
  return lines.slice(0, height);
}

function formLines(state: RolesState, data: SettingsData, width: number, height: number): Line[] {
  const open = state.open;
  if (open === undefined) return [];
  // A failed save's message is shown by the shell above the footer, never here a second time.
  const lines: Line[] = [];
  switch (open.kind) {
    case "edit": {
      lines.push([span(truncate(safeText(`Role: ${open.role}`), width), "bold")]);
      const role = roleEntry(data, open.role);
      if (role === undefined) {
        lines.push([span("This role is gone; esc returns to the list.", "dim")]);
        return lines.slice(0, height);
      }
      const profile = data.config?.profiles[role.profile];
      const instr = instructionsRow(role);
      const rows: [string, string][] = [
        [EDIT_ROWS[0]!, role.profile],
        [EDIT_ROWS[1]!, effortText(role, profile)],
        [EDIT_ROWS[2]!, role.readOnly === true ? "on" : "off"],
        [EDIT_ROWS[3]!, findingsText(role)],
        [EDIT_ROWS[4]!, instr.text + (instr.multiline ? "  (edited in the file)" : "")],
      ];
      rows.forEach(([label, value], i) => {
        const focused = i === open.row;
        const marker = focused ? "▸ " : "  ";
        const labelCell = padRight(safeText(label), 12);
        const valueCell = truncate(safeText(value), Math.max(1, width - displayWidth(marker) - 12 - 1));
        lines.push([span(truncate(marker + labelCell + valueCell, width), focused ? "bold" : undefined)]);
      });
      return lines.slice(0, height);
    }
    case "instructions": {
      lines.push([span(truncate(safeText(`Instructions for ${open.role}`), width), "bold")]);
      // The field shows the end of the text, where typing happens.
      lines.push(textLine("› ", open.field.text, width));
      lines.push([span(truncate("enter saves; empty removes the key", Math.max(1, width)), "dim")]);
      return lines.slice(0, height);
    }
    case "model-pick": {
      // The current model is named in the title: the list must hold exactly the names the reducer
      // filters, or typing would highlight one model and choose another.
      const current = roleEntry(data, open.role)?.profile;
      const now = current === undefined ? "" : ` (now ${current})`;
      lines.push([span(truncate(safeText(`Model for ${open.role}${now}`), width), "bold")]);
      lines.push(...pickView(open.pick, modelNames(data), { width, height: Math.max(0, height - lines.length) }));
      return lines.slice(0, height);
    }
    case "effort-pick": {
      lines.push([span(truncate(safeText(`Effort for ${open.role}`), width), "bold")]);
      EFFORT_CHOICES.forEach((choice, i) => {
        const focused = i === open.cursor;
        lines.push([
          span(focused ? "▸ " : "  ", focused ? "accent" : undefined),
          span(safeText(choice), focused ? "bold" : undefined),
        ]);
      });
      lines.push([span(truncate("'from the model' removes this role's effort", Math.max(1, width)), "dim")]);
      return lines.slice(0, height);
    }
    case "add-name": {
      lines.push([span(truncate("Add role", width), "bold")]);
      // The field shows the end of the text, where typing happens.
      lines.push(textLine("› ", open.field.text, width));
      if (open.field.error !== undefined) {
        for (const part of wrap(safeText(open.field.error), Math.max(1, width)).slice(0, 2)) {
          lines.push([span(part, "err")]);
        }
      }
      lines.push([span(truncate("lowercase letters, digits, '-' and '_'; must be unique", Math.max(1, width)), "dim")]);
      return lines.slice(0, height);
    }
    case "add-model": {
      lines.push([span(truncate(safeText(`Model for '${open.name}'`), width), "bold")]);
      lines.push(...pickView(open.pick, modelNames(data), { width, height: Math.max(0, height - lines.length) }));
      return lines.slice(0, height);
    }
    case "confirm-delete": {
      lines.push([span(truncate(safeText(`Delete role '${open.role}'?`), width), "bold")]);
      lines.push([span(truncate("This removes it from .harness/config.yaml.", Math.max(1, width)), "dim")]);
      return lines.slice(0, height);
    }
  }
}

export const rolesTab: Tab<RolesState> = {
  id: "roles",
  title: "Roles",
  needsRepo: true,

  init(data: SettingsData): RolesState {
    return { selected: data.roles[0]?.name, open: undefined };
  },

  /** Keeps the selection by name and any open form (with everything typed), and the draft. */
  refresh(state: RolesState, data: SettingsData): RolesState {
    const names = data.roles.map((r) => r.name);
    const selected = state.selected !== undefined && names.includes(state.selected)
      ? state.selected
      : names[0];
    let open = state.open;
    if (open !== undefined) {
      switch (open.kind) {
        case "edit":
        case "instructions":
        case "model-pick":
        case "effort-pick":
        case "confirm-delete":
          if (!names.includes(open.role)) open = undefined;
          break;
        case "add-name":
        case "add-model":
          break;
      }
    }
    // The draft is kept: refresh runs before failed(), which restores it after a failed save.
    return { selected, open, draft: state.draft, notice: undefined };
  },

  reduce(state: RolesState, key: Key, data: SettingsData): { state: RolesState; effects: Effect[] } {
    // The draft is kept only while its own screen is open; a key on another screen drops it.
    const onDraftScreen =
      state.open !== undefined && state.draft !== undefined && isDraftScreen(state.open, state.draft);
    const base: RolesState = state.draft !== undefined && !onDraftScreen ? { ...state, draft: undefined } : state;
    // Every key clears the transient notice.
    const clear: RolesState = { ...base, notice: undefined };
    if (clear.open === undefined) return listReduce(clear, key, data);
    return formReduce(clear, clear.open, key, data);
  },

  /** Tab switching is off while a form or question is open: anything but the list is busy. */
  busy(state: RolesState): boolean {
    return state.open !== undefined;
  },

  view(state: RolesState, data: SettingsData, size: { width: number; height: number }): Line[] {
    const width = Math.max(1, Math.floor(size.width));
    const height = Math.max(0, Math.floor(size.height));
    if (height <= 0) return [];
    return state.open === undefined
      ? listLines(state, data, width, height)
      : formLines(state, data, width, height);
  },

  /** Longest first; the longest list hint carries the tab switching and the quit. */
  hints(state: RolesState, data: SettingsData): string[] {
    if (state.open === undefined) {
      return [
        "enter edit  a add  d delete  tab next tab  esc quit",
        "enter edit  a add  d delete  esc quit",
        "enter edit  a add  d delete",
        "esc quit",
      ];
    }
    switch (state.open.kind) {
      case "edit":
        // `x` is advertised only while the row's key is set and can be cleared.
        return rowClearable(state.open, data)
          ? ["↑↓ move  enter or space change  x clear  esc back", "↑↓ move  enter change  esc back", "esc back"]
          : ["↑↓ move  enter or space change  esc back", "↑↓ move  enter change  esc back", "esc back"];
      case "instructions":
        return ["enter save  esc back", "esc back"];
      case "model-pick":
      case "add-model":
        return ["↑↓ select  enter choose  type to filter  esc back", "↑↓ select  enter choose  esc back", "esc back"];
      case "effort-pick":
        return ["↑↓ select  enter choose  esc back", "esc back"];
      case "add-name":
        return ["enter next  esc back", "esc back"];
      case "confirm-delete":
        return ["y delete  esc cancel", "esc cancel"];
    }
  },

  /**
   * A failed save restores the submitted screen (the draft) with everything typed; the shell shows
   * the message in red, so the tab does not repeat it.
   */
  failed(state: RolesState, _message: string, _data: SettingsData): RolesState {
    if (state.draft === undefined) return state;
    return { ...state, open: state.draft };
  },
};
