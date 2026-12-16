import type { Job, JobState } from "./jobs.js";
import type { JobMessage } from "./messages.js";
import { formatEntry, type Entry } from "./transcript.js";
import { cleanText, displayWidth, stripAnsi, truncate, wrap } from "./text.js";

export interface ViewInput {
  job: Job;
  entries: Entry[];
  messages: JobMessage[];
  truncated: boolean;
  width: number;
  height: number;
  scroll: number;
  expanded: boolean;
  input: string;
  notice?: string;
  color: boolean;
  now: number;
}

const HINT = "↑↓ scroll · ctrl+o expand · ctrl+x ctrl+x stop · esc back";
const RESET = "\x1b[0m";
const DIM = "\x1b[2m";
const CYAN = "\x1b[36m";

const STATE_COLORS: Record<JobState, string> = {
  running: CYAN,
  queued: "\x1b[33m",
  done: "\x1b[32m",
  failed: "\x1b[31m",
  merged: "\x1b[35m",
  cancelled: "\x1b[90m",
};

function paint(s: string, code: string, color: boolean): string {
  return color && code ? `${code}${s}${RESET}` : s;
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

function safeLine(s: string, width: number): string {
  return truncate(stripAnsi(s).replace(/\n/g, " "), width);
}

function taskLines(job: Job, width: number): string[] {
  const raw = stripAnsi(job.taskHistory?.[0] ?? job.task);
  if (raw.trim().length === 0) return [];
  const budget = Math.max(1, width - 2);
  const wrapped = wrap(raw, budget);
  return wrapped.map((line, i) => safeLine((i === 0 ? "> " : "  ") + line, width));
}

function bodyLines(input: ViewInput, width: number): string[] {
  const lines: string[] = [];
  if (input.truncated) lines.push(safeLine("(earlier output not shown)", width));

  const fmtOpts = { width, expanded: input.expanded, jobState: input.job.state };
  const seen = new Set<string>();
  for (const entry of input.entries) {
    if (entry.kind === "message") seen.add(entry.id);
    for (const line of formatEntry(entry, input.messages, fmtOpts)) {
      lines.push(safeLine(line, width));
    }
  }
  for (const m of input.messages) {
    if (m.state === "delivered" || seen.has(m.id)) continue;
    const entry: Entry = { kind: "message", id: m.id, end: 0 };
    for (const line of formatEntry(entry, input.messages, fmtOpts)) {
      lines.push(safeLine(line, width));
    }
  }
  return lines;
}

interface Layout {
  width: number;
  height: number;
  task: string[];
  body: string[];
  bodyHeight: number;
  showRule: boolean;
  showHint: boolean;
  showInput: boolean;
}

function computeLayout(input: ViewInput): Layout {
  const width = Number.isFinite(input.width) && input.width > 0 ? Math.floor(input.width) : 80;
  const height = Number.isFinite(input.height) ? Math.max(0, Math.floor(input.height)) : 24;
  const allTask = taskLines(input.job, width);
  const body = bodyLines(input, width);

  if (height >= 6) {
    const cap = Math.min(2, allTask.length, Math.max(0, height - 5));
    const task = allTask.slice(0, cap);
    const fixed = 1 + task.length + 1 + 1 + 1;
    return {
      width,
      height,
      task,
      body,
      bodyHeight: Math.max(0, height - fixed),
      showRule: true,
      showHint: true,
      showInput: true,
    };
  }
  if (height >= 4) {
    const notice = input.notice !== undefined;
    return {
      width,
      height,
      task: [],
      body,
      bodyHeight: notice ? height - 3 : height - 2,
      showRule: false,
      showHint: notice,
      showInput: true,
    };
  }
  if (height === 3) {
    const notice = input.notice !== undefined;
    return {
      width,
      height,
      task: [],
      body,
      bodyHeight: notice ? 0 : 1,
      showRule: false,
      showHint: notice,
      showInput: true,
    };
  }
  if (height === 2) {
    const notice = input.notice !== undefined;
    return {
      width,
      height,
      task: [],
      body,
      bodyHeight: notice ? 0 : 1,
      showRule: false,
      showHint: notice,
      showInput: false,
    };
  }
  return {
    width,
    height,
    task: [],
    body,
    bodyHeight: 0,
    showRule: false,
    showHint: false,
    showInput: false,
  };
}

function clampScroll(scroll: number, max: number): number {
  if (!Number.isFinite(scroll)) return 0;
  return Math.min(Math.max(0, Math.trunc(scroll)), max);
}

function inputLine(raw: string, width: number): string {
  if (width <= 0) return "";
  const prefix = "› ";
  const placeholder = "type a message";
  let shown = stripAnsi(raw).replace(/\n/g, "⏎");
  const empty = raw.length === 0;
  if (empty) shown = placeholder;
  const available = width - displayWidth(prefix);
  if (available <= 0) return truncate(prefix + shown, width);
  if (displayWidth(shown) > available) {
    if (available === 1) {
      shown = "…";
    } else {
      const chars = Array.from(shown);
      let tail = "";
      let w = 0;
      for (let i = chars.length - 1; i >= 0; i--) {
        const cw = displayWidth(chars[i]);
        if (w + cw > available - 1) break;
        tail = chars[i] + tail;
        w += cw;
      }
      shown = "…" + tail;
    }
  }
  return truncate(prefix + shown, width);
}

export function renderView(input: ViewInput): string[] {
  const layout = computeLayout(input);
  if (layout.height <= 0) return [];
  const { width, height } = layout;

  const headerPlain = safeLine(
    `← ${input.job.id.slice(-4)}  ${cleanText(stripAnsi(input.job.role))} · ${input.job.state}${
      elapsedText(input.job, input.now) ? ` ${elapsedText(input.job, input.now)}` : ""
    }`,
    width,
  );
  const lines: string[] = [paint(headerPlain, STATE_COLORS[input.job.state], input.color)];
  for (const t of layout.task) lines.push(paint(t, DIM, input.color));

  const maxScroll = Math.max(0, layout.body.length - layout.bodyHeight);
  const scroll = clampScroll(input.scroll, maxScroll);
  if (layout.bodyHeight > 0) {
    const start = Math.max(0, layout.body.length - layout.bodyHeight - scroll);
    const window = layout.body.slice(start, start + layout.bodyHeight);
    while (window.length < layout.bodyHeight) window.push("");
    for (const line of window) lines.push(line);
  }

  if (layout.showRule) lines.push(paint(truncate("─".repeat(Math.max(1, width)), width), DIM, input.color));
  if (layout.showInput) {
    lines.push(paint(inputLine(input.input, width), CYAN, input.color));
  }
  if (layout.showHint) {
    const hintPlain = input.notice !== undefined
      ? safeLine(cleanText(stripAnsi(input.notice)), width)
      : safeLine(HINT, width);
    lines.push(paint(hintPlain, DIM, input.color));
  }

  // Guarantee the exact requested number of rows even for odd heights.
  while (lines.length < height) lines.push("");
  return lines.slice(0, height);
}

export function viewMaxScroll(input: ViewInput): number {
  const layout = computeLayout(input);
  if (layout.bodyHeight <= 0) return 0;
  return Math.max(0, layout.body.length - layout.bodyHeight);
}
