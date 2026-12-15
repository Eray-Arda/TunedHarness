import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ACTIVITY_TAIL_BYTES, MAX_ACTIVITY_CHARS, MAX_ACTIVITY_ITEMS, MAX_ACTIVITY_SCAN_BYTES,
  extractActivity, readCurrentActivity,
} from "../src/activity.js";

let dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "th-activity-hardening-"));
  dirs.push(d);
  return d;
}

function assistant(blocks: unknown[]): string {
  return JSON.stringify({ type: "assistant", message: { content: blocks } });
}
function tool(name: string, input?: unknown): unknown {
  return { type: "tool_use", name, input };
}
function thinkingLine(i: number): string {
  return JSON.stringify({
    type: "system",
    subtype: "thinking_tokens",
    index: i,
    pad: "p".repeat(120),
  });
}
/** A single JSONL line (including its trailing newline) whose UTF-8 length is exactly `totalBytes`. */
function fillerLineOfBytes(totalBytes: number): string {
  const base = { type: "system", subtype: "thinking_tokens", p: "" };
  const overhead = JSON.stringify(base).length + 1; // + trailing newline
  return JSON.stringify({ ...base, p: "x".repeat(Math.max(0, totalBytes - overhead)) }) + "\n";
}

describe("readCurrentActivity backwards scan", () => {
  it("finds the last tool actions behind 6000 thinking_tokens lines", () => {
    const dir = tmp();
    const lines = [
      assistant([tool("Read", { file_path: "a.ts" })]),
      assistant([tool("Edit", { file_path: "b.ts" })]),
      assistant([tool("Bash", { command: "npm test" })]),
      ...Array.from({ length: 6000 }, (_, i) => thinkingLine(i)),
    ];
    const body = `${lines.join("\n")}\n`;
    expect(Buffer.byteLength(body)).toBeGreaterThan(ACTIVITY_TAIL_BYTES * 4);
    writeFileSync(join(dir, "stream.jsonl"), body);
    expect(readCurrentActivity(dir)).toEqual(["Read a.ts", "Edit b.ts", "Bash npm test"]);
  });

  it("handles a single line much larger than one read chunk", () => {
    const dir = tmp();
    const lines = [
      assistant([tool("Read", { file_path: "old.ts" })]),
      assistant([tool("Write", { file_path: "big.txt", content: "x".repeat(200_000) })]),
      assistant([{ type: "text", text: "y".repeat(200_000) }]),
      assistant([tool("Bash", { command: "ls" })]),
    ];
    writeFileSync(join(dir, "stream.jsonl"), `${lines.join("\n")}\n`);
    expect(readCurrentActivity(dir)).toEqual(["Read old.ts", "Write big.txt", "Bash ls"]);
  });

  it("handles a trailing tool line larger than one read chunk", () => {
    const dir = tmp();
    const big = assistant([tool("Write", { file_path: "only.txt", content: "z".repeat(100_000) })]);
    writeFileSync(join(dir, "stream.jsonl"), `${big}\n`);
    expect(readCurrentActivity(dir)).toEqual(["Write only.txt"]);
  });

  it("handles action lines at and across exact chunk boundaries", () => {
    for (const trailingBytes of [65_500, 65_535, 65_536, 65_537]) {
      const dir = tmp();
      const action = `${assistant([tool("Read", { file_path: "edge.ts" })])}\n`;
      const body = action + fillerLineOfBytes(trailingBytes);
      expect(Buffer.byteLength(body)).toBeGreaterThan(ACTIVITY_TAIL_BYTES);
      writeFileSync(join(dir, "stream.jsonl"), body);
      expect(readCurrentActivity(dir)).toEqual(["Read edge.ts"]);
    }
  });

  it("reconstructs an action line split across a chunk boundary", () => {
    const dir = tmp();
    const action = `${assistant([tool("Edit", { file_path: "split.ts" })])}\n`;
    const boundaryInsideAction = ACTIVITY_TAIL_BYTES - 25;
    writeFileSync(join(dir, "stream.jsonl"), action + fillerLineOfBytes(boundaryInsideAction));
    expect(readCurrentActivity(dir)).toEqual(["Edit split.ts"]);
  });

  it("tolerates non-UTF-8 bytes", () => {
    const dir = tmp();
    const before = Buffer.from(`${assistant([tool("Read", { file_path: "a.ts" })])}\n`, "utf8");
    const garbage = Buffer.from([0x7b, 0xff, 0xfe, 0x80, 0x0a]);
    const after = Buffer.from(`${assistant([tool("Bash", { command: "echo ok" })])}\n`, "utf8");
    writeFileSync(join(dir, "stream.jsonl"), Buffer.concat([before, garbage, after]));
    expect(readCurrentActivity(dir)).toEqual(["Read a.ts", "Bash echo ok"]);
  });

  it("returns the last five actions oldest first and [] for an empty file", () => {
    const dir = tmp();
    writeFileSync(join(dir, "stream.jsonl"), "");
    expect(readCurrentActivity(dir)).toEqual([]);

    const lines = Array.from({ length: 8 }, (_, i) => assistant([tool("Read", { file_path: `f${i}.ts` })]));
    writeFileSync(join(dir, "stream.jsonl"), `${lines.join("\n")}\n`);
    const actions = readCurrentActivity(dir);
    expect(actions).toHaveLength(MAX_ACTIVITY_ITEMS);
    expect(actions).toEqual(["Read f3.ts", "Read f4.ts", "Read f5.ts", "Read f6.ts", "Read f7.ts"]);
  });

  it("stops scanning at the 2 MB cap", () => {
    const dir = tmp();
    const action = `${assistant([tool("Read", { file_path: "too-old.ts" })])}\n`;
    const one = fillerLineOfBytes(2000);
    const count = Math.ceil((MAX_ACTIVITY_SCAN_BYTES + 20_000) / one.length);
    writeFileSync(join(dir, "stream.jsonl"), action + one.repeat(count));
    expect(readCurrentActivity(dir)).toEqual([]);
  });
});

