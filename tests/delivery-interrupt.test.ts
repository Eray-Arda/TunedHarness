import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { createDelivery } from "../src/delivery.js";
import { addMessage, listMessages } from "../src/messages.js";

interface Written {
  raw: string;
  json: any;
}

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "th-delivery-interrupt-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function collect(stdin: PassThrough): Written[] {
  const lines: Written[] = [];
  let buf = "";
  stdin.on("data", (chunk: Buffer | string) => {
    buf += chunk.toString();
    for (;;) {
      const i = buf.indexOf("\n");
      if (i < 0) break;
      const raw = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (raw.trim()) lines.push({ raw, json: JSON.parse(raw) });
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

function controlRequests(lines: Written[]): Written[] {
  return lines.filter((l) => l.json.type === "control_request");
}

describe("delivery interrupt", () => {
  it("interrupt mid-turn writes the control request and holds the message", async () => {
    const stdin = new PassThrough();
    const lines = collect(stdin);
    const d = createDelivery({ jobDir: dir, stdin });
    d.start("task");
    d.handle({ type: "system", subtype: "init" });
    const m = addMessage(dir, "orchestrator", "change course", { interrupt: true });
    expect(m.interrupt).toBe(true);
    d.poll();
    await tick();
    expect(lines).toHaveLength(2);
    expect(lines[1].raw).toBe(
      `{"type":"control_request","request_id":"harness-interrupt-${m.id}","request":{"subtype":"interrupt"}}`,
    );
    expect(lines[1].json).toEqual({
      type: "control_request",
      request_id: `harness-interrupt-${m.id}`,
      request: { subtype: "interrupt" },
    });
    expect(lines.filter((l) => l.json.type === "user")).toHaveLength(1);
    expect(lines.some((l) => l.json.type === "user" && JSON.stringify(l.json).includes(`[harness-message ${m.id}]`))).toBe(false);
    expect(listMessages(dir)[0].state).toBe("queued");
    d.close();
  });

  it("result after interrupt sends held messages and keeps stdin open", async () => {
    const stdin = new PassThrough();
    const lines = collect(stdin);
    const d = createDelivery({ jobDir: dir, stdin });
    d.start("task");
    d.handle({ type: "system", subtype: "init" });
    const m = addMessage(dir, "orchestrator", "change course", { interrupt: true });
    d.poll();
    d.handle({ type: "result", subtype: "error_during_execution", is_error: true });
    await tick();
    const userLines = lines.filter((l) => l.json.type === "user");
    expect(userLines).toHaveLength(2);
    expect(userLines[1].json.message.content).toContain(`[harness-message ${m.id}]`);
    expect(stdin.writableEnded).toBe(false);
    expect(d.closed).toBe(false);
    expect(listMessages(dir)[0].state).toBe("sent");
    d.close();
  });

  it("interrupt between turns is a plain send", async () => {
    const stdin = new PassThrough();
    const lines = collect(stdin);
    const d = createDelivery({ jobDir: dir, stdin, graceMs: 5000 });
    d.start("task");
    d.handle({ type: "system", subtype: "init" });
    addMessage(dir, "user", "first");
    d.handle({ type: "result", subtype: "success" });
    const m = addMessage(dir, "orchestrator", "between turns", { interrupt: true });
    d.poll();
    await tick();
    expect(controlRequests(lines)).toHaveLength(0);
    const userLines = lines.filter((l) => l.json.type === "user");
    expect(userLines).toHaveLength(3);
    expect(userLines[2].json.message.content).toContain(`[harness-message ${m.id}]`);
    expect(listMessages(dir).map((x) => x.state)).toEqual(["sent", "sent"]);
    d.close();
  });

  it("second interrupt while outstanding writes no second request", async () => {
    const stdin = new PassThrough();
    const lines = collect(stdin);
    const d = createDelivery({ jobDir: dir, stdin });
    d.start("task");
    d.handle({ type: "system", subtype: "init" });
    const m1 = addMessage(dir, "orchestrator", "first redirect", { interrupt: true });
    const m2 = addMessage(dir, "orchestrator", "second redirect", { interrupt: true });
    d.poll();
    d.poll();
    await tick();
    const reqs = controlRequests(lines);
    expect(reqs).toHaveLength(1);
    expect(reqs[0].json.request_id).toBe(`harness-interrupt-${m1.id}`);
    expect(listMessages(dir).map((x) => x.state)).toEqual(["queued", "queued"]);
    d.handle({ type: "result", subtype: "error_during_execution", is_error: true });
    await tick();
    const userLines = lines.filter((l) => l.json.type === "user");
    expect(userLines).toHaveLength(3);
    expect(userLines[1].json.message.content).toContain(`[harness-message ${m1.id}]`);
    expect(userLines[2].json.message.content).toContain(`[harness-message ${m2.id}]`);
    expect(listMessages(dir).map((x) => x.state)).toEqual(["sent", "sent"]);
    d.close();
  });

  it("non-success control_response sends at once", async () => {
    const stdin = new PassThrough();
    const lines = collect(stdin);
    const d = createDelivery({ jobDir: dir, stdin });
    d.start("task");
    d.handle({ type: "system", subtype: "init" });
    const m = addMessage(dir, "orchestrator", "not interruptible", { interrupt: true });
    d.poll();
    await tick();
    expect(controlRequests(lines)).toHaveLength(1);
    d.handle({
      type: "control_response",
      response: { subtype: "error", request_id: `harness-interrupt-${m.id}` },
    });
    await tick();
    expect(controlRequests(lines)).toHaveLength(1);
    const userLines = lines.filter((l) => l.json.type === "user");
    expect(userLines).toHaveLength(2);
    expect(userLines[1].json.message.content).toContain(`[harness-message ${m.id}]`);
    expect(listMessages(dir)[0].state).toBe("sent");
    const written = lines.length;
    d.poll();
    await tick();
    expect(lines).toHaveLength(written);
    d.close();
  });

  it("plain message queued during an outstanding interrupt is held until the result", async () => {
    const stdin = new PassThrough();
    const lines = collect(stdin);
    const d = createDelivery({ jobDir: dir, stdin });
    d.start("task");
    d.handle({ type: "system", subtype: "init" });
    const m1 = addMessage(dir, "orchestrator", "first redirect", { interrupt: true });
    d.poll();
    await tick();
    expect(controlRequests(lines)).toHaveLength(1);
    const m2 = addMessage(dir, "user", "plain follow-up");
    d.poll();
    await tick();
    expect(lines.filter((l) => l.json.type === "user")).toHaveLength(1);
    expect(listMessages(dir).map((x) => x.state)).toEqual(["queued", "queued"]);
    expect(m1.id < m2.id).toBe(true);
    d.handle({ type: "result", subtype: "error_during_execution", is_error: true });
    await tick();
    const userLines = lines.filter((l) => l.json.type === "user");
    expect(userLines).toHaveLength(3);
    expect(userLines[1].json.message.content).toContain(`[harness-message ${m1.id}]`);
    expect(userLines[2].json.message.content).toContain(`[harness-message ${m2.id}]`);
    expect(listMessages(dir).map((x) => x.state)).toEqual(["sent", "sent"]);
    d.close();
  });

  it("success control_response does not release early", async () => {
    const stdin = new PassThrough();
    const lines = collect(stdin);
    const d = createDelivery({ jobDir: dir, stdin });
    d.start("task");
    d.handle({ type: "system", subtype: "init" });
    const m = addMessage(dir, "orchestrator", "still waiting", { interrupt: true });
    d.poll();
    await tick();
    d.handle({
      type: "control_response",
      response: { subtype: "success", request_id: `harness-interrupt-${m.id}`, response: { still_queued: [] } },
    });
    await tick();
    d.poll();
    await tick();
    expect(controlRequests(lines)).toHaveLength(1);
    expect(lines.filter((l) => l.json.type === "user")).toHaveLength(1);
    expect(listMessages(dir)[0].state).toBe("queued");
    d.handle({ type: "result", subtype: "error_during_execution", is_error: true });
    await tick();
    const userLines = lines.filter((l) => l.json.type === "user");
    expect(userLines).toHaveLength(2);
    expect(userLines[1].json.message.content).toContain(`[harness-message ${m.id}]`);
    expect(listMessages(dir)[0].state).toBe("sent");
    d.close();
  });

  it("fallback sends held messages", async () => {
    const stdin = new PassThrough();
    const lines = collect(stdin);
    const d = createDelivery({ jobDir: dir, stdin, interruptFallbackMs: 50 });
    d.start("task");
    d.handle({ type: "system", subtype: "init" });
    const m = addMessage(dir, "orchestrator", "never answered", { interrupt: true });
    d.poll();
    await tick();
    expect(controlRequests(lines)).toHaveLength(1);
    expect(lines.filter((l) => l.json.type === "user")).toHaveLength(1);
    expect(await until(() => listMessages(dir)[0].state === "sent")).toBe(true);
    await tick();
    const userLines = lines.filter((l) => l.json.type === "user");
    expect(userLines).toHaveLength(2);
    expect(userLines[1].json.message.content).toContain(`[harness-message ${m.id}]`);
    expect(d.closed).toBe(false);
    d.close();
  });

  it("late result after fallback keeps stdin open", async () => {
    const stdin = new PassThrough();
    const lines = collect(stdin);
    const d = createDelivery({ jobDir: dir, stdin, interruptFallbackMs: 50 });
    d.start("task");
    d.handle({ type: "system", subtype: "init" });
    const m = addMessage(dir, "orchestrator", "late answer", { interrupt: true });
    d.poll();
    await tick();
    expect(controlRequests(lines)).toHaveLength(1);
    expect(await until(() => listMessages(dir)[0].state === "sent")).toBe(true);
    d.handle({ type: "result", subtype: "error_during_execution", is_error: true });
    await tick();
    expect(d.closed).toBe(false);
    expect(stdin.writableEnded).toBe(false);
    const userLines = lines.filter((l) => l.json.type === "user");
    expect(userLines).toHaveLength(2);
    expect(userLines[1].json.message.content).toContain(`[harness-message ${m.id}]`);
    expect(listMessages(dir)[0].state).toBe("sent");
    d.close();
  });

  it("plain messages are unchanged", async () => {
    const stdin = new PassThrough();
    const lines = collect(stdin);
    const d = createDelivery({ jobDir: dir, stdin });
    d.start("task");
    d.handle({ type: "system", subtype: "init" });
    const m = addMessage(dir, "user", "just a message");
    expect(m.interrupt).toBeUndefined();
    d.poll();
    await tick();
    expect(controlRequests(lines)).toHaveLength(0);
    const userLines = lines.filter((l) => l.json.type === "user");
    expect(userLines).toHaveLength(2);
    expect(userLines[1].json.message.content).toContain(`[harness-message ${m.id}]`);
    expect(listMessages(dir)[0].state).toBe("sent");
    expect(listMessages(dir)[0].interrupt).toBeUndefined();
    d.close();
  });
});
