import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ACTIVITY_TAIL_BYTES, MAX_ACTIVITY_CHARS, MAX_ACTIVITY_ITEMS,
  extractActivity, readCurrentActivity, readTail,
} from "../src/activity.js";

let dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "th-activity-"));
  dirs.push(d);
  return d;
}

function assistant(blocks: unknown[]): string {
  return JSON.stringify({ type: "assistant", message: { content: blocks } });
}
function tool(name: string, input?: unknown): unknown {
  return { type: "tool_use", name, input };
}

describe("extractActivity", () => {
  it("returns tool actions oldest first, capped at the last 5", () => {
    const lines = [
      assistant([tool("Read", { file_path: "a.ts" })]),
      assistant([tool("Edit", { file_path: "b.ts" })]),
      assistant([tool("Bash", { command: "npm test" })]),
      assistant([tool("Read", { file_path: "c.ts" })]),
      assistant([tool("Grep", { pattern: "TODO" })]),
      assistant([tool("Write", { file_path: "d.ts", content: "secret contents" })]),
      assistant([tool("Bash", { command: "git status" })]),
    ].join("\n");
    expect(extractActivity(lines)).toEqual([
      "Bash npm test",
      "Read c.ts",
      "Grep TODO",
      "Write d.ts",
      "Bash git status",
    ]);
    expect(extractActivity(lines)).toHaveLength(MAX_ACTIVITY_ITEMS);
  });

  it("keeps multiple tool_use blocks from one event in order", () => {
    const text = assistant([
      { type: "text", text: "working" },
      tool("Read", { file_path: "x.ts" }),
      tool("Edit", { path: "y.ts" }),
    ]);
    expect(extractActivity(text)).toEqual(["Read x.ts", "Edit y.ts"]);
  });

  it("tolerates a partial first line, malformed lines and non-assistant events", () => {
    const partial = '{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Bash","input":{"command":"leaked';
    const text = [
      partial,
      "not json at all",
      "",
      JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", content: "SECRET OUTPUT" }] } }),
      JSON.stringify({ type: "system", subtype: "init" }),
      assistant([{ type: "tool_result", content: "SECRET" }]),
      assistant([tool("Read", { file_path: "src/ok.ts" })]),
      '{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Bash"',
    ].join("\n");
    expect(extractActivity(text)).toEqual(["Read src/ok.ts"]);
  });

  it("never includes tool results or file contents", () => {
    const text = assistant([
      tool("Write", { file_path: "src/foo.ts", content: "const secret = 1;" }),
      tool("Edit", { file_path: "src/foo.ts", old_string: "OLD SECRET", new_string: "NEW SECRET" }),
      tool("TodoWrite", { todos: [{ content: "SECRET TODO" }] }),
    ]);
    expect(extractActivity(text)).toEqual(["Write src/foo.ts", "Edit src/foo.ts", "TodoWrite"]);
  });

  it("truncates long commands to 120 chars and trims whitespace", () => {
    const long = "x".repeat(300);
    const [action] = extractActivity(assistant([tool("Bash", { command: `npm test ${long}` })]));
    expect(action.length).toBe(MAX_ACTIVITY_CHARS);
    expect(action).toBe(`Bash npm test ${"x".repeat(MAX_ACTIVITY_CHARS - "Bash npm test ".length)}`);
  });

  it("strips control characters and collapses whitespace", () => {
    const text = assistant([
      tool("Edit", { file_path: "src/foo.ts\n\u0007\u001b" }),
      tool("Bash", { command: "npm\t test\n--watch" }),
    ]);
    expect(extractActivity(text)).toEqual(["Edit src/foo.ts", "Bash npm test --watch"]);
  });

  it("handles an empty tail and non-string tool names", () => {
    expect(extractActivity("")).toEqual([]);
    expect(extractActivity(assistant([{ type: "tool_use", name: 42, input: {} }]))).toEqual([]);
  });
});

describe("readTail / readCurrentActivity", () => {
  it("reads only the last ~64 KB and tolerates a partial first line", () => {
    const dir = tmp();
    const file = join(dir, "stream.jsonl");
    const first = assistant([tool("Edit", { file_path: "early.ts" })]);
    const pad = assistant([{ type: "text", text: "p".repeat(2000) }]);
    const last = assistant([tool("Read", { file_path: "late.ts" })]);
    const padding = Array.from({ length: Math.ceil((ACTIVITY_TAIL_BYTES + 10_000) / pad.length) }, () => pad).join("\n");
    writeFileSync(file, `${first}\n${padding}\n${last}\n`);
    const tail = readTail(file);
    expect(tail).toBeDefined();
    expect(tail!.length).toBeLessThanOrEqual(ACTIVITY_TAIL_BYTES);
    const actions = extractActivity(tail!);
    expect(actions).toEqual(["Read late.ts"]);
  });

  it("returns undefined for a missing stream and [] for an empty one", () => {
    const dir = tmp();
    expect(readCurrentActivity(dir)).toBeUndefined();
    writeFileSync(join(dir, "stream.jsonl"), "");
    expect(readCurrentActivity(dir)).toEqual([]);
  });
});
