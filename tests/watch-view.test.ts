import { describe, expect, it } from "vitest";
import type { Job } from "../src/jobs.js";
import type { JobMessage } from "../src/messages.js";
import type { Entry } from "../src/transcript.js";
import { displayWidth, stripAnsi } from "../src/text.js";
import type { Changes } from "../src/watch-changes.js";
import type { HelperRow } from "../src/watch-view.js";
import { renderView, renderViewWithHits, viewMaxScroll } from "../src/watch-view.js";

const BASE = Date.parse("2026-06-01T12:00:00.000Z");
const iso = (ms: number): string => new Date(ms).toISOString();

function makeJob(over: Partial<Job> = {}): Job {
  return {
    id: "20260101-120000-b7c2",
    role: "reviewer",
    profileName: "p",
    task: "",
    baseRef: "HEAD",
    branch: "harness/b7c2",
    worktree: "/tmp/wt/b7c2",
    state: "running",
    createdAt: iso(BASE - 9 * 60_000),
    startedAt: iso(BASE - 9 * 60_000),
    lastActivityAt: iso(BASE - 5_000),
    ...over,
  };
}

function makeRow(over: Partial<HelperRow> = {}, jobOver: Partial<Job> = {}): HelperRow {
  return { job: makeJob(jobOver), activity: "", filesRead: 0, ...over };
}

function makeMessage(over: Partial<JobMessage> = {}): JobMessage {
  return {
    id: "0000000000001-aaa",
    from: "user",
    text: "also check the codex path",
    createdAt: iso(BASE),
    state: "queued",
    ...over,
  };
}

const RUNNING_ID = "20260101-120000-b7c2";

function view(over: Partial<Parameters<typeof renderView>[0]> = {}): string[] {
  const rows = over.rows ?? [makeRow()];
  return renderView({
    rows,
    selected: over.selected ?? rows[0]?.job.id,
    open: true,
    entries: [],
    messages: [],
    truncated: false,
    expanded: false,
    scroll: 0,
    input: "",
    color: false,
    width: 80,
    height: 12,
    now: BASE,
    stallMs: 15 * 60_000,
    ...over,
  });
}

function textOfLines(entries: Entry[]): Entry[] {
  return entries;
}

const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;

