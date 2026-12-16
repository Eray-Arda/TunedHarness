import { join } from "node:path";
import { readCurrentActivity } from "./activity.js";
import { loadConfig } from "./config.js";
import { repoRootOf } from "./git.js";
import {
  DEFAULT_STALL_MINUTES, JobManager, jobsDir, stallReferenceTime, stallTimeoutMs, type Job, type JobState,
} from "./jobs.js";
import { cleanText, displayWidth, padRight, truncate } from "./text.js";
import { runWatchApp } from "./watch-app.js";

const RECENT_FINISHED_MS = 10 * 60_000;
const ROLE_WIDTH = 8;
const TASK_WIDTH = 32;
const MAX_ACTIONS = 3;

const RESET = "\x1b[0m";
const DIM = "\x1b[2m";
const RED = "\x1b[31m";
const GREEN = "\x1b[32m";
const YELLOW = "\x1b[33m";
const MAGENTA = "\x1b[35m";
const CYAN = "\x1b[36m";
const GRAY = "\x1b[90m";

const CURSOR_HOME = "\x1b[H";
const CLEAR_LINE = "\x1b[K";
const CLEAR_BELOW = "\x1b[J";
const HIDE_CURSOR = "\x1b[?25l";
const SHOW_CURSOR = "\x1b[?25h";

const INTERACTIVE_HINT = "↑↓ select · enter open · x stop · q quit";

const GLYPHS: Record<JobState, string> = {
  running: "●",
  queued: "○",
  done: "✓",
  failed: "✗",
  merged: "✓",
  cancelled: "✗",
};

const STATE_COLORS: Record<JobState, string> = {
  running: CYAN,
  queued: YELLOW,
  done: GREEN,
  failed: RED,
  merged: MAGENTA,
  cancelled: GRAY,
};

export interface WatchInput {
  jobs: Job[];
  activity: Map<string, string[]> | Record<string, string[]>;
  /** Current time in epoch milliseconds. */
  now: number;
  /** Stall threshold in milliseconds. */
  stallMs: number;
  /** Terminal width in columns. */
  width: number;
  all: boolean;
  color: boolean;
  /** Id of the job marked with `▸ ` in interactive mode and kept visible when height-limited. */
  selected?: string;
  /** Maximum number of lines to render, including the footer. */
  height?: number;
  /** Prefix each header with `▸ `/spaces and show the interactive key hint. */
  interactive?: boolean;
  /** Replaces the interactive hint when set. */
  notice?: string;
}

export interface WatchOptions {
  all?: boolean;
  interval?: number;
  once?: boolean;
}

export interface WatchInputStream {
  isTTY?: boolean;
  setRawMode(v: boolean): void;
  on(e: "data", cb: (d: Buffer | string) => void): void;
  off(e: "data", cb: (d: Buffer | string) => void): void;
  resume(): void;
  pause(): void;
}

export interface WatchIO {
  write(s: string): void;
  isTTY: boolean;
  columns: number;
  signal?: AbortSignal;
  input?: WatchInputStream;
  /** Current terminal size; read on every redraw when present. */
  size?(): { columns: number; rows: number };
  /** Subscribe to resize events; returns an unsubscribe function. */
  onResize?(cb: () => void): () => void;
}

function parseMs(iso: string | undefined): number | undefined {
  if (iso === undefined) return undefined;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : undefined;
}

function paint(s: string, code: string, color: boolean): string {
  return color ? `${code}${s}${RESET}` : s;
}

function shortId(id: string): string {
  return id.slice(-4);
}

/** Same age style as `harness status`: s under 90s, then m, h, d. */
function ageText(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 90) return `${s}s`;
  if (s < 5400) return `${Math.round(s / 60)}m`;
  if (s < 129600) return `${Math.round(s / 3600)}h`;
  return `${Math.round(s / 86400)}d`;
}

function formatDuration(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const p = (n: number) => String(n).padStart(2, "0");
  return h > 0 ? `${h}:${p(m)}:${p(s)}` : `${p(m)}:${p(s)}`;
}

function stallLabel(stallMs: number): string {
  const mins = stallMs / 60_000;
  return `${Number.isInteger(mins) ? mins : Math.round(mins * 10) / 10}m`;
}

function isVisible(job: Job, now: number): boolean {
  if (job.state === "merged") return false;
  if (job.state === "done" || job.state === "failed" || job.state === "cancelled") {
    const ended = parseMs(job.endedAt) ?? parseMs(job.createdAt);
    if (ended === undefined) return true;
    return now - ended <= RECENT_FINISHED_MS;
  }
  return true;
}

/** Jobs shown for the current time and `--all` setting. */
export function visibleJobs(jobs: Job[], now: number, all: boolean): Job[] {
  return jobs.filter((job) => all || isVisible(job, now));
}

