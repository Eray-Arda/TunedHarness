import { describe, expect, it } from "vitest";
import { WatchUsage } from "../src/watch-usage.js";

function startMessage(id: string, usage?: Record<string, unknown>) {
  return { type: "stream_event", event: { type: "message_start", message: { id, usage: usage ?? {} } } };
}

function textDelta(text: string) {
  return { type: "stream_event", event: { type: "content_block_delta", delta: { text } } };
}

function messageDelta(event: Record<string, unknown>) {
  return { type: "stream_event", event: { type: "message_delta", ...event } };
}

function messageStop() {
  return { type: "stream_event", event: { type: "message_stop" } };
}

function run() {
  return { type: "harness", subtype: "run" };
}

describe("WatchUsage speed", () => {
  it("estimates tokens per second from text deltas over time", () => {
    const usage = new WatchUsage();
    usage.observe(startMessage("m1"));
    usage.observe(textDelta("a".repeat(4))); // 1 estimated token: the clock starts when output begins
    usage.sample(0); // baseline
    usage.observe(textDelta("b".repeat(400))); // 400 chars ≈ 100 more output tokens
    usage.sample(3000);
    expect(usage.speed()).toBeCloseTo(100 / 3, 5);
  });

  it("does not count the time before the first output toward the rate", () => {
    const usage = new WatchUsage();
    usage.observe(startMessage("m1"));
    usage.sample(0); // no output yet: no baseline, the clock has not started
    usage.sample(5000); // 5 s pass with no output
    expect(usage.speed()).toBeUndefined();
    usage.observe(textDelta("a".repeat(400))); // output begins after the wait
    usage.sample(5000); // baseline set now, not at t=0
    usage.observe(textDelta("b".repeat(400))); // +100 tokens
    usage.sample(8000); // 3 s later
    expect(usage.speed()).toBeCloseTo(100 / 3, 5); // measured over 3 s, not 8
  });

  it("stays undefined until at least one second of growth", () => {
    const usage = new WatchUsage();
    usage.observe(startMessage("m1"));
    usage.observe(textDelta("a".repeat(4))); // 1 token
    usage.sample(0);
    usage.observe(textDelta("b".repeat(400))); // 100 more tokens
    usage.sample(999);
    expect(usage.speed()).toBeUndefined();
    usage.sample(1000);
    expect(usage.speed()).toBeCloseTo(100, 5); // 100 tokens / 1 s
  });

  it("ignores samples while nothing is streaming", () => {
    const usage = new WatchUsage();
    usage.sample(0);
    usage.sample(5000);
    expect(usage.speed()).toBeUndefined();
    usage.observe(startMessage("m1"));
    usage.observe(textDelta("a".repeat(400)));
    usage.sample(5000); // first sample with output is only a baseline
    expect(usage.speed()).toBeUndefined();
    usage.observe(textDelta("b".repeat(400)));
    usage.sample(8000);
    expect(usage.speed()).toBeCloseTo(100 / 3, 5);
  });

  it("does not spike when a long log is observed before the first sample", () => {
    const usage = new WatchUsage();
    usage.observe(run());
    usage.observe(startMessage("m1"));
    usage.observe(textDelta("a".repeat(4000))); // already 1000 estimated tokens
    usage.sample(0);
    expect(usage.speed()).toBeUndefined();
    usage.observe(textDelta("b".repeat(400))); // only 100 new tokens
    usage.sample(2500);
    expect(usage.speed()).toBeCloseTo(40, 5); // 100 tokens / 2.5s, not 440
  });

  it("measures each message against its own baseline", () => {
    const usage = new WatchUsage();
    usage.observe(run());
    usage.observe(startMessage("m1"));
    usage.observe(textDelta("a".repeat(4))); // 1 token
    usage.sample(0);
    usage.observe(textDelta("b".repeat(400))); // 100 more tokens
    usage.sample(3000);
    expect(usage.speed()).toBeCloseTo(100 / 3, 5);
    usage.observe(messageStop());
    usage.observe(startMessage("m2"));
    usage.observe(textDelta("b".repeat(4))); // 1 token for m2
    usage.sample(3000); // baseline for the new message, previous rate still shown
    expect(usage.speed()).toBeCloseTo(100 / 3, 5);
    usage.observe(textDelta("b".repeat(200))); // m2 is now 204 chars ≈ 51 tokens
    usage.sample(6000);
    expect(usage.speed()).toBeCloseTo(50 / 3, 5); // 50 tokens over 3s, only m2's growth
  });

  it("keeps the speed between messages and after a result", () => {
    const usage = new WatchUsage();
    usage.observe(run());
    usage.observe(startMessage("m1"));
    usage.observe(textDelta("a".repeat(4))); // 1 token
    usage.sample(0);
    usage.observe(textDelta("b".repeat(400))); // 100 more tokens
    usage.sample(3000);
    const rate = usage.speed();
    expect(rate).toBeCloseTo(100 / 3, 5);
    usage.observe(messageStop());
    usage.sample(9000); // nothing streaming and pending empty: skipped, no decay
    expect(usage.speed()).toBe(rate);
    usage.observe({ type: "result" });
    expect(usage.speed()).toBe(rate);
  });

  it("clears the speed only on a new run", () => {
    const usage = new WatchUsage();
    usage.observe(run());
    usage.observe(startMessage("m1"));
    usage.observe(textDelta("a".repeat(4))); // 1 token
    usage.sample(0);
    usage.observe(textDelta("b".repeat(400))); // 100 more tokens
    usage.sample(3000);
    expect(usage.speed()).toBeDefined();
    usage.observe({ type: "result" });
    expect(usage.speed()).toBeDefined();
    usage.observe(run());
    expect(usage.speed()).toBeUndefined();
  });

  it("ignores server timings carried by events", () => {
    const usage = new WatchUsage();
    usage.observe(startMessage("m1"));
    usage.observe(textDelta("a".repeat(4))); // 1 token
    usage.sample(0);
    usage.observe(messageDelta({ usage: { output_tokens: 250 }, timings: { predicted_per_second: 148.2, decode_tokens_per_second: 148.2 } }));
    expect(usage.speed()).toBeUndefined(); // no rate measured yet, and timings are never read
    usage.observe(textDelta("b".repeat(400))); // 404 chars ≈ 101 estimated tokens
    usage.sample(3000);
    expect(usage.speed()).toBeCloseTo(100 / 3, 5); // character-based, not 148.2
    usage.observe(messageDelta({ timings: { predicted_per_second: "fast", decode_tokens_per_second: null } }));
    usage.observe({ type: "other", predicted_per_second: 999 });
    expect(usage.speed()).toBeCloseTo(100 / 3, 5); // malformed or foreign values change nothing
  });

  it("corrects the rate once by the real output count", () => {
    const usage = new WatchUsage();
    usage.observe(startMessage("m1"));
    usage.observe(textDelta("a".repeat(4))); // 1 token
    usage.sample(0);
    usage.observe(textDelta("b".repeat(400))); // 404 chars ≈ 101 estimated tokens
    usage.sample(3000);
    expect(usage.speed()).toBeCloseTo(100 / 3, 5); // character-based estimate: 100 tokens over 3s
    usage.observe(messageDelta({ usage: { output_tokens: 202 } }));
    expect(usage.speed()).toBeCloseTo(200 / 3, 5); // rescaled once by 202/101
    usage.observe(messageDelta({ usage: { output_tokens: 300 } }));
    expect(usage.speed()).toBeCloseTo(200 / 3, 5); // applied exactly once, not per delta
    usage.observe(textDelta("c".repeat(400)));
    usage.sample(6000);
    expect(usage.speed()).toBeCloseTo(200 / 3, 5); // corrected rate is not re-estimated
  });

  it("does not let a small message_start count distort the rate", () => {
    const usage = new WatchUsage();
    usage.observe(startMessage("m1", { output_tokens: 2 }));
    usage.observe(textDelta("a".repeat(4))); // 1 token
    usage.sample(0);
    usage.observe(textDelta("b".repeat(400))); // 404 chars ≈ 101 estimated tokens
    usage.sample(3000);
    expect(usage.speed()).toBeCloseTo(100 / 3, 5); // measured from characters alone
    usage.observe(messageDelta({})); // no usage: not a final count, no correction
    expect(usage.speed()).toBeCloseTo(100 / 3, 5);
    usage.observe(messageDelta({ usage: { output_tokens: 101 } })); // real count matches estimate
    expect(usage.speed()).toBeCloseTo(100 / 3, 5); // factor 101/101, unchanged
  });
});