describe("renderView layout and helper rows", () => {
  it("renders header with state counts and model, helper rows, rule, transcript, rule, input and hint", () => {
    const running = makeRow(
      { activity: "Reading src/watch-view.ts", filesRead: 2, changes: undefined },
      { id: "20260101-120000-dff4", role: "explorer" },
    );
    const done = makeRow(
      { changes: { files: 1, added: 3, removed: 0, first: "demo/notes.md" } },
      {
        id: "20260101-120000-01c3",
        role: "coder",
        state: "done",
        model: "deepseek-v4.1-flash",
        task: "Interactive harness watch",
        createdAt: iso(BASE - 14 * 60_000),
        startedAt: iso(BASE - 14 * 60_000),
        endedAt: iso(BASE - 1_000),
        tokens: { input: 200_000, output: 26_000, cacheRead: 0 },
      },
    );
    const lines = view({
      rows: [running, done],
      selected: running.job.id,
      entries: textOfLines([{ kind: "text", text: "I'll read the screen first.", end: 1 }]),
    });
    expect(lines).toHaveLength(12);
    expect(lines[0]).toMatch(/^harness  1 running · 1 done +\[← Back\]$/);

    // Model comes from the selected job.
    const withModel = view({
      rows: [
        makeRow({}, { id: RUNNING_ID, model: "deepseek-v4.1-flash" }),
      ],
    });
    expect(withModel[0].startsWith("harness  1 running")).toBe(true);
    expect(withModel[0]).toMatch(/deepseek-v4.1-flash +\[← Back\]$/);

    const selectedRow = lines[1];
    expect(selectedRow.startsWith("▌● dff4 explorer")).toBe(true);
    expect(selectedRow).toContain("09:00");
    expect(selectedRow).toContain("Reading src/watch-view.ts");
    expect(selectedRow).toContain("2 files read");
    const otherRow = lines[2];
    expect(otherRow.startsWith(" ✓ 01c3 coder")).toBe(true);
    expect(otherRow).toContain("13:59");
    expect(otherRow).toContain("Interactive harness watch");
    expect(otherRow).toContain("demo/notes.md +3");

    const rule = lines.find((l) => l.startsWith("── dff4 · "));
    expect(rule).toBeDefined();
    expect(rule).toContain("explorer");
    expect(rule!.endsWith("─")).toBe(true);
    expect(lines.join("\n")).toContain("I'll read the screen first.");
    expect(lines[lines.length - 3]).toMatch(/^─+$/);
    expect(lines[lines.length - 2]).toBe("› message dff4");
    expect(lines[lines.length - 1]).toBe("↑↓ scroll  ^o expand  enter send (queue)  Tab mode  ^x^x stop  esc back");
  });

  it("shows the message mode in the hint line and keeps esc back as the panel narrows", () => {
    const queue = view({ height: 12 });
    expect(queue[queue.length - 1]).toContain("queue");
    expect(queue[queue.length - 1]).not.toContain("interrupt now");
    const interrupting = view({ height: 12, interrupt: true });
    expect(interrupting[interrupting.length - 1]).toContain("interrupt now");
    expect(interrupting[interrupting.length - 1]).not.toContain("queue");
    const narrow = view({ height: 12, interrupt: true, width: 40 });
    expect(narrow[narrow.length - 1]).toBe("enter send (interrupt now)  esc back");
    const tiny = view({ height: 12, interrupt: true, width: 28 });
    expect(tiny[tiny.length - 1]).toContain("interrupt");
    expect(tiny[tiny.length - 1]).toContain("esc back");
  });

  it("marks only the selected helper row and never re-sorts by state", () => {
    const rows = [
      makeRow({}, { id: "job-aaaa", state: "done", endedAt: iso(BASE - 1_000), startedAt: iso(BASE - 2_000), createdAt: iso(BASE - 2_000) }),
      makeRow({}, { id: "job-bbbb", state: "running" }),
    ];
    const lines = view({ rows, selected: "job-aaaa" });
    expect(lines[1].startsWith("▌✓ aaaa")).toBe(true);
    expect(lines[2].startsWith(" ● bbbb")).toBe(true);
    const other = view({ rows, selected: "job-bbbb" });
    expect(other[1].startsWith(" ✓ aaaa")).toBe(true);
    expect(other[2].startsWith("▌● bbbb")).toBe(true);
  });

  it("says when a done or merged helper passed only on the second gate run", () => {
    const passed = { command: "npm test", ok: true, runs: 2 };
    const text = (job: Partial<Job>) => view({ rows: [makeRow({}, { task: "add login", ...job })], width: 100 }).join("\n");
    expect(text({ state: "done", verification: passed })).toContain("passed on the second gate run: add login");
    expect(text({ state: "merged", mergeVerification: passed })).toContain("passed on the second gate run: add login");
    expect(text({ state: "done", verification: { command: "npm test", ok: true } })).not.toContain("second gate run");
  });

  it("shows queued, failed, merged, cancelled and task doing states", () => {
    const queued = makeRow({ blocked: ["job-a1f3", "job-b2c4"] }, {
      id: "job-5e21", state: "queued", startedAt: undefined, lastActivityAt: undefined, task: "wait for deps",
    });
    const failed = makeRow({}, {
      id: "job-77aa", state: "failed", task: "task", error: "boom\nsecond line",
      createdAt: iso(BASE - 60_000), startedAt: iso(BASE - 60_000), endedAt: iso(BASE - 1_000),
      tokens: { input: 800, output: 200, cacheRead: 0 },
    });
    const merged = makeRow({}, {
      id: "job-1111", state: "merged", task: "merged task",
      createdAt: iso(BASE - 14 * 60_000), startedAt: iso(BASE - 14 * 60_000), endedAt: iso(BASE - 60_000),
      tokens: { input: 200_000, output: 26_000, cacheRead: 0 },
    });
    const cancelled = makeRow({}, {
      id: "job-2222", state: "cancelled", task: "cancelled task",
      createdAt: iso(BASE - 60_000), startedAt: iso(BASE - 60_000), endedAt: iso(BASE - 1_000),
    });
    const done = makeRow({}, {
      id: "job-3333", state: "done", task: "done task",
      createdAt: iso(BASE - 60_000), startedAt: iso(BASE - 60_000), endedAt: iso(BASE - 1_000),
      tokens: { input: 400, output: 100, cacheRead: 0 },
    });
    const lines = view({ rows: [queued, failed, merged, cancelled, done], height: 20 });
    expect(lines[1]).toContain("○ 5e21");
    expect(lines[1]).toContain("queued (blocked: a1f3, b2c4)");
    expect(lines[1]).not.toContain("files read");

    const failedLine = lines.find((l) => l.includes("77aa"))!;
    expect(failedLine).toContain("✗");
    expect(failedLine).toContain("boom");
    expect(failedLine).not.toContain("second line");
    expect(failedLine).toContain("failed · 1k tok");

    const mergedLine = lines.find((l) => l.includes("1111"))!;
    expect(mergedLine).toContain("✓");
    expect(mergedLine).toContain("merged task");
    expect(mergedLine).toContain("merged · 226k tok");

    const cancelledLine = lines.find((l) => l.includes("2222"))!;
    expect(cancelledLine).toContain("cancelled task");
    expect(cancelledLine).toContain("cancelled");

    const doneLine = lines.find((l) => l.includes("3333"))!;
    expect(doneLine).toContain("done task");
    expect(doneLine).toContain("500 tok");
    expect(doneLine).not.toContain("done ·");
  });

  it("shows multi-file changes alongside tokens for running helpers", () => {
    const c: Changes = { files: 3, added: 40, removed: 2 };
    const row = makeRow({ changes: c, activity: "Editing a.ts" }, {
      id: "job-4444",
      tokens: { input: 5, output: 7, cacheRead: 0 },
    });
    const line = view({ rows: [row] })[1];
    expect(line).toContain("3 files +40 −2");
    expect(line).toContain("12 tok");
  });

  it("shows the generation speed right after the tokens for running helpers", () => {
    const row = makeRow(
      { activity: "Reading", filesRead: 0, liveTokens: { total: 38_200, estimated: true }, tokensPerSecond: 52 },
      { id: "job-sp01", task: "task" },
    );
    const line = view({ rows: [row] })[1];
    expect(line).toContain("~38.2k tok · 52 tok/s");
  });

  it("shows one decimal for speeds below ten", () => {
    const row = makeRow(
      { liveTokens: { total: 1200, estimated: true }, tokensPerSecond: 5.34 },
      { id: "job-sp02", task: "task" },
    );
    const line = view({ rows: [row] })[1];
    expect(line).toContain("5.3 tok/s");
  });

  it("shows no speed when it is missing, not finite, or rounds to zero", () => {
    for (const speed of [Number.NaN, Number.POSITIVE_INFINITY, 0, 0.01]) {
      const row = makeRow(
        { liveTokens: { total: 1000, estimated: false }, tokensPerSecond: speed },
        { id: "job-sp03", task: "task" },
      );
      const line = view({ rows: [row] })[1];
      expect(line).toContain("1k tok");
      expect(line).not.toContain("tok/s");
    }
  });

  it("shows no speed for finished helpers", () => {
    const row = makeRow(
      { liveTokens: { total: 500, estimated: false }, tokensPerSecond: 52 },
      {
        id: "job-sp04",
        state: "done",
        task: "task",
        tokens: { input: 400, output: 100, cacheRead: 0 },
      },
    );
    const line = view({ rows: [row] })[1];
    expect(line).toContain("500 tok");
    expect(line).not.toContain("tok/s");
  });

  it("drops the speed first on narrow rows, keeping what fits today", () => {
    const job = { id: "job-sp05", role: "coder", task: "task" };
    const base = { activity: "Reading", filesRead: 2, liveTokens: { total: 1200, estimated: true } };
    for (const width of [30, 40]) {
      const withSpeed = view({ rows: [makeRow({ ...base, tokensPerSecond: 52 }, job)], width, height: 12 })[1];
      const plain = view({ rows: [makeRow(base, job)], width, height: 12 })[1];
      expect(withSpeed).toBe(plain);
      expect(displayWidth(withSpeed)).toBeLessThanOrEqual(width);
    }
  });

  it("drops facts first, then the role, when space runs out", () => {
    const row = makeRow({ activity: "Reading", filesRead: 2 }, {
      id: "job-dff4", role: "coder",
    });
    const mid = view({ rows: [row], width: 40, height: 12 });
    const rowMid = mid[1];
    expect(rowMid).toContain("coder");
    expect(rowMid).toContain("Reading");
    expect(rowMid).not.toContain("files read");
    expect(displayWidth(rowMid)).toBeLessThanOrEqual(40);

    const narrow = view({ rows: [row], width: 30, height: 12 });
    const rowNarrow = narrow[1];
    expect(rowNarrow).not.toContain("coder");
    expect(rowNarrow).toContain("Reading");
    expect(rowNarrow).not.toContain("files read");
    expect(displayWidth(rowNarrow)).toBeLessThanOrEqual(30);
  });

  it("shows the stall marker in warning style and quiet age", () => {
    const stalled = makeRow({ activity: "Reading x" }, {
      id: "job-c4e8",
      startedAt: iso(BASE - 10 * 60_000),
      lastActivityAt: iso(BASE - 8 * 60_000),
    });
    const ok = makeRow({ activity: "Reading y" }, {
      id: "job-d4e8",
      startedAt: iso(BASE - 10 * 60_000),
      lastActivityAt: iso(BASE - 7 * 60_000),
    });
    const lines = view({ rows: [stalled, ok], selected: stalled.job.id, height: 12 });
    const stalledLine = lines.find((l) => l.includes("c4e8"))!;
    expect(stalledLine).toContain("⚠");
    expect(stalledLine).toContain("quiet 8m");
    const okLine = lines.find((l) => l.includes("d4e8"))!;
    expect(okLine).toContain("●");
    expect(okLine).not.toContain("⚠");
    expect(okLine).toContain("quiet 7m");
  });

  it("falls back to the task when there is no tool call yet, and fails over to the error", () => {
    const fresh = makeRow({ activity: "" }, { id: "job-aaaa", task: "first line\nsecond", startedAt: iso(BASE), createdAt: iso(BASE) });
    const line = view({ rows: [fresh] })[1];
    expect(line).toContain("first line");
    expect(line).not.toContain("second");
  });
});

