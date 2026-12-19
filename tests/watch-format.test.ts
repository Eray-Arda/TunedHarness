import { describe, expect, it } from "vitest";
import type { JobMessage } from "../src/messages.js";
import type { Entry } from "../src/transcript.js";
import { displayWidth, stripAnsi } from "../src/text.js";
import {
  activityPhrase, filesRead, relPath, renderLine, safeText, transcriptLines, transcriptLinesWithHits,
  type Line,
} from "../src/watch-format.js";

const plain = (line: Line): string => line.map((s) => s.text).join("");
const textLines = (lines: Line[]): string[] => lines.map(plain);

function transcript(over: Partial<Parameters<typeof transcriptLines>[0]> = {}): Line[] {
  return transcriptLines({
    entries: [],
    messages: [],
    width: 40,
    expanded: false,
    jobState: "running",
    worktree: "/wt",
    truncated: false,
    ...over,
  });
}

function makeMessage(over: Partial<JobMessage> = {}): JobMessage {
  return {
    id: "0000000000001-aaa",
    from: "user",
    text: "hello there",
    createdAt: "2026-06-01T12:00:00.000Z",
    state: "delivered",
    ...over,
  };
}

describe("safeText", () => {
  it("removes ANSI and control characters and turns tabs and newlines into spaces", () => {
    expect(safeText("\x1b[31mred\x1b[0m\tx\ny")).toBe("red x y");
    expect(safeText("\x1b]8;;https://example.com\u0007link\x1b]8;;\u0007")).toBe("link");
    expect(safeText("a\u0007b‮c\u0000d")).toBe("abcd");
    expect(safeText("a\r\nb")).toBe("a b");
  });
});

describe("renderLine", () => {
  const line: Line = [{ text: "ab", style: "bold" }, { text: "cdef", style: "accent" }];

  it("pads nothing, joins spans, and cuts with an ellipsis by display columns", () => {
    expect(renderLine(line, 10, false)).toBe("abcdef");
    expect(renderLine(line, 4, false)).toBe("abc…");
    expect(renderLine(line, 1, false)).toBe("…");
    expect(renderLine(line, 0, false)).toBe("");
    expect(renderLine([{ text: "你好" }], 3, false)).toBe("你…");
  });

  it("paints only when color is on and never counts colour codes as width", () => {
    expect(renderLine(line, 10, false)).not.toContain("\x1b");
    const colored = renderLine(line, 10, true);
    expect(colored).toContain("\x1b[1mab\x1b[0m");
    expect(colored).toContain("\x1b[36mcdef\x1b[0m");
    const cut = renderLine(line, 4, true);
    expect(stripAnsi(cut)).toBe("abc…");
    expect(displayWidth(stripAnsi(cut))).toBe(4);
  });
});

describe("relPath", () => {
  it("shows worktree paths relative, with or without the macOS /private prefix", () => {
    expect(relPath("/wt/src/x.ts", "/wt")).toBe("src/x.ts");
    expect(relPath("/private/wt/src/x.ts", "/wt")).toBe("src/x.ts");
    expect(relPath("/wt/src/x.ts", "/private/wt")).toBe("src/x.ts");
    expect(relPath("cat /wt/a.txt && echo /wt/b.txt", "/wt")).toBe("cat a.txt && echo b.txt");
    expect(relPath("/wt2/src/x.ts", "/wt")).toBe("/wt2/src/x.ts");
    expect(relPath("/wt/src/x.ts", "/wt/")).toBe("src/x.ts");
  });
});