function elapsedText(job: Job, now: number): string {
  if (job.state === "queued") return "";
  const start = parseMs(job.startedAt) ?? parseMs(job.createdAt);
  if (start === undefined) return "";
  if (job.state === "running") return formatDuration(Math.max(0, now - start));
  const end = parseMs(job.endedAt) ?? parseMs(job.mergedAt) ?? parseMs(job.createdAt) ?? now;
  return formatDuration(Math.max(0, end - start));
}

/** Time since the last helper action (lastActivityAt; falling back to start/creation before any output). */
function idleMs(job: Job, now: number): number | undefined {
  const ref = stallReferenceTime(job);
  return ref === undefined ? undefined : Math.max(0, now - ref);
}

function unmetDependencies(job: Job, jobs: Job[]): string[] {
  if (job.state !== "queued" || job.followUp === true) return [];
  const deps = job.dependsOn ?? [];
  if (deps.length === 0) return [];
  const mode = job.dependsOnMode ?? "done";
  const byId = new Map(jobs.map((j) => [j.id, j]));
  return deps.filter((id) => {
    const dep = byId.get(id);
    if (!dep) return true;
    return mode === "merged" ? dep.state !== "merged" : dep.state !== "done" && dep.state !== "merged";
  });
}

function activityFor(activity: WatchInput["activity"], id: string): string[] {
  if (activity instanceof Map) return activity.get(id) ?? [];
  const rec = activity as Record<string, string[]>;
  return rec[id] ?? [];
}

function taskOf(job: Job): string {
  return job.taskHistory?.[0] ?? job.task;
}

interface RenderedJob {
  id: string;
  glyph: string;
  role: string;
  task: string;
  state: JobState;
  elapsed: string;
  extra: string;
  tail: string;
  actions: string[];
  colorCode: string;
}

function renderJob(job: Job, input: WatchInput): RenderedJob {
  let glyph = GLYPHS[job.state];
  let idle: number | undefined;
  let warn = false;
  if (job.state === "running") {
    idle = idleMs(job, input.now);
    warn = idle !== undefined && input.stallMs > 0 && idle >= input.stallMs / 2;
    if (warn) glyph = "⚠";
  }

  const role = cleanText(job.role);
  const task = truncate(cleanText(taskOf(job)), TASK_WIDTH);
  let elapsed = "";
  let extra = "";
  let tail: string;
  if (job.state === "queued") {
    const blocked = unmetDependencies(job, input.jobs);
    const blockedText = blocked.length > 0 ? `(blocked: ${blocked.map(shortId).join(", ")})` : "";
    tail = `queued${blockedText ? `  ${blockedText}` : ""}`;
    extra = blockedText;
  } else {
    elapsed = elapsedText(job, input.now);
    if (job.state === "running") {
      if (idle !== undefined) {
        extra = idle >= 60_000 ? `quiet ${ageText(idle)}` : `last action ${ageText(idle)} ago`;
        if (warn) extra += ` (stall at ${stallLabel(input.stallMs)})`;
      }
    } else if (job.state === "failed" && job.error) {
      extra = cleanText(job.error.split(/\r?\n/)[0]);
    }
    tail = `${padRight(job.state, 8)}${elapsed}${extra ? `   ${extra}` : ""}`.trimEnd();
  }

  const actions = job.state === "running"
    ? activityFor(input.activity, job.id).slice(-MAX_ACTIONS).map((a) => a.replace(/\r?\n/g, " "))
    : [];
  const colorCode = warn ? YELLOW : STATE_COLORS[job.state];
  return { id: job.id, glyph, role, task, state: job.state, elapsed, extra, tail, actions, colorCode };
}

function headerLines(r: RenderedJob, marker: string, width: number): string[] {
  const oneLine = `${marker}${r.glyph} ${shortId(r.id)}  ${padRight(r.role, ROLE_WIDTH)}  ${padRight(r.task, TASK_WIDTH)}  ${r.tail}`.trimEnd();
  if (displayWidth(oneLine) <= width) return [truncate(oneLine, width)];
  const rolePad = padRight(truncate(r.role, ROLE_WIDTH), ROLE_WIDTH);
  const suffix = r.elapsed || r.state;
  const withRole = `${marker}${r.glyph} ${shortId(r.id)}  ${rolePad}  ${suffix}`.trimEnd();
  const first = displayWidth(withRole) <= width
    ? withRole
    : `${marker}${r.glyph} ${shortId(r.id)}  ${suffix}`;
  const second = `    ${r.task}`;
  const third = r.extra ? `    ${r.extra}` : "";
  const lines = [truncate(first, width), truncate(second, width)];
  if (third) lines.push(truncate(third, width));
  return lines;
}

