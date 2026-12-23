import { describe, it, expect, afterEach } from "vitest";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addMessage, wrapMessage } from "../src/messages.js";
import { formatEntry, peekPage, readTranscript } from "../src/transcript.js";

let dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "th-transcript-"));
  dirs.push(d);
  return d;
}

function assistant(blocks: unknown[]): string {
  return JSON.stringify({ type: "assistant", message: { content: blocks } }) + "\n";
}
function toolUse(id: string, name: string, input: unknown): string {
  return assistant([{ type: "tool_use", id, name, input }]);
}
function toolResult(id: string, content: unknown, isError = false): string {
  return JSON.stringify({
    type: "user",
    message: {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: id, content, is_error: isError }],
    },
  }) + "\n";
}
function resultLine(subtype: string, isError: boolean, result: string): string {
  return JSON.stringify({ type: "result", subtype, is_error: isError, result }) + "\n";
}
function replay(content: string): string {
  return JSON.stringify({ type: "user", isReplay: true, message: { role: "user", content } }) + "\n";
}

describe("readTranscript", () => {
  it("turns assistant text, tool calls and tool results into entries in order", () => {
    const dir = tmp();
    writeFileSync(
      join(dir, "stream.jsonl"),
      assistant([{ type: "text", text: "hello" }]) +
        toolUse("t1", "Read", { file_path: "src/a.ts" }) +
        toolResult("t1", "one\ntwo") +
        resultLine("success", false, "all done"),
    );
    const r = readTranscript(dir);
    expect(r.truncated).toBe(false);
    expect(r.entries.map((e) => e.kind)).toEqual(["text", "tool", "output", "end"]);
    expect(r.entries[0]).toMatchObject({ kind: "text", text: "hello" });
    expect(r.entries[1]).toMatchObject({ kind: "tool", name: "Read", arg: "src/a.ts" });
    expect(r.entries[2]).toMatchObject({ kind: "output", lines: ["one", "two"], isError: false });
    expect(r.entries[3]).toMatchObject({ kind: "end", ok: true, text: "all done" });
  });

  it("records tool call ids on tool and output entries without changing their formatting", () => {
    const dir = tmp();
    writeFileSync(
      join(dir, "stream.jsonl"),
      toolUse("t1", "Read", { file_path: "src/a.ts" }) + toolResult("t1", "ok"),
    );
    const r = readTranscript(dir);
    expect(r.entries[0]).toMatchObject({ kind: "tool", name: "Read", arg: "src/a.ts", callId: "t1" });
    expect(r.entries[1]).toMatchObject({ kind: "output", lines: ["ok"], isError: false, callId: "t1" });
    expect(formatEntry(r.entries[0], [], { width: 120, expanded: false, jobState: "running" })).toEqual([
      "⏺ Read(src/a.ts)",
    ]);
  });

  it("skips a half-written last line and returns it once completed", () => {
    const dir = tmp();
    const file = join(dir, "stream.jsonl");
    const first = assistant([{ type: "text", text: "first" }]);
    const second = assistant([{ type: "text", text: "second" }]);
    const cut = Math.floor(second.length / 2);
    writeFileSync(file, first + second.slice(0, cut));
    const r1 = readTranscript(dir);
    expect(r1.entries).toHaveLength(1);
    expect(r1.entries[0]).toMatchObject({ kind: "text", text: "first" });
    expect(r1.end).toBe(Buffer.byteLength(first));
    appendFileSync(file, second.slice(cut));
    const r2 = readTranscript(dir, { from: r1.end });
    expect(r2.entries).toHaveLength(1);
    expect(r2.entries[0]).toMatchObject({ kind: "text", text: "second" });
  });

  it("observes usage before a truncated transcript tail from the current run offset", () => {
    const dir = tmp();
    const previous = assistant([{ type: "text", text: "previous run" }]);
    const early = JSON.stringify({ type: "system", subtype: "thinking_tokens", estimated_tokens_delta: 12 }) + "\n";
    const late = assistant([{ type: "text", text: "current run" }]);
    writeFileSync(join(dir, "stream.jsonl"), previous + early + late);
    const observed: unknown[] = [];
    const read = readTranscript(dir, {
      maxBytes: Buffer.byteLength(late) + 2,
      observeFrom: Buffer.byteLength(previous),
      observe: event => observed.push(event),
    });
    expect(read.truncated).toBe(true);
    expect(read.entries).toHaveLength(1);
    expect(observed).toHaveLength(2);
    expect(observed[0]).toMatchObject({ estimated_tokens_delta: 12 });
    expect(observed[1]).toMatchObject({ type: "assistant" });
  });

  it("strips ANSI and control characters from text and output", () => {
    const dir = tmp();
    writeFileSync(
      join(dir, "stream.jsonl"),
      assistant([{ type: "text", text: "\x1b[31mred\u0007" }]) +
        toolResult("t1", "\x1b[32mgreen\u0007"),
    );
    const r = readTranscript(dir);
    expect(r.entries[0]).toMatchObject({ kind: "text", text: "red" });
    expect(r.entries[1]).toMatchObject({ kind: "output", lines: ["green"] });
  });

  it("keeps non-empty thinking blocks and still skips thinking_tokens and empty/redacted thinking", () => {
    const dir = tmp();
    const thinkingTokens = '{"type":"system","subtype":"thinking_tokens","tokens":123}\n';
    const thinking = JSON.stringify({
      type: "assistant",
      message: {
        content: [
          { type: "thinking", thinking: "secret" },
          { type: "thinking", thinking: "   " },
          { type: "redacted_thinking", data: "hidden" },
          { type: "thinking", thinking: "second thought" },
        ],
      },
    }) + "\n";
    const text = assistant([{ type: "text", text: "shown" }]);
    writeFileSync(join(dir, "stream.jsonl"), thinkingTokens + thinking + text);
    const r = readTranscript(dir);
    expect(r.entries.map((e) => e.kind)).toEqual(["thinking", "thinking", "text"]);
    expect(r.entries[0]).toMatchObject({ kind: "thinking", text: "secret" });
    expect(r.entries[1]).toMatchObject({ kind: "thinking", text: "second thought" });
    expect(r.entries[2]).toMatchObject({ kind: "text", text: "shown" });
    expect(r.end).toBe(Buffer.byteLength(thinkingTokens + thinking + text));
    const marker = formatEntry(r.entries[0], [], { width: 80, expanded: false, jobState: "running" });
    expect(marker).toHaveLength(1);
    expect(marker[0]).toBe("▸ thinking · secret   1 line");
  });

  it("shows a replayed message with its sender and label", () => {
    const dir = tmp();
    const m = addMessage(dir, "orchestrator", "please check X");
    writeFileSync(join(dir, "stream.jsonl"), replay(wrapMessage(m)));
    const r = readTranscript(dir);
    expect(r.entries).toHaveLength(1);
    expect(r.entries[0]).toMatchObject({ kind: "message", id: m.id });
    const lines = formatEntry(r.entries[0], [m], { width: 120, expanded: false, jobState: "running" });
    expect(lines).toEqual([`› orchestrator: please check X  (queued)`]);
  });

  it("ignores a replay without message markers and turn markers", () => {
    const dir = tmp();
    writeFileSync(
      join(dir, "stream.jsonl"),
      replay("plain prompt") +
        JSON.stringify({ type: "harness", subtype: "run", run: 2, instruction: "again" }) + "\n" +
        JSON.stringify({ type: "harness", subtype: "run", run: 3 }) + "\n",
    );
    const r = readTranscript(dir);
    expect(r.entries.map((e) => e.kind)).toEqual(["run", "run"]);
    expect(r.entries[0]).toMatchObject({ kind: "run", run: 2, instruction: "again" });
    expect(formatEntry(r.entries[0], [], { width: 120, expanded: false, jobState: "running" })).toEqual([
      "── follow-up: again ──",
    ]);
    expect(formatEntry(r.entries[1], [], { width: 120, expanded: false, jobState: "running" })).toEqual([
      "── restarted ──",
    ]);
  });

  it("returns no entries for a missing stream", () => {
    const dir = tmp();
    expect(readTranscript(dir)).toEqual({ entries: [], end: 0, truncated: false });
    const p = peekPage(dir, "running");
    expect(p.text).toBe("");
    expect(p.cursor).toBe(0);
    expect(p.earlier).toBe(0);
    expect(p.truncated).toBe(false);
  });
});

