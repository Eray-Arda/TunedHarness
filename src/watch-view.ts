import { stallReferenceTime, type Job, type JobState } from "./jobs.js";
import type { JobMessage } from "./messages.js";
import type { Entry } from "./transcript.js";
import { changesLabel, type Changes } from "./watch-changes.js";
import {
  renderLine,
  safeText,
  transcriptLinesWithHits,
  type Line,
  type Span,
  type Style,
} from "./watch-format.js";
import { displayWidth, padRight, splitChars, truncate, wrap } from "./text.js";
import { secondRunNote } from "./verify.js";

export interface HelperRow {
  job: Job;
  /** Present-tense phrase from the last tool call (`activityPhrase`); "" when none. */
  activity: string;
  filesRead: number;
  /** Running usage, which may include estimates from streamed model output. */
  liveTokens?: { total: number; estimated: boolean };
  /** Generation speed in tokens per second for a running helper; undefined until measured. */
  tokensPerSecond?: number;
  /**
   * Context window tokens in use by the latest message of the main conversation (not the running
   * token total); undefined before the first message or when the stream lacks usage events.
   */
  contextTokens?: number;
  changes?: Changes;
  /** Ids of unmet dependencies for a queued job. */
  blocked?: string[];
}

export interface ViewInput {
  /** Helper rows in display order (visibleJobs order). */
  rows: HelperRow[];
  selected?: string;
  /** True when the selected helper is open; false shows only the helper list. */
  open: boolean;
  /** Selected helper's transcript entries and messages. */
  entries: Entry[];
  messages: JobMessage[];
  truncated: boolean;
  expanded: boolean;
  /** Thinking blocks clicked open (entry `end` offsets); expanded globally when `expanded` is true. */
  thinkingExpanded?: ReadonlySet<number>;
  scroll: number;
  input: string;
  /** True when the message box is set to interrupt the helper's current step; default queue. */
  interrupt?: boolean;
  notice?: string;
  color: boolean;
  width: number;
  height: number;
  now: number;
  stallMs: number;
}

// Longest first: a narrow panel must still say how to quit. The send hint shows the current mode.
function openHints(mode: "queue" | "interrupt"): string[] {
  const label = mode === "queue" ? "queue" : "interrupt now";
  const short = mode === "queue" ? "queue" : "interrupt";
  return [
    `↑↓ scroll  ^o expand  enter send (${label})  Tab mode  ^x^x stop  esc back`,
    `↑↓ scroll  enter send (${label})  ^x^x stop  esc back`,
    `enter send (${label})  esc back`,
    `send: ${short}  esc back`,
    "esc back",
  ];
}
const LIST_HINTS = [
  "click open  ↑↓ select  enter open  ^x^x stop  esc quit",
  "click open  ↑↓ select  enter open  esc quit",
  "↑↓ select  enter open  esc quit",
  "esc quit",
];
const ROLE_WIDTH = 8;
/** A row's activity or task keeps at least this many columns before facts or the role are dropped. */
const MIN_DOING = 12;

function hintLine(width: number, hints: string[]): Line {
  return [span(hints.find((h) => displayWidth(h) <= width) ?? hints[hints.length - 1], "dim")];
}

const GLYPHS: Record<JobState, string> = {
  running: "●",
  queued: "○",
  done: "✓",
  failed: "✗",
  merged: "✓",
  cancelled: "✗",
};

const STATE_STYLES: Record<JobState, Style> = {
  running: "accent",
  queued: "warn",
  done: "ok",
  failed: "err",
  merged: "you",
  cancelled: "dim",
};

const STATE_ORDER: JobState[] = ["running", "queued", "done", "failed", "merged", "cancelled"];

function span(text: string, style?: Style): Span {
  return style === undefined ? { text } : { text, style };
}

function widthOf(spans: Line): number {
  let w = 0;
  for (const sp of spans) w += displayWidth(sp.text);
  return w;
}

function shortId(id: string): string {
  return id.slice(-4);
}

function parseMs(iso: string | undefined): number | undefined {
  if (iso === undefined) return undefined;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : undefined;
}

function formatDuration(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const p = (n: number) => String(n).padStart(2, "0");
  return h > 0 ? `${h}:${p(m)}:${p(s)}` : `${p(m)}:${p(s)}`;
}

