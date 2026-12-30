import { StringDecoder } from "node:string_decoder";
import { join } from "node:path";
import { loadConfig } from "./config.js";
import {
  DEFAULT_STALL_MINUTES, JobManager, jobsDir, stallTimeoutMs, type Job,
} from "./jobs.js";
import { listMessages, type JobMessage } from "./messages.js";
import { readTranscript, type Entry } from "./transcript.js";
import { cleanText, stripAnsi } from "./text.js";
import { WatchUsage } from "./watch-usage.js";
import { createChangesReader } from "./watch-changes.js";
import { activityPhrase, addReadFiles } from "./watch-format.js";
import { renderViewWithHits, viewMaxScroll, type HelperRow, type ViewInput, type ViewRender } from "./watch-view.js";
import {
  createKeyParser, initialState, reduce, syncSelection, type Effect, type Key, type WatchState,
} from "./watch-state.js";
import { unmetDependencies, visibleJobs, type WatchIO, type WatchInputStream } from "./watch.js";

export type { WatchInputStream };

const ENTER_ALT = "\x1b[?1049h";
const LEAVE_ALT = "\x1b[?1049l";
const PASTE_ON = "\x1b[?2004h";
const PASTE_OFF = "\x1b[?2004l";
const MOUSE_ON = "\x1b[?1000h\x1b[?1006h";
const MOUSE_OFF = "\x1b[?1000l\x1b[?1006l";
const HIDE_CURSOR = "\x1b[?25l";
const SHOW_CURSOR = "\x1b[?25h";
const CURSOR_HOME = "\x1b[H";
const CLEAR_LINE = "\x1b[K";
const CLEAR_BELOW = "\x1b[J";
/** Transcript entries kept per helper; older ones are dropped. */
export const MAX_CACHED_ENTRIES = 5_000;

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
    const n = dependentCount(jobs, id);
    return `press ctrl+x again to stop ${shortId(id)}${n > 0 ? ` (${n} waiting jobs will fail)` : ""}`;
  }
  return state.notice;
}

interface CachedTranscript {
  entries: Entry[];
  end: number;
  truncated: boolean;
  usage: WatchUsage;
  runOffset: number;
  /** Every file read so far, including by entries that have since been dropped. */
  files: Set<string>;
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
  const changesReader = createChangesReader();

  let state: WatchState = initialState();
  let lastJobs: Job[] = [];
  let lastNow = Date.now();
  let lastRowIds: string[] = [];
  let rowsData: HelperRow[] = [];
  let selectedEntries: Entry[] = [];
  let selectedMessages: JobMessage[] = [];
  let selectedTruncated = false;
  let stallMs = DEFAULT_STALL_MINUTES * 60_000;
  const expandedThinking = new Set<number>();
  let lastHits: (number | undefined)[] = [];
  let lastHelperHits: (string | undefined)[] = [];
  let lastBackHit: ViewRender["backHit"];
  const transcripts = new Map<string, CachedTranscript>();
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
    safeWrite(MOUSE_OFF);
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

  /** Read a job's transcript once, then only bytes appended after the last complete line. */
  const loadEntries = (job: Job): Entry[] => {
    const dir = join(jobsDir(root), job.id);
    const runOffset = job.streamStartOffset ?? 0;
    const existing = transcripts.get(job.id);
    const cached: CachedTranscript = existing ?? {
      entries: [], end: 0, truncated: false, usage: new WatchUsage(), runOffset, files: new Set(),
    };
    if (cached.runOffset !== runOffset) {
      cached.usage = new WatchUsage();
      cached.runOffset = runOffset;
    }
    const read = readTranscript(dir, {
      from: existing?.end,
      observeFrom: runOffset,
      observe: job.state === "running" ? (event, end) => {
        if (end > runOffset) cached.usage.observe(event);
      } : undefined,
    });
    if (read.entries.length > 0) {
      addReadFiles(cached.files, read.entries);
      cached.entries = cached.entries.concat(read.entries);
      if (cached.entries.length > MAX_CACHED_ENTRIES) {
        cached.entries = cached.entries.slice(-MAX_CACHED_ENTRIES);
        cached.truncated = true;
      }
    }
    if (read.end > cached.end) cached.end = read.end;
    if (read.truncated) cached.truncated = true;
    if (!existing) transcripts.set(job.id, cached);
    return cached.entries;
  };

  const buildViewInput = (size: { columns: number; rows: number }): ViewInput => ({
    rows: rowsData,
    selected: state.selected,
    open: state.open,
    entries: selectedEntries,
    messages: selectedMessages,
    truncated: selectedTruncated,
    expanded: state.expanded,
    thinkingExpanded: expandedThinking,
    scroll: state.scroll,
    input: state.selected !== undefined ? state.drafts[state.selected] ?? "" : "",
    interrupt: state.interrupt === true,
    notice: noticeText(lastJobs, state),
    color,
    width: size.columns,
    height: size.rows,
    now: lastNow,
    stallMs,
  });

