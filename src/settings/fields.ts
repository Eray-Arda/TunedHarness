import { displayWidth, splitChars, truncate } from "../text.js";
import { safeText, type Line, type Span, type Style } from "../watch-format.js";
import type { Key } from "../watch-state.js";

/**
 * Pure text, secret, pick-list and checkbox widgets shared by every settings tab. None of them
 * ever render a secret value: a secret is shown as bullets, at most 12, and `cleanSecret` trims a
 * pasted value before it is saved.
 */

function span(text: string, style?: Style): Span {
  return style === undefined ? { text } : { text, style };
}

function charOf(key: Key): string | undefined {
  return key.name === "char" ? key.ch : undefined;
}

function backspaceText(text: string): string {
  const chars = Array.from(text);
  if (chars.length === 0) return text;
  return chars.slice(0, -1).join("");
}

// ---------------------------------------------------------------------------
// Text field
// ---------------------------------------------------------------------------

export interface TextField {
  text: string;
  error?: string;
}

/**
 * Apply a key to a single-line text field: characters and pastes append (line breaks in a paste
 * become spaces), backspace deletes. Returns undefined for keys the field does not use (enter,
 * escape, arrows, tab), so the caller can pass them on.
 */
export function editText(f: TextField, key: Key): TextField | undefined {
  const ch = charOf(key);
  if (ch !== undefined) return { ...f, text: f.text + ch, error: undefined };
  if (key.name === "paste") {
    const pasted = key.text.replace(/[\r\n]+/g, " ");
    return { ...f, text: f.text + pasted, error: undefined };
  }
  if (key.name === "backspace") return { ...f, text: backspaceText(f.text), error: undefined };
  return undefined;
}

/** Trim a pasted secret and drop line breaks, so `" abc\n"` is saved as `"abc"`. */
export function cleanSecret(text: string): string {
  return text.replace(/[\r\n]+/g, "").trim();
}

/**
 * Like `editText`, but for a secret field: a paste loses its line breaks and surrounding
 * whitespace instead of turning them into spaces, so a secret pasted over several lines is not
 * left with spaces inside that `cleanSecret` cannot repair.
 */
export function editSecret(f: TextField, key: Key): TextField | undefined {
  if (key.name === "paste") {
    const pasted = key.text.replace(/[\r\n]+/g, "").trim();
    return { ...f, text: f.text + pasted, error: undefined };
  }
  return editText(f, key);
}

/** The most bullets a masked secret shows; the value itself is never rendered. */
export const MAX_MASKED_BULLETS = 12;

/**
 * A masked secret line: the label, then one bullet per character (at most 12), never the value.
 * The whole line is cut to `width` columns.
 */
export function maskedLine(label: string, text: string, width: number): Line {
  const safe = safeText(label);
  const count = Array.from(text).length;
  const room = Math.max(0, width - displayWidth(safe) - 1);
  const bullets = Math.min(count, MAX_MASKED_BULLETS, room);
  return [span(safe, "dim"), span("•".repeat(bullets))];
}

/** The end of `s` within `max` display columns, prefixed with "…" when anything is cut off the front. */
function tailWithin(s: string, max: number): string {
  if (max <= 0) return "";
  if (displayWidth(s) <= max) return s;
  if (max === 1) return "…";
  let out = "";
  let w = 0;
  const chars = splitChars(s);
  for (let i = chars.length - 1; i >= 0; i--) {
    const ch = chars[i]!;
    const cw = displayWidth(ch);
    if (w + cw > max - 1) break; // reserve one column for the leading "…"
    out = ch + out;
    w += cw;
  }
  return "…" + out;
}

/** The insertion mark: shown right after the text, where typing continues. One column wide. */
const INSERTION_MARK = "▏";

/**
 * A label and a value on one line: the label dimmed, then the text, then an insertion mark (accent)
 * right after it, so an empty field still shows where typing goes. When they do not fit, the END of
 * the text is shown with a leading "…" — the end is where typing happens — and the line is never
 * wider than `width` (the mark counts in the width). Both texts pass through `safeText`.
 */
export function textLine(label: string, text: string, width: number): Line {
  const safeLabel = safeText(label);
  const safeValue = safeText(text);
  const mark = span(INSERTION_MARK, "accent");
  if (safeLabel === "") return [span(tailWithin(safeValue, Math.max(0, width - 1))), mark];
  const lw = displayWidth(safeLabel);
  if (lw + 1 + displayWidth(safeValue) + 1 <= width) {
    return [span(safeLabel, "dim"), span(" "), span(safeValue), mark];
  }
  const avail = width - lw - 1 - 1; // the label, the space and the insertion mark reserve columns
  if (avail <= 0) return [span(truncate(safeLabel, Math.max(1, width)), "dim")]; // even the label alone must fit
  return [span(safeLabel, "dim"), span(" "), span(tailWithin(safeValue, avail)), mark];
}

// ---------------------------------------------------------------------------
// Pick list (filterable, scrolling)
// ---------------------------------------------------------------------------

export interface PickList {
  filter: string;
  cursor: number;
}

