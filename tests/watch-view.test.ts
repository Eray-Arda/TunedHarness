import { describe, expect, it } from "vitest";
import type { Job } from "../src/jobs.js";
import type { JobMessage } from "../src/messages.js";
import type { Entry } from "../src/transcript.js";
import { displayWidth, stripAnsi } from "../src/text.js";
import { renderView, viewMaxScroll } from "../src/watch-view.js";

const BASE = Date.parse("2026-06-01T12:00:00.000Z");
const iso = (ms: number): string => new Date(ms).toISOString();

function makeJob(over: Partial<Job> = {}): Job {
  return {
    id: "20260101-b7c2",
    role: "reviewer",
    profileName: "p",
    task: "",
    baseRef: "HEAD",
    branch: "harness/b7c2",
    worktree: "/tmp/wt/b7c2",
    state: "running",
    createdAt: iso(BASE - 9 * 60_000),
    startedAt: iso(BASE - 9 * 60_000),
    ...over,
  };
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

function view(over: Partial<Parameters<typeof renderView>[0]> = {}): string[] {
  return renderView({
    job: makeJob(),
    entries: [],
    messages: [],
    truncated: false,
    width: 80,
    height: 10,
    scroll: 0,
    expanded: false,
    input: "",
    color: false,
    now: BASE,
    ...over,
  });
}

function textLines(entries: Entry[]): Entry[] {
  return entries;
}

describe("renderView layout", () => {
  it("renders the header, task, body, rule, input and hint", () => {
    const lines = view({
      job: makeJob({ task: "Review the search diff for env leaks" }),
      entries: textLines([{ kind: "text", text: "I'll start with the profile builder.", end: 1 }]),
    });
    expect(lines[0]).toBe("← b7c2  reviewer · running 09:00");
    expect(lines[1]).toBe("> Review the search diff for env leaks");
    expect(lines).toContain("I'll start with the profile builder.");
    expect(lines.some((l) => l.startsWith("─"))).toBe(true);
    expect(lines[lines.length - 2]).toBe("› type a message");
    expect(lines[lines.length - 1]).toBe("↑↓ scroll · ctrl+o expand · ctrl+x ctrl+x stop · esc back");
    expect(lines).toHaveLength(10);
  });

  it("shows at most two lines of the original task, using taskHistory first", () => {
    const job = makeJob({
      task: "follow-up task",
      taskHistory: ["first task line one\nline two\nline three"],
    });
    const lines = view({ job, width: 20 });
    expect(lines[1].startsWith("> ")).toBe(true);
    expect(lines[2].startsWith("  ")).toBe(true);
    const all = lines.join("\n");
    expect(all).toContain("first task");
    expect(all).not.toContain("line three");
  });

  it("renders exactly height lines, including 20 x 5", () => {
    const lines = view({
      job: makeJob({ role: "very-long-role-name-here", task: "a very long task that will not fit in twenty columns at all" }),
      entries: [{ kind: "text", text: "BODY", end: 1 }],
      width: 20,
      height: 5,
    });
    expect(lines).toHaveLength(5);
    for (const line of lines) expect(displayWidth(line)).toBeLessThanOrEqual(20);
    expect(lines[0]).toContain("←");
    expect(lines.some((l) => l.startsWith("› "))).toBe(true);
    expect(lines.join("\n")).toContain("BODY");
  });

  it("keeps header, body and input under 6 rows", () => {
    for (const height of [3, 4, 5]) {
      const lines = view({ entries: [{ kind: "text", text: "BODY", end: 1 }], width: 40, height });
      expect(lines).toHaveLength(height);
      expect(lines[0]).toContain("←");
      expect(lines.join("\n")).toContain("BODY");
      if (height >= 3) expect(lines.some((l) => l.startsWith("› "))).toBe(true);
    }
  });

  it("drops the hint under 6 rows without a notice, and shows a notice last when set", () => {
    for (const height of [5, 3]) {
      const plain = view({ entries: [{ kind: "text", text: "BODY", end: 1 }], width: 40, height });
      expect(plain).toHaveLength(height);
      expect(plain.join("\n")).not.toContain("↑↓ scroll");
      expect(plain.join("\n")).toContain("BODY");
      expect(plain.some((l) => l.startsWith("› "))).toBe(true);

      const noticed = view({
        entries: [{ kind: "text", text: "BODY", end: 1 }],
        notice: "not delivered",
        width: 40,
        height,
      });
      expect(noticed).toHaveLength(height);
      expect(noticed[noticed.length - 1]).toBe("not delivered");
      expect(noticed.join("\n")).not.toContain("↑↓ scroll");
      expect(noticed[0]).toContain("←");
      if (height === 5) {
        expect(noticed.join("\n")).toContain("BODY");
      } else {
        expect(noticed.join("\n")).not.toContain("BODY");
        expect(noticed.some((l) => l.startsWith("› "))).toBe(true);
      }
    }
  });

  it("follows the newest line at scroll 0 and clamps when scrolled past the top", () => {
    const entries: Entry[] = Array.from({ length: 10 }, (_, i) => ({
      kind: "text" as const,
      text: `line${i}`,
      end: i,
    }));
    const input = {
      job: makeJob(),
      entries,
      messages: [],
      truncated: false,
      width: 40,
      height: 8,
      scroll: 0,
      expanded: false,
      input: "",
      color: false,
      now: BASE,
    };
    const max = viewMaxScroll(input);
    expect(max).toBe(6);

    const atZero = renderView({ ...input, scroll: 0 });
    expect(atZero).toContain("line9");
    expect(atZero).not.toContain("line0");

    const atMax = renderView({ ...input, scroll: max });
    expect(atMax).toContain("line0");
    expect(atMax).not.toContain("line9");

    const pastTop = renderView({ ...input, scroll: 999 });
    expect(pastTop).toEqual(atMax);

    const oneBack = renderView({ ...input, scroll: 1 });
    expect(oneBack).not.toEqual(atZero);
    expect(oneBack).not.toEqual(atMax);
  });

  it("says when earlier output is not shown", () => {
    const lines = view({
      truncated: true,
      entries: [{ kind: "text", text: "newest", end: 1 }],
    });
    const bodyStart = lines.indexOf("(earlier output not shown)");
    expect(bodyStart).toBeGreaterThan(0);
    expect(lines[bodyStart + 1]).toBe("newest");
  });

  it("truncates the earlier-output marker to a 20-column terminal", () => {
    const lines = view({
      truncated: true,
      entries: [{ kind: "text", text: "newest", end: 1 }],
      width: 20,
      height: 8,
    });
    for (const line of lines) expect(displayWidth(line)).toBeLessThanOrEqual(20);
    expect(lines.join("\n")).toContain("(earlier output");
  });
});

describe("renderView body content", () => {
  it("shows a queued message before it reaches the stream", () => {
    const lines = view({ messages: [makeMessage()] });
    expect(lines).toContain("› you: also check the codex path  (queued)");
  });

  it("does not append delivered messages or messages already in the stream", () => {
    const delivered = makeMessage({ id: "0000000000001-aaa", state: "delivered", text: "already delivered" });
    const inStream = makeMessage({ id: "0000000000002-bbb", state: "queued", text: "in stream" });
    const pending = makeMessage({ id: "0000000000003-ccc", state: "sent", text: "still pending" });
    const lines = view({
      messages: [delivered, inStream, pending],
      entries: [{ kind: "message", id: inStream.id, end: 5 }],
    });
    const all = lines.join("\n");
    expect(all).not.toContain("already delivered");
    expect(all.split("in stream")).toHaveLength(2);
    expect(all).toContain("still pending");
    expect(all).toContain("(sent)");
  });

  it("shortens long tool output unless expanded", () => {
    const output: Entry = {
      kind: "output",
      lines: ["one", "two", "three", "four", "five"],
      isError: false,
      end: 1,
    };
    const collapsed = view({ entries: [output] });
    expect(collapsed.join("\n")).toContain("… +2 lines (ctrl+o to expand)");
    expect(collapsed.join("\n")).not.toContain("five");
    const expanded = view({ entries: [output], expanded: true });
    expect(expanded.join("\n")).toContain("five");
    expect(expanded.join("\n")).not.toContain("ctrl+o to expand");
  });

  it("shows the input with newlines marked and keeps the tail visible", () => {
    const short = view({ input: "a\nb" });
    expect(short[short.length - 2]).toBe("› a⏎b");

    const long = view({
      input: "hello\nworld this is a long line",
      width: 20,
      height: 5,
    });
    const line = long.find((l) => l.startsWith("› ")) ?? "";
    expect(line.startsWith("› …")).toBe(true);
    expect(line.endsWith("long line")).toBe(true);
    expect(displayWidth(line)).toBeLessThanOrEqual(20);
  });

  it("replaces the hint with the notice", () => {
    const lines = view({ notice: "stop again to confirm" });
    expect(lines[lines.length - 1]).toBe("stop again to confirm");
    expect(lines.join("\n")).not.toContain("ctrl+o expand");
  });
});

describe("renderView sanitising and colour", () => {
  it("strips ANSI and control characters from role, task, notice, input and messages", () => {
    const lines = view({
      job: makeJob({
        role: "\x1b[31mreviewer\x1b[0m\x07",
        task: "\x1b[31mtask\x07 text\x1b[0m",
      }),
      messages: [makeMessage({ text: "\x1b[31mhello\x1b[0m\x07" })],
      input: "\x1b[31mdraft\x1b[0m\x07",
      notice: "\x1b[31mnotice\x1b[0m\x07",
      entries: [{ kind: "text", text: "\x1b[31mbody\x1b[0m\x07", end: 1 }],
      color: false,
    });
    const all = lines.join("\n");
    expect(all).not.toContain("\x1b");
    expect(all).not.toContain("\x07");
    expect(all).toContain("reviewer");
    expect(all).toContain("task text");
    expect(all).toContain("hello");
    expect(all).toContain("draft");
    expect(all).toContain("notice");
    expect(all).toContain("body");
  });

  it("truncates the plain text before adding colour", () => {
    const job = makeJob({ role: "a-really-long-role-that-does-not-fit", task: "a really long task that does not fit either" });
    const plain = view({ job, width: 20, height: 8, color: false });
    const colored = view({ job, width: 20, height: 8, color: true });
    expect(colored).toHaveLength(8);
    expect(colored.join("\n")).toContain("\x1b[");
    expect(colored.map((l) => stripAnsi(l))).toEqual(plain);
    for (const line of colored) expect(displayWidth(stripAnsi(line))).toBeLessThanOrEqual(20);
  });
});