describe("transcriptLines prose", () => {
  it("indents and wraps prose, converting headings, code and bold", () => {
    const lines = transcript({
      entries: [{
        kind: "text",
        text: "# Title\nhello **bold** and `code`",
        end: 1,
      }],
      width: 80,
    });
    expect(textLines(lines)).toEqual(["  Title", "  hello bold and code"]);
    expect(lines[0].find((s) => s.text === "Title")?.style).toBe("bold");
    expect(lines[1].find((s) => s.text === "bold")?.style).toBe("bold");
    expect(lines[1].find((s) => s.text === "code")?.style).toBe("accent");
  });

  it("keeps markdown styling when wrapping splits a span", () => {
    const lines = transcript({
      entries: [{ kind: "text", text: "**alpha beta gamma**", end: 1 }],
      width: 12,
    });
    expect(textLines(lines)).toEqual(["  alpha beta", "  gamma"]);
    for (const line of lines) {
      const content = line.slice(1);
      expect(content.length).toBeGreaterThan(0);
      expect(content.every((s) => s.style === "bold")).toBe(true);
    }
  });

  it("puts blank lines between blocks and a dim marker when truncated", () => {
    const lines = transcript({
      entries: [
        { kind: "text", text: "hello", end: 1 },
        { kind: "tool", name: "Read", arg: "/wt/src/a.ts", callId: "1", end: 2 },
        { kind: "output", lines: ["one", "two"], isError: false, callId: "1", end: 3 },
        { kind: "end", ok: true, text: "", end: 4 },
      ],
      truncated: true,
      jobState: "done",
    });
    expect(plain(lines[0])).toBe("(earlier output not shown)");
    expect(lines[0][0].style).toBe("dim");
    const texts = textLines(lines);
    expect(texts).toContain("  hello");
    expect(texts).toContain("── turn finished ──");
    expect(lines[1]).toHaveLength(0);
    expect(lines[lines.length - 2]).toHaveLength(0);
  });
});

