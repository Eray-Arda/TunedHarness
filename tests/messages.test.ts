import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  MAX_MESSAGE_CHARS, addMessage, listMessages, markUnconfirmed, messageLabel, messagesLockPath, parseMessageIds,
  pendingMessages, queuedMessages, setMessageState, wrapMessage, type JobMessage,
} from "../src/messages.js";
import { releaseLock, tryAcquireLock } from "../src/lock.js";
import { HarnessError } from "../src/errors.js";

const ROOT = resolve(import.meta.dirname, "..");
const MESSAGES_DIST = pathToFileURL(join(ROOT, "dist", "messages.js")).href;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function until(cond: () => boolean, ms = 3000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (cond()) return true;
    await sleep(10);
  }
  return cond();
}

/** Spawn a separate Node process that prints `ready` and then runs one message mutation. */
function spawnMutation(jobDir: string, id: string, call: string) {
  const script =
    `import { markUnconfirmed, setMessageState } from ${JSON.stringify(MESSAGES_DIST)};\n` +
    `const jobDir = ${JSON.stringify(jobDir)};\n` +
    `const id = ${JSON.stringify(id)};\n` +
    `process.stdout.write("ready\\n");\n` +
    `const result = ${call};\n` +
    `process.stdout.write("done:" + String(result) + "\\n");\n`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "inherit"] });
  let out = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => { out += chunk; });
  const exited = new Promise<number | null>((resolveExit) => {
    child.on("close", (code) => resolveExit(code));
  });
  return { child, output: () => out, exited };
}

/** Rewrite a message file directly, standing in for a lock-holding writer in another process. */
function writeStateDirectly(jobDir: string, id: string, state: "sent" | "delivered"): void {
  const file = join(jobDir, "messages", `${id}.json`);
  const m = JSON.parse(readFileSync(file, "utf8"));
  m.state = state;
  if (state === "delivered") m.deliveredAt = new Date().toISOString();
  writeFileSync(file, JSON.stringify(m) + "\n");
}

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
    expect(queuedMessages(dir).map((x) => x.id)).toEqual([m.id]);
    expect(setMessageState(dir, m.id, "sent")).toBe(true);
    const sent = listMessages(dir)[0];
    expect(sent.state).toBe("sent");
    expect(sent.sentAt).toBeTruthy();
    expect(sent.deliveredAt).toBeUndefined();
    // Sent is still undelivered (blocks merge and is retried), but no longer queued for a live run.
    expect(pendingMessages(dir).map((x) => x.id)).toEqual([m.id]);
    expect(queuedMessages(dir)).toEqual([]);
    markUnconfirmed(dir);
    expect(listMessages(dir)[0].state).toBe("unconfirmed");
    expect(pendingMessages(dir).map((x) => x.id)).toEqual([m.id]);
    expect(queuedMessages(dir)).toEqual([]);
    // Retrying an unconfirmed message moves it back to sent for the resumed run.
    expect(setMessageState(dir, m.id, "sent")).toBe(true);
    expect(listMessages(dir)[0].state).toBe("sent");
    expect(listMessages(dir)[0].sentAt).toBe(sent.sentAt);
    expect(setMessageState(dir, m.id, "delivered")).toBe(true);
    const delivered = listMessages(dir)[0];
    expect(delivered.state).toBe("delivered");
    expect(delivered.deliveredAt).toBeTruthy();
    expect(pendingMessages(dir)).toEqual([]);
    expect(queuedMessages(dir)).toEqual([]);
  });

  it("rejects invalid transitions and never regresses a confirmed message", () => {
    const a = addMessage(dir, "user", "a");
    // queued cannot become unconfirmed or roll back after sent.
    expect(setMessageState(dir, a.id, "unconfirmed")).toBe(false);
    expect(listMessages(dir)[0].state).toBe("queued");
    expect(setMessageState(dir, a.id, "sent")).toBe(true);
    expect(setMessageState(dir, a.id, "queued")).toBe(false);
    expect(listMessages(dir)[0].state).toBe("sent");
    // sent -> unconfirmed is legal, unconfirmed -> queued is not.
    expect(setMessageState(dir, a.id, "unconfirmed")).toBe(true);
    expect(setMessageState(dir, a.id, "queued")).toBe(false);
    expect(listMessages(dir)[0].state).toBe("unconfirmed");

    const b = addMessage(dir, "user", "b");
    expect(setMessageState(dir, b.id, "sent")).toBe(true);
    expect(setMessageState(dir, b.id, "delivered")).toBe(true);
    const deliveredAt = listMessages(dir)[1].deliveredAt;
    for (const state of ["queued", "sent", "unconfirmed"] as const) {
      expect(setMessageState(dir, b.id, state)).toBe(false);
      const now = listMessages(dir)[1];
      expect(now.state).toBe("delivered");
      expect(now.deliveredAt).toBe(deliveredAt);
    }
    markUnconfirmed(dir);
    expect(listMessages(dir).find((m) => m.id === b.id)?.state).toBe("delivered");
  });

  it("serializes message state changes across processes and never regresses delivered", async () => {
    // A stale markUnconfirmed blocked on the messages lock must re-read a delivery confirmed
    // meanwhile instead of writing its old `sent -> unconfirmed` snapshot.
    const a = addMessage(dir, "user", "old runner");
    expect(setMessageState(dir, a.id, "sent")).toBe(true);
    const lockFile = messagesLockPath(dir);
    expect(tryAcquireLock(lockFile)).toBe(true);
    let childA: ReturnType<typeof spawnMutation> | undefined;
    let readyA = false;
    let blockedA = false;
    try {
      childA = spawnMutation(dir, a.id, "markUnconfirmed(jobDir)");
      readyA = await until(() => childA!.output().includes("ready\n"));
      await sleep(100);
      blockedA = !childA.output().includes("done:");
      writeStateDirectly(dir, a.id, "delivered");
    } finally {
      releaseLock(lockFile);
      if (childA) await childA.exited;
    }
    expect(readyA).toBe(true);
    expect(blockedA).toBe(true);
    expect(childA!.output()).toContain("done:");
    expect(listMessages(dir).find((m) => m.id === a.id)).toMatchObject({ state: "delivered" });

    // A stale setMessageState("sent") from a previous owner blocked on the lock must also see
    // `delivered` on re-read and refuse to regress it.
    const b = addMessage(dir, "user", "old sender");
    expect(tryAcquireLock(lockFile)).toBe(true);
    let childB: ReturnType<typeof spawnMutation> | undefined;
    let readyB = false;
    let blockedB = false;
    try {
      childB = spawnMutation(dir, b.id, 'setMessageState(jobDir, id, "sent")');
      readyB = await until(() => childB!.output().includes("ready\n"));
      await sleep(100);
      blockedB = !childB.output().includes("done:");
      writeStateDirectly(dir, b.id, "delivered");
    } finally {
      releaseLock(lockFile);
      if (childB) await childB.exited;
    }
    expect(readyB).toBe(true);
    expect(blockedB).toBe(true);
    expect(childB!.output()).toContain("done:false");
    expect(listMessages(dir).find((m) => m.id === b.id)).toMatchObject({ state: "delivered" });
  });
});
