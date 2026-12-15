import { join } from "node:path";
import { readCurrentActivity } from "./activity.js";
import { loadConfig } from "./config.js";
import { repoRootOf } from "./git.js";
import {
  DEFAULT_STALL_MINUTES, JobManager, jobsDir, stallReferenceTime, stallTimeoutMs, type Job, type JobState,
} from "./jobs.js";

const RECENT_FINISHED_MS = 10 * 60_000;
const ROLE_WIDTH = 8;
const TASK_WIDTH = 32;
const MAX_ACTIONS = 3;
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]+/g;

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
}

export interface WatchOptions {
  all?: boolean;
  interval?: number;
  once?: boolean;
}

export interface WatchIO {
  write(s: string): void;
  isTTY: boolean;
  columns: number;
  signal?: AbortSignal;
}

function parseMs(iso: string | undefined): number | undefined {
  if (iso === undefined) return undefined;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : undefined;
}

/** Terminal column width of one code point: 0 for combining marks, 2 for common wide/emoji ranges. */
function codePointWidth(cp: number): number {
  if (cp >= 0x0300 && cp <= 0x036f) return 0;
  if (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1f64f) ||
    (cp >= 0x1f900 && cp <= 0x1f9ff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  ) {
    return 2;
  }
  return 1;
}

function displayWidth(s: string): number {
  let w = 0;
  for (const ch of s) {
    const cp = ch.codePointAt(0);
    if (cp !== undefined) w += codePointWidth(cp);
  }
  return w;
}

function truncate(s: string, max: number): string {
  if (max <= 0) return "";
  if (displayWidth(s) <= max) return s;
  if (max === 1) return "…";
  let out = "";
  let w = 0;
  for (const ch of s) {
    const cw = codePointWidth(ch.codePointAt(0) ?? 0);
    if (w + cw > max - 1) break;
    out += ch;
    w += cw;
  }
  return out + "…";
}

function padRight(s: string, width: number): string {
  const w = displayWidth(s);
  return w >= width ? s : s + " ".repeat(width - w);
}

/** Strip control/bidi characters and collapse whitespace, as activity.ts does for action lines. */
function cleanText(s: string): string {
  return s.replace(CONTROL_RE, " ").replace(/\s+/g, " ").trim();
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
  if (job.state === "merged" || job.state === "cancelled") return false;
  if (job.state === "done" || job.state === "failed") {
    const ended = parseMs(job.endedAt) ?? parseMs(job.createdAt);
    if (ended === undefined) return true;
    return now - ended <= RECENT_FINISHED_MS;
  }
  return true;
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

function renderJob(job: Job, input: WatchInput): { header: string; actions: string[]; colorCode: string } {
  let glyph = GLYPHS[job.state];
  let idle: number | undefined;
  let warn = false;
  if (job.state === "running") {
    idle = idleMs(job, input.now);
    warn = idle !== undefined && input.stallMs > 0 && idle >= input.stallMs / 2;
    if (warn) glyph = "⚠";
  }

  const task = truncate(cleanText(job.task), TASK_WIDTH);
  let stateAndTail: string;
  if (job.state === "queued") {
    const blocked = unmetDependencies(job, input.jobs);
    stateAndTail = `queued${blocked.length > 0 ? `  (blocked: ${blocked.map(shortId).join(", ")})` : ""}`;
  } else {
    const elapsed = elapsedText(job, input.now);
    let extra = "";
    if (job.state === "running") {
      if (idle !== undefined) {
        extra = idle >= 60_000 ? `quiet ${ageText(idle)}` : `last action ${ageText(idle)} ago`;
        if (warn) extra += ` (stall at ${stallLabel(input.stallMs)})`;
      }
    } else if (job.state === "failed" && job.error) {
      extra = cleanText(job.error.split(/\r?\n/)[0]);
    }
    stateAndTail = `${padRight(job.state, 8)}${elapsed}${extra ? `   ${extra}` : ""}`.trimEnd();
  }

  const header = `${glyph} ${shortId(job.id)}  ${padRight(cleanText(job.role), ROLE_WIDTH)}  ${padRight(task, TASK_WIDTH)}  ${stateAndTail}`.trimEnd();
  const actions = job.state === "running"
    ? activityFor(input.activity, job.id).slice(-MAX_ACTIONS).map((a) => a.replace(/\r?\n/g, " "))
    : [];
  const colorCode = warn ? YELLOW : STATE_COLORS[job.state];
  return { header, actions, colorCode };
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

/**
 * Pure frame renderer for `harness watch`. Returns the lines for one frame, already truncated to
 * `width` and painted only when `color` is true. No I/O, no clock access.
 */
export function renderFrame(input: WatchInput): string[] {
  const width = Number.isFinite(input.width) && input.width > 0 ? Math.floor(input.width) : 80;
  const shown = input.jobs.filter((j) => input.all || isVisible(j, input.now));
  if (shown.length === 0) return [truncate("Waiting for jobs…", width)];

  const lines: string[] = [];
  for (const job of shown) {
    const rendered = renderJob(job, input);
    lines.push(paint(truncate(rendered.header, width), rendered.colorCode, input.color));
    for (const action of rendered.actions) {
      lines.push(paint(truncate(`    ${action}`, width), DIM, input.color));
    }
  }
  lines.push(paint(truncate(footerText(shown), width), DIM, input.color));
  lines.push(paint(truncate("Ctrl-C to quit", width), DIM, input.color));
  return lines;
}

function defaultIO(): WatchIO {
  return {
    write: (s: string) => { process.stdout.write(s); },
    isTTY: Boolean(process.stdout.isTTY),
    columns: process.stdout.columns ?? 80,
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
