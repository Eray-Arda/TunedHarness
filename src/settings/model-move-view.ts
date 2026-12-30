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
  /** The focused row: on the plan its models, then its options; on the report its lines. */
  cursor: number;
  report?: string[];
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
  };
}

export interface MoveOption {
  id: "keys" | "limits";
  label: string;
}

/** The option rows the plan offers, in screen order. Labels name keys and destinations, never a value. */
export function moveOptions(plan: MovePlan): MoveOption[] {
  const options: MoveOption[] = [];
  if (plan.envKeys.length > 0) {
    const keys = plan.envKeys.map((key) => `${key.name} for ${key.destination}`);
    options.push({ id: "keys", label: `save ${keys.join(", ")} from the environment` });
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
    return { ...state, phase: "report", report: result.report, cursor: 0, sent: false };
  }
  return state;
}

/** One step up or down over `rows` rows, staying inside them. */
function moveCursor(state: MoveScreenState, direction: "up" | "down", rows: number): MoveReduceResult {
  const cursor = Math.max(0, Math.min(state.cursor + (direction === "up" ? -1 : 1), rows - 1));
  return { state: cursor === state.cursor ? state : { ...state, cursor }, effects: [] };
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
    if (key.name === "up" || key.name === "down") {
      return moveCursor(state, key.name, state.report?.length ?? 0);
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
    return moveCursor(state, key.name, plan.models.length + options.length);
  }
  if (key.name === "char" && key.ch === " ") {
    const option = options[state.cursor - plan.models.length];
    // A model row has nothing to tick.
    if (option === undefined) return { state, effects: [] };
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

/**
 * The part of `lines` that fits `budget` rows and contains the focused lines [from, to), with dim
 * markers counting the lines hidden above and below. A focused entry taller than the window shows
 * its beginning. One row of room shows the focused line only, two rows add one marker.
 */
function windowAround(lines: Line[], from: number, to: number, budget: number, width: number): Line[] {
  const total = lines.length;
  if (total <= budget) return lines;
  if (budget <= 0) return [];
  const marker = (count: number, side: "above" | "below"): Line =>
    [span(truncate(`… ${count} more ${side}`, width), "dim")];
  if (budget === 1) return lines.slice(from, from + 1);
  if (budget === 2) {
    const below = total - from - 1;
    return below > 0
      ? [lines[from]!, marker(below, "below")]
      : [marker(from, "above"), lines[from]!];
  }
  // One marker when the focus fits on the first or the last page, else one on each side.
  const page = budget - 1;
  if (from === 0 || to <= page) return [...lines.slice(0, page), marker(total - page, "below")];
  if (from >= total - page) return [marker(total - page, "above"), ...lines.slice(total - page)];
  const rows = budget - 2;
  const start = from - Math.max(0, Math.floor((rows - (to - from)) / 2));
  return [
    marker(start, "above"),
    ...lines.slice(start, start + rows),
    marker(total - start - rows, "below"),
  ];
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
  plan.models.forEach((model, i) => {
    const focused = i === state.cursor;
    const phrase = model.action === "move"
      ? "moves to shared"
      : model.action === "drop-duplicate"
        ? "already shared, removed here"
        : "differs from shared, stays in this repo";
    content.push([
      span(focused ? "▸ " : "  ", focused ? "accent" : undefined),
      span(truncate(`${safeText(model.name)}  ${phrase}`, Math.max(1, width - 2)), focused ? "bold" : undefined),
    ]);
  });
  // The first and one-past-last content line of the focused row; an option may take several lines.
  let from = Math.min(state.cursor, plan.models.length);
  let to = from + 1;
  const options = moveOptions(plan);
  options.forEach((option, i) => {
    const focused = plan.models.length + i === state.cursor;
    const on = option.id === "keys" ? state.importKeys : state.storeLimits;
    const prefix = focused ? "▸ " : "  ";
    const box = on ? "[x] " : "[ ] ";
    const indent = displayWidth(prefix) + displayWidth(box);
    const room = Math.max(1, width - indent);
    if (focused) from = content.length;
    // Wrapped, never cut: the user must be able to read the whole address a key goes to.
    const label = option.id === "keys" ? wrap(safeText(option.label), room) : [truncate(safeText(option.label), room)];
    label.forEach((part, j) => {
      content.push(j === 0
        ? [
          span(prefix, focused ? "accent" : undefined),
          span(box, on ? "ok" : "dim"),
          span(part, focused ? "bold" : undefined),
        ]
        : [span(" ".repeat(indent)), span(part, focused ? "bold" : undefined)]);
    });
    if (option.id === "keys" && !on) {
      // Sharing the model is what lets its variable be used, whether or not the value is saved.
      for (const part of wrap("if not saved, still sent there from the environment", room)) {
        content.push([span(" ".repeat(indent)), span(part, "dim")]);
      }
    }
    if (focused) to = content.length;
  });

  const budget = Math.max(0, height - lines.length - footer.length);
  lines.push(...windowAround(content, from, to, budget, width));
  lines.push(...footer);
  return lines.slice(0, height);
}

function reportLines(state: MoveScreenState, width: number, height: number): Line[] {
  const report = state.report ?? [];
  if (report.length === 0) return [[span(truncate("Done.", width), "dim")]];
  const lines: Line[] = [];
  let from = 0;
  let to = 1;
  report.forEach((entry, i) => {
    const focused = i === state.cursor;
    if (focused) from = lines.length;
    wrap(safeText(entry), Math.max(1, width - 2)).forEach((part, j) => {
      const first = focused && j === 0;
      lines.push([span(first ? "▸ " : "  ", first ? "accent" : undefined), span(part)]);
    });
    if (focused) to = lines.length;
  });
  return windowAround(lines, from, to, height, width);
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
    return sortHints([
      ...((state.report?.length ?? 0) > 1 ? ["up/down scroll  enter or esc back"] : []),
      "enter or esc back",
      "esc back",
    ]);
  }
  const plan = state.plan;
  if (plan === undefined) return sortHints(["esc back"]);
  if (!planHasWork(plan)) {
    return sortHints([
      ...(plan.models.length > 1 ? ["up/down move  n or esc back"] : []),
      "n or esc back",
      "esc back",
    ]);
  }
  const options = moveOptions(plan);
  if (state.cursor >= plan.models.length && options.length > 0) {
    return sortHints([
      "up/down move  space tick  y move  n or esc back",
      "space tick  y move  n or esc back",
      "y move  n or esc back",
      "n or esc back",
    ]);
  }
  return sortHints([
    ...(plan.models.length + options.length > 1 ? ["up/down move  y move  n or esc back"] : []),
    "y move  n or esc back",
    "n or esc back",
  ]);
}
