import { displayWidth, truncate, wrap } from "../text.js";
import { safeText, type Line, type Span, type Style } from "../watch-format.js";
import type { Key } from "../watch-state.js";
import type { AsyncResult, Effect, MovePlan, SettingsData } from "./types.js";

/**
 * The "move this repo's models to shared" screen (Task 13 of
 * docs/superpowers/plans/2026-12-29-harness-settings.md): pure state, reducer, view and hints for
 * the Models tab's `m` offer. `loading` awaits the plan; `plan` lists every repo model's fate and
 * the options (both unticked) and asks `Move these models?`; `report` shows the lines `applyMove`
 * returned. Nothing is written until `y` on the plan screen, and `y` passes the shown plan as
 * `expect` so nothing the user did not see is ever moved. No key value is held or rendered here.
 */

export type MovePhase = "loading" | "plan" | "report";

export interface MoveScreenState {
  phase: MovePhase;
  /** The list row selected before `m`; restored when the screen closes. */
  backSelected: string;
  plan?: MovePlan;
  /** Tick boxes on the plan screen; both start unticked. */
  importKeys: boolean;
  storeLimits: boolean;
  /** Cursor over the offered option rows (0 when there are none). */
  cursor: number;
  report?: string[];
  /** First wrapped report line shown; the view clamps it to the screen. */
  scroll: number;
  /** Set once y emitted applyMove, so a second y before the report emits nothing. */
  sent?: boolean;
}

export interface MoveReduceResult {
  state: MoveScreenState;
  effects: Effect[];
  /** The list selection to return to; set when the screen closes. */
  leave?: string;
}

/** True when this repo's config defines at least one model (plain or an override). */
export function hasRepoModels(data: SettingsData): boolean {
  return data.models.some((row) => row.source === "repo" || row.source === "repo-override");
}

/** `selected` when that model still exists, else the first model, else the empty string. */
export function validSelection(data: SettingsData, selected: string): string {
  if (data.models.some((row) => row.name === selected)) return selected;
  return data.models[0]?.name ?? "";
}

export function startMove(backSelected: string): MoveScreenState {
  return {
    phase: "loading",
    backSelected,
    importKeys: false,
    storeLimits: false,
    cursor: 0,
    scroll: 0,
  };
}

export interface MoveOption {
  id: "keys" | "limits";
  label: string;
}

/** The option rows the plan offers, in screen order. Labels name keys only, never a value. */
export function moveOptions(plan: MovePlan): MoveOption[] {
  const options: MoveOption[] = [];
  if (plan.envKeys.length > 0) {
    const names: string[] = [];
    for (const key of plan.envKeys) {
      if (!names.includes(key.name)) names.push(key.name);
    }
    options.push({ id: "keys", label: `save ${names.join(", ")} from the environment` });
  }
  if (plan.limits !== undefined) {
    const parts: string[] = [];
    if (plan.limits.contextWindow !== undefined) parts.push(`context ${plan.limits.contextWindow}`);
    if (plan.limits.maxOutputTokens !== undefined) parts.push(`output ${plan.limits.maxOutputTokens}`);
    const tail = parts.length > 0 ? ` (${parts.join(", ")})` : "";
    options.push({ id: "limits", label: `store the inherited limits on the moved models${tail}` });
  }
  return options;
}

/** True when the plan has at least one model that would move or be dropped as a duplicate. */
export function planHasWork(plan: MovePlan): boolean {
  return plan.models.some((model) => model.action === "move" || model.action === "drop-duplicate");
}

/** A result is delivered only to the phase that asked for it; anything else is ignored. */
export function receiveMove(
  state: MoveScreenState,
  result: AsyncResult,
  _data: SettingsData,
): MoveScreenState {
  if (result.type === "movePlan") {
    if (state.phase !== "loading") return state;
    return {
      ...state,
      phase: "plan",
      plan: result.plan,
      importKeys: false,
      storeLimits: false,
      cursor: 0,
      sent: false,
    };
  }
  if (result.type === "moved") {
    if (state.phase !== "plan") return state;
    return { ...state, phase: "report", report: result.report, scroll: 0, sent: false };
  }
  return state;
}

