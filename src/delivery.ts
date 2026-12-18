import { listMessages, parseMessageIds, pendingMessages, setMessageState, wrapMessage, type JobMessage } from "./messages.js";

export interface Delivery {
  start(prompt: string): void;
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

function replayContent(ev: Record<string, unknown>): string {
  const message = ev.message;
  if (!message || typeof message !== "object") return "";
  const content = (message as { content?: unknown }).content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block) => {
      if (typeof block === "string") return block;
      if (block && typeof block === "object" && typeof (block as { text?: unknown }).text === "string") {
        return (block as { text: string }).text;
      }
      return "";
    })
    .join("\n");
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
    const pending = pendingMessages(jobDir);
    // Checked after listing: a message written after a stop can only be listed once the job no longer
    // reads as running, so it is never handed to the dying helper.
    if (pending.length === 0 || (o.active && !o.active())) return;
    for (const m of pending) {
      if (allowInterrupt && m.interrupt === true && midTurn) {
        requestInterrupt(m);
        return;
      }
      if (!writeText(wrapMessage(m))) break;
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
    start(prompt: string): void {
      if (!writeText(prompt)) return;
      for (const id of parseMessageIds(prompt)) setMessageState(jobDir, id, "sent");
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
          for (const id of parseMessageIds(replayContent(e))) setMessageState(jobDir, id, "delivered");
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
