import { listMessages, queuedMessages, setMessageState, wrapMessage, type JobMessage } from "./messages.js";

export interface Delivery {
  /**
   * Write the initial prompt. `messageIds` are the exact messages included in it; only those are
   * recorded as sent, never ids that merely appear as marker text inside user-controlled content.
   */
  start(prompt: string, o?: { messageIds?: readonly string[] } | readonly string[]): void;
  handle(ev: unknown): void;
  poll(): void;
  close(): void;
  readonly closed: boolean;
}

function userLine(text: string): string {
  return JSON.stringify({ type: "user", message: { role: "user", content: text } }) + "\n";
}

const DEFAULT_INTERRUPT_FALLBACK_MS = 10_000;

function interruptRequestId(messageId: string): string {
  return `harness-interrupt-${messageId}`;
}

function controlRequestLine(messageId: string): string {
  return JSON.stringify({
    type: "control_request",
    request_id: interruptRequestId(messageId),
    request: { subtype: "interrupt" },
  }) + "\n";
}

/**
 * Candidate text forms of a replayed user message: the string itself, or the concatenation of
 * text blocks in its content array (both with and without newline separators).
 */
function replayContentCandidates(ev: Record<string, unknown>): string[] {
  const message = ev.message;
  if (!message || typeof message !== "object") return [];
  const content = (message as { content?: unknown }).content;
  if (typeof content === "string") return [content];
  if (!Array.isArray(content)) return [];
  const parts: string[] = [];
  for (const block of content) {
    if (typeof block === "string") parts.push(block);
    else if (block && typeof block === "object" && typeof (block as { text?: unknown }).text === "string") {
      parts.push((block as { text: string }).text);
    }
  }
  if (parts.length === 0) return [];
  const withNewlines = parts.join("\n");
  const joined = parts.join("");
  return joined === withNewlines ? [withNewlines] : [withNewlines, joined];
}

/** The exact message ids whose frames were written to stdin and are awaiting a replay. */
interface ExpectedFrame {
  content: string;
  messageIds: string[];
}