describe("transcriptLines tool calls", () => {
  it("renders one right-aligned line per successful call and hides output until expanded", () => {
    const lines = transcript({
      entries: [
        { kind: "tool", name: "Read", arg: "/wt/src/a.ts", callId: "1", end: 1 },
        { kind: "output", lines: ["a", "b"], isError: false, callId: "1", end: 2 },
      ],
      width: 40,
    });
    expect(lines).toHaveLength(1);
    const header = lines[0];
    expect(plain(header)).toMatch(/^● Read {2}src\/a\.ts +2 lines$/);
    expect(displayWidth(plain(header))).toBe(40);
    expect(header[0]).toMatchObject({ text: "●", style: "ok" });
    expect(header.find((s) => s.text === "Read")?.style).toBe("bold");
    expect(header.find((s) => s.text === "src/a.ts")?.style).toBe("accent");
    expect(plain(header)).not.toContain("⎿");

    const expanded = transcript({
      entries: [
        { kind: "tool", name: "Read", arg: "/wt/src/a.ts", callId: "1", end: 1 },
        { kind: "output", lines: ["a", "b"], isError: false, callId: "1", end: 2 },
      ],
      expanded: true,
      width: 40,
    });
    expect(textLines(expanded)).toEqual([
      expect.stringMatching(/^● Read {2}src\/a\.ts +2 lines$/),
      "  ⎿  a",
      "  ⎿  b",
    ]);
  });

  it("cuts the argument with an ellipsis but keeps the right-aligned summary", () => {
    const long = "src/" + "x".repeat(60) + ".ts";
    const lines = transcript({
      entries: [{ kind: "tool", name: "Read", arg: "/wt/" + long, end: 1 }],
      width: 30,
    });
    const text = plain(lines[0]);
    expect(text).toContain("…");
    expect(text.endsWith("reading…")).toBe(true);
    expect(text).not.toContain("x".repeat(60));
    expect(displayWidth(text)).toBeLessThanOrEqual(30);

    const expanded = transcript({
      entries: [{ kind: "tool", name: "Read", arg: "/wt/" + long, end: 1 }],
      expanded: true,
      width: 30,
    });
    const joined = textLines(expanded).join("");
    expect(joined).toContain(long);
    expect(joined).toContain("reading…");
    for (const line of expanded) expect(displayWidth(plain(line))).toBeLessThanOrEqual(30);
  });

  it("marks pending and failed calls, showing only the first error line unless expanded", () => {
    const pending = transcript({
      entries: [{ kind: "tool", name: "Read", arg: "/wt/src/a.ts", end: 1 }],
    });
    expect(plain(pending[0])).toMatch(/^◐ Read {2}src\/a\.ts +reading…$/);
    expect(pending[0][0]).toMatchObject({ text: "◐", style: "accent" });

    const bashPending = transcript({
      entries: [{ kind: "tool", name: "Bash", arg: "npm test", end: 1 }],
    });
    expect(plain(bashPending[0])).toContain("running…");

    const entries: Entry[] = [
      { kind: "tool", name: "Bash", arg: "npm test", callId: "x", end: 1 },
      { kind: "output", lines: ["boom", "details"], isError: true, callId: "x", end: 2 },
    ];
    const failed = transcript({ entries });
    expect(textLines(failed)[0]).toMatch(/^✗ Bash {2}npm test +failed$/);
    expect(failed[0][0]).toMatchObject({ text: "✗", style: "err" });
    expect(textLines(failed)[1]).toBe("  ⎿  boom");
    expect(textLines(failed).join("\n")).not.toContain("details");

    const expanded = transcript({ entries, expanded: true });
    const texts = textLines(expanded);
    expect(texts[1]).toBe("  ⎿  boom");
    expect(texts[2]).toBe("  ⎿  details");
  });

  it("says no output when the result has no lines", () => {
    const lines = transcript({
      entries: [
        { kind: "tool", name: "Read", arg: "/wt/a", callId: "1", end: 1 },
        { kind: "output", lines: [""], isError: false, callId: "1", end: 2 },
      ],
    });
    expect(plain(lines[0])).toMatch(/^● Read {2}a +no output$/);
  });

  it("pairs tool calls and results by call id, and in order when ids are absent", () => {
    const byId = transcript({
      entries: [
        { kind: "tool", name: "Read", arg: "/wt/a", callId: "a", end: 1 },
        { kind: "tool", name: "Read", arg: "/wt/b", callId: "b", end: 2 },
        { kind: "output", lines: ["one"], isError: false, callId: "b", end: 3 },
        { kind: "output", lines: [""], isError: false, callId: "a", end: 4 },
      ],
    });
    const idTexts = textLines(byId);
    expect(idTexts.some((t) => /^● Read {2}a +no output$/.test(t))).toBe(true);
    expect(idTexts.some((t) => /^● Read {2}b +1 line$/.test(t))).toBe(true);

    const ordered = transcript({
      entries: [
        { kind: "tool", name: "Read", arg: "/wt/a", end: 1 },
        { kind: "tool", name: "Read", arg: "/wt/b", end: 2 },
        { kind: "output", lines: ["one"], isError: false, end: 3 },
      ],
    });
    const orderedTexts = textLines(ordered);
    expect(orderedTexts.some((t) => /^● Read {2}a +1 line$/.test(t))).toBe(true);
    expect(orderedTexts.some((t) => /^◐ Read {2}b +reading…$/.test(t))).toBe(true);
  });

  it("collapses wait commands into a single dim line", () => {
    const done = transcript({
      entries: [
        { kind: "tool", name: "Bash", arg: "sleep 45", end: 1 },
        { kind: "output", lines: [""], isError: false, end: 2 },
      ],
    });
    expect(done).toHaveLength(1);
    expect(plain(done[0])).toBe("◌ waited 45s");
    expect(done[0][0].style).toBe("dim");

    const pending = transcript({
      entries: [{ kind: "tool", name: "Bash", arg: "sleep 45", end: 1 }],
    });
    expect(plain(pending[0])).toBe("◌ waiting 45s…");
    expect(pending[0][0].style).toBe("dim");

    const node = transcript({
      entries: [{ kind: "tool", name: "Bash", arg: "node -e 'setTimeout(() => {}, 45000)'", end: 1 }],
    });
    expect(plain(node[0])).toBe("◌ waiting 45s…");

    const failed = transcript({
      entries: [
        { kind: "tool", name: "Bash", arg: "sleep 5", end: 1 },
        { kind: "output", lines: ["killed"], isError: true, end: 2 },
      ],
    });
    expect(plain(failed[0])).toContain("✗ Bash");
    expect(plain(failed[0])).toContain("failed");
    expect(plain(failed[1])).toBe("  ⎿  killed");
  });

  it("shows worktree paths relative inside command arguments", () => {
    const lines = transcript({
      entries: [
        { kind: "tool", name: "Bash", arg: "cat /wt/src/a.ts", end: 1 },
        { kind: "output", lines: ["ok"], isError: false, end: 2 },
      ],
      width: 60,
    });
    expect(plain(lines[0])).toContain("cat src/a.ts");
  });

  it("sanitizes every helper-controlled string before it becomes a span", () => {
    const lines = transcript({
      entries: [
        { kind: "tool", name: "\x1b[31mRead\x1b[0m", arg: "/wt/\x1b[32msrc/a.ts\x1b[0m", end: 1 },
        { kind: "output", lines: ["\x1b[31mboom\x1b[0m"], isError: true, end: 2 },
        { kind: "text", text: "\x1b[33mprose\x1b[0m\u0007", end: 3 },
      ],
      messages: [makeMessage({ text: "\x1b]8;;https://x\u0007click\x1b]8;;\u0007", state: "queued" })],
    });
    const bad = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/;
    for (const line of lines) {
      for (const span of line) {
        expect(span.text).not.toMatch(bad);
        expect(span.text).not.toContain("\x1b");
      }
    }
    const texts = textLines(lines);
    expect(texts.some((t) => t.includes("Read"))).toBe(true);
    expect(texts.some((t) => t.includes("src/a.ts"))).toBe(true);
    expect(texts.some((t) => t.includes("click"))).toBe(true);
  });
});

