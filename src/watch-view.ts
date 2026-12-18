import { stallReferenceTime, type Job, type JobState } from "./jobs.js";
import type { JobMessage } from "./messages.js";
import type { Entry } from "./transcript.js";
import { changesLabel, type Changes } from "./watch-changes.js";
import {
  renderLine,
  safeText,
  transcriptLines,
  type Line,
  type Span,
  type Style,
} from "./watch-format.js";
import { displayWidth, padRight, truncate } from "./text.js";

export interface HelperRow {
  job: Job;
  /** Present-tense phrase from the last tool call (`activityPhrase`); "" when none. */
  activity: string;
  filesRead: number;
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
const HINTS_QUEUE = [
  "↑↓ scroll  ^o expand  enter send (queue)  Tab mode  ^x^x stop  esc back",
  "↑↓ scroll  enter send (queue)  ^x^x stop  esc back",
  "enter send (queue)  esc back",
  "esc back",
];
const HINTS_INTERRUPT = [
  "↑↓ scroll  ^o expand  enter send (interrupt now)  Tab mode  ^x^x stop  esc back",
  "↑↓ scroll  enter send (interrupt now)  ^x^x stop  esc back",
  "enter send (interrupt now)  esc back",
  "esc back",
];
function openHints(input: ViewInput): string[] {
  return input.interrupt === true ? HINTS_INTERRUPT : HINTS_QUEUE;
}
const LIST_HINTS = [
  "↑↓ select  enter open  ^x^x stop  esc quit",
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

function taskOf(job: Job): string {
  return job.taskHistory?.[0] ?? job.task;
}

function firstLine(s: string): string {
  return safeText(s.split(/\r\n|\r|\n/)[0] ?? "");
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

function factsOf(row: HelperRow): string {
  const job = row.job;
  if (row.changes && row.changes.files > 0) return safeText(changesLabel(row.changes));
  if (job.state === "running") return `${row.filesRead} files read`;
  if (job.state === "done" || job.state === "failed" || job.state === "merged" || job.state === "cancelled") {
    const t = job.tokens;
    if (t && Number.isFinite(t.input + t.output)) return `${formatTokens(t.input + t.output)} tok`;
  }
  return "";
}

function buildRow(
  row: HelperRow,
  o: { selected: boolean; pos?: string; width: number; now: number; stallMs: number },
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
    doing = firstLine(taskOf(job));
  }

  const elapsed = elapsedText(job, o.now);
  const roleRaw = safeText(job.role);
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
  const factsText = statusWord ? (facts ? `${statusWord} · ${facts}` : statusWord) : facts;

  const right = (includeFacts: boolean): Line => {
    const parts: Line = [];
    if (includeFacts && factsText) parts.push(span(factsText, "dim"));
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

  return tryFit(true, right(true))
    ?? tryFit(true, right(false))
    ?? tryFit(false, right(false))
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

function helperLinesForTierA(
  input: ViewInput,
  selIdx: number,
  max: number,
  width: number,
): Line[] {
  const rows = input.rows;
  const { start, end } = windowIndices(rows.length, selIdx, max);
  const out: Line[] = [];
  if (start > 0) out.push([span(`+${start} more`, "dim")]);
  for (let i = start; i < end; i++) {
    out.push(buildRow(rows[i], {
      selected: rows[i].job.id === input.selected,
      width,
      now: input.now,
      stallMs: input.stallMs,
    }));
  }
  if (end < rows.length) out.push([span(`+${rows.length - end} more`, "dim")]);
  return out;
}

function headerLine(input: ViewInput, width: number): Line {
  const counts = STATE_ORDER
    .map((state) => [state, input.rows.filter((r) => r.job.state === state).length] as const)
    .filter(([, n]) => n > 0)
    .map(([state, n]) => `${n} ${state}`);
  const left: Line = [span("harness", "bold")];
  if (counts.length > 0) left.push(span(`  ${counts.join(" · ")}`));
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
      const chars = Array.from(shown);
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
  transcriptRows: number;
  helperLines: Line[];
  header?: Line;
  taskRule?: Line;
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

function compute(input: ViewInput): Computed {
  const width = normalizeWidth(input.width);
  const height = normalizeHeight(input.height);
  const base: Computed = {
    width,
    height,
    tier: "empty",
    selIdx: 0,
    transcript: [],
    transcriptRows: 0,
    helperLines: [],
    bottomRule: false,
    showInput: false,
    showNotice: false,
    showHint: false,
  };
  if (height <= 0 || input.rows.length === 0) return base;

  let selIdx = input.rows.findIndex((r) => r.job.id === input.selected);
  if (selIdx < 0) selIdx = 0;
  const selectedRow = input.rows[selIdx];
  const transcript = transcriptLines({
    entries: input.entries,
    messages: input.messages,
    width,
    expanded: input.expanded,
    jobState: selectedRow.job.state,
    worktree: selectedRow.job.worktree,
    truncated: input.truncated,
  });
  const notice = input.notice !== undefined ? safeText(input.notice) : undefined;
  const hasNotice = notice !== undefined && notice.length > 0;

  if (height >= 12) {
    const maxHelpers = Math.min(6, Math.floor(height / 4));
    const helperLines = helperLinesForTierA(input, selIdx, maxHelpers, width);
    const transcriptRows = Math.max(0, height - 5 - helperLines.length);
    return {
      ...base,
      tier: "A",
      selIdx,
      selectedRow,
      transcript,
      transcriptRows,
      helperLines,
      header: headerLine(input, width),
      taskRule: taskRuleLine(input, width),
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
      width,
      now: input.now,
      stallMs: input.stallMs,
    })];
    return {
      ...base,
      tier: "B",
      selIdx,
      selectedRow,
      transcript,
      transcriptRows: Math.max(0, height - 3),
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
    width,
    now: input.now,
    stallMs: input.stallMs,
  })];
  return {
    ...base,
    tier: "C",
    selIdx,
    selectedRow,
    transcript,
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

/**
 * Pure renderer for the interactive watch screen: helper rows on top, the selected helper's
 * transcript below. Returns at most `height` lines, each at most `width` columns wide, painted
 * only when `color` is true.
 */
export function renderView(input: ViewInput): string[] {
  const c = compute(input);
  if (c.height <= 0) return [];
  const color = input.color === true;

  if (c.tier === "empty") {
    const lines = [renderLine([span("Waiting for jobs…  esc quit", "dim")], c.width, color)];
    while (lines.length < c.height) lines.push("");
    return lines.slice(0, c.height);
  }

  if (input.open !== true) return renderList(input, c, color);

  const lines: Line[] = [];
  const maxScroll = Math.max(0, c.transcript.length - c.transcriptRows);
  const scroll = clampScroll(input.scroll, maxScroll);
  const start = Math.max(0, c.transcript.length - c.transcriptRows - scroll);
  const body: Line[] = c.transcriptRows > 0 ? c.transcript.slice(start, start + c.transcriptRows) : [];
  while (body.length < c.transcriptRows) body.push([]);

  if (c.tier === "A") {
    if (c.header) lines.push(c.header);
    lines.push(...c.helperLines);
    if (c.taskRule) lines.push(c.taskRule);
    lines.push(...body);
    lines.push([span("─".repeat(Math.max(1, c.width)), "dim")]);
    const selected = c.selectedRow;
    lines.push(inputLine(input.input, selected ? safeText(shortId(selected.job.id)) : undefined, c.width));
    lines.push(c.notice !== undefined ? [span(c.notice, "warn")] : hintLine(c.width, openHints(input)));
  } else if (c.tier === "B") {
    lines.push(...c.helperLines);
    lines.push(...body);
    const selected = c.selectedRow;
    lines.push(inputLine(input.input, selected ? safeText(shortId(selected.job.id)) : undefined, c.width));
    lines.push(c.notice !== undefined ? [span(c.notice, "warn")] : hintLine(c.width, openHints(input)));
  } else {
    lines.push(...c.helperLines);
    lines.push(...body);
    if (c.showNotice && c.notice !== undefined) lines.push([span(c.notice, "warn")]);
    if (c.showInput) {
      const selected = c.selectedRow;
      lines.push(inputLine(input.input, selected ? safeText(shortId(selected.job.id)) : undefined, c.width));
    }
  }

  const painted = lines.map((line) => renderLine(line, c.width, color));
  while (painted.length < c.height) painted.push("");
  return painted.slice(0, c.height);
}

/** The helper list alone: header, windowed rows, and the notice or key hints. */
function renderList(input: ViewInput, c: Computed, color: boolean): string[] {
  const showHeader = c.height >= 3;
  const showFooter = c.height >= 2;
  const max = Math.max(1, c.height - (showHeader ? 1 : 0) - (showFooter ? 1 : 0));
  const lines: Line[] = [];
  if (showHeader) lines.push(headerLine(input, c.width));
  lines.push(...helperLinesForTierA(input, c.selIdx, max, c.width));
  while (showFooter && lines.length < c.height - 1) lines.push([]);
  if (showFooter) {
    lines.push(c.notice !== undefined ? [span(c.notice, "warn")] : hintLine(c.width, LIST_HINTS));
  }
  const painted = lines.map((line) => renderLine(line, c.width, color));
  while (painted.length < c.height) painted.push("");
  return painted.slice(0, c.height);
}

export function viewMaxScroll(input: ViewInput): number {
  const c = compute(input);
  if (c.tier === "empty" || input.open !== true) return 0;
  return Math.max(0, c.transcript.length - c.transcriptRows);
}
