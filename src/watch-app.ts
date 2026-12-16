import { StringDecoder } from "node:string_decoder";
import { join } from "node:path";
import { readCurrentActivity } from "./activity.js";
import { loadConfig } from "./config.js";
import {
  DEFAULT_STALL_MINUTES, JobManager, jobsDir, stallTimeoutMs, type Job,
} from "./jobs.js";
import { listMessages, type JobMessage } from "./messages.js";
import { readTranscript, type Entry } from "./transcript.js";
import { cleanText, stripAnsi } from "./text.js";
import { renderView, viewMaxScroll, type ViewInput } from "./watch-view.js";
import {
  createKeyParser, initialState, reduce, syncSelection, type Effect, type Key, type WatchState,
} from "./watch-state.js";
import { renderFrame, visibleJobs, type WatchIO, type WatchInputStream } from "./watch.js";

export type { WatchInputStream };

const ENTER_ALT = "\x1b[?1049h";
const LEAVE_ALT = "\x1b[?1049l";
const PASTE_ON = "\x1b[?2004h";
const PASTE_OFF = "\x1b[?2004l";
const HIDE_CURSOR = "\x1b[?25l";
const SHOW_CURSOR = "\x1b[?25h";
const CURSOR_HOME = "\x1b[H";
const CLEAR_LINE = "\x1b[K";
const CLEAR_BELOW = "\x1b[J";

function shortId(id: string): string {
  return id.slice(-4);
}

function errorText(e: unknown): string {
  if (e instanceof Error && e.message) return e.message;
  if (typeof e === "string" && e.length > 0) return e;
  return String(e);
}

function dependentCount(jobs: Job[], id: string): number {
  let n = 0;
  for (const job of jobs) {
    if (job.state !== "queued" || job.followUp === true) continue;
    if ((job.dependsOn ?? []).includes(id)) n++;
  }
  return n;
}

function noticeText(jobs: Job[], state: WatchState): string | undefined {
  if (state.confirmStop !== undefined) {
    const id = state.confirmStop;
    const key = state.screen === "view" ? "ctrl+x" : "x";
    const n = dependentCount(jobs, id);
    return `press ${key} again to stop ${shortId(id)}${n > 0 ? ` (${n} waiting jobs will fail)` : ""}`;
  }
  return state.notice;
}

