import { describe, expect, it } from "vitest";
import { renderFrame, visibleJobs, type WatchInput } from "../src/watch.js";
import { stripAnsi, wrap } from "../src/text.js";
import type { Job } from "../src/jobs.js";

const BASE = Date.parse("2026-06-01T12:00:00.000Z");
const iso = (ms: number): string => new Date(ms).toISOString();

function makeJob(id: string, over: Partial<Job> = {}): Job {
  const tail = id.slice(-4);
  return {
    id,
    role: "coder",
    profileName: "p",
    task: `task ${tail}`,
    baseRef: "HEAD",
    branch: `harness/${id}`,
    worktree: `/tmp/wt/${id}`,
    state: "running",
    createdAt: iso(BASE - 120_000),
    startedAt: iso(BASE - 120_000),
    lastActivityAt: iso(BASE - 5_000),
    ...over,
  };
}

function render(jobs: Job[], over: Partial<WatchInput> = {}): string[] {
  return renderFrame({
    jobs,
    activity: new Map<string, string[]>(),
    now: BASE,
    stallMs: 15 * 60_000,
    width: 140,
    all: false,
    color: false,
    ...over,
  });
}

const textOf = (lines: string[]): string => lines.join("\n");

/** Terminal column width matching src/text.ts (combining marks 0, common wide/emoji ranges 2). */
function cols(s: string): number {
  let w = 0;
  for (const ch of s) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp >= 0x0300 && cp <= 0x036f) continue;
    const wide =
      (cp >= 0x1100 && cp <= 0x115f) ||
      (cp >= 0x2e80 && cp <= 0xa4cf) ||
      (cp >= 0xac00 && cp <= 0xd7a3) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xfe30 && cp <= 0xfe6f) ||
      (cp >= 0xff00 && cp <= 0xff60) ||
      (cp >= 0xffe0 && cp <= 0xffe6) ||
      (cp >= 0x1f300 && cp <= 0x1f64f) ||
      (cp >= 0x1f900 && cp <= 0x1f9ff) ||
      (cp >= 0x20000 && cp <= 0x3fffd);
    w += wide ? 2 : 1;
  }
  return w;
}

const lineWith = (lines: string[], needle: string): string => {
  const found = lines.find((l) => l.includes(needle));
  if (found === undefined) throw new Error(`no line containing ${needle}`);
  return found;
};