function elapsedText(job: Job, now: number): string {
  if (job.state === "queued") return "";
  const start = parseMs(job.startedAt) ?? parseMs(job.createdAt);
  if (start === undefined) return "";
  if (job.state === "running") return formatDuration(Math.max(0, now - start));
  const end = parseMs(job.endedAt) ?? parseMs(job.mergedAt) ?? parseMs(job.createdAt) ?? now;
  return formatDuration(Math.max(0, end - start));
}

function ageText(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 90) return `${s}s`;
  if (s < 5400) return `${Math.round(s / 60)}m`;
  if (s < 129600) return `${Math.round(s / 3600)}h`;
  return `${Math.round(s / 86400)}d`;
}

function idleMs(job: Job, now: number): number | undefined {
  const ref = stallReferenceTime(job);
  return ref === undefined ? undefined : Math.max(0, now - ref);
}

/** The original task; "" when a damaged job record has none. */
function taskOf(job: Job): string {
  const task = job.taskHistory?.[0] ?? job.task;
  return typeof task === "string" ? task : "";
}

function firstLine(s: string): string {
  return safeText(s.split(/\r\n|\r|\n/)[0] ?? "");
}

/** Why the helper was started: `job.goal`'s first line, else the original task's first line. */
function goalOf(job: Job): string {
  const own = firstLine(job.goal ?? "").trim();
  if (own.length > 0) return own;
  return firstLine(taskOf(job)).trim();
}

function formatTokens(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0";
  if (n >= 1_000_000) {
    const m = Math.round(n / 100_000) / 10;
    return `${Number.isInteger(m) ? m : m.toFixed(1)}m`;
  }
  if (n >= 100_000) return `${Math.round(n / 1000)}k`;
  if (n >= 1000) {
    const k = Math.round(n / 100) / 10;
    return `${Number.isInteger(k) ? k : k.toFixed(1)}k`;
  }
  return String(Math.round(n));
}

/** Speed as "52 tok/s" (whole from ten up, one decimal below), or "" when unusable or rounding to zero. */
function formatSpeed(n: number | undefined): string {
  if (n === undefined || !Number.isFinite(n) || n <= 0) return "";
  const text = n >= 10 ? String(Math.round(n)) : n.toFixed(1);
  if (Number(text) <= 0) return "";
  return `${text} tok/s`;
}

/**
 * The recorded context window limit of the job, or undefined when the record lacks it or carries
 * a wrong type (old records and tampered ones stay valid; the field is only checked here).
 */
function contextLimitOf(job: Job): number | undefined {
  const limit = job.contextLimit;
  return typeof limit === "number" && Number.isFinite(limit) && limit > 0 ? limit : undefined;
}

/**
 * Context use of the latest message: `context 83k / 524k (16%)`, or `context 83k` without a known
 * limit; `short` gives the narrow `ctx 16%` / `ctx 83k` form. The percent is floored and capped
 * at 100. Normal below 80%, warning style from 80%, error style from 95%; without a limit, plain.
 */
function formatContext(tokens: number, limit: number | undefined, short: boolean): { text: string; style?: Style } {
  if (limit === undefined) {
    return short
      ? { text: `ctx ${formatTokens(tokens)}` }
      : { text: `context ${formatTokens(tokens)}` };
  }
  const pct = Math.min(100, Math.floor((tokens / limit) * 100));
  const style: Style | undefined = pct >= 95 ? "err" : pct >= 80 ? "warn" : undefined;
  const text = short
    ? `ctx ${pct}%`
    : `context ${formatTokens(tokens)} / ${formatTokens(limit)} (${pct}%)`;
  return style === undefined ? { text } : { text, style };
}

function tokenUsage(row: HelperRow): { total: number; estimated: boolean } | undefined {
  if (row.liveTokens) return row.liveTokens;
  const t = row.job.tokens;
  if (t && Number.isFinite(t.input + t.output)) return { total: t.input + t.output, estimated: false };
  return undefined;
}

function factsOf(row: HelperRow): string {
  const job = row.job;
  if (row.changes && row.changes.files > 0) return safeText(changesLabel(row.changes));
  if (job.state === "running") return `${row.filesRead} files read`;
  return "";
}