function footerText(shown: Job[]): string {
  const order: JobState[] = ["running", "queued", "done", "failed", "merged", "cancelled"];
  const parts = order
    .map((state) => [state, shown.filter((j) => j.state === state).length] as const)
    .filter(([, count]) => count > 0)
    .map(([state, count]) => `${count} ${state}`);
  let input = 0;
  let output = 0;
  for (const job of shown) {
    if (job.tokens) {
      input += job.tokens.input;
      output += job.tokens.output;
    }
  }
  parts.push(`tokens in/out ${input}/${output}`);
  return parts.join(" · ");
}

interface StyledLine {
  text: string;
  code: string;
}

interface JobBlock {
  jobId: string;
  header: StyledLine[];
  actions: StyledLine[];
}

function fitHeight(
  blocks: JobBlock[],
  selectedId: string | undefined,
  footer: StyledLine[],
  limit: number,
  width: number,
): StyledLine[] {
  if (limit <= 0) return [];
  if (limit < footer.length) return footer.slice(0, limit);
  const budget = limit - footer.length;
  const selectedIndex = blocks.findIndex((b) => b.jobId === selectedId);
  const contentCount = (): number =>
    blocks.reduce((n, b) => n + b.header.length + b.actions.length, 0);
  const flatten = (): StyledLine[] => blocks.flatMap((b) => [...b.header, ...b.actions]);

  if (contentCount() <= budget) return [...flatten(), ...footer];

  // Drop action lines of unselected jobs first.
  for (let i = 0; i < blocks.length; i++) {
    if (i !== selectedIndex) blocks[i].actions = [];
  }
  if (contentCount() <= budget) return [...flatten(), ...footer];

  // Then the selected job's actions, oldest first.
  if (selectedIndex >= 0) {
    const sel = blocks[selectedIndex];
    while (sel.actions.length > 0 && contentCount() > budget) sel.actions.shift();
  }
  if (contentCount() <= budget) return [...flatten(), ...footer];

  // Finally keep a window of jobs containing the selected one, marking hidden ones.
  const markerLine = (hidden: number): StyledLine => ({
    text: truncate(`+${hidden} more`, width),
    code: DIM,
  });
  const windowLines = (start: number, end: number): StyledLine[] => {
    const lines: StyledLine[] = [];
    if (start > 0) lines.push(markerLine(start));
    for (let i = start; i < end; i++) lines.push(...blocks[i].header, ...blocks[i].actions);
    if (end < blocks.length) lines.push(markerLine(blocks.length - end));
    return lines;
  };
  const blocksOnly = (start: number, end: number): StyledLine[] => {
    const lines: StyledLine[] = [];
    for (let i = start; i < end; i++) lines.push(...blocks[i].header, ...blocks[i].actions);
    return lines;
  };
  let start = 0;
  let end = blocks.length;
  while (end - start > 1) {
    if (windowLines(start, end).length <= budget) break;
    const anchor = selectedIndex >= start && selectedIndex < end ? selectedIndex : start;
    if (anchor === start) {
      end--;
    } else if (anchor === end - 1) {
      start++;
    } else if (anchor - start > end - 1 - anchor) {
      start++;
    } else {
      end--;
    }
  }
  let content = windowLines(start, end);
  if (content.length > budget) {
    content = blocksOnly(start, end);
    if (content.length > budget) content = content.slice(0, budget);
  }
  return [...content, ...footer];
}

/**
 * Pure frame renderer for `harness watch`. Returns the lines for one frame, already truncated to
 * `width` and painted only when `color` is true. No I/O, no clock access.
 */
export function renderFrame(input: WatchInput): string[] {
  const width = Number.isFinite(input.width) && input.width > 0 ? Math.floor(input.width) : 80;
  const rawHeight = input.height;
  const limit = typeof rawHeight === "number" && Number.isFinite(rawHeight)
    ? Math.max(0, Math.floor(rawHeight))
    : undefined;
  const shown = visibleJobs(input.jobs, input.now, input.all);
  if (shown.length === 0) {
    if (limit !== undefined && limit <= 0) return [];
    return [truncate("Waiting for jobs…", width)];
  }

  const interactive = input.interactive === true;
  const blocks: JobBlock[] = shown.map((job) => {
    const rendered = renderJob(job, input);
    const marker = interactive ? (job.id === input.selected ? "▸ " : "  ") : "";
    const header = headerLines(rendered, marker, width).map((text) => ({
      text,
      code: rendered.colorCode,
    }));
    const actions = rendered.actions.map((action) => ({
      text: truncate(`    ${action}`, width),
      code: DIM,
    }));
    return { jobId: job.id, header, actions };
  });

  const hint = interactive
    ? (input.notice !== undefined ? input.notice : INTERACTIVE_HINT)
    : "Ctrl-C to quit";
  const footer: StyledLine[] = [
    { text: truncate(footerText(shown), width), code: DIM },
    { text: truncate(hint, width), code: DIM },
  ];

  const lines = limit !== undefined
    ? fitHeight(blocks, input.selected, footer, limit, width)
    : [...blocks.flatMap((b) => [...b.header, ...b.actions]), ...footer];
  return lines.map((line) => paint(line.text, line.code, input.color));
}

