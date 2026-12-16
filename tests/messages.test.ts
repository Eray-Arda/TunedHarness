import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MAX_MESSAGE_CHARS, addMessage, listMessages, markUnconfirmed, messageLabel, parseMessageIds, pendingMessages,
  setMessageState, wrapMessage, type JobMessage,
} from "../src/messages.js";
import { HarnessError } from "../src/errors.js";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "th-messages-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (e) {
    return e instanceof HarnessError ? e.code : "not-harness-error";
  }
  return undefined;
}

describe("messages", () => {
  it("round-trips in send order and skips a corrupt file", () => {
    const a = addMessage(dir, "user", "a");
    const b = addMessage(dir, "orchestrator", "b");
    expect(a.id).toMatch(/^\d{13}-[0-9a-f]{6}$/);
    expect(a.state).toBe("queued");
    expect(a.from).toBe("user");
    expect(Date.parse(a.createdAt)).not.toBeNaN();
    mkdirSync(join(dir, "messages"), { recursive: true });
    writeFileSync(join(dir, "messages", "zzz.json"), "{");
    const list = listMessages(dir);
    expect(list.map((m) => m.text)).toEqual(["a", "b"]);
    expect(list.map((m) => m.id)).toEqual([a.id, b.id]);
    expect(listMessages(join(dir, "missing"))).toEqual([]);
  });

  it("refuses blank and oversized text", () => {
    expect(MAX_MESSAGE_CHARS).toBe(20_000);
    expect(codeOf(() => addMessage(dir, "user", "  "))).toBe("BAD_MESSAGE");
    expect(codeOf(() => addMessage(dir, "user", ""))).toBe("BAD_MESSAGE");
    expect(codeOf(() => addMessage(dir, "user", "x".repeat(20_001)))).toBe("BAD_MESSAGE");
    expect(listMessages(dir)).toEqual([]);
    expect(addMessage(dir, "user", "x".repeat(20_000)).text).toHaveLength(20_000);
  });

  it("wraps with id, sender and the rules reminder", () => {
    const m = addMessage(dir, "orchestrator", "also check X");
    const wrapped = wrapMessage(m);
    expect(wrapped).toBe(
      [
        `[harness-message ${m.id}]`,
        "Message from the orchestrator about your current task:",
        "also check X",
        "",
        "Your original rules still apply. When you finish, your final reply must still cover the whole task, in the form originally required (including the findings block if one was asked for).",
      ].join("\n"),
    );
    expect(parseMessageIds(wrapped)).toEqual([m.id]);
    const u = addMessage(dir, "user", "from user");
    expect(wrapMessage(u)).toContain("Message from the user about your current task:");
    expect(parseMessageIds(`${wrapMessage(u)}\n${wrapped}`)).toEqual([u.id, m.id]);
    expect(parseMessageIds("nothing here")).toEqual([]);
  });

  it("labels by job state", () => {
    const base: JobMessage = { id: "id", from: "user", text: "t", createdAt: new Date().toISOString(), state: "queued" };
    expect(messageLabel(base, "running")).toBe("queued");
    expect(messageLabel(base, "queued")).toBe("queued");
    expect(messageLabel(base, "done")).toBe("not delivered");
    expect(messageLabel(base, "failed")).toBe("not delivered");
    expect(messageLabel(base, "cancelled")).toBe("not delivered");
    expect(messageLabel(base, "merged")).toBe("not delivered");
    expect(messageLabel({ ...base, state: "sent" }, "running")).toBe("sent");
    expect(messageLabel({ ...base, state: "sent" }, "done")).toBe("not confirmed");
    expect(messageLabel({ ...base, state: "sent" }, "failed")).toBe("not confirmed");
    expect(messageLabel({ ...base, state: "unconfirmed" }, "running")).toBe("not confirmed");
    expect(messageLabel({ ...base, state: "unconfirmed" }, "done")).toBe("not confirmed");
    expect(messageLabel({ ...base, state: "delivered" }, "done")).toBe("delivered");
  });

  it("tracks pending messages, stamps transitions and marks sent as unconfirmed", () => {
    const m = addMessage(dir, "user", "hello");
    expect(pendingMessages(dir).map((x) => x.id)).toEqual([m.id]);
    setMessageState(dir, m.id, "sent");
    const sent = listMessages(dir)[0];
    expect(sent.state).toBe("sent");
    expect(sent.sentAt).toBeTruthy();
    expect(sent.deliveredAt).toBeUndefined();
    expect(pendingMessages(dir)).toEqual([]);
    markUnconfirmed(dir);
    expect(listMessages(dir)[0].state).toBe("unconfirmed");
    expect(pendingMessages(dir)).toEqual([]);
    setMessageState(dir, m.id, "delivered");
    const delivered = listMessages(dir)[0];
    expect(delivered.state).toBe("delivered");
    expect(delivered.deliveredAt).toBeTruthy();
  });
});