function buildRow(
  row: HelperRow,
  o: { selected: boolean; pos?: string; width: number; now: number; stallMs: number; open: boolean },
): Line {
  const job = row.job;
  const width = o.width;

  let idle: number | undefined;
  let warn = false;
  if (job.state === "running") {
    idle = idleMs(job, o.now);
    warn = idle !== undefined && o.stallMs > 0 && idle >= o.stallMs / 2;
  }
  const glyph = warn ? "⚠" : GLYPHS[job.state];
  const glyphStyle: Style = warn ? "warn" : STATE_STYLES[job.state];

  let doing = "";
  let note = ""; // never cut: it is the warning
  let doingStyle: Style | undefined = o.selected ? "bold" : undefined;
  if (job.state === "running") {
    const phrase = safeText(row.activity).trim();
    doing = phrase || firstLine(taskOf(job));
    if (idle !== undefined && idle >= 60_000) note = `quiet ${ageText(idle)}`;
    if (warn) doingStyle = "warn";
  } else if (job.state === "queued") {
    const blocked = row.blocked ?? [];
    doing = blocked.length > 0
      ? `queued (blocked: ${blocked.map((id) => safeText(shortId(id))).join(", ")})`
      : "queued";
    doingStyle = "warn";
  } else if (job.state === "failed") {
    doing = job.error ? firstLine(job.error) : firstLine(taskOf(job));
    doingStyle = "err";
  } else {
    // The gate note comes first, so that a narrow screen cuts the task and not the note.
    doing = [secondRunNote(job), firstLine(taskOf(job))].filter(Boolean).join(": ");
  }

  const elapsed = elapsedText(job, o.now);
  const roleRaw = safeText(job.role ?? "");
  const roleCell = padRight(truncate(roleRaw, ROLE_WIDTH), ROLE_WIDTH);
  const textStyle: Style | undefined = o.selected ? "bold" : undefined;

  const left = (withRole: boolean, shown: string): Line => {
    const out: Line = [];
    out.push(span(o.selected ? "▌" : " ", o.selected ? "accent" : undefined));
    out.push(span(glyph, glyphStyle));
    out.push(span(" "));
    out.push(span(safeText(shortId(job.id)), textStyle));
    if (withRole && roleRaw.length > 0) {
      out.push(span(" "));
      out.push(span(roleCell, textStyle));
    }
    if (elapsed) {
      out.push(span("  "));
      out.push(span(elapsed, textStyle));
    }
    if (shown) {
      out.push(span("  "));
      out.push(span(shown, doingStyle));
    }
    return out;
  };

  const facts = factsOf(row);
  const statusWord =
    job.state === "merged" || job.state === "failed" || job.state === "cancelled" ? job.state : "";
  const usage = tokenUsage(row);
  const tokens = usage ? `${usage.estimated ? "~" : ""}${formatTokens(usage.total)} tok` : "";
  const speed = job.state === "running" ? formatSpeed(row.tokensPerSecond) : "";

  // Context use of the opened helper: only the selected row of the detail view shows it. The user
  // asked for it, so on narrow terminals it is shortened (full, then short) and kept while speed,
  // facts, tokens and the role are dropped around it; it goes last.
  let contextFull: { text: string; style?: Style } | undefined;
  let contextShort: { text: string; style?: Style } | undefined;
  if (o.open === true && o.selected && row.contextTokens !== undefined && Number.isFinite(row.contextTokens)) {
    const limit = contextLimitOf(job);
    contextFull = formatContext(row.contextTokens, limit, false);
    contextShort = formatContext(row.contextTokens, limit, true);
  }

  const right = (includeFacts: boolean, includeTokens: boolean, includeSpeed: boolean, ctx: "full" | "short" | "none"): Line => {
    const parts: Line = [];
    const tokenText = [includeTokens ? tokens : "", includeSpeed ? speed : ""].filter(Boolean).join(" · ");
    const factsText = [includeFacts ? statusWord : "", tokenText, includeFacts ? facts : ""].filter(Boolean).join(" · ");
    if (factsText) parts.push(span(factsText, "dim"));
    const ctxPart = ctx === "full" ? contextFull : ctx === "short" ? contextShort : undefined;
    if (ctxPart !== undefined) {
      if (parts.length > 0) parts.push(span(" · "));
      parts.push(span(ctxPart.text, ctxPart.style));
    }
    if (o.pos) {
      if (parts.length > 0) parts.push(span("  "));
      parts.push(span(o.pos, "dim"));
    }
    return parts;
  };

  const whole = note ? (doing ? `${doing}  ${note}` : note) : doing;
  /** The row with the task or activity cut to the space left, or undefined when too little is left. */
  const tryFit = (withRole: boolean, r: Line): Line | undefined => {
    const rw = widthOf(r);
    const room = width - widthOf(left(withRole, "")) - (rw > 0 ? rw + 2 : 0) - (whole ? 2 : 0);
    let shown = whole;
    if (displayWidth(whole) > room) {
      const noteW = note ? displayWidth(note) + 2 : 0;
      if (room - noteW < MIN_DOING) return undefined;
      shown = truncate(doing, room - noteW) + (note ? `  ${note}` : "");
    } else if (room < 0) {
      return undefined;
    }
    const l = left(withRole, shown);
    return rw > 0 ? [...l, span(" ".repeat(width - widthOf(l) - rw)), ...r] : l;
  };

  // Narrow fallbacks. A row showing context keeps it to the end: everything with the full text,
  // everything with the short text, then speed, facts, tokens and the role are dropped one by
  // one while the short text stays, and only after the context is gone does the row fall back
  // to today's order. Rows without context keep exactly today's order.
  const tries: Array<[boolean, Line]> = [];
  if (contextFull !== undefined && contextShort !== undefined) {
    tries.push(
      [true, right(true, true, true, "full")],
      [true, right(true, true, true, "short")],
      [true, right(true, true, false, "short")],
      [true, right(false, true, false, "short")],
      [true, right(false, false, false, "short")],
      [false, right(false, false, false, "short")],
    );
  }
  tries.push([true, right(true, true, true, "none")], [true, right(true, true, false, "none")], [true, right(false, true, false, "none")]);
  for (const [withRole, line] of tries) {
    const fitted = tryFit(withRole, line);
    if (fitted) return fitted;
  }
  return tryFit(false, right(false, true, false, "none"))
    ?? tryFit(true, right(false, false, false, "none"))
    ?? tryFit(false, right(false, false, false, "none"))
    ?? left(false, whole);
}

