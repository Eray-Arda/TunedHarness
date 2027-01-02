import { StringDecoder } from "node:string_decoder";
import { truncate } from "./text.js";
import { renderLine, safeText, type Line } from "./watch-format.js";
import { createKeyParser, type Key } from "./watch-state.js";

/**
 * The terminal loop behind `harness settings` and the setup: raw mode, the alternate screen, bracketed
 * paste, resize, signals and uncaught errors, with the terminal restored exactly once on every way out.
 */

export interface ScreenHandle {
  /** True from the moment the screen starts closing: late results must change and draw nothing. */
  readonly quitting: boolean;
  redraw(): void;
  quit(): void;
  /** Close, and reject `runScreen` with this error. */
  fail(e: unknown): void;
}

export interface ScreenApp {
  /** The keys of one chunk of input. A frame is drawn afterwards. */
  onKeys(keys: Key[]): void;
  /** Called every 120 ms; it draws nothing by itself. */
  onTick?(): void;
  draw(size: { width: number; height: number }): Line[];
  /** Called on every way out, before the terminal is restored. */
  onClose?(): void;
}

/** What the loop needs from the streams; tests pass small fakes. */
export interface ScreenInput {
  isTTY?: boolean;
  setRawMode?: (mode: boolean) => unknown;
  on(event: "data", listener: (chunk: Buffer | string) => void): unknown;
  off(event: "data", listener: (chunk: Buffer | string) => void): unknown;
  resume(): unknown;
  pause(): unknown;
}

export interface ScreenOutput {
  isTTY?: boolean;
  columns?: number;
  rows?: number;
  write(s: string): unknown;
  on?(event: "resize", listener: () => void): unknown;
  off?(event: "resize", listener: () => void): unknown;
}

const ENTER_ALT = "\x1b[?1049h";
const LEAVE_ALT = "\x1b[?1049l";
const PASTE_ON = "\x1b[?2004h";
const PASTE_OFF = "\x1b[?2004l";
const HIDE_CURSOR = "\x1b[?25l";
const SHOW_CURSOR = "\x1b[?25h";
const CURSOR_HOME = "\x1b[H";
const CLEAR_LINE = "\x1b[K";
const CLEAR_BELOW = "\x1b[J";
const TICK_MS = 120;

export function errorText(e: unknown): string {
  if (e instanceof Error && e.message) return e.message;
  if (typeof e === "string" && e.length > 0) return e;
  return String(e);
}

/**
 * The text of the one line drawn when rendering itself failed: control characters removed (a raw
 * escape sequence must never reach the terminal) and cut to the width.
 */
export function renderErrorText(message: string, width: number): string {
  return truncate(safeText(message), Math.max(1, width));
}

/** Run a full-screen app until it quits. SIGINT closes it with `interrupted: true`. */
export async function runScreen(
  io: { input: ScreenInput; output: ScreenOutput },
  start: (h: ScreenHandle) => ScreenApp,
): Promise<{ interrupted: boolean }> {
  const { input, output } = io;
  let quitting = false;
  let interrupted = false;
  let rawSet = false;
  let restored = false;
  let fatal: { error: unknown } | undefined;
  let quitResolve!: () => void;
  const quitPromise = new Promise<void>((resolve) => { quitResolve = resolve; });

  const quit = (): void => {
    if (quitting) return;
    quitting = true;
    quitResolve();
  };
  const fail = (e: unknown): void => {
    fatal ??= { error: e };
    quit();
  };
  const safeWrite = (s: string): void => {
    try {
      output.write(s);
    } catch {
      /* restoring the terminal must continue */
    }
  };
  /** Cleanup steps are independent: one that throws must not stop the next. */
  const attempt = (fn: () => void): void => {
    try { fn(); } catch { /* ignore */ }
  };
  const restoreTerminal = (): void => {
    if (restored) return;
    restored = true;
    safeWrite(PASTE_OFF);
    safeWrite(SHOW_CURSOR);
    safeWrite(LEAVE_ALT);
    if (rawSet) attempt(() => input.setRawMode?.(false));
  };

  const whole = (n: unknown, fallback: number): number =>
    typeof n === "number" && Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
  const sizeNow = () => ({ width: whole(output.columns, 80), height: whole(output.rows, 24) });

  /** Draw the frame; a render error shows one line instead of throwing the user out. */
  const draw = (): void => {
    try {
      const size = sizeNow();
      const rendered = app.draw(size).slice(0, size.height).map((line) => renderLine(line, size.width, true));
      safeWrite(CURSOR_HOME + rendered.map((l) => l + CLEAR_LINE).join("\r\n") + CLEAR_BELOW);
    } catch (e) {
      attempt(() => safeWrite(CURSOR_HOME + renderErrorText(errorText(e), sizeNow().width - 1) + CLEAR_LINE + CLEAR_BELOW));
    }
  };
  const redraw = (): void => {
    if (!quitting) draw();
  };

  const app = start({ get quitting() { return quitting; }, redraw, quit, fail });

  const feed = createKeyParser();
  const decoder = new StringDecoder("utf8");
  const onData = (d: Buffer | string): void => {
    try {
      const chunk = typeof d === "string" ? d : decoder.write(d);
      if (!chunk) return;
      app.onKeys(feed(chunk));
      draw();
    } catch (e) {
      fail(e);
    }
  };
  const onTick = (): void => {
    if (quitting) return;
    try {
      app.onTick?.();
    } catch (e) {
      fail(e);
    }
  };
  const onSigint = (): void => {
    interrupted = true;
    quit();
  };

  let timer: NodeJS.Timeout | undefined;
  try {
    process.on("SIGINT", onSigint);
    process.on("SIGTERM", quit);
    process.on("uncaughtException", fail);
    process.on("exit", restoreTerminal);

    input.setRawMode?.(true);
    rawSet = true;
    safeWrite(ENTER_ALT);
    safeWrite(PASTE_ON);
    safeWrite(HIDE_CURSOR);
    output.on?.("resize", redraw);
    input.on("data", onData);
    input.resume();

    redraw();
    timer = setInterval(onTick, TICK_MS);
    await quitPromise;
    if (fatal) throw fatal.error;
    return { interrupted };
  } finally {
    clearInterval(timer);
    attempt(() => app.onClose?.());
    restoreTerminal();
    process.removeListener("SIGINT", onSigint);
    process.removeListener("SIGTERM", quit);
    process.removeListener("uncaughtException", fail);
    process.removeListener("exit", restoreTerminal);
    attempt(() => output.off?.("resize", redraw));
    attempt(() => input.off("data", onData));
    attempt(() => input.pause());
  }
}