describe("activity sanitizing hardening", () => {
  it("shows only the tool name when input is a string", () => {
    expect(extractActivity(assistant([tool("Write", "SECRET FILE CONTENTS")]))).toEqual(["Write"]);
    expect(extractActivity(assistant([tool("Bash", { command: "ls" })]))).toEqual(["Bash ls"]);
  });

  it("validates the cleaned tool name and skips control-only names", () => {
    const text = assistant([
      tool("\u0007", { command: "SECRET" }),
      tool("\u0000\u001b\u007f", { file_path: "x.ts" }),
      tool("   ", { command: "ls" }),
      tool("\u200b\u202e", { command: "ls" }),
      tool("Read", { file_path: "ok.ts" }),
    ]);
    const actions = extractActivity(text);
    expect(actions).toEqual(["Read ok.ts"]);
    for (const a of actions) expect(a).toBe(a.trim());
  });

  it("strips Unicode bidi and format controls", () => {
    const text = assistant([
      tool("Bash", { command: "echo\u200bhi\u202e\u2066\u2069\ufeffthere" }),
      tool("Read", { file_path: "a\u200e\u200f\u202a\u202b\u202c\u202d.ts" }),
    ]);
    expect(extractActivity(text)).toEqual(["Bash echo hi there", "Read a .ts"]);
  });

  it("truncates by code point without splitting a UTF-16 surrogate pair", () => {
    const emoji = "😀";
    const prefix = "Bash ";
    const command = `${"a".repeat(MAX_ACTIVITY_CHARS - prefix.length - 1)}${emoji}zzz`;
    const [action] = extractActivity(assistant([tool("Bash", { command })]));
    expect(action).toBeDefined();
    expect(Array.from(action)).toHaveLength(MAX_ACTIVITY_CHARS);
    expect(action.endsWith(emoji)).toBe(true);
    expect(action).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
  });
});
