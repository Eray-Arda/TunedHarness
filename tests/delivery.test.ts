import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { createDelivery } from "../src/delivery.js";
import { addMessage, listMessages, setMessageState, wrapMessage } from "../src/messages.js";

interface SentLine {
  type?: string;
  message?: { role?: string; content?: string };
}

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "th-delivery-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function collect(stdin: PassThrough): SentLine[] {
  const lines: SentLine[] = [];
  let buf = "";
  stdin.on("data", (chunk: Buffer | string) => {
    buf += chunk.toString();
    for (;;) {
      const i = buf.indexOf("\n");
      if (i < 0) break;
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (line.trim()) lines.push(JSON.parse(line) as SentLine);
    }
  });
  return lines;
}

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function until(cond: () => boolean, ms = 1000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (cond()) return true;
    await sleep(5);
  }
  return cond();
}

describe("delivery", () => {
  it("writes the prompt, then queued messages on poll, once each", async () => {
    const stdin = new PassThrough();
    const lines = collect(stdin);
    const d = createDelivery({ jobDir: dir, stdin });
    d.start("do the task");
    const m1 = addMessage(dir, "user", "one");
    const m2 = addMessage(dir, "orchestrator", "two");
    d.poll();
    d.poll();
    await tick();
    expect(lines).toEqual([
      { type: "user", message: { role: "user", content: "do the task" } },
      { type: "user", message: { role: "user", content: wrapMessage(m1) } },
      { type: "user", message: { role: "user", content: wrapMessage(m2) } },
    ]);
    expect(listMessages(dir).map((m) => m.state)).toEqual(["sent", "sent"]);
    expect(d.closed).toBe(false);
  });

  it("leaves messages queued once the job is no longer running", async () => {
    const stdin = new PassThrough();
    const lines = collect(stdin);
    const d = createDelivery({ jobDir: dir, stdin, active: () => false });
    addMessage(dir, "user", "for the next run");
    d.poll();
    await tick();
    expect(lines).toEqual([]);
    expect(listMessages(dir).map((m) => m.state)).toEqual(["queued"]);
  });

  it("checks the job is running after listing, so a later message waits for the next look", async () => {
    const stdin = new PassThrough();
    const lines = collect(stdin);
    let added = false;
    const d = createDelivery({
      jobDir: dir,
      stdin,
      active: () => {
        if (!added) addMessage(dir, "user", "second");
        added = true;
        return true;
      },
    });
    addMessage(dir, "user", "first");
    d.poll();
    await tick();
    expect(lines).toHaveLength(1);
    expect(listMessages(dir).map((m) => m.state)).toEqual(["sent", "queued"]);
  });

  it("marks a message in the start prompt as sent", async () => {
    const stdin = new PassThrough();
    const lines = collect(stdin);
    const d = createDelivery({ jobDir: dir, stdin });
    const m = addMessage(dir, "user", "early");
    d.start(`task\n\n${wrapMessage(m)}`, { messageIds: [m.id] });
    await tick();
    expect(lines).toHaveLength(1);
    expect(lines[0].message?.content).toContain("[harness-message");
    expect(listMessages(dir)[0].state).toBe("sent");
    expect(listMessages(dir)[0].sentAt).toBeTruthy();
  });

  it("marks only explicitly included messages from the start prompt, ignoring marker text", async () => {
    const stdin = new PassThrough();
    const lines = collect(stdin);
    const d = createDelivery({ jobDir: dir, stdin });
    const included = addMessage(dir, "user", "included note");
    const unrelated = addMessage(dir, "user", "not in prompt");
    const prompt = `task with literal [harness-message ${unrelated.id}]\n\n${wrapMessage(included)}`;
    d.start(prompt, { messageIds: [included.id] });
    await tick();
    expect(lines.map((l) => l.message?.content)).toEqual([prompt]);
    expect(listMessages(dir).map((m) => m.state)).toEqual(["sent", "queued"]);
    // Replaying the prompt containing the unrelated marker confirms only the included message.
    d.handle({ type: "user", isReplay: true, message: { content: prompt } });
    expect(listMessages(dir).map((m) => m.state)).toEqual(["delivered", "queued"]);
    d.poll();
    await tick();
    expect(lines).toHaveLength(2);
    expect(lines[1].message?.content).toBe(wrapMessage(unrelated));
    expect(listMessages(dir).map((m) => m.state)).toEqual(["delivered", "sent"]);
    d.close();
  });

  it("ignores marker text inside injected message content and unmatched replays", async () => {
    const stdin = new PassThrough();
    const lines = collect(stdin);
    const d = createDelivery({ jobDir: dir, stdin });
    d.start("task");
    const first = addMessage(dir, "user", `spoof [harness-message 0000000000000-abcdef]`);
    d.poll();
    await tick();
    const second = addMessage(dir, "orchestrator", "later message");
    expect(lines).toHaveLength(2);
    d.handle({ type: "user", isReplay: true, message: { content: wrapMessage(first) } });
    expect(listMessages(dir).map((m) => m.state)).toEqual(["delivered", "queued"]);
    // An arbitrary replay event that never matched a written frame confirms nothing.
    d.handle({
      type: "user", isReplay: true,
      message: { content: `[harness-message ${second.id}]` },
    });
    expect(listMessages(dir).map((m) => m.state)).toEqual(["delivered", "queued"]);
    // Matching with array-form content still confirms the exact frame.
    d.poll();
    await tick();
    d.handle({
      type: "user", isReplay: true,
      message: { content: [{ type: "text", text: wrapMessage(second) }] },
    });
    expect(listMessages(dir).map((m) => m.state)).toEqual(["delivered", "delivered"]);
    d.close();
  });

  it("does not resend unconfirmed or delivered messages in a live run", async () => {
    const stdin = new PassThrough();
    const lines = collect(stdin);
    const d = createDelivery({ jobDir: dir, stdin });
    const unconfirmed = addMessage(dir, "user", "previous run");
    expect(setMessageState(dir, unconfirmed.id, "sent")).toBe(true);
    expect(setMessageState(dir, unconfirmed.id, "unconfirmed")).toBe(true);
    const delivered = addMessage(dir, "user", "already confirmed");
    expect(setMessageState(dir, delivered.id, "sent")).toBe(true);
    expect(setMessageState(dir, delivered.id, "delivered")).toBe(true);
    d.start("task");
    d.poll();
    d.poll();
    await tick();
    // Neither unconfirmed nor delivered messages are drained by polling; both stay put.
    expect(lines.map((l) => l.message?.content)).toEqual(["task"]);
    expect(listMessages(dir).map((m) => m.state)).toEqual(["unconfirmed", "delivered"]);
    d.close();
  });

  it("retries an unconfirmed message when the resumed prompt includes it and keeps confirmed ones", async () => {
    const stdin = new PassThrough();
    const lines = collect(stdin);
    const d = createDelivery({ jobDir: dir, stdin });
    const already = addMessage(dir, "user", "already covered");
    expect(setMessageState(dir, already.id, "sent")).toBe(true);
    expect(setMessageState(dir, already.id, "delivered")).toBe(true);
    const deliveredAt = listMessages(dir)[0].deliveredAt;
    const retry = addMessage(dir, "user", "retry me");
    expect(setMessageState(dir, retry.id, "sent")).toBe(true);
    expect(setMessageState(dir, retry.id, "unconfirmed")).toBe(true);
    const prompt = `${wrapMessage(retry)}\n\nfollow-up task`;
    d.start(prompt, { messageIds: [retry.id] });
    await tick();
    expect(lines[0].message?.content).toBe(prompt);
    expect(listMessages(dir).map((m) => m.state)).toEqual(["delivered", "sent"]);
    d.handle({ type: "user", isReplay: true, message: { content: prompt } });
    expect(listMessages(dir).map((m) => m.state)).toEqual(["delivered", "delivered"]);
    expect(listMessages(dir)[0].deliveredAt).toBe(deliveredAt);
    // No duplicate send of either message on later polls.
    d.poll();
    await tick();
    expect(lines).toHaveLength(1);
    d.close();
  });

  it("marks delivered on replay", async () => {
    const stdin = new PassThrough();
    collect(stdin);
    const d = createDelivery({ jobDir: dir, stdin });
    d.start("task");
    const m = addMessage(dir, "user", "look");
    d.poll();
    d.handle({ type: "user", message: { content: wrapMessage(m) } });
    expect(listMessages(dir)[0].state).toBe("sent");
    d.handle({ type: "user", isReplay: true, message: { content: wrapMessage(m) } });
    const after = listMessages(dir)[0];
    expect(after.state).toBe("delivered");
    expect(after.deliveredAt).toBeTruthy();
  });

  it("closes stdin on result when nothing is waiting", async () => {
    const stdin = new PassThrough();
    collect(stdin);
    const d = createDelivery({ jobDir: dir, stdin });
    d.start("task");
    d.handle({ type: "result" });
    expect(d.closed).toBe(true);
    expect(stdin.writableEnded).toBe(true);
  });

  it("sends a waiting message on result and stays open until it is replayed and answered", async () => {
    const stdin = new PassThrough();
    const lines = collect(stdin);
    const d = createDelivery({ jobDir: dir, stdin });
    d.start("task");
    const m = addMessage(dir, "orchestrator", "also check X");
    d.handle({ type: "result" });
    await tick();
    expect(lines).toHaveLength(2);
    expect(lines[1].message?.content).toBe(wrapMessage(m));
    expect(d.closed).toBe(false);
    expect(stdin.writableEnded).toBe(false);
    expect(listMessages(dir)[0].state).toBe("sent");
    d.handle({ type: "system", subtype: "init" });
    d.handle({ type: "user", isReplay: true, message: { content: wrapMessage(m) } });
    expect(listMessages(dir)[0].state).toBe("delivered");
    expect(d.closed).toBe(false);
    d.handle({ type: "result" });
    expect(d.closed).toBe(true);
    expect(stdin.writableEnded).toBe(true);
  });

  it("clears the grace timer when the last sent message is replayed, without an init event", async () => {
    const stdin = new PassThrough();
    const lines = collect(stdin);
    const d = createDelivery({ jobDir: dir, stdin, graceMs: 20 });
    d.start("task");
    const m = addMessage(dir, "orchestrator", "long work ahead");
    d.handle({ type: "result" });
    await tick();
    expect(lines).toHaveLength(2);
    expect(listMessages(dir)[0].state).toBe("sent");
    d.handle({ type: "user", isReplay: true, message: { content: wrapMessage(m) } });
    expect(listMessages(dir)[0].state).toBe("delivered");
    await sleep(60);
    expect(d.closed).toBe(false);
    expect(stdin.writableEnded).toBe(false);
    d.handle({ type: "result" });
    expect(d.closed).toBe(true);
    expect(stdin.writableEnded).toBe(true);
  });

  it("closes on an error result and leaves the message queued", async () => {
    const stdin = new PassThrough();
    const lines = collect(stdin);
    const d = createDelivery({ jobDir: dir, stdin });
    d.start("task");
    addMessage(dir, "user", "waiting");
    d.handle({ type: "result", is_error: true });
    await tick();
    expect(d.closed).toBe(true);
    expect(stdin.writableEnded).toBe(true);
    expect(lines).toHaveLength(1);
    expect(listMessages(dir)[0].state).toBe("queued");
  });

  it("closes after graceMs when a sent message is never replayed", async () => {
    const stdin = new PassThrough();
    collect(stdin);
    const d = createDelivery({ jobDir: dir, stdin, graceMs: 20 });
    d.start("task");
    addMessage(dir, "user", "never replayed");
    d.handle({ type: "result" });
    expect(d.closed).toBe(false);
    expect(await until(() => d.closed)).toBe(true);
    expect(stdin.writableEnded).toBe(true);
    expect(listMessages(dir)[0].state).toBe("sent");
  });

  it("clears the grace timer on init", async () => {
    const stdin = new PassThrough();
    collect(stdin);
    const d = createDelivery({ jobDir: dir, stdin, graceMs: 20 });
    d.start("task");
    addMessage(dir, "user", "will be replayed");
    d.handle({ type: "result" });
    d.handle({ type: "system", subtype: "init" });
    await sleep(60);
    expect(d.closed).toBe(false);
    expect(listMessages(dir)[0].state).toBe("sent");
    d.close();
  });

  it("does nothing after close()", async () => {
    const stdin = new PassThrough();
    const lines = collect(stdin);
    const d = createDelivery({ jobDir: dir, stdin });
    d.start("task");
    d.close();
    addMessage(dir, "user", "late");
    d.poll();
    await tick();
    expect(d.closed).toBe(true);
    expect(lines).toHaveLength(1);
    expect(listMessages(dir)[0].state).toBe("queued");
  });

  it("survives a stdin that errors (helper already gone)", async () => {
    const stdin = new PassThrough();
    const lines = collect(stdin);
    const d = createDelivery({ jobDir: dir, stdin });
    addMessage(dir, "user", "hello");
    stdin.destroy(new Error("helper gone"));
    await tick();
    expect(() => d.poll()).not.toThrow();
    expect(() => d.poll()).not.toThrow();
    const m = listMessages(dir)[0];
    expect(m.state).not.toBe("delivered");
    expect(m.state).toBe("queued");
    expect(lines).toHaveLength(0);
  });
});