describe("transcriptLines messages and rules", () => {
  it("renders a delivered message with a coloured sender and right-aligned label", () => {
    const m = makeMessage();
    const lines = transcript({
      entries: [{ kind: "message", id: m.id, end: 1 }],
      messages: [m],
      width: 40,
    });
    expect(lines).toHaveLength(1);
    const text = plain(lines[0]);
    expect(text.startsWith("┃ you  hello there")).toBe(true);
    expect(text.endsWith("✓ delivered")).toBe(true);
    expect(displayWidth(text)).toBe(40);
    expect(lines[0][0]).toMatchObject({ text: "┃ you", style: "you" });
    expect(lines[0].find((s) => s.text === "✓ delivered")?.style).toBe("ok");
  });

  it("prefixes every message line with the bar and shows pending messages at the end", () => {
    const m = makeMessage({
      id: "0000000000002-bbb",
      from: "orchestrator",
      text: "line one\nline two",
      state: "sent",
    });
    const lines = transcript({
      entries: [{ kind: "message", id: m.id, end: 1 }],
      messages: [m],
      width: 50,
    });
    expect(lines).toHaveLength(2);
    for (const line of lines) expect(plain(line).startsWith("┃")).toBe(true);
    expect(plain(lines[0])).toContain("┃ orchestrator  line one");
    expect(plain(lines[0]).endsWith("sent")).toBe(true);
    expect(plain(lines[1]).endsWith("line two")).toBe(true);
    expect(lines[0][0].style).toBe("accent");

    const pending = makeMessage({ id: "0000000000003-ccc", text: "wait", state: "queued" });
    const withPending = transcript({
      entries: [{ kind: "text", text: "hi", end: 1 }],
      messages: [pending],
      width: 40,
    });
    const texts = textLines(withPending);
    expect(texts[texts.length - 1]).toContain("┃ you  wait");
    expect(texts[texts.length - 1].endsWith("queued")).toBe(true);
  });

  it("keeps run and turn markers as dim rules", () => {
    const lines = transcript({
      entries: [
        { kind: "run", run: 2, instruction: "again", end: 1 },
        { kind: "run", run: 3, end: 2 },
        { kind: "end", ok: true, text: "", end: 3 },
        { kind: "end", ok: false, text: "boom", end: 4 },
        { kind: "end", ok: false, text: "", end: 5 },
      ],
      width: 80,
    });
    const nonblank = lines.filter((l) => l.length > 0);
    expect(textLines(nonblank)).toEqual([
      "── follow-up: again ──",
      "── restarted ──",
      "── turn finished ──",
      "── failed: boom ──",
      "── failed ──",
    ]);
    for (const line of nonblank) expect(line.every((s) => s.style === "dim")).toBe(true);
    expect(lines.length).toBe(9);
  });
});

