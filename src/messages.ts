import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { HarnessError } from "./errors.js";
import { withLockSync } from "./lock.js";
import type { JobState } from "./jobs.js";

export type MessageFrom = "user" | "orchestrator";
export type MessageState = "queued" | "sent" | "delivered" | "unconfirmed";

export interface JobMessage {
  id: string;
  from: MessageFrom;
  text: string;
  createdAt: string;
  sentAt?: string;
  deliveredAt?: string;
  state: MessageState;
  /** True when the message should interrupt the helper's current step to be read at once. */
  interrupt?: true;
}

export const MAX_MESSAGE_CHARS = 20_000;
/** Longest message text shown in job listings and peek's pending list. */
export const MESSAGE_PREVIEW_CHARS = 200;

/**
 * Explicit state machine for message delivery:
 *   queued      -> sent (written to a helper's stdin), delivered (confirmed directly)
 *   sent        -> delivered (replay matched the frame it was written in), unconfirmed (run ended first)
 *   unconfirmed -> sent (retried on a resumed run), delivered
 *   delivered   -> terminal; confirmed state never regresses
 */
const MESSAGE_TRANSITIONS: Record<MessageState, readonly MessageState[]> = {
  queued: ["sent", "delivered"],
  sent: ["delivered", "unconfirmed"],
  unconfirmed: ["sent", "delivered"],
  delivered: [],
};

const TERMINAL_JOB_STATES: JobState[] = ["done", "failed", "cancelled", "merged"];

function messagesDir(jobDir: string): string {
  return join(jobDir, "messages");
}

/**
 * Per-job lock serializing message id allocation and per-message state transitions across processes.
 * Lock order: when the jobs lock is also needed (jobs.ts adds messages while holding it), this lock
 * is always acquired after it; no path acquires the jobs lock while holding this one.
 */
export function messagesLockPath(jobDir: string): string {
  return join(messagesDir(jobDir), ".lock");
}

function readMessage(file: string, id: string): JobMessage | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const raw = parsed as Record<string, unknown>;
  const from = raw.from;
  if (from !== "user" && from !== "orchestrator") return undefined;
  const text = raw.text;
  const createdAt = raw.createdAt;
  if (typeof text !== "string" || typeof createdAt !== "string") return undefined;
  const state = raw.state;
  if (state !== "queued" && state !== "sent" && state !== "delivered" && state !== "unconfirmed") {
    return undefined;
  }
  const m: JobMessage = {
    id,
    from,
    text,
    createdAt,
    state,
  };
  const sentAt = raw.sentAt;
  if (typeof sentAt === "string") m.sentAt = sentAt;
  const deliveredAt = raw.deliveredAt;
  if (typeof deliveredAt === "string") m.deliveredAt = deliveredAt;
  if (raw.interrupt === true) m.interrupt = true;
  return m;
}