function defaultIO(): WatchIO {
  return {
    write: (s: string) => { process.stdout.write(s); },
    isTTY: Boolean(process.stdout.isTTY),
    columns: process.stdout.columns ?? 80,
    input: process.stdin as unknown as WatchInputStream,
    size: () => ({
      columns: process.stdout.columns ?? 80,
      rows: process.stdout.rows ?? 24,
    }),
    onResize: (cb: () => void) => {
      process.stdout.on("resize", cb);
      return () => { process.stdout.off("resize", cb); };
    },
  };
}

/** Read-only data gathering for one frame; undefined when a read fails and the frame should be skipped. */
function frameLines(
  root: string,
  mgr: JobManager,
  opts: { all: boolean; color: boolean; width: number },
): string[] | undefined {
  try {
    const jobs = mgr.listJobs();
    const activity = new Map<string, string[]>();
    for (const job of jobs) {
      if (job.state !== "running") continue;
      const actions = readCurrentActivity(join(jobsDir(root), job.id), job.streamStartOffset);
      if (actions !== undefined) activity.set(job.id, actions);
    }
    let stallMs = DEFAULT_STALL_MINUTES * 60_000;
    try {
      stallMs = stallTimeoutMs(loadConfig(root));
    } catch {
      /* no usable config: keep the default stall threshold */
    }
    return renderFrame({
      jobs, activity, now: Date.now(), stallMs, width: opts.width, all: opts.all, color: opts.color,
    });
  } catch {
    return undefined;
  }
}

/**
 * `harness watch`: live, strictly read-only terminal view of helper jobs. On a TTY it redraws in
 * place until interrupted; when stdout is not a TTY or `once` is set it prints one plain frame.
 */
export async function watchCmd(
  cwd: string,
  opts: WatchOptions = {},
  io?: WatchIO,
): Promise<void> {
  const out = io ?? defaultIO();
  const root = repoRootOf(cwd);
  const mgr = new JobManager(root);
  const width = Number.isFinite(out.columns) && out.columns > 0 ? Math.floor(out.columns) : 80;
  const all = opts.all === true;
  const once = opts.once === true;

  if (once || !out.isTTY) {
    const lines = frameLines(root, mgr, { all, color: false, width }) ?? renderFrame({
      jobs: [], activity: new Map<string, string[]>(), now: Date.now(),
      stallMs: DEFAULT_STALL_MINUTES * 60_000, width, all, color: false,
    });
    out.write(lines.join("\n") + "\n");
    return;
  }

  const color = !process.env.NO_COLOR;
  const rawInterval = typeof opts.interval === "number" && Number.isFinite(opts.interval) ? opts.interval : 1000;
  const intervalMs = Math.max(10, Math.floor(rawInterval));

  if (out.input?.isTTY && !once) {
    await runWatchApp(root, mgr, out, { all, color, intervalMs });
    return;
  }

  let stopped = false;
  let interrupted = false;
  let sleepTimer: NodeJS.Timeout | undefined;
  let wakeSleep: (() => void) | undefined;
  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    if (sleepTimer !== undefined) {
      clearTimeout(sleepTimer);
      sleepTimer = undefined;
    }
    if (wakeSleep !== undefined) {
      const wake = wakeSleep;
      wakeSleep = undefined;
      wake();
    }
  };
  const onSigint = (): void => { interrupted = true; stop(); };
  const onAbort = (): void => { stop(); };

  process.on("SIGINT", onSigint);
  if (out.signal) {
    if (out.signal.aborted) stop();
    else out.signal.addEventListener("abort", onAbort, { once: true });
  }
  try {
    out.write(HIDE_CURSOR);
    while (!stopped) {
      const lines = frameLines(root, mgr, { all, color, width });
      if (lines !== undefined) {
        out.write(CURSOR_HOME + lines.map((l) => l + CLEAR_LINE).join("\n") + "\n" + CLEAR_BELOW);
      }
      if (stopped) break;
      await new Promise<void>((resolve) => {
        wakeSleep = resolve;
        sleepTimer = setTimeout(() => {
          sleepTimer = undefined;
          wakeSleep = undefined;
          resolve();
        }, intervalMs);
      });
    }
  } finally {
    process.removeListener("SIGINT", onSigint);
    out.signal?.removeEventListener("abort", onAbort);
    out.write(SHOW_CURSOR);
    if (interrupted) process.exitCode = 130;
  }
}