describe("transcriptLines thinking blocks", () => {
  const thought = "first line fits eighty columns nicely\nsecond\nthird";

  it("collapses a thinking block to one dim line and cuts the first line with … at 50 columns", () => {
    const wide = transcript({
      entries: [{ kind: "thinking", text: thought, end: 7 }],
      width: 80,
    });
    expect(wide).toHaveLength(1);
    expect(plain(wide[0])).toBe("▸ thinking · first line fits eighty columns nicely   3 lines");
    expect(wide[0].every((s) => s.style === "dim")).toBe(true);
    expect(displayWidth(plain(wide[0]))).toBeLessThanOrEqual(80);

    const narrow = transcript({
      entries: [{ kind: "thinking", text: thought, end: 7 }],
      width: 50,
    });
    expect(narrow).toHaveLength(1);
    const narrowText = plain(narrow[0]);
    expect(narrowText.startsWith("▸ thinking · ")).toBe(true);
    expect(narrowText).toContain("…");
    expect(narrowText.endsWith("   3 lines")).toBe(true);
    expect(displayWidth(narrowText)).toBeLessThanOrEqual(50);
    expect(narrow[0].every((s) => s.style === "dim")).toBe(true);

    const single = transcript({
      entries: [{ kind: "thinking", text: "only one line", end: 8 }],
      width: 80,
    });
    expect(plain(single[0])).toBe("▸ thinking · only one line   1 line");
  });

  it("expands to a header, wrapped indented text and a trailing blank line at 80 and 50 columns", () => {
    const text = "line one\nline two with several words to wrap at narrow widths and check indentation\nline three";
    for (const width of [80, 50]) {
      const lines = transcript({
        entries: [{ kind: "thinking", text, end: 9 }],
        width,
        expanded: true,
      });
      const texts = textLines(lines);
      expect(texts[0]).toBe("▾ thinking");
      expect(texts[texts.length - 1]).toBe("");
      const body = texts.slice(1, -1);
      expect(body.length).toBeGreaterThanOrEqual(3);
      for (const line of body) expect(line.startsWith("  ")).toBe(true);
      expect(body.map((l) => l.slice(2)).join(" ")).toContain("line two with several words");
      for (const line of lines) {
        expect(displayWidth(plain(line))).toBeLessThanOrEqual(width);
        expect(line.every((s) => s.style === "dim")).toBe(true);
      }
    }
  });

  it("expands only the clicked block, globally when expanded, and reports thinking hits per line", () => {
    const entries: Entry[] = [
      { kind: "thinking", text: "alpha thought", end: 10 },
      { kind: "text", text: "middle prose", end: 20 },
      { kind: "thinking", text: "beta thought\nsecond beta line", end: 30 },
    ];
    const clicked = transcriptLinesWithHits({
      entries,
      messages: [],
      width: 80,
      expanded: false,
      thinkingExpanded: new Set([30]),
      jobState: "running",
      worktree: "/wt",
      truncated: false,
    });
    const texts = textLines(clicked.lines);
    expect(texts).toContain("▸ thinking · alpha thought   1 line");
    expect(texts.filter((t) => t === "▾ thinking")).toHaveLength(1);
    expect(clicked.thinkingHits).toHaveLength(clicked.lines.length);
    const alphaIdx = texts.findIndex((t) => t.includes("alpha thought"));
    expect(clicked.thinkingHits[alphaIdx]).toBe(10);
    const betaHeaderIdx = texts.findIndex((t) => t === "▾ thinking");
    expect(clicked.thinkingHits[betaHeaderIdx]).toBe(30);
    const betaBodyIdx = texts.findIndex((t) => t.includes("second beta line"));
    expect(clicked.thinkingHits[betaBodyIdx]).toBe(30);
    const proseIdx = texts.findIndex((t) => t.includes("middle prose"));
    expect(clicked.thinkingHits[proseIdx]).toBeUndefined();

    const global = transcript({ entries, width: 80, expanded: true });
    expect(textLines(global).filter((t) => t === "▾ thinking")).toHaveLength(2);
    expect(textLines(global).some((t) => t.startsWith("▸ thinking"))).toBe(false);
  });
});