describe("renderView context use in the opened helper", () => {
  it("shows the context window use against the recorded limit", () => {
    const row = makeRow(
      { activity: "Reading", filesRead: 2, contextTokens: 83_900 },
      { id: "job-ctx1", contextLimit: 524_000, task: "task" },
    );
    expect(view({ rows: [row] })[1]).toContain("context 83.9k / 524k (16%)");
  });

  it("shows only the used tokens without a known limit", () => {
    const row = makeRow({ contextTokens: 83_900 }, { id: "job-ctx2", task: "task" });
    const line = view({ rows: [row] })[1];
    expect(line).toContain("context 83.9k");
    expect(line).not.toContain("/");
    expect(line).not.toContain("%");
  });

  it("shows nothing before the first message", () => {
    // The id must not itself contain "ctx"/"context", or the absence check would be meaningless.
    const row = makeRow({}, { id: "job-9e11", contextLimit: 524_000, task: "task" });
    const line = view({ rows: [row] })[1];
    expect(line).not.toContain("context");
    expect(line).not.toContain("ctx");
  });

  it("colors the percent: normal below 80, warning from 80, error from 95, capped at 100", () => {
    const rows = (tokens: number) => [makeRow(
      { contextTokens: tokens },
      { id: `job-ctx-${tokens}`, contextLimit: 100_000, task: "task" },
    )];
    const plain = (tokens: number) => view({ rows: rows(tokens) })[1];
    const colored = (tokens: number) => view({ rows: rows(tokens), color: true })[1];
    expect(plain(79_000)).toContain("(79%)");
    expect(colored(79_000)).not.toMatch(/\x1b\[3[13]m/); // 79% stays normal
    expect(plain(80_000)).toContain("(80%)");
    expect(colored(80_000)).toContain("\x1b[33m");
    expect(plain(94_999)).toContain("(94%)"); // floored, not rounded up
    expect(colored(94_999)).toContain("\x1b[33m");
    expect(colored(95_000)).toContain("\x1b[31m");
    expect(plain(120_000)).toContain("(100%)"); // capped at 100
    expect(colored(120_000)).toContain("\x1b[31m");
  });

  it("shortens to ctx N% and keeps the context while speed, facts and tokens give way", () => {
    const row = makeRow(
      { activity: "Reading", filesRead: 2, contextTokens: 83_900 },
      { id: "job-ctx4", contextLimit: 524_000, task: "task" },
    );
    let sawFull = false;
    let sawShort = false;
    let sawNone = false;
    for (const width of [80, 75, 70, 60, 55, 45, 40, 35, 30, 20]) {
      const line = view({ rows: [row], width })[1];
      expect(displayWidth(line)).toBeLessThanOrEqual(width);
      expect(line).toContain("●"); // the state survives while the context is shortened or dropped
      if (line.includes("context 83.9k / 524k (16%)")) sawFull = true;
      else if (line.includes("ctx 16%")) sawShort = true;
      else sawNone = true;
    }
    expect(sawFull).toBe(true);
    expect(sawShort).toBe(true);
    expect(sawNone).toBe(true);
    // The context is the last thing dropped: only once it is gone does the row become exactly
    // the one without any context (state, role and task were never touched first).
    const withCtx = view({ rows: [row], width: 30 })[1];
    const withoutCtx = view({ rows: [makeRow({ activity: "Reading", filesRead: 2 }, { id: "job-ctx4", contextLimit: 524_000, task: "task" })], width: 30 })[1];
    expect(withCtx).toBe(withoutCtx);
  });

  it("keeps the context visible on a typical running row at 80 columns", () => {
    const row = makeRow(
      {
        activity: "Reading src/watch-view.ts",
        changes: { files: 2, added: 120, removed: 30, first: "src/watch-view.ts" },
        liveTokens: { total: 1_200_000, estimated: true },
        tokensPerSecond: 52,
        contextTokens: 83_900,
      },
      { id: "20260101-120000-9f3c", role: "coder", contextLimit: 524_000, task: "Fix the watch view" },
    );
    const line = view({ rows: [row], width: 80 })[1];
    expect(displayWidth(line)).toBeLessThanOrEqual(80);
    expect(line).toContain("ctx 16%"); // the context survives; the speed is what gives way first
    expect(line).toContain("~1.2m tok");
    expect(line).toContain("2 files +120 −30");
    expect(line).not.toContain("52 tok/s");
  });

  it("shows the short context form at 60 columns", () => {
    const row = makeRow(
      {
        activity: "Reading src/watch-view.ts",
        changes: { files: 2, added: 120, removed: 30, first: "src/watch-view.ts" },
        liveTokens: { total: 1_200_000, estimated: true },
        tokensPerSecond: 52,
        contextTokens: 83_900,
      },
      { id: "20260101-120000-9f3c", role: "coder", contextLimit: 524_000, task: "Fix the watch view" },
    );
    const line = view({ rows: [row], width: 60 })[1];
    expect(displayWidth(line)).toBeLessThanOrEqual(60);
    expect(line).toContain("ctx 16%");
    expect(line).not.toContain("context 83.9k / 524k (16%)");
    expect(line).toContain("~1.2m tok");
    expect(line).not.toContain("52 tok/s"); // speed and facts gave way before the context
    expect(line).not.toContain("2 files +120 −30");
  });

  it("shows context for finished helpers too", () => {
    const row = makeRow(
      { contextTokens: 83_900 },
      { id: "job-ctx5", state: "done", contextLimit: 524_000, task: "task", endedAt: iso(BASE - 1_000) },
    );
    expect(view({ rows: [row] })[1]).toContain("context 83.9k / 524k (16%)");
  });

  it("keeps the list view unchanged: no context there", () => {
    const row = makeRow({ contextTokens: 83_900 }, { id: "job-2f44", contextLimit: 524_000, task: "task" });
    const line = view({ rows: [row], open: false })[1];
    expect(line).not.toContain("context");
    expect(line).not.toContain("ctx");
  });

  it("shows context only for the opened helper, not for other rows", () => {
    const sel = makeRow({ contextTokens: 83_900 }, { id: "job-7a21", contextLimit: 524_000, task: "task" });
    const other = makeRow({ contextTokens: 50_000 }, { id: "job-5b63", contextLimit: 524_000, task: "other" });
    const lines = view({ rows: [sel, other], selected: "job-7a21", height: 24 });
    expect(lines[1]).toContain("context 83.9k / 524k (16%)");
    const otherLine = lines.find((l) => l.includes("5b63"));
    expect(otherLine).toBeDefined();
    expect(otherLine).not.toContain("context");
    expect(otherLine).not.toContain("ctx");
  });

  it("treats a wrong-typed contextLimit as unknown", () => {
    const row = makeRow(
      { contextTokens: 83_900 },
      { id: "job-ctx9", task: "task", contextLimit: "524000" as unknown as number },
    );
    const line = view({ rows: [row] })[1];
    expect(line).toContain("context 83.9k");
    expect(line).not.toContain("%");
  });
});

describe("renderView goal (why) and GOAL block", () => {
  it("shows why under each helper row: selected text bold, others dim", () => {
    const sel = makeRow({}, {
      id: "20260101-120000-dff4", role: "explorer", task: "fallback task",
      goal: "Find why the watch view is slow",
    });
    const other = makeRow({}, {
      id: "20260101-120000-f11e", role: "coder", task: "other task", goal: "Fix the notes",
    });
    const plain = view({ rows: [sel, other], selected: sel.job.id, height: 24, width: 80 });
    expect(plain).toContain("    why Find why the watch view is slow");
    expect(plain).toContain("    why Fix the notes");

    const colored = view({ rows: [sel, other], selected: sel.job.id, height: 24, width: 80, color: true });
    const selWhy = colored.find((l) => stripAnsi(l).includes("why Find why"))!;
    expect(selWhy).toContain("\x1b[36mwhy");
    expect(selWhy).toContain("\x1b[1mFind why");
    const otherWhy = colored.find((l) => stripAnsi(l).includes("why Fix the notes"))!;
    expect(otherWhy).toContain("\x1b[2mFix the notes");
  });

  it("falls back to the first line of the original task when there is no goal", () => {
    const row = makeRow({ activity: "Reading x" }, {
      id: "20260101-120000-9999",
      task: "follow-up instruction",
      taskHistory: ["original task first\nsecond line"],
    });
    const lines = view({ rows: [row], selected: row.job.id, height: 20 });
    expect(lines).toContain("    why original task first");
    expect(lines.join("\n")).not.toContain("second line");
    expect(lines.join("\n")).not.toContain("follow-up instruction");
  });

  it("truncates the why line and wraps GOAL at 50 columns with hanging indent and a 3-line cap", () => {
    const goal = "Verify that every helper row explains why it was started on the interactive watch screen. "
      .repeat(3);
    const row = makeRow({}, { id: "20260101-120000-dff4", role: "explorer", task: "task", goal });
    const lines = view({ rows: [row], selected: row.job.id, width: 50, height: 24 });
    for (const line of lines) expect(displayWidth(line)).toBeLessThanOrEqual(50);
    const why = lines.find((l) => l.startsWith("    why "))!;
    expect(why.endsWith("…")).toBe(true);
    const ruleIdx = lines.findIndex((l) => l.startsWith("── dff4 · explorer "));
    expect(ruleIdx).toBeGreaterThan(0);
    const goalLines: string[] = [];
    for (const l of lines.slice(ruleIdx + 1)) {
      if (l.startsWith("GOAL  ") || l.startsWith("      ")) goalLines.push(l);
      else break;
    }
    expect(goalLines).toHaveLength(3);
    expect(goalLines[0].startsWith("GOAL  ")).toBe(true);
    for (const l of goalLines.slice(1)) expect(l.startsWith("      ")).toBe(true);
    expect(goalLines[goalLines.length - 1].endsWith("…")).toBe(true);
    for (const l of goalLines) expect(displayWidth(l)).toBeLessThanOrEqual(50);
  });

  it("fits many helpers with goals in the screen height, dropping unselected why lines first", () => {
    const rows = [0, 1, 2].map((i) => makeRow({}, {
      id: `job-000${i}`, role: "coder", task: `task ${i}`, goal: `goal number ${i}`,
    }));
    const lines = view({ rows, selected: rows[1].job.id, height: 12, width: 80 });
    expect(lines).toHaveLength(12);
    const all = lines.join("\n");
    expect(all).toContain("why goal number 1");
    expect(all).toContain("why goal number 0");
    expect(all).not.toContain("why goal number 2");
    for (const line of lines) expect(displayWidth(line)).toBeLessThanOrEqual(80);
  });

  it("drops all why lines on very small screens", () => {
    const row = makeRow({ activity: "Reading x" }, {
      id: "job-5555", task: "work", goal: "keep the build green",
    });
    const lines = view({ rows: [row], selected: row.job.id, height: 5, width: 50 });
    expect(lines).toHaveLength(5);
    expect(lines.join("\n")).not.toContain("    why");
  });

  it("collapses the GOAL block to the old single-line rule when height is tight", () => {
    const rows = Array.from({ length: 10 }, (_, i) => makeRow({}, {
      id: `job-${String(i).padStart(4, "0")}`,
      role: "coder",
      task: `task for ${i}`,
      goal: i === 5 ? "g".repeat(200) : `goal for ${i}`,
    }));
    const lines = view({ rows, selected: rows[5].job.id, height: 12, width: 80 });
    expect(lines).toHaveLength(12);
    const all = lines.join("\n");
    expect(all).not.toContain("GOAL  ");
    expect(all).toContain("    why ggg");
    expect(lines.some((l) => l.startsWith("── 0005 · task for 5 "))).toBe(true);
  });
});

describe("renderView size tiers", () => {
  const rows = [1, 2, 3].map((i) => makeRow({ activity: "Reading f" }, { id: `job-000${i}`, task: `task ${i}` }));
  const entries: Entry[] = [{ kind: "text", text: "LINE", end: 1 }];

  it("height >= 12: up to min(6, floor(height/4)) windowed helper rows with +N more", () => {
    const many = Array.from({ length: 10 }, (_, i) => makeRow({}, { id: `job-${String(i).padStart(4, "0")}`, task: `task ${i}` }));
    const lines = view({ rows: many, selected: many[5].job.id, height: 12, entries });
    expect(lines).toHaveLength(12);
    // floor(12/4) = 3 helper lines total, including the indicators.
    const helperArea = lines.slice(1, 4);
    expect(helperArea.join("\n")).toContain("+");
    expect(helperArea.join("\n")).toContain("more");
    expect(lines.slice(1, 4).join("\n")).toContain("0005");
  });

  it("height 6..11: one selected helper row with position, transcript, input and hint", () => {
    for (const height of [6, 8, 11]) {
      const lines = view({ rows, selected: rows[1].job.id, height, entries, input: "hi" });
      expect(lines).toHaveLength(height);
      expect(lines[0]).toContain("0002");
      expect(lines[0]).toContain("2/3");
      expect(lines.join("\n")).not.toContain("harness");
      expect(lines.join("\n")).toContain("LINE");
      expect(lines[lines.length - 2]).toBe("› hi");
      expect(lines[lines.length - 1]).toContain("↑↓ scroll  ^o expand");
    }
  });

  it("under 6 rows: helper row, transcript that fits, input; no hint", () => {
    const e: Entry[] = [
      { kind: "text", text: "FIRST", end: 1 },
      { kind: "text", text: "SECOND", end: 2 },
      { kind: "text", text: "THIRD", end: 3 },
    ];
    const h1 = view({ rows, height: 1, entries: e });
    expect(h1).toHaveLength(1);
    expect(h1[0]).toContain("0001");
    const h2 = view({ rows, height: 2, entries: e });
    expect(h2).toHaveLength(2);
    expect(h2[0]).toContain("0001");
    expect(h2[1]).toBe("› message 0001");
    const h3 = view({ rows, height: 3, entries: e });
    expect(h3).toHaveLength(3);
    expect(h3[1]).toBe("  THIRD");
    expect(h3[2]).toBe("› message 0001");
    const h5 = view({ rows, height: 5, entries: e });
    expect(h5).toHaveLength(5);
    expect(h5.slice(1, 4)).toEqual(["  SECOND", "", "  THIRD"]);
    expect(h5.join("\n")).not.toContain("↑↓ scroll  ^o expand");
  });

  it("shows a notice on the hint row, or in the small panel when there is room", () => {
    for (const height of [6, 8, 12]) {
      const lines = view({ rows, height, entries, notice: "restart refused" });
      expect(lines).toHaveLength(height);
      expect(lines[lines.length - 1]).toBe("restart refused");
      expect(lines.join("\n")).not.toContain("↑↓ scroll  ^o expand");
    }
    const small = view({ rows, height: 4, entries, notice: "not delivered" });
    expect(small).toHaveLength(4);
    expect(small.join("\n")).toContain("not delivered");
    expect(small[small.length - 1]).toBe("› message 0001");
  });

  it("says when there are no jobs yet", () => {
    const lines = view({ rows: [], height: 4, width: 20 });
    expect(lines).toHaveLength(4);
    expect(lines[0]).toContain("Waiting for jobs");
    for (const line of lines) expect(displayWidth(line)).toBeLessThanOrEqual(20);
  });

  it("never emits more lines than rows or a line wider than the columns, from 1x1 up", () => {
    const rich = [1, 2, 3].map((i) =>
      makeRow(
        {
          activity: "Reading 重构终端监视视图并测试宽度截断行为.ts",
          filesRead: 2,
          changes: i === 2 ? { files: 1, added: 2, removed: 1, first: "some/very/long/path/filename.ts" } : undefined,
        },
        {
          id: `20260101-120000-000${i}`,
          role: "very-long-role-name",
          task: "a long task 重构终端监视视图 that does not fit",
          model: "some-very-long-model-name",
          state: i === 2 ? "done" : "running",
          endedAt: i === 2 ? iso(BASE - 1_000) : undefined,
          tokens: i === 2 ? { input: 200_000, output: 26_000, cacheRead: 0 } : undefined,
        },
      ));
    const entries: Entry[] = [
      { kind: "text", text: "# Heading\nSome **bold** and `code` prose that wraps across lines.".repeat(3), end: 1 },
      { kind: "tool", name: "Bash", arg: "git status --short && echo a very long command that should be cut with an ellipsis", callId: "c1", end: 2 },
      { kind: "output", lines: ["out1", "out2"], isError: false, callId: "c1", end: 3 },
    ];
    for (const width of [1, 2, 3, 5, 10, 20, 40]) {
      for (const height of [1, 2, 3, 4, 5, 6, 8, 11, 12, 16, 24]) {
        for (const notice of [undefined, "notice text"]) {
          const lines = view({ rows: rich, selected: rich[0].job.id, entries, width, height, notice });
          expect(lines.length).toBeLessThanOrEqual(height);
          expect(lines).toHaveLength(height);
          for (const line of lines) {
            expect(displayWidth(stripAnsi(line))).toBeLessThanOrEqual(width);
          }
        }
      }
    }
  });
});

describe("renderView transcript and scrolling", () => {
  it("renders tool calls, pending or failed outputs, messages and markdown", () => {
    const entries: Entry[] = [
      { kind: "text", text: "# Plan\nUse `watch-view` and **bold** prose here.", end: 1 },
      { kind: "tool", name: "Read", arg: "/tmp/wt/b7c2/src/x.ts", callId: "t1", end: 2 },
      { kind: "output", lines: ["a", "b"], isError: false, callId: "t1", end: 3 },
      { kind: "tool", name: "Bash", arg: "false", callId: "t2", end: 4 },
      { kind: "output", lines: ["boom failed"], isError: true, callId: "t2", end: 5 },
      { kind: "tool", name: "Read", arg: "src/y.ts", callId: "t3", end: 6 },
      { kind: "message", id: "0000000000001-aaa", end: 7 },
    ];
    const lines = view({
      entries,
      messages: [makeMessage({ id: "0000000000001-aaa", state: "delivered", text: "hello there" })],
      height: 24,
    });
    const all = lines.join("\n");
    expect(all).toContain("Plan");
    expect(all).not.toContain("# Plan");
    expect(all).toContain("Use watch-view and bold prose here.");
    expect(all).toContain("● Read");
    expect(all).toContain("src/x.ts");
    expect(all).not.toContain("/tmp/wt/b7c2");
    expect(all).toContain("2 lines");
    expect(all).toContain("✗ Bash");
    expect(all).toContain("failed");
    expect(all).toContain("boom failed");
    expect(all).toContain("◐ Read");
    expect(all).toContain("reading…");
    expect(all).toContain("┃ you");
    expect(all).toContain("hello there");
    expect(all).toContain("✓ delivered");
    expect(all).toContain("── b7c2 · ");
  });

  it("shows pending messages with their delivery label and keeps blanks between blocks", () => {
    const entries: Entry[] = [
      { kind: "text", text: "first block", end: 1 },
      { kind: "text", text: "second block", end: 2 },
    ];
    const lines = view({ entries, messages: [makeMessage()], height: 16 });
    const all = lines.join("\n");
    expect(all).toContain("┃ you");
    expect(all).toContain("also check the codex path");
    expect(all).toContain("queued");
    const first = lines.findIndex((l) => l.includes("first block"));
    expect(first).toBeGreaterThan(0);
    expect(lines[first + 1]).toBe("");
    expect(lines[first + 2]).toContain("second block");
    expect(lines[first + 3]).toBe("");
    expect(lines[first + 4]).toContain("┃ you");
  });

  it("follows the newest line at scroll 0, clamps past the top and reports max scroll", () => {
    const entries: Entry[] = Array.from({ length: 10 }, (_, i) => ({
      kind: "text" as const,
      text: `line${i}`,
      end: i,
    }));
    const base = {
      rows: [makeRow()],
      selected: RUNNING_ID,
      open: true,
      entries,
      messages: [],
      truncated: false,
      expanded: false,
      width: 40,
      height: 12,
      input: "",
      color: false,
      now: BASE,
      stallMs: 900_000,
    };
    for (const height of [12, 8, 6, 5, 3]) {
      const sized = { ...base, height };
      const max = viewMaxScroll({ ...sized, scroll: 0 });
      expect(max).toBeGreaterThan(0);

      const atZero = view({ ...sized, scroll: 0 });
      const zeroText = atZero.join("\n");
      expect(zeroText).toContain("line9");
      expect(zeroText).not.toContain("line0");

      const atMax = view({ ...sized, scroll: max });
      const maxText = atMax.join("\n");
      expect(maxText).toContain("line0");
      expect(maxText).not.toContain("line9");

      const pastTop = view({ ...sized, scroll: 999 });
      expect(pastTop).toEqual(atMax);

      const oneBack = view({ ...sized, scroll: 1 });
      expect(oneBack).not.toEqual(atZero);
      expect(oneBack).not.toEqual(atMax);
    }
  });

  it("expands and collapses tool output with expanded", () => {
    const entries: Entry[] = [
      { kind: "tool", name: "Bash", arg: "seq 1 4", callId: "c1", end: 1 },
      { kind: "output", lines: ["one", "two", "three", "four"], isError: false, callId: "c1", end: 2 },
    ];
    const collapsed = view({ entries, height: 20 });
    expect(collapsed.join("\n")).toContain("4 lines");
    expect(collapsed.join("\n")).not.toContain("four");
    const expanded = view({ entries, expanded: true, height: 20 });
    expect(expanded.join("\n")).toContain("four");
  });
});

describe("renderView sanitising and colour", () => {
  it("passes all helper-controlled text through safeText", () => {
    const row = makeRow(
      {
        activity: "Reading \x1b[31mevil\x1b[0m\x07",
        changes: { files: 1, added: 1, removed: 0, first: "a\x1b[31m.ts\x07" },
      },
      {
        id: "job-b7c2",
        role: "\x1b[31mreviewer\x1b[0m\x07",
        task: "\x1b[31mtask\x07 text\x1b[0m",
        model: "\x1b[31mmodel\x07",
        error: "\x1b[31merr\x07",
      },
    );
    const lines = view({
      rows: [row],
      entries: [{ kind: "text", text: "\x1b[31mbody\x1b[0m\x07", end: 1 }],
      messages: [makeMessage({ text: "\x1b[31mhello\x1b[0m\x07" })],
      input: "\x1b[31mdraft\x1b[0m\x07",
      notice: "\x1b[31mnotice\x1b[0m\x07",
      height: 16,
    });
    const all = lines.join("\n");
    expect(all).not.toContain("\x1b");
    expect(all).not.toContain("\x07");
    expect(all).toContain("reviewer");
    expect(all).toContain("task text");
    expect(all).toContain("Reading evil");
    expect(all).toContain("a.ts");
    expect(all).toContain("body");
    expect(all).toContain("hello");
    expect(all).toContain("draft");
    expect(all).toContain("notice");
  });

  it("emits no ANSI when color is false and paints without changing width when true", () => {
    const row = makeRow({ activity: "Reading x", filesRead: 1 }, {
      role: "a-really-long-role-that-does-not-fit",
      task: "a really long task that does not fit either",
      model: "m",
    });
    const plain = view({ rows: [row], width: 30, height: 12, color: false });
    const colored = view({ rows: [row], width: 30, height: 12, color: true });
    expect(plain.join("\n")).not.toMatch(/\x1b\[/);
    expect(colored.join("\n")).toContain("\x1b[");
    expect(colored.map((l) => stripAnsi(l).replace(ANSI_RE, ""))).toEqual(plain);
    for (const line of colored) expect(displayWidth(stripAnsi(line))).toBeLessThanOrEqual(30);
  });
});

describe("renderView helper list", () => {
  it("shows only the header, the rows and the list hints when no helper is open", () => {
    const rows = [
      makeRow({}, { id: "20260101-120000-aaaa", state: "running", tokens: { input: 1200, output: 300, cacheRead: 0 } }),
      makeRow({}, { id: "20260101-120000-bbbb", state: "running", tokens: { input: 450, output: 50, cacheRead: 0 } }),
    ];
    const lines = view({ rows, selected: rows[1].job.id, open: false, entries: [{ kind: "text", text: "secret transcript", end: 0 }] });
    expect(lines).toHaveLength(12);
    const text = lines.join("\n");
    expect(text).not.toContain("secret transcript");
    expect(text).not.toContain("› message");
    expect(text).toContain("▌● bbbb");
    expect(lines[0]).toContain("2k tok total");
    expect(lines.find((line) => line.includes("● aaaa"))).toContain("1.5k tok");
    expect(lines.find((line) => line.includes("● bbbb"))).toContain("500 tok");
    expect(lines[lines.length - 1]).toBe("click open  ↑↓ select  enter open  ^x^x stop  esc quit");
  });
});

describe("renderView thinking blocks and hit map", () => {
  const thinkingEntries = (): Entry[] => [
    { kind: "thinking", text: "alpha reasoning first line", end: 10 },
    { kind: "text", text: "answer prose", end: 20 },
    { kind: "thinking", text: "beta reasoning", end: 30 },
  ];

  it("shows collapsed thinking by default and expanded when the global mode is on", () => {
    const collapsed = view({ entries: thinkingEntries(), height: 24, width: 80 });
    expect(collapsed.join("\n")).toContain("▸ thinking · alpha reasoning first line   1 line");
    expect(collapsed.join("\n")).toContain("▸ thinking · beta reasoning   1 line");
    expect(collapsed.join("\n")).not.toContain("▾ thinking");
    const expanded = view({ entries: thinkingEntries(), height: 24, width: 80, expanded: true });
    expect(expanded.join("\n")).toContain("▾ thinking");
    expect(expanded.join("\n")).toContain("alpha reasoning first line");
    expect(expanded.join("\n")).toContain("beta reasoning");
    for (const line of collapsed) expect(displayWidth(line)).toBeLessThanOrEqual(80);
    for (const line of expanded) expect(displayWidth(line)).toBeLessThanOrEqual(80);
  });

  it("reports which screen line belongs to each thinking block and expands only clicked blocks", () => {
    const entries = thinkingEntries();
    const rows = [makeRow()];
    const base = {
      rows, selected: rows[0].job.id, open: true, entries, messages: [], truncated: false,
      expanded: false, scroll: 0, input: "", color: false, width: 80, height: 24, now: BASE,
      stallMs: 15 * 60_000,
    };
    const rendered = renderViewWithHits(base);
    const alphaRow = rendered.lines.findIndex((l) => l.startsWith("▸ thinking · alpha"));
    const betaRow = rendered.lines.findIndex((l) => l.startsWith("▸ thinking · beta"));
    expect(alphaRow).toBeGreaterThanOrEqual(0);
    expect(betaRow).toBeGreaterThanOrEqual(0);
    expect(rendered.thinkingHits[alphaRow]).toBe(10);
    expect(rendered.thinkingHits[betaRow]).toBe(30);
    const proseRow = rendered.lines.findIndex((l) => l.includes("answer prose"));
    expect(proseRow).toBeGreaterThanOrEqual(0);
    expect(rendered.thinkingHits[proseRow]).toBeUndefined();

    const clicked = renderViewWithHits({ ...base, thinkingExpanded: new Set([30]) });
    const headerRow = clicked.lines.findIndex((l) => l === "▾ thinking");
    expect(headerRow).toBeGreaterThanOrEqual(0);
    expect(clicked.thinkingHits[headerRow]).toBe(30);
    expect(clicked.lines.join("\n")).toContain("▸ thinking · alpha reasoning first line");
    expect(clicked.lines.join("\n")).toContain("beta reasoning");
  });
});