describe("formatEntry", () => {
  it("shortens output to 3 lines unless expanded", () => {
    const dir = tmp();
    writeFileSync(
      join(dir, "stream.jsonl"),
      toolResult("t1", "L1\nL2\nL3\nL4\nL5"),
    );
    const e = readTranscript(dir).entries[0];
    const short = formatEntry(e, [], { width: 120, expanded: false, jobState: "running" });
    expect(short).toEqual([
      "  ⎿  L1",
      "  ⎿  L2",
      "  ⎿  L3",
      "     … +2 lines (ctrl+o to expand)",
    ]);
    const full = formatEntry(e, [], { width: 120, expanded: true, jobState: "running" });
    expect(full).toHaveLength(5);
    expect(full[4]).toBe("  ⎿  L5");
  });

  it("marks an error output and formats tool and end entries", () => {
    const dir = tmp();
    writeFileSync(
      join(dir, "stream.jsonl"),
      toolUse("t1", "Read", { file_path: "src/a.ts" }) +
        toolResult("t1", "exit 1", true) +
        resultLine("error_max_turns", true, "boom"),
    );
    const [tool, output, end] = readTranscript(dir).entries;
    expect(formatEntry(tool, [], { width: 120, expanded: false, jobState: "running" })).toEqual([
      "⏺ Read(src/a.ts)",
    ]);
    expect(formatEntry(output, [], { width: 120, expanded: false, jobState: "running" })).toEqual([
      "  ⎿  Error: exit 1",
    ]);
    expect(formatEntry(end, [], { width: 120, expanded: false, jobState: "failed" })).toEqual([
      "── failed: boom ──",
    ]);
  });
});