function writeMessage(dir: string, m: JobMessage): void {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${m.id}.json`);
  // Unique temp name per writer: a fixed `${file}.tmp` would let concurrent writers collide even
  // outside the state lock (for example a retry's rewrite against a stale owner's rewrite).
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(m) + "\n");
    renameSync(tmp, file);
  } catch (e) {
    try { unlinkSync(tmp); } catch { /* already renamed or never created */ }
    throw e;
  }
}

export function addMessage(
  jobDir: string,
  from: MessageFrom,
  text: string,
  o: { interrupt?: boolean } = {},
): JobMessage {
  if (typeof text !== "string" || text.trim().length === 0) {
    throw new HarnessError("BAD_MESSAGE", "message text is blank");
  }
  if (text.length > MAX_MESSAGE_CHARS) {
    throw new HarnessError("BAD_MESSAGE", `message text is longer than ${MAX_MESSAGE_CHARS} characters`);
  }
  const dir = messagesDir(jobDir);
  return withLockSync(messagesLockPath(jobDir), () => {
    mkdirSync(dir, { recursive: true });
    // Keep ids in send order even when several messages are added within the same millisecond.
    let ms = Date.now();
    for (const existing of listMessages(jobDir)) {
      const stamp = Number.parseInt(existing.id.slice(0, 13), 10);
      if (Number.isFinite(stamp) && stamp >= ms) ms = stamp + 1;
    }
    let id = "";
    for (;;) {
      id = `${String(ms).padStart(13, "0")}-${randomBytes(3).toString("hex")}`;
      if (!existsSync(join(dir, `${id}.json`))) break;
      ms += 1;
    }
    const message: JobMessage = {
      id,
      from,
      text,
      createdAt: new Date().toISOString(),
      state: "queued",
      ...(o.interrupt === true ? { interrupt: true as const } : {}),
    };
    writeMessage(dir, message);
    return message;
  });
}

export function listMessages(jobDir: string): JobMessage[] {
  const dir = messagesDir(jobDir);
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const out: JobMessage[] = [];
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const id = name.slice(0, -".json".length);
    const m = readMessage(join(dir, name), id);
    if (m) out.push(m);
  }
  out.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return out;
}

/** Messages not yet confirmed read by a helper (queued, sent or unconfirmed). */
export function pendingMessages(jobDir: string): JobMessage[] {
  return listMessages(jobDir).filter((m) => m.state !== "delivered");
}

/** Messages never written to a helper yet; the only ones a live run may send. */
export function queuedMessages(jobDir: string): JobMessage[] {
  return listMessages(jobDir).filter((m) => m.state === "queued");
}

/** Read and transition one message while the caller holds the messages lock. */
function transitionLocked(dir: string, id: string, state: MessageState): boolean {
  const m = readMessage(join(dir, `${id}.json`), id);
  if (!m) return false;
  if (m.state === state) return true;
  if (!MESSAGE_TRANSITIONS[m.state].includes(state)) return false;
  const now = new Date().toISOString();
  m.state = state;
  if (state === "sent" && !m.sentAt) m.sentAt = now;
  if (state === "delivered" && !m.deliveredAt) m.deliveredAt = now;
  writeMessage(dir, m);
  return true;
}

/**
 * Apply an explicit state transition atomically under the messages lock, re-reading the current
 * state there. Returns false (leaving the stored message untouched) for unknown ids and disallowed
 * transitions, notably any attempt to leave the terminal `delivered` state.
 */
export function setMessageState(jobDir: string, id: string, state: MessageState): boolean {
  const dir = messagesDir(jobDir);
  return withLockSync(messagesLockPath(jobDir), () => transitionLocked(dir, id, state));
}

export function markUnconfirmed(jobDir: string): void {
  const dir = messagesDir(jobDir);
  withLockSync(messagesLockPath(jobDir), () => {
    for (const m of listMessages(jobDir)) {
      if (m.state !== "sent") continue;
      // Re-read under the lock through the guarded transition, so a concurrent delivery that won
      // first is never overwritten with a stale `unconfirmed` snapshot.
      transitionLocked(dir, m.id, "unconfirmed");
    }
  });
}

export function wrapMessage(m: JobMessage): string {
  return [
    `[harness-message ${m.id}]`,
    `Message from the ${m.from} about your current task:`,
    m.text,
    "",
    "Your original rules still apply. When you finish, your final reply must still cover the whole task, in the form originally required (including the findings block if one was asked for).",
  ].join("\n");
}

/** Extract wrapper markers for transcript display only; never use this to confirm delivery. */
export function parseMessageIds(text: string): string[] {
  const ids: string[] = [];
  const re = /\[harness-message\s+([A-Za-z0-9-]+)\]/g;
  for (const match of text.matchAll(re)) {
    const id = match[1];
    if (!ids.includes(id)) ids.push(id);
  }
  return ids;
}

export function messageLabel(
  m: JobMessage,
  jobState: JobState,
): "queued" | "sent" | "delivered" | "not delivered" | "not confirmed" {
  if (m.state === "unconfirmed") return "not confirmed";
  if (m.state === "delivered") return "delivered";
  const terminal = TERMINAL_JOB_STATES.includes(jobState);
  if (m.state === "queued") return terminal ? "not delivered" : "queued";
  return terminal ? "not confirmed" : "sent";
}