  const clampScroll = (): void => {
    if (rowsData.length === 0) {
      if (state.scroll !== 0) state = { ...state, scroll: 0 };
      return;
    }
    const size = sizeNow();
    const max = viewMaxScroll(buildViewInput(size));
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

    const visible = visibleJobs(jobs, lastNow, all);
    const visibleSet = new Set(visible.map((j) => j.id));
    const firstRunning = visible.find((j) => j.state === "running");
    // A job stays in the list while it is visible, holds an unsent draft, or is the opened job.
    const keep = (j: Job): boolean =>
      visibleSet.has(j.id)
      || (state.drafts[j.id] ?? "").trim().length > 0
      || (state.open === true && j.id === state.selected);
    state = syncSelection(
      state,
      visible.map((j) => j.id),
      lastRowIds,
      jobs.filter(keep).map((j) => j.id),
      firstRunning?.id,
    );

    // Rows keep the job list order; a finished job is kept only while it is open or holds a draft.
    const rowJobs = jobs.filter(keep);
    lastRowIds = rowJobs.map((j) => j.id);
    const listed = new Set(lastRowIds);
    for (const id of transcripts.keys()) {
      if (!listed.has(id)) transcripts.delete(id);
    }

    const loaded = new Map<string, Entry[]>();
    for (const job of rowJobs) {
      if (job.state === "running") loaded.set(job.id, loadEntries(job));
    }
    const selectedJob = state.selected !== undefined
      ? jobs.find((j) => j.id === state.selected)
      : undefined;
    if (selectedJob && !loaded.has(selectedJob.id)) {
      loaded.set(selectedJob.id, loadEntries(selectedJob));
    }

    try {
      stallMs = stallTimeoutMs(loadConfig(root));
    } catch { /* keep the default stall threshold */ }

    rowsData = rowJobs.map((job) => {
      const entries = loaded.get(job.id) ?? [];
      const row: HelperRow = {
        job,
        activity: job.state === "running" ? activityPhrase(entries, job.worktree) : "",
        filesRead: job.state === "running" ? transcripts.get(job.id)?.files.size ?? 0 : 0,
        changes: changesReader(job, lastNow),
      };
      const usage = transcripts.get(job.id)?.usage;
      if (job.state === "running") {
        const reported = job.tokens ? job.tokens.input + job.tokens.output : undefined;
        usage?.sample(lastNow);
        row.liveTokens = usage?.value(reported);
        row.tokensPerSecond = usage?.speed();
      }
      // Context window use of the latest message; the open detail view shows it for the helper.
      row.contextTokens = usage?.context();
      if (job.state === "queued") {
        const blocked = unmetDependencies(job, jobs);
        if (blocked.length > 0) row.blocked = blocked;
      }
      return row;
    });

    if (selectedJob) {
      const cached = transcripts.get(selectedJob.id);
      selectedEntries = cached ? cached.entries : [];
      selectedTruncated = cached ? cached.truncated : false;
      selectedMessages = listMessages(join(jobsDir(root), selectedJob.id));
    } else {
      selectedEntries = [];
      selectedTruncated = false;
      selectedMessages = [];
    }

    clampScroll();
  };

  const paint = (lines: string[], rows: number): void => {
    const shown = lines.slice(0, rows);
    io.write(CURSOR_HOME + shown.map((l) => l + CLEAR_LINE).join("\r\n") + CLEAR_BELOW);
  };

  const renderCurrent = (): void => {
    const size = sizeNow();
    const rendered = renderViewWithHits(buildViewInput(size));
    lastHits = rendered.thinkingHits;
    lastHelperHits = rendered.helperHits;
    lastBackHit = rendered.backHit;
    paint(rendered.lines, size.rows);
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
      case "interrupting": return "interrupting";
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

  const startSend = (jobId: string, text: string, interrupt: boolean): void => {
    const run = (async (): Promise<void> => {
      let notice: string | undefined;
      try {
        const res = await mgr.message(jobId, "user", text, { startOnly: true, interrupt });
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
      const res = mgr.cancel(jobId, "user");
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
        startSend(effect.jobId, effect.text, effect.interrupt === true);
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

  const handleMouse = (key: Extract<Key, { name: "mouse" }>): void => {
    if (!key.press) return;
    if (key.button === 0) {
      if (!state.open) {
        const jobId = lastHelperHits[key.y - 1];
        if (jobId === undefined) return;
        state = { ...state, selected: jobId, notice: undefined, confirmStop: undefined };
        refresh();
        if (state.selected === jobId) {
          state = reduce(state, { name: "enter" }, { ids: lastRowIds, pageSize: 1 }).state;
          refresh();
        }
        renderCurrent();
        return;
      }
      if (lastBackHit && key.y === lastBackHit.row && key.x >= lastBackHit.startColumn && key.x <= lastBackHit.endColumn) {
        state = reduce({ ...state, notice: undefined, confirmStop: undefined }, { name: "escape" }, { ids: lastRowIds, pageSize: 1 }).state;
        redraw();
        return;
      }
      const hit = lastHits[key.y - 1];
      if (hit === undefined) return;
      if (expandedThinking.has(hit)) expandedThinking.delete(hit);
      else expandedThinking.add(hit);
      refresh();
      renderCurrent();
      return;
    }
    if (key.button === 64 || key.button === 65) {
      refresh();
      state = { ...state, notice: undefined };
      const pageSize = Math.max(1, sizeNow().rows - 6);
      const result = reduce(state, { name: key.button === 64 ? "up" : "down" }, { ids: lastRowIds, pageSize });
      state = result.state;
      runEffects(result.effects);
      if (!quitting) {
        refresh();
        renderCurrent();
      }
    }
  };

  const handleKeys = (chunk: string): void => {
    if (!chunk) return;
    const keys: Key[] = feed(chunk);
    for (const key of keys) {
      if (quitting) break;
      if (key.name === "mouse") {
        handleMouse(key);
        continue;
      }
      refresh();
      state = { ...state, notice: undefined };
      const pageSize = Math.max(1, sizeNow().rows - 6);
      const result = reduce(state, key, { ids: lastRowIds, pageSize });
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
    io.write(MOUSE_ON);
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