describe("peekPage", () => {
  function stream(dir: string): void {
    writeFileSync(
      join(dir, "stream.jsonl"),
      assistant([{ type: "text", text: "aaaa" }]) +
        assistant([{ type: "text", text: "bbbb" }]) +
        assistant([{ type: "text", text: "cccc" }]),
    );
  }

  it("peek with since continues without skipping, and counts what is left", () => {
    const dir = tmp();
    stream(dir);
    const first = peekPage(dir, "running", { since: 0, maxChars: 5 });
    expect(first.text).toBe("aaaa");
    expect(first.remaining).toBe(2);
    const second = peekPage(dir, "running", { since: first.cursor, maxChars: 5 });
    expect(second.text).toBe("bbbb");
    expect(second.remaining).toBe(1);
    const third = peekPage(dir, "running", { since: second.cursor, maxChars: 5 });
    expect(third.text).toBe("cccc");
    expect(third.remaining).toBe(0);
  });

  it("peek without since returns the newest page and counts earlier entries", () => {
    const dir = tmp();
    stream(dir);
    const p = peekPage(dir, "running", { maxChars: 10 });
    expect(p.text).toBe("bbbb\ncccc");
    expect(p.earlier).toBe(1);
    expect(p.truncated).toBe(false);
    expect(p.cursor).toBe(
      Buffer.byteLength(
        assistant([{ type: "text", text: "aaaa" }]) +
          assistant([{ type: "text", text: "bbbb" }]) +
          assistant([{ type: "text", text: "cccc" }]),
      ),
    );
  });

  it("always returns at least one entry, cut to maxChars", () => {
    const dir = tmp();
    writeFileSync(join(dir, "stream.jsonl"), assistant([{ type: "text", text: "abcdefghij" }]));
    const p = peekPage(dir, "running", { maxChars: 4 });
    expect(p.text).toBe("abcd");
    expect(p.earlier).toBe(0);
  });

  it("keeps the end of the next older entry when enough budget remains", () => {
    const dir = tmp();
    const lines = Array.from({ length: 15 }, (_, i) => `line-${i}-` + "x".repeat(88));
    lines[14] = "line-14-LAST-MARK";
    const oldText = lines.join("\n");
    const stream =
      assistant([{ type: "text", text: "ancient entry" }]) +
      assistant([{ type: "text", text: oldText }]) +
      assistant([{ type: "text", text: "newest" }]);
    writeFileSync(join(dir, "stream.jsonl"), stream);
    const p = peekPage(dir, "running", { maxChars: 500 });
    expect(p.text.startsWith("…(cut) ")).toBe(true);
    expect(p.text.endsWith("\nnewest")).toBe(true);
    expect(p.text).toContain("line-14-LAST-MARK");
    expect(p.text).toHaveLength(500);
    expect(p.earlier).toBe(1);
    expect(p.cursor).toBe(Buffer.byteLength(stream));
  });

  it("leaves out the next older entry when less than 200 characters remain", () => {
    const dir = tmp();
    writeFileSync(
      join(dir, "stream.jsonl"),
      assistant([{ type: "text", text: "o".repeat(60) }]) +
        assistant([{ type: "text", text: "newest" }]),
    );
    const p = peekPage(dir, "running", { maxChars: 50 });
    expect(p.text).toBe("newest");
    expect(p.text).not.toContain("…(cut)");
    expect(p.earlier).toBe(1);
  });
});

