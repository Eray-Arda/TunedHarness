import { isReservedMcpEnvName } from "../config.js";
import { displayWidth, padRight, truncate, wrap } from "../text.js";
import { safeText, type Line, type Span, type Style } from "../watch-format.js";
import type { Key } from "../watch-state.js";
import { cleanSecret, editSecret, maskedLine, type TextField } from "./fields.js";
import type { Effect, KeyRow, SettingsData, Tab } from "./types.js";

/**
 * The Keys tab: every model key and MCP key the configuration names, plus the saved keys nothing
 * here uses. Pure reducer and pure view behind the `Tab` contract; `app.ts` runs the effects.
 *
 * A key value is never rendered (only bullets), never kept in the state once a save is emitted, and
 * never put in a done text or an error: the status names the key, not the value.
 */

/** Identifies one key row across reloads: kind + name + destination. */
export interface RowIdentity {
  kind: KeyRow["kind"];
  name: string;
  destination?: string;
}

export interface KeysState {
  screen: "list" | "form" | "question";
  /** Index of the selected row in the ordered key list. */
  cursor: number;
  /** Identity of the selected row; refresh() re-finds it after a save. */
  selected?: RowIdentity;
  /** The row the open form or question acts on. */
  target?: KeyRow;
  /** Which question is open, when the screen is "question". */
  asking?: "delete" | "import";
  /** The typed secret: rendered only as bullets, dropped as soon as a save is emitted. */
  input: TextField;
  /** One-line message on the list: reserved name, nothing to delete, import not offered. */
  notice?: string;
  /** Error in the form area: an empty value. */
  error?: string;
  /**
   * The action whose effect was emitted last. A failed save reopens the form; a failed delete or
   * import stays on the list.
   */
  sent?: "save" | "delete" | "import";
}

function span(text: string, style?: Style): Span {
  return style === undefined ? { text } : { text, style };
}

function clamp(value: number, lo: number, hi: number): number {
  return Math.min(Math.max(value, lo), hi);
}

/** Keys in use first, then the saved keys nothing uses; the order within each group is kept. */
function orderedKeys(data: SettingsData): KeyRow[] {
  return [...data.keys].sort((a, b) => (a.usedBy.length > 0 ? 0 : 1) - (b.usedBy.length > 0 ? 0 : 1));
}

function identityOf(row: KeyRow): RowIdentity {
  return { kind: row.kind, name: row.name, ...(row.destination !== undefined ? { destination: row.destination } : {}) };
}

function isSelected(row: KeyRow, selected: RowIdentity | undefined): boolean {
  return selected !== undefined
    && selected.kind === row.kind
    && selected.name === row.name
    && selected.destination === row.destination;
}

function stateLabel(row: KeyRow): string {
  if (row.state === "saved") return row.usedBy.length > 0 ? "saved" : "not used here";
  if (row.state === "env") return "from environment";
  if (row.state === "env-refused") return "environment key not used";
  return "missing";
}

function stateStyle(row: KeyRow): Style {
  if (row.state === "saved") return row.usedBy.length > 0 ? "ok" : "dim";
  if (row.state === "env") return "dim";
  return "warn";
}

