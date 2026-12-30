import { describe, expect, it } from "vitest";
import { WatchUsage } from "../src/watch-usage.js";

function startMessage(id: string, usage?: Record<string, unknown>) {
  return { type: "stream_event", event: { type: "message_start", message: { id, usage: usage ?? {} } } };
}

function messageDelta(usage: Record<string, unknown>) {
  return { type: "stream_event", event: { type: "message_delta", usage } };
}

function textDelta(text: string) {
  return { type: "stream_event", event: { type: "content_block_delta", delta: { text } } };
}

function assistant(id: string, usage: Record<string, unknown>) {
  return { type: "assistant", message: { id, usage } };
}

// Real stream shapes: message_start carries the whole prompt as input_tokens; the later
// message_delta and the assistant event carry the same prompt split into cache parts.
const START_USAGE = { input_tokens: 215111, output_tokens: 0 };
const DELTA_USAGE = { input_tokens: 1095, cache_read_input_tokens: 214016, cache_creation_input_tokens: 0, output_tokens: 490 };

describe("WatchUsage context", () => {
  it("is the prompt of the latest message plus its output, never doubled by the cache split", () => {
    const usage = new WatchUsage();
    expect(usage.context()).toBeUndefined();
    usage.observe(startMessage("m1", START_USAGE));
    expect(usage.context()).toBe(215111);
    usage.observe(messageDelta(DELTA_USAGE));
    expect(usage.context()).toBe(215601); // 215111 prompt + 490 output, not 215111 + 215111
    usage.observe(assistant("m1", DELTA_USAGE)); // the same message reported again: unchanged
    expect(usage.context()).toBe(215601);
  });

  it("uses the character estimate while streaming and the reported count after", () => {
    const usage = new WatchUsage();
    usage.observe(startMessage("m1", START_USAGE));
    usage.observe(textDelta("a".repeat(400))); // 400 chars ≈ 100 output tokens
    expect(usage.context()).toBe(215211);
    usage.observe(messageDelta(DELTA_USAGE));
    expect(usage.context()).toBe(215601);
  });

  it("drops to the smaller prompt after a compaction boundary", () => {
    const usage = new WatchUsage();
    usage.observe(startMessage("m1", START_USAGE));
    usage.observe(messageDelta(DELTA_USAGE));
    expect(usage.context()).toBe(215601);
    usage.observe({ type: "system", subtype: "compact_boundary", compact_metadata: { trigger: "auto" } });
    expect(usage.context()).toBe(215601); // kept until the next message arrives
    usage.observe(startMessage("m2", { input_tokens: 42000, output_tokens: 0 }));
    expect(usage.context()).toBe(42000);
    usage.observe(messageDelta({ input_tokens: 300, cache_read_input_tokens: 41700, cache_creation_input_tokens: 0, output_tokens: 120 }));
    expect(usage.context()).toBe(42120);
  });

  it("does not replace the tracked context with a message that carries no usage", () => {
    const usage = new WatchUsage();
    usage.observe(startMessage("m1", START_USAGE));
    usage.observe(messageDelta(DELTA_USAGE));
    expect(usage.context()).toBe(215601);
    // A message without any usage must not reset the tracked context to 0.
    usage.observe(startMessage("m2"));
    expect(usage.context()).toBe(215601);
    usage.observe({ type: "assistant", message: { id: "m2" } });
    expect(usage.context()).toBe(215601);
    // Once the new message reports usage, it takes over.
    usage.observe(assistant("m2", { input_tokens: 300, cache_read_input_tokens: 41700, cache_creation_input_tokens: 0, output_tokens: 120 }));
    expect(usage.context()).toBe(42120);
  });

  it("ignores events from subagents", () => {
    const usage = new WatchUsage();
    usage.observe(startMessage("m1", START_USAGE));
    usage.observe(messageDelta({ ...DELTA_USAGE, output_tokens: 500 }));
    expect(usage.context()).toBe(215611); // the main conversation updates
    usage.observe({ ...startMessage("sub1", { input_tokens: 900000, output_tokens: 5 }), parent_tool_use_id: "toolu_1" });
    usage.observe({ ...messageDelta({ input_tokens: 10, cache_read_input_tokens: 800000, cache_creation_input_tokens: 0, output_tokens: 9000 }), parent_tool_use_id: "toolu_1" });
    usage.observe({ ...assistant("sub2", { input_tokens: 900000, output_tokens: 5 }), parent_tool_use_id: "toolu_1" });
    expect(usage.context()).toBe(215611); // subagent events change nothing
  });

  it("survives a result event and the end of the run, kept until the next message", () => {
    const usage = new WatchUsage();
    usage.observe(startMessage("m1", START_USAGE));
    usage.observe(messageDelta(DELTA_USAGE));
    usage.observe({ type: "result", subtype: "success" });
    expect(usage.context()).toBe(215601); // result totals describe the whole run, never context
    usage.observe({ type: "harness", subtype: "run", run: 2 }); // a follow-up resumes the session
    expect(usage.context()).toBe(215601);
    usage.observe(startMessage("m2", { input_tokens: 5000, output_tokens: 0 }));
    expect(usage.context()).toBe(5000);
  });

  it("keeps the estimate when the run ends before an output count was reported", () => {
    const usage = new WatchUsage();
    usage.observe(startMessage("m1", START_USAGE));
    usage.observe(textDelta("a".repeat(400))); // ≈ 100 output tokens
    usage.observe({ type: "result", subtype: "success" });
    expect(usage.context()).toBe(215211);
  });

  it("does not change value() or speed()", () => {
    const usage = new WatchUsage();
    usage.observe(startMessage("m1", { input_tokens: 100, output_tokens: 0 }));
    usage.observe(textDelta("abcd")); // 1 estimated token
    usage.observe(messageDelta({ output_tokens: 20 }));
    usage.observe({ ...startMessage("sub1", { input_tokens: 50, output_tokens: 0 }), parent_tool_use_id: "toolu_1" });
    // The running totals still count every message, subagent ones included.
    expect(usage.value(undefined)).toEqual({ total: 170, estimated: true }); // 100+20 on m1, 50 on sub1
    expect(usage.speed()).toBeUndefined();
    usage.observe({ type: "result", usage: { input_tokens: 150, output_tokens: 20 } });
    expect(usage.value(undefined)).toEqual({ total: 170, estimated: false });
  });
});