import { describe, it, expect } from "vitest";
import { NativeEvents } from "../src/runtime/native-events.js";

const SESSION = "session-1";

function notification(
  sessionId: string,
  type: string,
  seq: number,
  data: unknown = {},
  time: number | string = 1,
): Record<string, unknown> {
  return {
    jsonrpc: "2.0",
    method: "session.event",
    params: { sessionId, event: { type, seq, time, data } },
  };
}

function send(
  events: NativeEvents,
  type: string,
  seq: number,
  data: unknown = {},
  sessionId = SESSION,
  time: number | string = 1,
): Record<string, unknown>[] {
  return events.accept(notification(sessionId, type, seq, data, time));
}

function assistantData(content: unknown[], usage?: Record<string, unknown>): Record<string, unknown> {
  return { message: { content }, ...(usage ? { usage } : {}) };
}

function assistantContent(frame: Record<string, unknown>): Record<string, unknown>[] {
  return (frame.message as { content: Record<string, unknown>[] }).content;
}

describe("NativeEvents", () => {
  it("emits a Claude-shaped system/init frame at turn/start", () => {
    const events = new NativeEvents(SESSION);
    expect(send(events, "turn/start", 1, {})).toEqual([{
      type: "system",
      subtype: "init",
      session_id: SESSION,
      permissionMode: "tuned-native",
    }]);
    expect(events.lastReason).toBeUndefined();
    expect(events.totalTurns).toBe(0);
  });

  it("filters other sessions without consuming their seqs or mutating state", () => {
    const events = new NativeEvents(SESSION);
    expect(send(events, "turn/start", 1, {}, "other-session")).toEqual([]);
    expect(send(events, "turn/start", 1)).toHaveLength(1);

    expect(send(events, "assistant/message", 2, assistantData([{ type: "text", text: "other" }]), "other-session"))
      .toEqual([]);
    const own = send(events, "assistant/message", 2, assistantData([{ type: "text", text: "mine" }]));
    expect(own).toHaveLength(1);
    expect(assistantContent(own[0])).toEqual([{ type: "text", text: "mine" }]);

    expect(send(events, "turn/end", 3, { reason: { kind: "aborted" } }, "other-session")).toEqual([]);
    expect(events.totalTurns).toBe(0);
    expect(events.lastReason).toBeUndefined();

    const [result] = send(events, "turn/end", 3, { reason: { kind: "completed" } });
    expect(result).toMatchObject({ type: "result", result: "mine", is_error: false });
    expect(events.totalTurns).toBe(1);
    expect(events.lastReason).toBe("completed");
  });

  it("suppresses duplicate seqs, including ones that produced no frame", () => {
    const events = new NativeEvents(SESSION);
    send(events, "turn/start", 1);
    expect(send(events, "assistant/message", 2, assistantData([{ type: "reasoning", text: "only thinking" }])))
      .toEqual([]);
    expect(send(events, "assistant/message", 2, assistantData([{ type: "text", text: "duplicate seq" }])))
      .toEqual([]);
    expect(send(events, "assistant/message", 3, assistantData([{ type: "text", text: "visible" }])))
      .toHaveLength(1);

    const first = send(events, "turn/end", 4, { reason: { kind: "completed" } });
    expect(first).toHaveLength(1);
    expect(send(events, "turn/end", 4, { reason: { kind: "error" } })).toEqual([]);
    expect(events.totalTurns).toBe(1);
    expect(events.lastReason).toBe("completed");
  });

  it("translates assistant text and tool calls, excluding reasoning and normalizing workspace tools", () => {
    const events = new NativeEvents(SESSION);
    send(events, "turn/start", 1);
    const out = send(events, "assistant/message", 2, assistantData([
      { type: "reasoning", text: "private chain of thought" },
      { type: "text", text: "Working on it." },
      {
        type: "tool-call", id: "c1", name: "mcp__tuned_workspace__read_file",
        arguments: JSON.stringify({ path: "src/a.ts" }),
      },
      {
        type: "tool-call", id: "c2", name: "mcp__tuned_workspace__write_file",
        arguments: JSON.stringify({ path: "src/b.ts", content: "hello" }),
      },
      {
        type: "tool-call", id: "c3", name: "mcp__tuned_workspace__edit_file",
        arguments: JSON.stringify({ path: "src/c.ts", old_text: "old", new_text: "new" }),
      },
      {
        type: "tool-call", id: "c4", name: "mcp__tuned_workspace__bash",
        arguments: JSON.stringify({ command: "npm test" }),
      },
      {
        type: "tool-call", id: "c5", name: "mcp__tuned_workspace__grep",
        arguments: JSON.stringify({ pattern: "TODO", path: "src" }),
      },
      {
        type: "tool-call", id: "c6", name: "mcp__tuned_workspace__glob",
        arguments: JSON.stringify({ pattern: "**/*.ts" }),
      },
      {
        type: "tool-call", id: "c7", name: "mcp__brave__brave_web_search",
        arguments: JSON.stringify({ query: "tuned" }),
      },
    ]));

    expect(out).toEqual([{
      type: "assistant",
      message: {
        role: "assistant",
        content: [
          { type: "text", text: "Working on it." },
          { type: "tool_use", id: "c1", name: "Read", input: { file_path: "src/a.ts" } },
          { type: "tool_use", id: "c2", name: "Write", input: { file_path: "src/b.ts", content: "hello" } },
          {
            type: "tool_use", id: "c3", name: "Edit",
            input: { file_path: "src/c.ts", old_string: "old", new_string: "new" },
          },
          { type: "tool_use", id: "c4", name: "Bash", input: { command: "npm test" } },
          { type: "tool_use", id: "c5", name: "Grep", input: { pattern: "TODO", path: "src" } },
          { type: "tool_use", id: "c6", name: "Glob", input: { pattern: "**/*.ts" } },
          { type: "tool_use", id: "c7", name: "mcp__brave__brave_web_search", input: { query: "tuned" } },
        ],
      },
    }]);
  });

  it("emits no assistant frame for malformed or reasoning-only content, and tolerates bad arguments", () => {
    const events = new NativeEvents(SESSION);
    send(events, "turn/start", 1);
    expect(send(events, "assistant/message", 2, {})).toEqual([]);
    expect(send(events, "assistant/message", 3, { message: { content: "not an array" } })).toEqual([]);
    expect(send(events, "assistant/message", 4, assistantData([
      null,
      7,
      { type: "text", text: 42 },
      { type: "tool-call", id: "", name: "mcp__tuned_workspace__read_file", arguments: "{}" },
      { type: "tool-call", id: "no-name", arguments: "{}" },
      { type: "tool-call", id: "bad-args", name: "mcp__tuned_workspace__read_file", arguments: "{not json" },
    ]))).toEqual([{
      type: "assistant",
      message: {
        role: "assistant",
        content: [{ type: "tool_use", id: "bad-args", name: "Read", input: {} }],
      },
    }]);
    expect(send(events, "assistant/message", 5, assistantData([
      { type: "reasoning", text: "only reasoning" },
    ]))).toEqual([]);
  });

  it("ignores malformed notifications and invalid event shapes without throwing", () => {
    const events = new NativeEvents(SESSION);
    const bad: unknown[] = [
      undefined,
      null,
      42,
      "session.event",
      [],
      {},
      { jsonrpc: "2.0", method: "other", params: { sessionId: SESSION, event: { type: "turn/start", seq: 1 } } },
      { jsonrpc: "2.0", method: "session.event", params: null },
      { jsonrpc: "2.0", method: "session.event", params: { sessionId: SESSION } },
      { jsonrpc: "2.0", method: "session.event", params: { sessionId: SESSION, event: null } },
      { jsonrpc: "2.0", method: "session.event", params: { sessionId: SESSION, event: { type: "", seq: 1 } } },
      { jsonrpc: "2.0", method: "session.event", params: { sessionId: SESSION, event: { type: "turn/start" } } },
      {
        jsonrpc: "2.0", method: "session.event",
        params: { sessionId: SESSION, event: { type: "turn/start", seq: Number.NaN } },
      },
    ];
    for (const notice of bad) expect(events.accept(notice)).toEqual([]);
    expect(send(events, "turn/start", 1)).toHaveLength(1);

    expect(send(events, "tool/call", 2, {})).toEqual([]);
    expect(send(events, "tool/call", 3, { callId: "c1" })).toEqual([]);
    expect(send(events, "tool/result", 4, {})).toEqual([]);
    expect(send(events, "tool/result", 5, { message: { content: "x" } })).toEqual([]);
    expect(send(events, "turn/end", 6, {})).toEqual([]);
    expect(send(events, "turn/end", 7, { reason: {} })).toEqual([]);
    expect(events.totalTurns).toBe(0);
    expect(events.lastReason).toBeUndefined();
  });

  it("does not translate user/message events or acknowledgements", () => {
    const events = new NativeEvents(SESSION);
    expect(send(events, "user/message", 1, {
      id: "m1",
      message: { role: "user", content: "hello" },
    })).toEqual([]);
    expect(events.accept({
      jsonrpc: "2.0",
      method: "user/message",
      params: { id: "m1", message: { role: "user", content: "hello" } },
    })).toEqual([]);
  });

  it("avoids duplicate tool_use when tool/call repeats an assistant tool-call block", () => {
    const events = new NativeEvents(SESSION);
    send(events, "turn/start", 1);
    const assistant = send(events, "assistant/message", 2, assistantData([
      { type: "text", text: "reading" },
      {
        type: "tool-call", id: "c1", name: "mcp__tuned_workspace__read_file",
        arguments: JSON.stringify({ path: "src/a.ts" }),
      },
    ]));
    expect(assistantContent(assistant[0])).toEqual([
      { type: "text", text: "reading" },
      { type: "tool_use", id: "c1", name: "Read", input: { file_path: "src/a.ts" } },
    ]);
    expect(send(events, "tool/call", 3, {
      callId: "c1", name: "mcp__tuned_workspace__read_file",
      arguments: JSON.stringify({ path: "src/a.ts" }),
    })).toEqual([]);
  });

  it("emits a tool_use at tool/call when that arrives first, and skips it in the later assistant message", () => {
    const events = new NativeEvents(SESSION);
    send(events, "turn/start", 1);
    expect(send(events, "tool/call", 2, {
      callId: "c1", name: "mcp__tuned_workspace__read_file",
      arguments: JSON.stringify({ path: "src/a.ts" }),
    })).toEqual([{
      type: "assistant",
      message: {
        role: "assistant",
        content: [{ type: "tool_use", id: "c1", name: "Read", input: { file_path: "src/a.ts" } }],
      },
    }]);
    const message = send(events, "assistant/message", 3, assistantData([
      { type: "reasoning", text: "thinking" },
      { type: "text", text: "result" },
      {
        type: "tool-call", id: "c1", name: "mcp__tuned_workspace__read_file",
        arguments: JSON.stringify({ path: "src/a.ts" }),
      },
    ]));
    expect(message).toEqual([{
      type: "assistant",
      message: { role: "assistant", content: [{ type: "text", text: "result" }] },
    }]);
    expect(send(events, "tool/call", 4, {
      callId: "c2", name: "mcp__brave__brave_web_search", arguments: JSON.stringify({ query: "x" }),
    })).toEqual([{
      type: "assistant",
      message: {
        role: "assistant",
        content: [{
          type: "tool_use", id: "c2", name: "mcp__brave__brave_web_search", input: { query: "x" },
        }],
      },
    }]);
  });

  it("resets call-id deduplication on a new turn", () => {
    const events = new NativeEvents(SESSION);
    send(events, "turn/start", 1);
    expect(send(events, "tool/call", 2, {
      callId: "c1", name: "mcp__tuned_workspace__bash", arguments: JSON.stringify({ command: "first" }),
    })).toHaveLength(1);
    send(events, "turn/end", 3, { reason: { kind: "completed" } });
    send(events, "turn/start", 4);
    expect(send(events, "tool/call", 5, {
      callId: "c1", name: "mcp__tuned_workspace__bash", arguments: JSON.stringify({ command: "second" }),
    })).toEqual([{
      type: "assistant",
      message: {
        role: "assistant",
        content: [{ type: "tool_use", id: "c1", name: "Bash", input: { command: "second" } }],
      },
    }]);
  });

  it("maps tool/result messages to Claude-shaped user tool_result frames", () => {
    const events = new NativeEvents(SESSION);
    send(events, "turn/start", 1);
    expect(send(events, "tool/result", 2, {
      message: { toolCallId: "c1", content: "hello\nworld", isError: false },
    })).toEqual([{
      type: "user",
      message: {
        role: "user",
        content: [{
          type: "tool_result",
          tool_use_id: "c1",
          content: "hello\nworld",
          is_error: false,
        }],
      },
    }]);
    expect(send(events, "tool/result", 3, {
      message: {
        toolCallId: "c2",
        content: [{ type: "text", text: "one" }, { type: "text", text: "two" }],
        isError: true,
      },
    })).toEqual([{
      type: "user",
      message: {
        role: "user",
        content: [{
          type: "tool_result",
          tool_use_id: "c2",
          content: [{ type: "text", text: "one" }, { type: "text", text: "two" }],
          is_error: true,
        }],
      },
    }]);
    expect(send(events, "tool/result", 4, {
      message: { toolCallId: "c3", isError: false },
    })).toEqual([{
      type: "user",
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "c3", content: "", is_error: false }],
      },
    }]);
  });

  it("translates a multi-step turn with accounting and cumulative launch modelUsage", () => {
    const events = new NativeEvents(SESSION);
    const frames: Record<string, unknown>[] = [];
    const push = (out: Record<string, unknown>[]) => { frames.push(...out); return out; };

    push(send(events, "turn/start", 1));
    push(send(events, "assistant/message", 2, assistantData([
      { type: "reasoning", text: "hidden plan" },
      { type: "text", text: "checking" },
      {
        type: "tool-call", id: "c1", name: "mcp__tuned_workspace__read_file",
        arguments: JSON.stringify({ path: "src/a.ts" }),
      },
    ], { inputTokens: 10, outputTokens: 2, cacheReadTokens: 1, cacheWriteTokens: 3 })));
    expect(send(events, "tool/call", 3, {
      callId: "c1", name: "mcp__tuned_workspace__read_file",
      arguments: JSON.stringify({ path: "src/a.ts" }),
    })).toEqual([]);
    push(send(events, "tool/result", 4, {
      message: { toolCallId: "c1", content: "contents", isError: false },
    }));
    push(send(events, "assistant/message", 5, assistantData([
      { type: "text", text: "running tests" },
      {
        type: "tool-call", id: "c2", name: "mcp__tuned_workspace__bash",
        arguments: JSON.stringify({ command: "npm test" }),
      },
    ], { inputTokens: 20, outputTokens: 5, cacheReadTokens: 4, cacheWriteTokens: 1 })));
    expect(send(events, "tool/call", 6, {
      callId: "c2", name: "mcp__tuned_workspace__bash", arguments: JSON.stringify({ command: "npm test" }),
    })).toEqual([]);
    push(send(events, "tool/result", 7, {
      message: { toolCallId: "c2", content: [{ type: "text", text: "ok" }], isError: false },
    }));
    push(send(events, "assistant/message", 8, assistantData([
      { type: "reasoning", text: "more hidden reasoning" },
      { type: "text", text: "final answer" },
    ], { inputTokens: 5, outputTokens: 3, cacheReadTokens: 2, cacheWriteTokens: 0 })));
    const endFrames = push(send(events, "turn/end", 9, {
      reason: { kind: "completed" },
      durationMs: 1234,
    }));

    expect(frames.map((f) => f.type)).toEqual([
      "system", "assistant", "user", "assistant", "user", "assistant", "result",
    ]);
    expect(endFrames).toEqual([{
      type: "result",
      subtype: "success",
      is_error: false,
      result: "final answer",
      session_id: SESSION,
      duration_ms: 1234,
      num_turns: 1,
      usage: {
        input_tokens: 35,
        output_tokens: 10,
        cache_read_input_tokens: 7,
        cache_creation_input_tokens: 4,
      },
      modelUsage: {
        native: {
          inputTokens: 35,
          outputTokens: 10,
          cacheReadInputTokens: 7,
          costBasis: "unknown",
        },
      },
    }]);
    expect(events.totalTurns).toBe(1);
    expect(events.lastReason).toBe("completed");

    // Second turn: turn/end usage overrides accumulated assistant/message usage for that turn,
    // while modelUsage stays cumulative over the whole launch.
    push(send(events, "turn/start", 10));
    push(send(events, "assistant/message", 11, assistantData([
      { type: "text", text: "turn two" },
      {
        type: "tool-call", id: "c1", name: "mcp__tuned_workspace__read_file",
        arguments: JSON.stringify({ path: "src/b.ts" }),
      },
    ], { inputTokens: 5, outputTokens: 1, cacheReadTokens: 1, cacheWriteTokens: 0 })));
    expect(send(events, "tool/call", 12, {
      callId: "c1", name: "mcp__tuned_workspace__read_file",
      arguments: JSON.stringify({ path: "src/b.ts" }),
    })).toEqual([]);
    const secondEnd = send(events, "turn/end", 13, {
      reason: { kind: "completed" },
      duration_ms: 50,
      usage: { inputTokens: 7, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 1 },
    });
    expect(secondEnd).toEqual([{
      type: "result",
      subtype: "success",
      is_error: false,
      result: "turn two",
      session_id: SESSION,
      duration_ms: 50,
      num_turns: 1,
      usage: {
        input_tokens: 7,
        output_tokens: 2,
        cache_read_input_tokens: 3,
        cache_creation_input_tokens: 1,
      },
      modelUsage: {
        native: {
          inputTokens: 42,
          outputTokens: 12,
          cacheReadInputTokens: 10,
          costBasis: "unknown",
        },
      },
    }]);
    expect(events.totalTurns).toBe(2);
    expect(events.lastReason).toBe("completed");
  });

  it("marks interrupted and non-completed turns as errors while keeping partial final text", () => {
    const cases: Array<[string, string, boolean]> = [
      ["completed", "success", false],
      ["aborted", "aborted", true],
      ["blocked", "blocked", true],
      ["error", "error", true],
      ["max-tokens", "max-tokens", true],
    ];
    for (const [kind, subtype, isError] of cases) {
      const events = new NativeEvents(SESSION);
      send(events, "turn/start", 1);
      send(events, "assistant/message", 2, assistantData([
        { type: "reasoning", text: "do not expose this" },
        { type: "text", text: "partial answer" },
        {
          type: "tool-call", id: "c1", name: "mcp__tuned_workspace__bash",
          arguments: JSON.stringify({ command: "sleep 10" }),
        },
      ], { inputTokens: 4, outputTokens: 2, cacheReadTokens: 1, cacheWriteTokens: 1 }));
      const [result] = send(events, "turn/end", 3, {
        reason: { kind },
        duration: 250,
      });
      expect(result).toMatchObject({
        type: "result",
        subtype,
        is_error: isError,
        result: "partial answer",
        duration_ms: 250,
        num_turns: 1,
        usage: {
          input_tokens: 4,
          output_tokens: 2,
          cache_read_input_tokens: 1,
          cache_creation_input_tokens: 1,
        },
        modelUsage: {
          native: {
            inputTokens: 4,
            outputTokens: 2,
            cacheReadInputTokens: 1,
            costBasis: "unknown",
          },
        },
      });
      expect(events.lastReason).toBe(kind);
      expect(events.totalTurns).toBe(1);
    }
  });

  it("defaults missing duration to zero and uses an explicit model key when provided", () => {
    const events = new NativeEvents(SESSION);
    send(events, "turn/start", 1);
    send(events, "assistant/message", 2, {
      ...assistantData([{ type: "text", text: "done" }], { inputTokens: 1, outputTokens: 1 }),
      model: "deepseek-v4.1-flash",
    });
    const [result] = send(events, "turn/end", 3, { reason: { kind: "completed" } });
    expect(result).toMatchObject({
      duration_ms: 0,
      modelUsage: {
        "deepseek-v4.1-flash": {
          inputTokens: 1,
          outputTokens: 1,
          cacheReadInputTokens: 0,
          costBasis: "unknown",
        },
      },
    });
  });

  it("handles live upstream shapes: nested message.source.model, event.time duration, and write_file text alias", () => {
    const events = new NativeEvents(SESSION);
    expect(events.accept(notification(SESSION, "turn/start", 1, {}, 1000))).toHaveLength(1);
    const assistant = events.accept(notification(SESSION, "assistant/message", 2, {
      message: {
        role: "assistant",
        source: { model: "deepseek-v4.1-flash" },
        content: [
          { type: "reasoning", text: "private" },
          { type: "text", text: "writing the file" },
          {
            type: "tool-call", id: "call_1", name: "mcp__tuned_workspace__write_file",
            arguments: JSON.stringify({ path: "src/new.ts", text: "export const x = 1;\n" }),
          },
        ],
      },
      usage: { inputTokens: 12, outputTokens: 3, cacheReadTokens: 2, cacheWriteTokens: 1 },
    }, 1200));
    expect(assistant).toEqual([{
      type: "assistant",
      message: {
        role: "assistant",
        content: [
          { type: "text", text: "writing the file" },
          {
            type: "tool_use", id: "call_1", name: "Write",
            input: { file_path: "src/new.ts", content: "export const x = 1;\n" },
          },
        ],
      },
    }]);
    const [result] = events.accept(notification(SESSION, "turn/end", 3, {
      reason: { kind: "completed" },
    }, 1750));
    expect(result).toEqual({
      type: "result",
      subtype: "success",
      is_error: false,
      result: "writing the file",
      session_id: SESSION,
      duration_ms: 750,
      num_turns: 1,
      usage: {
        input_tokens: 12,
        output_tokens: 3,
        cache_read_input_tokens: 2,
        cache_creation_input_tokens: 1,
      },
      modelUsage: {
        "deepseek-v4.1-flash": {
          inputTokens: 12,
          outputTokens: 3,
          cacheReadInputTokens: 2,
          costBasis: "unknown",
        },
      },
    });
  });

  it("preserves explicit duration and falls back to the turn/start to turn/end event.time difference", () => {
    const events = new NativeEvents(SESSION);
    send(events, "turn/start", 1, {}, SESSION, 1000);
    send(events, "assistant/message", 2, assistantData([{ type: "text", text: "first" }]), SESSION, 1100);
    const [explicit] = send(events, "turn/end", 3, {
      reason: { kind: "completed" },
      durationMs: 42,
    }, SESSION, 1500);
    expect(explicit.duration_ms).toBe(42);

    send(events, "turn/start", 4, {}, SESSION, "2026-12-21T10:00:00.000Z");
    send(events, "assistant/message", 5, assistantData([{ type: "text", text: "second" }]), SESSION,
      "2026-12-21T10:00:00.500Z");
    const [fallback] = send(events, "turn/end", 6, {
      reason: { kind: "completed" },
    }, SESSION, "2026-12-21T10:00:02.000Z");
    expect(fallback.duration_ms).toBe(2000);
  });

  it("omits usage and modelUsage when no usage was reported", () => {
    const events = new NativeEvents(SESSION);
    send(events, "turn/start", 1, {}, SESSION, 100);
    expect(send(events, "assistant/message", 2, assistantData([
      { type: "text", text: "done" },
    ]), SESSION, 150)).toHaveLength(1);
    const [result] = send(events, "turn/end", 3, { reason: { kind: "completed" } }, SESSION, 250);
    expect(result).toMatchObject({
      type: "result",
      subtype: "success",
      is_error: false,
      result: "done",
      duration_ms: 150,
    });
    expect(result).not.toHaveProperty("usage");
    expect(result).not.toHaveProperty("modelUsage");
  });
});