/** What the key is for: a model key its provider or host[:port], an MCP key the server names. */
function purposeLabel(row: KeyRow): string {
  if (row.kind === "mcp") return row.usedBy.join(", ");
  const destination = row.destination;
  if (destination === undefined || destination === "") return "";
  if (destination === "opencode-go") return "OpenCode Go";
  if (destination === "deepseek") return "DeepSeek";
  return destination.replace(/^https?:\/\//, "");
}

/** Names the key in a done text or a question, never its value. */
function keyLabel(row: KeyRow): string {
  const destination = row.destination !== undefined && row.destination !== "" ? ` for ${row.destination}` : "";
  return row.kind === "model" ? `model key ${row.name}${destination}` : `key ${row.name}`;
}

/** Where an imported model key will be sent, for the question; an MCP key has no destination. */
function importDestination(row: KeyRow | undefined): string {
  return row?.kind === "model" && row.destination !== undefined ? ` for ${row.destination}` : "";
}

/** True for a key whose value is in the environment, whether or not it may be used as it is. */
function inEnvironment(row: KeyRow): boolean {
  return row.state === "env" || row.state === "env-refused";
}

/** The reason `setKey` gives for a reserved name, shown before the input would open. */
function reservedReason(name: string): string {
  return `Key name '${name}' is reserved by the harness and cannot be stored.`;
}

// ---------------------------------------------------------------------------
// Reduce
// ---------------------------------------------------------------------------

function reduceList(state: KeysState, key: Key, rows: KeyRow[]): { state: KeysState; effects: Effect[] } {
  // Any list key answers the notice and retires the memory of the last emitted action.
  const base: KeysState = state.notice !== undefined || state.sent !== undefined
    ? { ...state, notice: undefined, sent: undefined }
    : state;
  if (key.name === "up" || key.name === "down") {
    if (rows.length === 0) return { state: base, effects: [] };
    const cursor = clamp(state.cursor + (key.name === "up" ? -1 : 1), 0, rows.length - 1);
    return { state: { ...base, cursor, selected: identityOf(rows[cursor]!) }, effects: [] };
  }
  const ch = key.name === "char" ? key.ch : undefined;
  const row: KeyRow | undefined = rows[state.cursor];
  if (row === undefined) return { state: base, effects: [] };

  if (ch === "k" || ch === "i") {
    // A model key with no destination (an invalid model address) cannot be saved: say why before
    // the input or import question would open.
    if (row.kind === "model" && (row.destination === undefined || row.destination === "")) {
      return { state: { ...base, notice: "Fix this model's address first." }, effects: [] };
    }
  }

  if (ch === "k") {
    // A reserved MCP name cannot be saved: say why before the input would open.
    if (row.kind === "mcp" && isReservedMcpEnvName(row.name)) {
      return { state: { ...base, notice: reservedReason(row.name) }, effects: [] };
    }
    return {
      state: { ...base, screen: "form", target: row, selected: identityOf(row), input: { text: "" }, error: undefined },
      effects: [],
    };
  }
  if (ch === "d") {
    if (row.state !== "saved") {
      return { state: { ...base, notice: `Nothing to delete: ${row.name} has no saved value.` }, effects: [] };
    }
    return {
      state: { ...base, screen: "question", asking: "delete", target: row, selected: identityOf(row) },
      effects: [],
    };
  }
  if (ch === "i") {
    if (!inEnvironment(row)) {
      return { state: { ...base, notice: "Import is only offered for a key found in the environment." }, effects: [] };
    }
    return {
      state: { ...base, screen: "question", asking: "import", target: row, selected: identityOf(row) },
      effects: [],
    };
  }
  return { state: base, effects: [] };
}

function reduceForm(state: KeysState, key: Key): { state: KeysState; effects: Effect[] } {
  const edited = editSecret(state.input, key);
  if (edited !== undefined) {
    return { state: { ...state, input: edited, error: undefined }, effects: [] };
  }
  if (key.name === "enter") {
    const target = state.target;
    if (target === undefined) {
      return { state: { ...state, screen: "list", input: { text: "" }, error: undefined }, effects: [] };
    }
    const value = cleanSecret(state.input.text);
    if (value === "") {
      return { state: { ...state, error: `Enter a value for ${target.name}.` }, effects: [] };
    }
    const effect: Effect = {
      type: "saveKey",
      kind: target.kind,
      name: target.name,
      destination: target.destination,
      value,
      done: `Saved ${keyLabel(target)}`,
    };
    // The typed text leaves the state as soon as the save is emitted. The target stays, so a
    // failed save can reopen the form for the same key; the value may have to be typed again.
    return {
      state: { ...state, screen: "list", input: { text: "" }, error: undefined, sent: "save" },
      effects: [effect],
    };
  }
  if (key.name === "escape") {
    return {
      state: { ...state, screen: "list", input: { text: "" }, error: undefined, sent: undefined },
      effects: [],
    };
  }
  return { state, effects: [] };
}

function reduceQuestion(state: KeysState, key: Key): { state: KeysState; effects: Effect[] } {
  const back: KeysState = { ...state, screen: "list", asking: undefined, sent: undefined };
  const target = state.target;
  if (key.name === "char" && (key.ch === "y" || key.ch === "Y")) {
    if (target === undefined) return { state: back, effects: [] };
    const effect: Effect = state.asking === "import"
      ? {
        type: "importKey",
        kind: target.kind,
        name: target.name,
        destination: target.destination,
        done: `Saved ${keyLabel(target)} from the environment`,
      }
      : {
        type: "deleteKey",
        kind: target.kind,
        name: target.name,
        destination: target.destination,
        done: `Deleted ${keyLabel(target)}`,
      };
    return { state: { ...back, sent: state.asking === "import" ? "import" : "delete" }, effects: [effect] };
  }
  if ((key.name === "char" && (key.ch === "n" || key.ch === "N")) || key.name === "escape") {
    return { state: back, effects: [] };
  }
  return { state, effects: [] };
}

// ---------------------------------------------------------------------------
// View
// ---------------------------------------------------------------------------

function listLines(state: KeysState, data: SettingsData, width: number, height: number): Line[] {
  const rows = orderedKeys(data);
  const lines: Line[] = [];
  if (state.notice !== undefined) {
    for (const part of wrap(safeText(state.notice), width).slice(0, 2)) lines.push([span(part, "warn")]);
  }
  if (rows.length === 0) {
    const text = "No keys yet. Models and MCP servers name the keys they need here.";
    for (const part of wrap(text, width).slice(0, Math.max(1, height - lines.length))) {
      lines.push([span(part, "dim")]);
    }
    return lines.slice(0, height);
  }
  // Why the selected key is not used, under the list; dropped when the screen is short.
  const selected = rows[clamp(state.cursor, 0, rows.length - 1)]!;
  const why = selected.state === "env-refused"
    ? wrap(safeText(
      `${selected.name} is set in the environment, but only this repo's config sends it to `
        + `${selected.destination ?? "an address that is not valid"}, so it is not used. `
        + "If you trust this address, press i or k to save a key for it.",
    ), width)
    : [];
  const explain = lines.length + rows.length + why.length <= height ? why : [];
  const budget = Math.max(0, height - lines.length - explain.length);
  if (budget <= 0) return lines.slice(0, height);

  // Scroll so the cursor stays visible, reserving one line for the hidden count while scrolling.
  const cursor = clamp(state.cursor, 0, rows.length - 1);
  const scrolling = rows.length > budget;
  const rowsHeight = scrolling ? Math.max(1, budget - 1) : budget;
  const start = clamp(cursor - Math.floor(rowsHeight / 2), 0, Math.max(0, rows.length - rowsHeight));
  const shown = rows.slice(start, start + rowsHeight);

  // Columns: name, kind, what it is for, state. On a narrow terminal drop the purpose column
  // first, then the kind column; the name and the state stay longest.
  const stateTexts = shown.map((r) => stateLabel(r));
  const stateW = Math.max(...stateTexts.map(displayWidth));
  let nameW = 0;
  let kindW = 0;
  let purposeW = 0;
  for (const r of shown) {
    nameW = Math.max(nameW, displayWidth(safeText(r.name)));
    kindW = Math.max(kindW, r.kind === "model" ? 5 : 3);
    purposeW = Math.max(purposeW, displayWidth(safeText(purposeLabel(r))));
  }
  const gap = 2;
  const markerW = 2;
  const full = markerW + nameW + gap + kindW + gap + purposeW + gap + stateW;
  const noPurpose = markerW + nameW + gap + kindW + gap + stateW;
  const layout: "full" | "noPurpose" | "nameState" =
    full <= width ? "full" : noPurpose <= width ? "noPurpose" : "nameState";
  const fixed = layout === "full"
    ? markerW + gap + kindW + gap + purposeW + gap + stateW
    : layout === "noPurpose"
      ? markerW + gap + kindW + gap + stateW
      : markerW + gap + stateW;
  const nameBudget = Math.max(1, width - fixed);
  // Every column is padded to its width by display columns, so the state column starts at the
  // same column in every row, wide characters included. The name column never exceeds the budget.
  const nameCol = Math.min(nameW, nameBudget);

  shown.forEach((row, i) => {
    const focused = start + i === cursor;
    const name = padRight(truncate(safeText(row.name), nameCol), nameCol);
    const line: Line = [
      span(focused ? "▸ " : "  ", focused ? "accent" : undefined),
      span(name, focused ? "bold" : undefined),
    ];
    if (layout !== "nameState") {
      const kind = row.kind === "model" ? "model" : "MCP";
      line.push(span("  "), span(padRight(kind, kindW), "dim"));
    }
    if (layout === "full") {
      const purpose = purposeLabel(row);
      line.push(span("  "), span(padRight(purpose === "" ? "—" : safeText(purpose), purposeW), "dim"));
    }
    line.push(span("  "), span(stateTexts[i]!, stateStyle(row)));
    lines.push(line);
  });

  if (scrolling) {
    const hidden = rows.length - start - rowsHeight;
    if (hidden > 0) lines.push([span(`  ${hidden} more`, "dim")]);
  }
  for (const part of explain) lines.push([span(part, "warn")]);
  return lines.slice(0, height);
}

function formLines(state: KeysState, width: number, height: number): Line[] {
  const target = state.target;
  const heading = target === undefined
    ? "Set key"
    : `Set ${target.kind === "model" ? "model key" : "key"} ${target.name}`;
  const lines: Line[] = [
    [span(truncate(safeText(heading), width), "bold")],
    maskedLine("Value: ", state.input.text, width),
  ];
  if (state.error !== undefined) {
    for (const part of wrap(safeText(state.error), width).slice(0, 2)) lines.push([span(part, "err")]);
  }
  return lines.slice(0, height);
}

function questionLines(state: KeysState, width: number, height: number): Line[] {
  const target = state.target;
  const text = state.asking === "import"
    ? `Save the current value of ${target?.name ?? "the key"} from the environment${importDestination(target)}?`
    : `Delete saved ${target === undefined ? "key" : keyLabel(target)}?`;
  const lines: Line[] = [];
  for (const part of wrap(safeText(text), width)) lines.push([span(part)]);
  if (state.asking === "delete" && target !== undefined && target.usedBy.length > 0) {
    for (const part of wrap(safeText(`Used by: ${target.usedBy.join(", ")}.`), width)) {
      lines.push([span(part, "dim")]);
    }
  }
  return lines.slice(0, height);
}

// ---------------------------------------------------------------------------
// The tab
// ---------------------------------------------------------------------------

export const keysTab: Tab<KeysState> = {
  id: "keys",
  title: "Keys",
  needsRepo: false,

  init(data: SettingsData): KeysState {
    const rows = orderedKeys(data);
    const first = rows[0];
    return {
      screen: "list",
      cursor: 0,
      ...(first !== undefined ? { selected: identityOf(first) } : {}),
      input: { text: "" },
    };
  },

  refresh(state: KeysState, data: SettingsData): KeysState {
    const rows = orderedKeys(data);
    const at = state.selected !== undefined ? rows.findIndex((r) => isSelected(r, state.selected)) : -1;
    if (at >= 0) return { ...state, cursor: at };
    // The selected row is gone after the reload: the selection is not carried onto another row.
    return { ...state, selected: undefined, cursor: clamp(state.cursor, 0, Math.max(0, rows.length - 1)) };
  },

  reduce(state: KeysState, key: Key, data: SettingsData): { state: KeysState; effects: Effect[] } {
    if (state.screen === "form") return reduceForm(state, key);
    if (state.screen === "question") return reduceQuestion(state, key);
    return reduceList(state, key, orderedKeys(data));
  },

  /** Tab switching is off while the masked input or a question is open. */
  busy(state: KeysState): boolean {
    return state.screen !== "list";
  },

  view(state: KeysState, data: SettingsData, size: { width: number; height: number }): Line[] {
    const width = Math.max(1, Math.floor(size.width));
    const height = Math.max(0, Math.floor(size.height));
    if (height <= 0) return [];
    if (state.screen === "form") return formLines(state, width, height);
    if (state.screen === "question") return questionLines(state, width, height);
    return listLines(state, data, width, height);
  },

  hints(state: KeysState, data: SettingsData): string[] {
    if (state.screen === "form") return ["enter save  esc back", "enter save"];
    if (state.screen === "question") {
      return state.asking === "import"
        ? ["y save  n or esc back", "y save"]
        : ["y delete  n or esc back", "y delete"];
    }
    const rows = orderedKeys(data);
    const row: KeyRow | undefined = rows[clamp(state.cursor, 0, Math.max(0, rows.length - 1))];
    // With no rows there is nothing to set; `d` and `i` only when they apply to the selected row.
    const parts: string[] = [];
    if (row !== undefined) parts.push("k set key");
    if (row !== undefined && row.state === "saved") parts.push("d delete");
    if (row !== undefined && inEnvironment(row)) parts.push("i import");
    parts.push("tab next tab", "esc quit");
    // Longest first: the footer takes the first hint that fits the terminal.
    const hints: string[] = [];
    for (let n = parts.length; n >= 1; n--) hints.push(parts.slice(0, n).join("  "));
    return hints;
  },

  /** Drop the typed secret from the state (called on every tab at quit and ctrl-c). */
  clearSecrets(state: KeysState): KeysState {
    return { ...state, input: { text: "" } };
  },

  /**
   * A failed effect. Only a failed save reopens the form: the typed value was already dropped when
   * the save was emitted, so the form reopens empty and the value may have to be typed again. A
   * failed delete or import stays on the list. When the file changed outside (CHANGED), every
   * action returns to the list with the selection kept, showing the reloaded value. The message is
   * not put into the form or a notice: the shell already shows it in red above the footer.
   */
  failed(state: KeysState, _message: string, _data: SettingsData, code?: string): KeysState {
    if (code === "CHANGED") {
      return {
        ...state,
        screen: "list",
        asking: undefined,
        input: { text: "" },
        notice: undefined,
        error: undefined,
        sent: undefined,
      };
    }
    if (state.sent === "save") {
      return { ...state, screen: "form", input: { text: "" }, notice: undefined, error: undefined };
    }
    return { ...state, screen: "list", asking: undefined, notice: undefined };
  },
};