describe("activityPhrase", () => {
  const tool = (name: string, arg: string): Entry => ({ kind: "tool", name, arg, end: 1 });

  it("returns empty without a tool call and phrases the last tool call", () => {
    expect(activityPhrase([], "/wt")).toBe("");
    expect(activityPhrase([{ kind: "text", text: "hi", end: 1 }], "/wt")).toBe("");
    expect(activityPhrase([tool("Read", "/wt/src/a.ts")], "/wt")).toBe("Reading src/a.ts");
    expect(activityPhrase([tool("Read", "/private/wt/src/a.ts")], "/wt")).toBe("Reading src/a.ts");
    expect(activityPhrase([tool("Read", "/wt/a"), tool("Edit", "/wt/b")], "/wt")).toBe("Editing b");
    expect(activityPhrase([tool("Write", "/wt/new.ts")], "/wt")).toBe("Writing new.ts");
    expect(activityPhrase([tool("Grep", "needle")], "/wt")).toBe("Searching needle");
    expect(activityPhrase([tool("WebFetch", "https://x")], "/wt")).toBe("WebFetch");
  });

  it("phrases commands, relative paths and waits", () => {
    expect(activityPhrase([tool("Bash", "npm test")], "/wt")).toBe("Running npm test");
    expect(activityPhrase([tool("Bash", "cat /wt/src/a.ts")], "/wt")).toBe("Running cat src/a.ts");
    expect(activityPhrase([tool("Bash", "sleep 45")], "/wt")).toBe("Waiting 45s");
    expect(activityPhrase([tool("Bash", "sleep 45s")], "/wt")).toBe("Waiting 45s");
    expect(activityPhrase([tool("Bash", "node -e 'setTimeout(() => {}, 45000)'")], "/wt")).toBe(
      "Waiting 45s",
    );
  });

  it("sanitizes helper text", () => {
    expect(activityPhrase([tool("\x1b[31mRead\x1b[0m", "/wt/\x1b[32mx.ts\x1b[0m")], "/wt")).toBe(
      "Reading x.ts",
    );
  });
});

describe("filesRead", () => {
  const tool = (name: string, arg: string): Entry => ({ kind: "tool", name, arg, end: 1 });

  it("counts distinct files read", () => {
    expect(filesRead([])).toBe(0);
    expect(filesRead([tool("Read", "a.ts"), tool("Read", "b.ts"), tool("Read", "a.ts")])).toBe(2);
    expect(filesRead([tool("Edit", "a.ts"), tool("Bash", "cat a.ts"), tool("Read", "")])).toBe(0);
  });
});