function windowIndices(n: number, selIdx: number, max: number): { start: number; end: number } {
  if (n <= max) return { start: 0, end: n };
  const count = (s: number, e: number): number => (e - s) + (s > 0 ? 1 : 0) + (e < n ? 1 : 0);
  let start = 0;
  let end = n;
  while (end - start > 1 && count(start, end) > max) {
    if (selIdx <= start) end--;
    else if (selIdx >= end - 1) start++;
    else if (selIdx - start > end - 1 - selIdx) start++;
    else end--;
  }
  return { start, end };
}

/** The `    why <goal>` second line of a helper row; selected text is bold, others dim. */
function buildWhyLine(goalText: string, width: number, selected: boolean): Line {
  const label = "    why";
  const prefix = `${label} `;
  if (width <= 0) return [];
  if (width <= displayWidth(label)) return [span(truncate(label, width), "accent")];
  if (width <= displayWidth(prefix)) return [span(label, "accent")];
  const avail = width - displayWidth(prefix);
  return [
    span("    "),
    span("why", "accent"),
    span(" "),
    span(truncate(goalText, avail), selected ? "bold" : "dim"),
  ];
}

interface HelperRegion {
  lines: Line[];
  selectedWhyShown: boolean;
  helperHits: (string | undefined)[];
}

/**
 * Windowed helper rows (each 1 line, plus an optional `why` line) that fit in
 * `lineBudget` lines. When space is tight, unselected `why` lines are dropped first,
 * then the selected one; `+N more` indicators are only kept when they fit.
 */