export function reduceMove(
  state: MoveScreenState,
  key: Key,
  data: SettingsData,
): MoveReduceResult {
  const leave: MoveReduceResult = {
    state,
    effects: [],
    leave: validSelection(data, state.backSelected),
  };

  if (state.phase === "loading") {
    return key.name === "escape" ? leave : { state, effects: [] };
  }

  if (state.phase === "report") {
    if (key.name === "enter" || key.name === "escape") return leave;
    if (key.name === "up") {
      const scroll = Math.max(0, state.scroll - 1);
      return scroll === state.scroll ? { state, effects: [] } : { state: { ...state, scroll }, effects: [] };
    }
    if (key.name === "down") {
      return { state: { ...state, scroll: state.scroll + 1 }, effects: [] };
    }
    return { state, effects: [] };
  }

  // phase "plan"
  const plan = state.plan;
  if (plan === undefined) {
    return key.name === "escape" ? leave : { state, effects: [] };
  }
  if (key.name === "escape" || (key.name === "char" && (key.ch === "n" || key.ch === "N"))) {
    return leave;
  }
  const options = moveOptions(plan);
  if (key.name === "up" || key.name === "down") {
    if (options.length === 0) return { state, effects: [] };
    const delta = key.name === "up" ? -1 : 1;
    const cursor = Math.min(Math.max(state.cursor + delta, 0), options.length - 1);
    return cursor === state.cursor ? { state, effects: [] } : { state: { ...state, cursor }, effects: [] };
  }
  if (key.name === "char" && key.ch === " ") {
    if (options.length === 0) return { state, effects: [] };
    const cursor = Math.min(Math.max(state.cursor, 0), options.length - 1);
    const option = options[cursor]!;
    if (option.id === "keys") {
      return { state: { ...state, importKeys: !state.importKeys }, effects: [] };
    }
    return { state: { ...state, storeLimits: !state.storeLimits }, effects: [] };
  }
  if (key.name === "char" && (key.ch === "y" || key.ch === "Y")) {
    // With nothing to move there is no question, and y does nothing.
    if (!planHasWork(plan) || state.sent === true) return { state, effects: [] };
    const importKeys = state.importKeys && plan.envKeys.length > 0;
    const storeLimits = state.storeLimits && plan.limits !== undefined;
    return {
      state: { ...state, sent: true },
      effects: [{ type: "applyMove", importKeys, storeLimits, expect: plan }],
    };
  }
  // Enter (and every other key) does nothing on the question: y confirms, n or esc leaves.
  return { state, effects: [] };
}

// ---------------------------------------------------------------------------
// View
// ---------------------------------------------------------------------------

function span(text: string, style?: Style): Span {
  return style === undefined ? { text } : { text, style };
}

function clipLine(line: Line, width: number): Line {
  if (width <= 0) return [];
  let remaining = width;
  const out: Span[] = [];
  for (const part of line) {
    if (remaining <= 0) break;
    const w = displayWidth(part.text);
    if (w <= remaining) {
      if (part.text !== "") {
        out.push(part.style === undefined ? { text: part.text } : { text: part.text, style: part.style });
      }
      remaining -= w;
    } else {
      const cut = truncate(part.text, remaining);
      if (cut !== "") {
        out.push(part.style === undefined ? { text: cut } : { text: cut, style: part.style });
      }
      break;
    }
  }
  return out;
}

function loadingLines(width: number, height: number): Line[] {
  const lines: Line[] = [
    [span(truncate("Move this repo's models to shared", width), "bold")],
    [span(truncate("Planning the move…", width), "dim")],
  ];
  return lines.slice(0, height);
}