describe("transcript review fixes", () => {
  it("peekPage since never splits entries that share one line's end offset", () => {
    const dir = tmp();
    const line =
      JSON.stringify({
        type: "user",
        message: {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "t1", content: "aaaa", is_error: false },
            { type: "tool_result", tool_use_id: "t2", content: "bbbb", is_error: false },
          ],
        },
      }) + "\n";
    writeFileSync(join(dir, "stream.jsonl"), line);
    const p = peekPage(dir, "running", { since: 0, maxChars: 12 });
    expect(p.remaining).toBe(0);
    expect(p.cursor).toBe(Buffer.byteLength(line));
    const next = peekPage(dir, "running", { since: p.cursor, maxChars: 12 });
    expect(next.text).toBe("");
    expect(next.remaining).toBe(0);
  });

  it("limits wrapped output rows to 3 rows, counting hidden wrapped rows in the hint", () => {
    const dir = tmp();
    writeFileSync(join(dir, "stream.jsonl"), toolResult("t1", "x".repeat(500)));
    const e = readTranscript(dir).entries[0];
    const rows = formatEntry(e, [], { width: 40, expanded: false, jobState: "running" });
    expect(rows).toHaveLength(4);
    expect(rows[0].startsWith("  ⎿  ")).toBe(true);
    expect(rows[1].startsWith("     ")).toBe(true);
    expect(rows[2].startsWith("     ")).toBe(true);
    expect(rows.every((r) => r.length <= 40)).toBe(true);
    const totalRows = Math.ceil(500 / 35);
    expect(rows[3]).toBe(`     … +${totalRows - 3} lines (ctrl+o to expand)`);
    expect(totalRows - 3).toBe(12);
  });

  it("drops trailing newlines from tool result content before splitting", () => {
    const dir = tmp();
    writeFileSync(join(dir, "stream.jsonl"), toolResult("t1", "a\nb\nc\n"));
    const e = readTranscript(dir).entries[0];
    expect(e).toMatchObject({ kind: "output", lines: ["a", "b", "c"] });
    const rows = formatEntry(e, [], { width: 120, expanded: false, jobState: "running" });
    expect(rows).toEqual(["  ⎿  a", "  ⎿  b", "  ⎿  c"]);
  });
});