function helperRegion(
  input: ViewInput,
  selIdx: number,
  o: { maxBaseLines: number; lineBudget: number; width: number },
): HelperRegion {
  const rows = input.rows;
  const budget = Number.isFinite(o.lineBudget) ? Math.max(0, Math.floor(o.lineBudget)) : 0;
  if (rows.length === 0 || budget === 0) return { lines: [], selectedWhyShown: false, helperHits: [] };
  const selInRange = selIdx >= 0 && selIdx < rows.length;
  const selWhy = selInRange ? goalOf(rows[selIdx].job) : "";
  let baseCap = Math.min(Math.max(1, Math.floor(o.maxBaseLines)), budget);
  if (selWhy && budget >= 2) baseCap = Math.min(baseCap, budget - 1);
  baseCap = Math.max(1, baseCap);
  const { start, end } = windowIndices(rows.length, selIdx, baseCap);
  const selectedInWindow = selInRange && selIdx >= start && selIdx < end;
  const reserveWhy = selectedInWindow && selWhy && budget >= 2 ? 1 : 0;
  let before = start > 0;
  let after = end < rows.length;
  while ((end - start) + (before ? 1 : 0) + (after ? 1 : 0) + reserveWhy > budget) {
    if (after) after = false;
    else if (before) before = false;
    else break;
  }
  const baseLines = (end - start) + (before ? 1 : 0) + (after ? 1 : 0);
  let remaining = Math.max(0, budget - baseLines);
  const whyIndices = new Set<number>();
  if (selectedInWindow && selWhy && remaining > 0) {
    whyIndices.add(selIdx);
    remaining--;
  }
  for (let i = start; i < end && remaining > 0; i++) {
    if (i === selIdx) continue;
    if (goalOf(rows[i].job)) {
      whyIndices.add(i);
      remaining--;
    }
  }
  const out: Line[] = [];
  const helperHits: (string | undefined)[] = [];
  if (before) {
    out.push([span(`+${start} more`, "dim")]);
    helperHits.push(undefined);
  }
  for (let i = start; i < end; i++) {
    const row = rows[i];
    const selected = row.job.id === input.selected;
    out.push(buildRow(row, { selected, width: o.width, now: input.now, stallMs: input.stallMs, open: input.open === true }));
    helperHits.push(row.job.id);
    if (whyIndices.has(i)) {
      out.push(buildWhyLine(goalOf(row.job), o.width, selected));
      helperHits.push(row.job.id);
    }
  }
  if (after) {
    out.push([span(`+${rows.length - end} more`, "dim")]);
    helperHits.push(undefined);
  }
  return { lines: out, helperHits, selectedWhyShown: selInRange && whyIndices.has(selIdx) };
}

function headerLine(input: ViewInput, width: number): Line {
  const counts = STATE_ORDER
    .map((state) => [state, input.rows.filter((r) => r.job.state === state).length] as const)
    .filter(([, n]) => n > 0)
    .map(([state, n]) => `${n} ${state}`);
  const left: Line = [span("harness", "bold")];
  if (counts.length > 0) left.push(span(`  ${counts.join(" · ")}`));
  const usages = input.rows.map(tokenUsage).filter((usage) => usage !== undefined);
  if (!input.open && usages.length > 0) {
    const count = usages.reduce((sum, usage) => sum + usage.total, 0);
    const estimated = usages.some((usage) => usage.estimated);
    const total = `  · ${estimated ? "~" : ""}${formatTokens(count)} tok total`;
    if (widthOf(left) + displayWidth(total) <= width) left.push(span(total, "dim"));
  }
  let selectedRow = input.rows.find((r) => r.job.id === input.selected);
  if (!selectedRow) selectedRow = input.rows[0];
  const model = selectedRow ? safeText(selectedRow.job.model ?? "").trim() : "";
  if (model) {
    const lw = widthOf(left);
    const mw = displayWidth(model);
    if (lw + 2 + mw <= width) {
      return [...left, span(" ".repeat(width - lw - mw)), span(model, "dim")];
    }
  }
  return left;
}

function taskRuleLine(input: ViewInput, width: number): Line {
  const selectedRow = input.rows.find((r) => r.job.id === input.selected) ?? input.rows[0];
  if (!selectedRow) return [span("─".repeat(Math.max(1, width)), "dim")];
  const tail = safeText(shortId(selectedRow.job.id));
  const task = firstLine(taskOf(selectedRow.job));
  const head = `── ${tail} · ${task} `;
  const headW = displayWidth(head);
  if (headW >= width) return [span(head, "dim")];
  return [span(head + "─".repeat(width - headW), "dim")];
}

function selectedRuleLine(selectedRow: HelperRow | undefined, width: number): Line {
  if (!selectedRow) return [span("─".repeat(Math.max(1, width)), "dim")];
  const tail = safeText(shortId(selectedRow.job.id));
  const role = safeText(selectedRow.job.role ?? "").trim();
  const head = `── ${tail} · ${role} `;
  const headW = displayWidth(head);
  if (headW >= width) return [span(head, "dim")];
  return [span(head + "─".repeat(width - headW), "dim")];
}

/** `GOAL  <text>` lines: hanging indent 6, wrapped to the width, at most 3 lines, last cut with `…`. */
function goalBlockLines(goalText: string, width: number, maxLines = 3): Line[] {
  const clean = safeText(goalText).trim();
  if (!clean || width <= 0) return [];
  const label = "GOAL";
  const indentWidth = displayWidth(`${label}  `);
  if (width <= indentWidth) return [[span(truncate(label, width), "accent")]];
  const avail = width - indentWidth;
  const wrapped = wrap(clean, avail);
  const shown = wrapped.slice(0, maxLines);
  if (wrapped.length > maxLines && maxLines > 0) {
    shown[maxLines - 1] = truncate(wrapped.slice(maxLines - 1).join(" "), avail);
  }
  return shown.map((text, i) => i === 0
    ? [span(label, "accent"), span("  "), span(text)]
    : [span(" ".repeat(indentWidth)), span(text)]);
}