/** Items matching the filter, case-insensitively, in their original order. */
export function pickItems(p: PickList, items: string[]): string[] {
  const needle = p.filter.trim().toLowerCase();
  if (needle === "") return [...items];
  return items.filter((item) => item.toLowerCase().includes(needle));
}

export function initialPick(): PickList {
  return { filter: "", cursor: 0 };
}

/**
 * Move a pick list: typing refines the filter (cursor back to the top), up/down move the cursor,
 * backspace widens it, enter chooses the highlighted item. Every printable key refines the filter,
 * so this is a search box, not a j/k list. Returns the chosen item on enter, otherwise undefined.
 */
export function pickReduce(
  p: PickList,
  key: Key,
  items: string[],
): { pick: PickList; chosen?: string } {
  const filtered = pickItems(p, items);
  const ch = charOf(key);

  if (ch !== undefined) {
    return { pick: { filter: p.filter + ch, cursor: 0 } };
  }
  if (key.name === "paste") {
    return { pick: { filter: p.filter + key.text.replace(/[\r\n]+/g, " "), cursor: 0 } };
  }
  if (key.name === "backspace") {
    return { pick: { filter: backspaceText(p.filter), cursor: 0 } };
  }
  if (key.name === "up" || key.name === "down") {
    const count = filtered.length;
    if (count === 0) return { pick: p };
    const delta = key.name === "up" ? -1 : 1;
    const cursor = Math.min(Math.max(p.cursor + delta, 0), count - 1);
    return { pick: { ...p, cursor } };
  }
  if (key.name === "enter") {
    const chosen = filtered[p.cursor];
    return chosen === undefined ? { pick: p } : { pick: p, chosen };
  }
  return { pick: p };
}

/**
 * The pick list view: the filter line, then the matching items (scrolling to keep the cursor
 * visible), the highlighted item marked. Never wider than `size.width`, never taller than
 * `size.height`.
 */
export function pickView(
  p: PickList,
  items: string[],
  size: { width: number; height: number },
): Line[] {
  const width = Math.max(1, Math.floor(size.width));
  const height = Math.max(0, Math.floor(size.height));
  if (height <= 0) return [];
  const filtered = pickItems(p, items);
  const lines: Line[] = [[
    span("› ", "accent"),
    span(p.filter === "" ? "(type to filter)" : safeText(p.filter), p.filter === "" ? "dim" : undefined),
  ]];
  const listHeight = Math.max(0, height - 1);
  if (filtered.length === 0) {
    lines.push([span("  (no matches)", "dim")]);
  } else {
    const needMore = filtered.length > listHeight;
    const rowsHeight = needMore ? Math.max(0, listHeight - 1) : listHeight;
    const cursor = Math.min(p.cursor, filtered.length - 1);
    let start = Math.max(0, cursor - Math.floor(rowsHeight / 2));
    start = Math.min(start, Math.max(0, filtered.length - rowsHeight));
    const shown = filtered.slice(start, start + rowsHeight);
    shown.forEach((item, i) => {
      const index = start + i;
      const focused = index === cursor;
      lines.push([
        span(focused ? "▸ " : "  ", focused ? "accent" : undefined),
        span(truncate(safeText(item), Math.max(1, width - 2)), focused ? "bold" : undefined),
      ]);
    });
    if (needMore) {
      lines.push([span(`  ${filtered.length - rowsHeight} more`, "dim")]);
    }
  }
  return lines.slice(0, height);
}

// ---------------------------------------------------------------------------
// Checkbox list
// ---------------------------------------------------------------------------

/**
 * Move a checkbox list: up/down (or k/j) move the cursor, space toggles the highlighted item.
 * Other keys leave the list unchanged.
 */
export function checkReduce(
  ticked: string[],
  cursor: number,
  key: Key,
  items: string[],
): { ticked: string[]; cursor: number } {
  const ch = charOf(key);
  const up = key.name === "up" || (key.name === "char" && key.ch === "k");
  const down = key.name === "down" || (key.name === "char" && key.ch === "j");
  if (up || down) {
    const count = items.length;
    if (count === 0) return { ticked, cursor: 0 };
    const delta = up ? -1 : 1;
    return { ticked, cursor: Math.min(Math.max(cursor + delta, 0), count - 1) };
  }
  if (key.name === "char" && key.ch === " ") {
    const item = items[cursor];
    if (item === undefined) return { ticked, cursor };
    const set = new Set(ticked);
    if (set.has(item)) set.delete(item);
    else set.add(item);
    return { ticked: [...set], cursor };
  }
  return { ticked, cursor };
}

/** One checkbox line per item, the cursor marked; each line cut to `width` columns. */
export function checkView(
  ticked: string[],
  cursor: number,
  items: string[],
  width: number,
): Line[] {
  const set = new Set(ticked);
  const w = Math.max(1, Math.floor(width));
  return items.map((item, i) => {
    const focused = i === cursor;
    const on = set.has(item);
    return [
      span(focused ? "▸ " : "  ", focused ? "accent" : undefined),
      span(on ? "[x] " : "[ ] ", on ? "ok" : "dim"),
      span(truncate(safeText(item), Math.max(1, w - 5)), focused ? "bold" : undefined),
    ];
  });
}