function planLines(state: MoveScreenState, width: number, height: number): Line[] {
  const plan = state.plan;
  if (plan === undefined) return loadingLines(width, height);

  const footer: Line[] = planHasWork(plan)
    ? [[span(truncate("Move these models?", width), "bold")]]
    : wrap("Nothing to move: every model here differs from the shared one.", width)
      .map((part) => [span(part, "dim")] as Line);
  // The question (or the nothing-to-move sentence) is never pushed off the screen.
  if (footer.length >= height) return footer.slice(0, height);

  const lines: Line[] = [[span(truncate("Move this repo's models to shared", width), "bold")]];
  const content: Line[] = [];
  for (const model of plan.models) {
    const phrase = model.action === "move"
      ? "moves to shared"
      : model.action === "drop-duplicate"
        ? "already shared, removed here"
        : "differs from shared, stays in this repo";
    content.push([span(truncate(`${safeText(model.name)}  ${phrase}`, width))]);
  }
  const options = moveOptions(plan);
  const cursor = Math.min(Math.max(state.cursor, 0), Math.max(0, options.length - 1));
  options.forEach((option, i) => {
    const focused = i === cursor;
    const on = option.id === "keys" ? state.importKeys : state.storeLimits;
    const prefix = focused ? "▸ " : "  ";
    const box = on ? "[x] " : "[ ] ";
    const room = Math.max(0, width - displayWidth(prefix) - displayWidth(box));
    content.push([
      span(prefix, focused ? "accent" : undefined),
      span(box, on ? "ok" : "dim"),
      span(room > 0 ? truncate(safeText(option.label), room) : "", focused ? "bold" : undefined),
    ]);
  });

  const budget = Math.max(0, height - lines.length - footer.length);
  let shown: Line[];
  if (content.length <= budget) {
    shown = content;
  } else if (budget <= 0) {
    shown = [];
  } else if (budget === 1) {
    shown = [[span(truncate(`… ${content.length} more`, width), "dim")]];
  } else {
    const rows = budget - 1;
    const cursorIndex = options.length > 0 ? plan.models.length + cursor : 0;
    let start = Math.max(0, cursorIndex - Math.floor(rows / 2));
    start = Math.min(start, Math.max(0, content.length - rows));
    shown = content.slice(start, start + rows);
    shown.push([span(truncate(`… ${content.length - rows} more`, width), "dim")]);
  }
  lines.push(...shown);
  lines.push(...footer);
  return lines.slice(0, height);
}

function reportLines(state: MoveScreenState, width: number, height: number): Line[] {
  const report = state.report ?? [];
  const wrapped: Line[] = [];
  if (report.length === 0) {
    wrapped.push([span(truncate("Done.", width), "dim")]);
  } else {
    for (const line of report) {
      for (const part of wrap(safeText(line), width)) {
        wrapped.push([span(part)]);
      }
    }
  }
  const maxScroll = Math.max(0, wrapped.length - height);
  const scroll = Math.min(Math.max(0, Math.floor(state.scroll)), maxScroll);
  return wrapped.slice(scroll, scroll + height);
}

export function moveView(
  state: MoveScreenState,
  _data: SettingsData,
  size: { width: number; height: number },
): Line[] {
  const width = Math.max(1, Math.floor(size.width));
  const height = Math.max(0, Math.floor(size.height));
  if (height <= 0) return [];
  let lines: Line[];
  if (state.phase === "loading") lines = loadingLines(width, height);
  else if (state.phase === "plan") lines = planLines(state, width, height);
  else lines = reportLines(state, width, height);
  return lines.slice(0, height).map((line) => clipLine(line, width));
}

// ---------------------------------------------------------------------------
// Hints
// ---------------------------------------------------------------------------

function sortHints(hints: string[]): string[] {
  return [...new Set(hints)].sort((a, b) => displayWidth(b) - displayWidth(a));
}

export function moveHints(state: MoveScreenState, _data: SettingsData): string[] {
  if (state.phase === "loading") return sortHints(["esc back"]);
  if (state.phase === "report") {
    return sortHints(["up/down scroll  enter or esc back", "enter or esc back", "esc back"]);
  }
  const plan = state.plan;
  if (plan === undefined) return sortHints(["esc back"]);
  if (!planHasWork(plan)) return sortHints(["n or esc back", "esc back"]);
  if (moveOptions(plan).length > 0) {
    return sortHints([
      "up/down move  space tick  y move  n or esc back",
      "space tick  y move  n or esc back",
      "y move  n or esc back",
      "n or esc back",
    ]);
  }
  return sortHints(["y move  n or esc back", "n or esc back"]);
}