function inputLine(raw: string, tail: string | undefined, width: number): Line {
  if (width <= 0) return [];
  const prefix = "› ";
  const empty = raw.length === 0;
  let shown = empty ? (tail ? `message ${tail}` : "message") : safeText(raw.replace(/\r\n|\r|\n/g, "⏎"));
  const prefixW = displayWidth(prefix);
  const available = width - prefixW;
  if (available <= 0) return [span("…")];
  if (displayWidth(shown) > available) {
    if (available === 1) {
      shown = "…";
    } else {
      const chars = splitChars(shown);
      let kept = "";
      let w = 0;
      for (let i = chars.length - 1; i >= 0; i--) {
        const cw = displayWidth(chars[i]);
        if (w + cw > available - 1) break;
        kept = chars[i] + kept;
        w += cw;
      }
      shown = "…" + kept;
    }
  }
  return [span(prefix, "accent"), span(shown, empty ? "dim" : undefined)];
}

type Tier = "A" | "B" | "C" | "empty";

interface Computed {
  width: number;
  height: number;
  tier: Tier;
  selIdx: number;
  selectedRow?: HelperRow;
  transcript: Line[];
  /** For each transcript line, the thinking block it belongs to (entry `end` offset), if any. */
  transcriptHits: (number | undefined)[];
  transcriptRows: number;
  helperLines: Line[];
  header?: Line;
  separatorLines: Line[];
  bottomRule: boolean;
  showInput: boolean;
  showNotice: boolean;
  showHint: boolean;
  notice?: string;
}

function normalizeWidth(w: number): number {
  return Number.isFinite(w) && w > 0 ? Math.floor(w) : 80;
}

function normalizeHeight(h: number): number {
  return Number.isFinite(h) ? Math.max(0, Math.floor(h)) : 24;
}

function backLabel(width: number): string {
  return width >= 20 ? "[← Back]" : "←";
}