export async function runWatchApp(
  root: string,
  mgr: JobManager,
  io: WatchIO,
  o: { all: boolean; color: boolean; intervalMs: number },
): Promise<void> {
  const input = io.input;
  if (!input) throw new Error("runWatchApp requires a TTY input");

  const all = o.all === true;
  const color = o.color === true;
  const intervalMs = Number.isFinite(o.intervalMs) ? Math.max(10, Math.floor(o.intervalMs)) : 1000;

  let state: WatchState = initialState();
  let lastJobs: Job[] = [];
  let lastIds: string[] = [];
  let lastNow = Date.now();
  let viewJob: Job | undefined;
  let viewEntries: Entry[] = [];
  let viewMessages: JobMessage[] = [];
  let viewEnd = 0;
  let viewTruncated = false;
  let viewJobId: string | undefined;
  const retryStart = new Set<string>();

  let quitting = false;
  let interrupted = false;
  let rawSet = false;
  let restored = false;
  let hasFatal = false;
  let fatal: unknown;
  let quitResolve!: () => void;
  const quitPromise = new Promise<void>((resolve) => { quitResolve = resolve; });
  const pendingSends = new Set<Promise<void>>();
  const deferredQuitLines: string[] = [];

  const requestQuit = (): void => {
    if (quitting) return;
    quitting = true;
    quitResolve();
  };

  const fail = (e: unknown): void => {
    if (!hasFatal) {
      hasFatal = true;
      fatal = e;
    }
    requestQuit();
  };

  const safeWrite = (s: string): void => {
    try { io.write(s); } catch { /* restoring terminal must continue */ }
  };

  const restoreTerminal = (): void => {
    if (restored) return;
    restored = true;
    safeWrite(PASTE_OFF);
    safeWrite(SHOW_CURSOR);
    safeWrite(LEAVE_ALT);
    if (rawSet) {
      try { input.setRawMode(false); } catch { /* ignore */ }
    }
  };

  const sizeNow = (): { columns: number; rows: number } => {
    let s: { columns?: number; rows?: number } | undefined;
    try { s = io.size?.(); } catch { /* fall back */ }
    const rawColumns = s?.columns ?? io.columns;
    const rawRows = s?.rows ?? 24;
    const columns = typeof rawColumns === "number" && Number.isFinite(rawColumns) && rawColumns > 0
      ? Math.floor(rawColumns) : 80;
    const rows = typeof rawRows === "number" && Number.isFinite(rawRows) && rawRows > 0
      ? Math.floor(rawRows) : 24;
    return { columns, rows };
  };

  const loadView = (job: Job): void => {
    const dir = join(jobsDir(root), job.id);
    const fresh = viewJobId !== job.id;
    if (fresh) {
      viewJobId = job.id;
      viewEntries = [];
      viewEnd = 0;
      viewTruncated = false;
    }
    const read = fresh ? readTranscript(dir) : readTranscript(dir, { from: viewEnd });
    if (fresh) {
      viewEntries = read.entries;
      viewEnd = read.end;
      viewTruncated = read.truncated;
    } else {
      if (read.entries.length > 0) viewEntries = [...viewEntries, ...read.entries];
      if (read.end > viewEnd) viewEnd = read.end;
      if (read.truncated) viewTruncated = true;
    }
    viewMessages = listMessages(dir);
  };

  const buildViewInput = (size: { columns: number; rows: number }): ViewInput | undefined => {
    if (!viewJob) return undefined;
    return {
      job: viewJob,
      entries: viewEntries,
      messages: viewMessages,
      truncated: viewTruncated,
      width: size.columns,
      height: size.rows,
      scroll: state.scroll,
      expanded: state.expanded,
      input: state.input,
      notice: noticeText(lastJobs, state),
      color,
      now: lastNow,
    };
  };

  const clampScroll = (): void => {
    if (state.screen !== "view" || !viewJob) return;
    const size = sizeNow();
    const max = viewMaxScroll(buildViewInput(size)!);
    const raw = Number.isFinite(state.scroll) ? Math.trunc(state.scroll) : 0;
    const next = Math.min(Math.max(0, raw), max);
    if (next !== state.scroll) state = { ...state, scroll: next };
  };

  const refresh = (): void => {
    lastNow = Date.now();
    let jobs: Job[];
    try {
      jobs = mgr.listJobs();
    } catch {
      jobs = lastJobs;
    }
    lastJobs = jobs;

    if (state.screen === "view" && state.selected !== undefined) {
      const job = jobs.find((j) => j.id === state.selected);
      if (!job) {
        state = {
          ...state,
          screen: "list",
          scroll: 0,
          expanded: false,
          input: "",
          confirmStop: undefined,
        };
        viewJob = undefined;
        viewJobId = undefined;
        viewEntries = [];
        viewMessages = [];
        viewEnd = 0;
        viewTruncated = false;
      } else {
        viewJob = job;
        loadView(job);
      }
    } else {
      viewJob = undefined;
    }

    const shown = visibleJobs(jobs, lastNow, all);
    const ids = shown.map((j) => j.id);
    state = syncSelection(state, ids, lastIds);
    lastIds = ids;
    clampScroll();
  };

  const renderList = (size: { columns: number; rows: number }): string[] => {
    const activity = new Map<string, string[]>();
    for (const job of lastJobs) {
      if (job.state !== "running") continue;
      const actions = readCurrentActivity(join(jobsDir(root), job.id), job.streamStartOffset);
      if (actions !== undefined) activity.set(job.id, actions);
    }
    let stallMs = DEFAULT_STALL_MINUTES * 60_000;
    try {
      stallMs = stallTimeoutMs(loadConfig(root));
    } catch { /* keep default */ }
    const notice = noticeText(lastJobs, state);
    return renderFrame({
      jobs: lastJobs,
      activity,
      now: lastNow,
      stallMs,
      width: size.columns,
      height: size.rows,
      all,
      color,
      selected: state.selected,
      interactive: true,
      ...(notice !== undefined ? { notice: cleanText(stripAnsi(notice)) } : {}),
    });
  };

  const paint = (lines: string[], rows: number): void => {
    const shown = lines.slice(0, rows);
    io.write(CURSOR_HOME + shown.map((l) => l + CLEAR_LINE).join("\r\n") + CLEAR_BELOW);
  };

  const renderCurrent = (): void => {
    const size = sizeNow();
    let lines: string[];
    if (state.screen === "view" && viewJob) {
      lines = renderView(buildViewInput(size)!);
    } else {
      lines = renderList(size);
    }
    paint(lines, size.rows);
  };

  const redraw = (): void => {
    refresh();
    renderCurrent();
  };

  const setOutcomeNotice = (text: string): void => {
    if (quitting) return;
    state = { ...state, notice: text };
    redraw();
  };

  const messageNotice = (
    res: Awaited<ReturnType<JobManager["message"]>>,
  ): string => {
    if (!res.ok) return res.hint;
    switch (res.delivery) {
      case "queued": return "queued";
      case "restarted": return "restarted";
      case "with_task": return "queued";
      case "waiting_for_slot": return "waiting: no free slot";
      case "waiting_for_keys": {
        const names = res.missing && res.missing.length > 0 ? res.missing.join(", ") : "required keys";
        return `waiting: this terminal lacks ${names}`;
      }
    }
  };

  const reportQuitOutcome = (jobId: string, outcome: string): void => {
    const line = `message to ${shortId(jobId)}: ${cleanText(stripAnsi(outcome))}\n`;
    if (restored) safeWrite(line);
    else deferredQuitLines.push(line);
  };

  const startSend = (jobId: string, text: string): void => {
    const run = (async (): Promise<void> => {
      let notice: string | undefined;
      try {
        const res = await mgr.message(jobId, "user", text, { startOnly: true });
        if (res.ok) {
          if (!quitting && res.delivery === "waiting_for_slot") retryStart.add(jobId);
          notice = messageNotice(res);
        } else {
          notice = res.hint;
        }
      } catch (e) {
        notice = errorText(e);
      }
      if (notice === undefined) return;
      if (quitting) {
        reportQuitOutcome(jobId, notice);
        return;
      }
      try {
        setOutcomeNotice(notice);
      } catch (e) {
        fail(e);
      }
    })();
    pendingSends.add(run);
    void run.then(
      () => { pendingSends.delete(run); },
      () => { pendingSends.delete(run); },
    );
  };

  const stopJob = (jobId: string): void => {
    const before = lastJobs.find((j) => j.id === jobId);
    try {
      const res = mgr.cancel(jobId);
      if ((before && before.state !== "queued" && before.state !== "running") || res.state !== "cancelled") {
        setOutcomeNotice("already finished");
      } else {
        setOutcomeNotice(`stopped ${shortId(jobId)}`);
      }
    } catch (e) {
      setOutcomeNotice(errorText(e));
    }
  };

  const runEffects = (effects: Effect[]): void => {
    for (const effect of effects) {
      if (effect.type === "quit") {
        if (effect.interrupted) interrupted = true;
        requestQuit();
      } else if (effect.type === "send") {
        startSend(effect.jobId, effect.text);
      } else if (effect.type === "stop") {
        stopJob(effect.jobId);
      }
    }
  };

  const retryQueued = (): void => {
    if (retryStart.size === 0) return;
    for (const id of [...retryStart]) {
      let started = false;
      try { started = mgr.startIfFree(id); } catch { /* ignore */ }
      if (started) {
        retryStart.delete(id);
        continue;
      }
      let jobs: Job[] = [];
      try { jobs = mgr.listJobs(); } catch { /* keep retrying */ }
      const job = jobs.find((j) => j.id === id);
      if (!job || job.state !== "queued") retryStart.delete(id);
    }
  };

  const decoder = new StringDecoder("utf8");
  const feed = createKeyParser();

  const handleKeys = (chunk: string): void => {
    if (!chunk) return;
    const keys: Key[] = feed(chunk);
    for (const key of keys) {
      if (quitting) break;
      refresh();
      state = { ...state, notice: undefined };
      const pageSize = Math.max(1, sizeNow().rows - 6);
      const result = reduce(state, key, { ids: lastIds, pageSize });
      state = result.state;
      runEffects(result.effects);
      if (quitting) break;
      refresh();
      renderCurrent();
    }
  };

  const onData = (d: Buffer | string): void => {
    try {
      const chunk = typeof d === "string" ? d : decoder.write(d);
      handleKeys(chunk);
    } catch (e) {
      fail(e);
    }
  };

  const onResize = (): void => {
    if (quitting) return;
    try {
      redraw();
    } catch (e) {
      fail(e);
    }
  };

  const onTick = (): void => {
    if (quitting) return;
    try {
      retryQueued();
      redraw();
    } catch (e) {
      fail(e);
    }
  };

  const onSigint = (): void => {
    interrupted = true;
    requestQuit();
  };
  const onSigterm = (): void => {
    requestQuit();
  };
  const onAbort = (): void => {
    requestQuit();
  };
  const onProcessExit = (): void => {
    restoreTerminal();
  };

  let unsubscribeResize: (() => void) | undefined;
  let timer: NodeJS.Timeout | undefined;

  try {
    process.on("SIGINT", onSigint);
    process.on("SIGTERM", onSigterm);
    process.on("exit", onProcessExit);
    if (io.signal) {
      if (io.signal.aborted) requestQuit();
      else io.signal.addEventListener("abort", onAbort, { once: true });
    }

    input.setRawMode(true);
    rawSet = true;
    io.write(ENTER_ALT);
    io.write(PASTE_ON);
    io.write(HIDE_CURSOR);
    unsubscribeResize = io.onResize?.(onResize);
    input.on("data", onData);
    input.resume();

    if (!quitting) {
      refresh();
      renderCurrent();
    }
    timer = setInterval(onTick, intervalMs);
    await quitPromise;
    if (hasFatal) throw fatal;
  } finally {
    if (timer !== undefined) clearInterval(timer);
    restoreTerminal();
    process.removeListener("SIGINT", onSigint);
    process.removeListener("SIGTERM", onSigterm);
    process.removeListener("exit", onProcessExit);
    if (io.signal) io.signal.removeEventListener("abort", onAbort);
    try { unsubscribeResize?.(); } catch { /* ignore */ }
    try { input.off("data", onData); } catch { /* ignore */ }
    try { input.pause(); } catch { /* ignore */ }
    for (const line of deferredQuitLines.splice(0)) safeWrite(line);
    if (pendingSends.size > 0) {
      safeWrite("waiting for pending message to finish…\n");
      await Promise.allSettled([...pendingSends]);
    }
    if (interrupted) process.exitCode = 130;
  }
}