describe("renderFrame list", () => {
  it("marks the selected job", () => {
    const a = makeJob("job-a1f3", { task: "first task" });
    const b = makeJob("job-b7c2", { task: "second task" });
    const lines = render([a, b], { interactive: true, selected: b.id });

    expect(lineWith(lines, "a1f3").startsWith("  ")).toBe(true);
    expect(lineWith(lines, "a1f3").startsWith("▸ ")).toBe(false);
    expect(lineWith(lines, "b7c2").startsWith("▸ ")).toBe(true);
    expect(textOf(lines)).toContain("↑↓ select · enter open · x stop · q quit");
    expect(textOf(lines)).not.toContain("Ctrl-C to quit");

    const notice = render([a, b], { interactive: true, selected: a.id, notice: "restart refused: no key" });
    expect(textOf(notice)).toContain("restart refused: no key");
    expect(textOf(notice)).not.toContain("↑↓ select");
  });

  it("wraps a narrow row so elapsed time and the stall warning survive", () => {
    const j = makeJob("job-b7c2", {
      role: "reviewer",
      task: "review the search diff for leaked env vars",
      startedAt: iso(BASE - 9 * 60_000),
      lastActivityAt: iso(BASE - 8 * 60_000),
    });
    const lines = render([j], { width: 40 });
    for (const line of lines) expect(cols(line)).toBeLessThanOrEqual(40);
    expect(lineWith(lines, "b7c2")).toContain("09:00");
    expect(textOf(lines)).toContain("stall at 15m");
    expect(lines.filter((l) => l.startsWith("    ")).length).toBeGreaterThanOrEqual(2);
  });

  it("never exceeds height and keeps the selected job visible", () => {
    const jobs = Array.from({ length: 10 }, (_, i) => makeJob(`job-000${i}`, { task: `task ${i}` }));
    const selected = jobs[9].id;
    const lines = render(jobs, { height: 8, interactive: true, selected });
    expect(lines.length).toBeLessThanOrEqual(8);
    for (const line of lines) expect(cols(line)).toBeLessThanOrEqual(140);
    expect(lineWith(lines, "0009").startsWith("▸ ")).toBe(true);
    expect(lines.some((l) => /\+\d+ more/.test(l))).toBe(true);
  });

  it("fits 20 columns by 5 rows", () => {
    const a = makeJob("job-1234", {
      task: "a long task that cannot fit",
      startedAt: iso(BASE - 9 * 60_000),
      lastActivityAt: iso(BASE - 8 * 60_000),
    });
    const b = makeJob("job-5678", {
      task: "another long task", state: "queued", startedAt: undefined, lastActivityAt: undefined,
    });
    const lines = render([a, b], {
      width: 20,
      height: 5,
      interactive: true,
      selected: a.id,
      activity: new Map([[a.id, ["Read some/file.ts"]]]),
    });
    expect(lines.length).toBeLessThanOrEqual(5);
    for (const line of lines) expect(cols(line)).toBeLessThanOrEqual(20);
    expect(lineWith(lines, "1234").startsWith("▸ ")).toBe(true);
  });

  it("shows a stopped job for 10 minutes", () => {
    const recent = makeJob("job-2222", {
      state: "cancelled", startedAt: iso(BASE - 7 * 60_000), endedAt: iso(BASE - 5 * 60_000),
    });
    const stale = makeJob("job-3333", {
      state: "cancelled", startedAt: iso(BASE - 13 * 60_000), endedAt: iso(BASE - 11 * 60_000),
    });
    const shown = textOf(render([recent, stale]));
    expect(shown).toContain("2222");
    expect(shown).not.toContain("3333");
    expect(textOf(render([recent, stale], { all: true }))).toContain("3333");
    expect(visibleJobs([recent, stale], BASE, false).map((j) => j.id)).toEqual([recent.id]);
  });

  it("shows the original task after a follow-up", () => {
    const j = makeJob("job-9999", {
      task: "follow-up instruction",
      taskHistory: ["original task"],
    });
    const wide = textOf(render([j]));
    expect(wide).toContain("original task");
    expect(wide).not.toContain("follow-up instruction");
    const narrow = textOf(render([j], { width: 40 }));
    expect(narrow).toContain("original task");
    expect(narrow).not.toContain("follow-up instruction");
  });

  it("keeps elapsed on the first wrapped line at 20 columns", () => {
    const j = makeJob("job-1234", {
      task: "narrow task",
      startedAt: iso(BASE - 9 * 60_000),
      lastActivityAt: iso(BASE - 1_000),
    });
    const lines = render([j], { width: 20, interactive: true, selected: j.id });
    expect(lines[0]).toContain("09:00");
    expect(lines[0]).not.toContain("running");
    for (const line of lines) expect(cols(line)).toBeLessThanOrEqual(20);
  });

  it("renders as before without interactive or height", () => {
    const j = makeJob("job-a1f3", { task: "task a1f3" });
    const lines = render([j], { width: 140 });
    const header = lineWith(lines, "a1f3");
    expect(header.startsWith("● a1f3  coder     task a1f3")).toBe(true);
    expect(header).toContain("running 02:00   last action 5s ago");
    expect(header.startsWith("▸ ")).toBe(false);
    expect(header.startsWith("  ")).toBe(false);
    expect(lines[lines.length - 1]).toContain("Ctrl-C to quit");
    expect(textOf(lines)).not.toContain("↑↓");
    expect(render([j], { width: 140, selected: j.id })).toEqual(lines);

    const withActions = render([j], {
      width: 140,
      activity: new Map([[j.id, ["Read a", "Edit b", "Bash c", "Grep d"]]]),
    });
    expect(withActions.filter((l) => l.startsWith("    ")).map((l) => l.trim())).toEqual([
      "Edit b", "Bash c", "Grep d",
    ]);
  });
});

describe("text helpers", () => {
  it("wraps by display columns and breaks long words", () => {
    expect(wrap("hello world", 5)).toEqual(["hello", "world"]);
    expect(wrap("abcdefghij", 4)).toEqual(["abcd", "efgh", "ij"]);
    expect(wrap("重构终端", 4)).toEqual(["重构", "终端"]);
  });

  it("strips ANSI escapes and control characters but keeps newlines", () => {
    expect(stripAnsi("\x1b[31mred\x1b[0m\u0007\nnext")).toBe("red\nnext");
    expect(stripAnsi("a\tb")).toBe("a  b");
  });
});