function compute(input: ViewInput): Computed {
  const width = normalizeWidth(input.width);
  const topWidth = input.open ? Math.max(0, width - displayWidth(backLabel(width)) - 1) : width;
  const height = normalizeHeight(input.height);
  const base: Computed = {
    width,
    height,
    tier: "empty",
    selIdx: 0,
    transcript: [],
    transcriptHits: [],
    transcriptRows: 0,
    helperLines: [],
    separatorLines: [],
    bottomRule: false,
    showInput: false,
    showNotice: false,
    showHint: false,
  };
  if (height <= 0 || input.rows.length === 0) return base;

  let selIdx = input.rows.findIndex((r) => r.job.id === input.selected);
  if (selIdx < 0) selIdx = 0;
  const selectedRow = input.rows[selIdx];
  const transcriptRender = transcriptLinesWithHits({
    entries: input.entries,
    messages: input.messages,
    width,
    expanded: input.expanded,
    ...(input.thinkingExpanded !== undefined ? { thinkingExpanded: input.thinkingExpanded } : {}),
    jobState: selectedRow.job.state,
    worktree: selectedRow.job.worktree,
    truncated: input.truncated,
  });
  const transcript = transcriptRender.lines;
  const transcriptHits = transcriptRender.thinkingHits;
  const notice = input.notice !== undefined ? safeText(input.notice) : undefined;
  const hasNotice = notice !== undefined && notice.length > 0;

  if (height >= 12) {
    const fixed = 4; // header, closing rule, input, hint/notice
    const maxBaseLines = Math.min(6, Math.floor(height / 4));
    const selWhy = goalOf(selectedRow.job);
    const ruleLine = selectedRuleLine(selectedRow, width);
    const goalLines = selWhy ? goalBlockLines(selWhy, width, 3) : [];
    const fullSep = [ruleLine, ...goalLines];
    const collapsedSep = [taskRuleLine(input, width)];
    let sep = collapsedSep;
    let region: HelperRegion | undefined;
    if (goalLines.length > 0) {
      const win = windowIndices(input.rows.length, selIdx, maxBaseLines);
      const baseWindowLines = (win.end - win.start) + (win.start > 0 ? 1 : 0) + (win.end < input.rows.length ? 1 : 0);
      const budgetFull = height - fixed - fullSep.length - 1;
      if (budgetFull >= baseWindowLines + (selWhy ? 1 : 0)) {
        const candidate = helperRegion(input, selIdx, { maxBaseLines, lineBudget: budgetFull, width });
        if (candidate.selectedWhyShown) {
          sep = fullSep;
          region = candidate;
        }
      }
    }
    if (!region) {
      const budget = Math.max(1, height - fixed - collapsedSep.length - 1);
      region = helperRegion(input, selIdx, { maxBaseLines, lineBudget: budget, width });
      sep = collapsedSep;
      // No GOAL text to show: keep the role rule line.
      if (goalLines.length === 0) sep = [ruleLine];
    }
    const helperLines = region.lines;
    const transcriptRows = Math.max(0, height - fixed - sep.length - helperLines.length);
    return {
      ...base,
      tier: "A",
      selIdx,
      selectedRow,
      transcript,
      transcriptHits,
      transcriptRows,
      helperLines,
      header: headerLine(input, topWidth),
      separatorLines: sep,
      bottomRule: true,
      showInput: true,
      showHint: true,
      notice: hasNotice ? notice : undefined,
    };
  }
  if (height >= 6) {
    const pos = `${selIdx + 1}/${input.rows.length}`;
    const helperLines = [buildRow(selectedRow, {
      selected: true,
      pos,
      width: topWidth,
      now: input.now,
      stallMs: input.stallMs,
      open: true,
    })];
    const selWhy = goalOf(selectedRow.job);
    if (selWhy) helperLines.push(buildWhyLine(selWhy, width, true));
    return {
      ...base,
      tier: "B",
      selIdx,
      selectedRow,
      transcript,
      transcriptHits,
      transcriptRows: Math.max(0, height - 2 - helperLines.length),
      helperLines,
      showInput: true,
      showHint: true,
      notice: hasNotice ? notice : undefined,
    };
  }
  const showInput = height >= 2;
  const showNotice = hasNotice && height >= 3;
  const transcriptRows = Math.max(0, height - 1 - (showInput ? 1 : 0) - (showNotice ? 1 : 0));
  const helperLines = [buildRow(selectedRow, {
    selected: true,
    width: topWidth,
    now: input.now,
    stallMs: input.stallMs,
    open: true,
  })];
  return {
    ...base,
    tier: "C",
    selIdx,
    selectedRow,
    transcript,
    transcriptHits,
    transcriptRows,
    helperLines,
    showInput,
    showNotice,
    notice: hasNotice ? notice : undefined,
  };
}

function clampScroll(scroll: number, max: number): number {
  if (!Number.isFinite(scroll)) return 0;
  return Math.min(Math.max(0, Math.trunc(scroll)), max);
}

export interface ViewRender {
  lines: string[];
  /** For each screen line, the thinking block (entry `end` offset) it belongs to, if any. */
  thinkingHits: (number | undefined)[];
  /** For each list line, the full helper id that can be opened by clicking it. */
  helperHits: (string | undefined)[];
  /** One-based terminal coordinates of the Back control in the open helper view. */
  backHit?: { row: number; startColumn: number; endColumn: number };
}

/**
 * Pure renderer for the interactive watch screen: helper rows on top, the selected helper's
 * transcript below. Returns at most `height` lines, each at most `width` columns wide, painted
 * only when `color` is true, plus a per-line map of thinking blocks for mouse clicks.
 */
