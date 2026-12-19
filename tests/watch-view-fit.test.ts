import { describe, expect, it } from "vitest";
import { renderView, type ViewInput } from "../src/watch-view.js";
import { renderLine, transcriptLines } from "../src/watch-format.js";
import { displayWidth } from "../src/text.js";
import type { Job } from "../src/jobs.js";

const now = Date.parse("2026-12-16T12:10:00Z");
const LONG = "Implement the whole message store and delivery driver exactly as written in the plan";

function job(over: Partial<Job>): Job {
  return {
    id: "20261216-120000-6764", role: "coder", profileName: "p", model: "deepseek", task: LONG,
    state: "merged", baseRef: "abc", branch: "harness/x", worktree: "/nowhere",
    createdAt: "2026-12-16T12:00:00Z", endedAt: "2026-12-16T12:05:00Z",
    tokens: { input: 200_000, output: 26_000 }, ...over,
  } as Job;
}

function view(over: Partial<ViewInput>, j: Job = job({})): string[] {
  return renderView({
    rows: [{ job: j, activity: "", filesRead: 0 }], selected: j.id, entries: [], messages: [],
    truncated: false, expanded: false, scroll: 0, input: "", color: false,
    width: 92, height: 39, now, stallMs: 900_000, ...over,
  });
}

const row = (lines: string[]): string => lines.find((l) => l.startsWith("▌"))!;

describe("watch row and hint fit", () => {
  it("cuts a long task before it gives up the role or the facts", () => {
    const line = row(view({}));
    expect(line).toContain("coder");
    expect(line).toContain("merged · 226k tok");
    expect(line).toContain("Implement the whole");
    expect(line).toContain("…");
    expect(line.length).toBeLessThanOrEqual(92);
  });

  it("keeps the quiet warning when the activity has to be cut", () => {
    const j = job({ state: "running", endedAt: undefined, startedAt: "2026-12-16T12:00:00Z", lastActivityAt: "2026-12-16T12:00:00Z", tokens: undefined });
    const line = row(view({ rows: [{ job: j, activity: `Running ${LONG}`, filesRead: 3 }], width: 80 }, j));
    expect(line).toContain("quiet 10m");
    expect(line).toContain("3 files read");
  });

  it("still says how to quit in a narrow panel and while waiting", () => {
    for (const width of [92, 48, 24]) expect(view({ width }).join("\n")).toContain("esc quit");
    expect(view({ rows: [], selected: undefined, width: 48 }).join("\n")).toContain("esc quit");
  });

  it("counts one line as one line and indents wrapped list items", () => {
    const out = transcriptLines({
      entries: [
        { kind: "tool", name: "Edit", arg: "a.ts", end: 1 },
        { kind: "output", lines: ["ok"], isError: false, end: 2 },
        { kind: "text", text: "- one two three four five six seven eight", end: 3 },
      ],
      messages: [], width: 24, expanded: false, jobState: "done", worktree: "/w", truncated: false,
    }).map((l) => renderLine(l, 24, false));
    expect(out[0]).toMatch(/1 line$/);
    const start = out.findIndex((l) => l.startsWith("  - one"));
    expect(out[start + 1]).toMatch(/^    \S/);
  });

  it("counts why lines in the helper window so many helpers still fit the height", () => {
    const rows = Array.from({ length: 12 }, (_, i) => ({
      job: job({
        id: `20261216-120000-${String(i).padStart(4, "0")}`,
        task: `task ${i}`,
        goal: `Why helper ${i} exists in this long running effort`,
        state: "running",
        endedAt: undefined,
        tokens: undefined,
        startedAt: "2026-12-16T12:00:00Z",
        lastActivityAt: "2026-12-16T12:05:00Z",
      }),
      activity: "Reading src/watch-view.ts",
      filesRead: 2,
    }));
    for (const [width, height] of [[50, 12], [50, 24], [80, 12], [30, 9]] as const) {
      const lines = renderView({
        rows, selected: rows[5].job.id, open: true, entries: [], messages: [],
        truncated: false, expanded: false, scroll: 0, input: "", color: false,
        width, height, now, stallMs: 900_000,
      });
      expect(lines.length).toBeLessThanOrEqual(height);
      for (const line of lines) expect(displayWidth(line)).toBeLessThanOrEqual(width);
      expect(lines.join("\n")).toContain("Why helper 5");
    }
  });
});