function normalizeMessageIds(o: { messageIds?: readonly string[] } | readonly string[] | undefined): string[] {
  let raw: unknown = o;
  if (o && typeof o === "object" && !Array.isArray(o)) {
    raw = (o as { messageIds?: unknown }).messageIds;
  }
  if (!Array.isArray(raw)) return [];
  const ids: string[] = [];
  for (const id of raw) {
    if (typeof id === "string" && id.length > 0 && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

export function createDelivery(o: {
  jobDir: string;
  stdin: NodeJS.WritableStream;
  graceMs?: number;
  /** False once the job has been stopped: its waiting messages belong to the restarted run. */
  active?: () => boolean;
  /** How long to wait for the interrupted turn to react before sending held messages anyway. */
  interruptFallbackMs?: number;
}): Delivery {
  const { jobDir, stdin } = o;
  const graceMs = o.graceMs ?? 60_000;
  const interruptFallbackMs = o.interruptFallbackMs ?? DEFAULT_INTERRUPT_FALLBACK_MS;
  let closedFlag = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** True between a `system`/`init` and the next `result`. */
  let midTurn = false;
  /** Set while an interrupt control request awaits its result or fallback. */
  let outstanding: { messageId: string; fallback: ReturnType<typeof setTimeout> } | undefined;
  /** True once an interrupt was requested and until that turn's `result` arrives. */
  let interruptRequested = false;
  /** Frames actually written to the helper, with the exact messages each frame carried. */
  const expectedFrames: ExpectedFrame[] = [];

  const clearTimer = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  const clearOutstanding = (): void => {
    if (outstanding !== undefined) {
      clearTimeout(outstanding.fallback);
      outstanding = undefined;
    }
  };

  const streamDead = (): boolean => {
    const s = stdin as NodeJS.WritableStream & { destroyed?: boolean; writableEnded?: boolean };
    return s.destroyed === true || s.writableEnded === true;
  };

  const markDead = (): void => {
    closedFlag = true;
    clearTimer();
    clearOutstanding();
  };

  const close = (): void => {
    if (closedFlag) {
      clearTimer();
      clearOutstanding();
      return;
    }
    closedFlag = true;
    clearTimer();
    clearOutstanding();
    if (!streamDead()) {
      try {
        stdin.end();
      } catch {
        // The helper is already gone.
      }
    }
  };

  const onGone = (): void => {
    markDead();
  };
  stdin.on("error", onGone);
  stdin.on("close", onGone);

  const writeLine = (line: string): boolean => {
    if (closedFlag) return false;
    if (streamDead()) {
      markDead();
      return false;
    }
    try {
      stdin.write(line);
      return true;
    } catch {
      markDead();
      return false;
    }
  };

  const writeText = (text: string): boolean => writeLine(userLine(text));

  function requestInterrupt(m: JobMessage): boolean {
    if (!writeLine(controlRequestLine(m.id))) return false;
    interruptRequested = true;
    const fallback = setTimeout(() => {
      if (outstanding === undefined || outstanding.messageId !== m.id) return;
      outstanding = undefined;
      sendPending(false);
    }, interruptFallbackMs);
    outstanding = { messageId: m.id, fallback };
    return true;
  }

  function sendPending(allowInterrupt = true): void {
    if (closedFlag) return;
    // Hold every queued message while an interrupt is outstanding.
    if (outstanding !== undefined) return;
    // Only never-sent messages are drained here. Sent/unconfirmed messages await replay confirmation
    // (or are retried by a resumed run), so they are never resent repeatedly in the same live run.
    const pending = queuedMessages(jobDir);
    // Checked after listing: a message written after a stop can only be listed once the job no longer
    // reads as running, so it is never handed to the dying helper.
    if (pending.length === 0 || (o.active && !o.active())) return;
    for (const m of pending) {
      if (allowInterrupt && m.interrupt === true && midTurn) {
        requestInterrupt(m);
        return;
      }
      const wrapped = wrapMessage(m);
      if (!writeText(wrapped)) break;
      expectedFrames.push({ content: wrapped, messageIds: [m.id] });
      setMessageState(jobDir, m.id, "sent");
    }
  }

  const startGraceTimer = (): void => {
    clearTimer();
    timer = setTimeout(() => {
      timer = undefined;
      close();
    }, graceMs);
  };

  return {
    start(prompt: string, o?: { messageIds?: readonly string[] } | readonly string[]): void {
      if (!writeText(prompt)) return;
      const messageIds = normalizeMessageIds(o);
      expectedFrames.push({ content: prompt, messageIds });
      for (const id of messageIds) setMessageState(jobDir, id, "sent");
    },

    handle(ev: unknown): void {
      if (closedFlag) return;
      if (!ev || typeof ev !== "object") return;
      const e = ev as Record<string, unknown>;
      if (e.type === "system" && e.subtype === "init") {
        midTurn = true;
        clearTimer();
        return;
      }
      if (e.type === "control_response") {
        const response = e.response;
        const current = outstanding;
        if (response && typeof response === "object" && current !== undefined) {
          const r = response as Record<string, unknown>;
          if (r.request_id === interruptRequestId(current.messageId) && r.subtype !== "success") {
            clearOutstanding();
            sendPending(false);
          }
        }
        return;
      }
      if (e.type === "user") {
        if (e.isReplay === true) {
          // Confirm only the messages bound to the exact frame the helper replayed. Marker text in
          // task/message content is never interpreted as delivery confirmation.
          const candidates = replayContentCandidates(e);
          const idx = expectedFrames.findIndex((f) => candidates.includes(f.content));
          if (idx >= 0) {
            const [frame] = expectedFrames.splice(idx, 1);
            for (const id of frame.messageIds) setMessageState(jobDir, id, "delivered");
          }
          const stillSent = listMessages(jobDir).some((m) => m.state === "sent");
          if (!stillSent) clearTimer();
        }
        return;
      }
      if (e.type !== "result") return;
      midTurn = false;
      const fromInterrupt = interruptRequested;
      interruptRequested = false;
      if (outstanding !== undefined) clearOutstanding();
      if (e.is_error === true && !fromInterrupt) {
        close();
        return;
      }
      sendPending(!fromInterrupt);
      if (closedFlag) return;
      if (fromInterrupt) {
        // The interrupted turn's result must continue: send held messages and keep stdin open.
        startGraceTimer();
        return;
      }
      const hasSent = listMessages(jobDir).some((m) => m.state === "sent");
      if (hasSent) {
        startGraceTimer();
      } else {
        close();
      }
    },

    poll(): void {
      if (closedFlag) return;
      if (streamDead()) {
        markDead();
        return;
      }
      sendPending();
    },

    close,

    get closed(): boolean {
      return closedFlag;
    },
  };
}
