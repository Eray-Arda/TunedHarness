import { listMessages, parseMessageIds, pendingMessages, setMessageState, wrapMessage } from "./messages.js";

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
}): Delivery {
  const { jobDir, stdin } = o;
  const graceMs = o.graceMs ?? 60_000;
  let closedFlag = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const clearTimer = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  const streamDead = (): boolean => {
    const s = stdin as NodeJS.WritableStream & { destroyed?: boolean; writableEnded?: boolean };
    return s.destroyed === true || s.writableEnded === true;
  };

  const markDead = (): void => {
    closedFlag = true;
    clearTimer();
  };

  const close = (): void => {
    if (closedFlag) {
      clearTimer();
      return;
    }
    closedFlag = true;
    clearTimer();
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

  const writeText = (text: string): boolean => {
    if (closedFlag) return false;
    if (streamDead()) {
      markDead();
      return false;
    }
    try {
      stdin.write(userLine(text));
      return true;
    } catch {
      markDead();
      return false;
    }
  };

  const sendPending = (): void => {
    if (closedFlag) return;
    const pending = pendingMessages(jobDir);
    // Checked after listing: a message written after a stop can only be listed once the job no longer
    // reads as running, so it is never handed to the dying helper.
    if (pending.length === 0 || (o.active && !o.active())) return;
    for (const m of pending) {
      if (!writeText(wrapMessage(m))) break;
      setMessageState(jobDir, m.id, "sent");
    }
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
        clearTimer();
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
      if (e.is_error === true) {
        close();
        return;
      }
      sendPending();
      if (closedFlag) return;
      const hasSent = listMessages(jobDir).some((m) => m.state === "sent");
      if (hasSent) {
        clearTimer();
        timer = setTimeout(() => {
          timer = undefined;
          close();
        }, graceMs);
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