export function renderViewWithHits(input: ViewInput): ViewRender {
  const c = compute(input);
  if (c.height <= 0) return { lines: [], thinkingHits: [], helperHits: [] };
  const color = input.color === true;

  if (c.tier === "empty") {
    const lines = [renderLine([span("Waiting for jobs…  esc quit", "dim")], c.width, color)];
    while (lines.length < c.height) lines.push("");
    return { lines: lines.slice(0, c.height), thinkingHits: new Array(c.height).fill(undefined), helperHits: new Array(c.height).fill(undefined) };
  }

  if (input.open !== true) {
    return renderList(input, c, color);
  }

  const lines: Line[] = [];
  const hints = openHints(input.interrupt === true ? "interrupt" : "queue");
  const maxScroll = Math.max(0, c.transcript.length - c.transcriptRows);
  const scroll = clampScroll(input.scroll, maxScroll);
  const start = Math.max(0, c.transcript.length - c.transcriptRows - scroll);
  const body: Line[] = c.transcriptRows > 0 ? c.transcript.slice(start, start + c.transcriptRows) : [];
  const bodyHits: (number | undefined)[] = [];
  for (let i = 0; i < c.transcriptRows; i++) {
    const idx = start + i;
    bodyHits.push(idx < c.transcript.length ? c.transcriptHits[idx] : undefined);
  }
  while (body.length < c.transcriptRows) body.push([]);

  let bodyStart = 0;
  if (c.tier === "A") {
    if (c.header) lines.push(c.header);
    lines.push(...c.helperLines);
    lines.push(...c.separatorLines);
    bodyStart = lines.length;
    lines.push(...body);
    lines.push([span("─".repeat(Math.max(1, c.width)), "dim")]);
    const selected = c.selectedRow;
    lines.push(inputLine(input.input, selected ? safeText(shortId(selected.job.id)) : undefined, c.width));
    lines.push(c.notice !== undefined ? [span(c.notice, "warn")] : hintLine(c.width, hints));
  } else if (c.tier === "B") {
    lines.push(...c.helperLines);
    bodyStart = lines.length;
    lines.push(...body);
    const selected = c.selectedRow;
    lines.push(inputLine(input.input, selected ? safeText(shortId(selected.job.id)) : undefined, c.width));
    lines.push(c.notice !== undefined ? [span(c.notice, "warn")] : hintLine(c.width, hints));
  } else {
    lines.push(...c.helperLines);
    bodyStart = lines.length;
    lines.push(...body);
    if (c.showNotice && c.notice !== undefined) lines.push([span(c.notice, "warn")]);
    if (c.showInput) {
      const selected = c.selectedRow;
      lines.push(inputLine(input.input, selected ? safeText(shortId(selected.job.id)) : undefined, c.width));
    }
  }

  const painted = lines.map((line) => renderLine(line, c.width, color));
  const label = backLabel(c.width);
  const labelWidth = displayWidth(label);
  const topWidth = Math.max(0, c.width - labelWidth - 1);
  const topText = renderLine(lines[0], topWidth, false);
  const gap = c.width - labelWidth - displayWidth(topText);
  painted[0] = renderLine(lines[0], topWidth, color) + " ".repeat(gap) + renderLine([span(label, "accent")], labelWidth, color);
  const thinkingHits: (number | undefined)[] = new Array(lines.length).fill(undefined);
  for (let i = 0; i < bodyHits.length; i++) {
    const idx = bodyStart + i;
    if (idx >= 0 && idx < thinkingHits.length) thinkingHits[idx] = bodyHits[i];
  }
  while (painted.length < c.height) {
    painted.push("");
    thinkingHits.push(undefined);
  }
  return {
    lines: painted.slice(0, c.height),
    thinkingHits: thinkingHits.slice(0, c.height),
    helperHits: new Array(c.height).fill(undefined),
    backHit: { row: 1, startColumn: c.width - labelWidth + 1, endColumn: c.width },
  };
}

export function renderView(input: ViewInput): string[] {
  return renderViewWithHits(input).lines;
}

/** The helper list alone: header, windowed rows, and the notice or key hints. */
function renderList(input: ViewInput, c: Computed, color: boolean): ViewRender {
  const showHeader = c.height >= 3;
  const showFooter = c.height >= 2;
  const max = Math.max(1, c.height - (showHeader ? 1 : 0) - (showFooter ? 1 : 0));
  const lines: Line[] = [];
  if (showHeader) lines.push(headerLine(input, c.width));
  const region = helperRegion(input, c.selIdx, { maxBaseLines: max, lineBudget: max, width: c.width });
  lines.push(...region.lines);
  const helperHits = showHeader ? [undefined, ...region.helperHits] : region.helperHits;
  while (showFooter && lines.length < c.height - 1) lines.push([]);
  if (showFooter) {
    lines.push(c.notice !== undefined ? [span(c.notice, "warn")] : hintLine(c.width, LIST_HINTS));
  }
  const painted = lines.map((line) => renderLine(line, c.width, color));
  while (painted.length < c.height) painted.push("");
  while (helperHits.length < c.height) helperHits.push(undefined);
  return {
    lines: painted.slice(0, c.height),
    helperHits: helperHits.slice(0, c.height),
    thinkingHits: new Array(c.height).fill(undefined),
  };
}

export function viewMaxScroll(input: ViewInput): number {
  const c = compute(input);
  if (c.tier === "empty" || input.open !== true) return 0;
  return Math.max(0, c.transcript.length - c.transcriptRows);
}
