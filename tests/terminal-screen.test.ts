import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { runScreen, type ScreenApp, type ScreenHandle } from "../src/terminal-screen.js";
import type { Key } from "../src/watch-state.js";

class FakeInput extends EventEmitter {
  isTTY = true;
  raw: boolean[] = [];
  setRawMode(mode: boolean): this { this.raw.push(mode); return this; }
  resume(): this { return this; }
  pause(): this { return this; }
}
class FakeOutput extends EventEmitter {
  isTTY = true;
  columns = 20;
  rows = 4;
  text = "";
  write(s: string): boolean { this.text += s; return true; }
}
const SIGNALS = ["SIGINT", "SIGTERM", "uncaughtException", "exit"] as const;
const listenerCounts = (): number[] => SIGNALS.map((s) => process.listenerCount(s));
const count = (text: string, part: string): number => text.split(part).length - 1;

function open(app: Partial<ScreenApp> = {}) {
  const input = new FakeInput();
  const output = new FakeOutput();
  let handle!: ScreenHandle;
  const before = listenerCounts();
  const done = runScreen(
    { input: input as unknown as NodeJS.ReadStream, output: output as unknown as NodeJS.WriteStream },
    (h) => { handle = h; return { onKeys: () => {}, draw: () => [[{ text: "hello" }]], ...app }; },
  );
  const expectRestored = (): void => {
    expect(input.raw).toEqual([true, false]);
    for (const code of ["\x1b[?1049h", "\x1b[?1049l", "\x1b[?2004h", "\x1b[?2004l", "\x1b[?25l", "\x1b[?25h"]) {
      expect(count(output.text, code)).toBe(1);
    }
    expect(listenerCounts()).toEqual(before);
    expect(input.listenerCount("data")).toBe(0);
    expect(output.listenerCount("resize")).toBe(0);
  };
  return { input, output, handle, done, expectRestored };
}

describe("runScreen", () => {
  it("restores the terminal once after quit", async () => {
    const s = open();
    expect(s.output.text).toContain("hello");
    s.handle.quit();
    s.handle.quit();
    expect(s.handle.quitting).toBe(true);
    expect(await s.done).toEqual({ interrupted: false });
    s.expectRestored();
  });

  it.each([["SIGINT", true], ["SIGTERM", false]] as const)("%s closes it", async (signal, interrupted) => {
    const s = open();
    process.emit(signal, signal);
    expect(await s.done).toEqual({ interrupted });
    s.expectRestored();
  });

  it("fail rejects with that error, and so does a key handler that throws", async () => {
    const error = new Error("x");
    const s = open();
    s.handle.fail(error);
    await expect(s.done).rejects.toBe(error);
    s.expectRestored();
    const t = open({ onKeys: () => { throw error; } });
    t.input.emit("data", "a");
    await expect(t.done).rejects.toBe(error);
    t.expectRestored();
  });

  it("a draw that throws shows one cleaned line and stays open", async () => {
    const s = open({ draw: () => { throw new Error("bad\x1b[31m thing"); } });
    expect(s.output.text).toContain("bad");
    expect(s.output.text).not.toContain("\x1b[31m");
    expect(s.handle.quitting).toBe(false);
    s.handle.quit();
    await s.done;
    s.expectRestored();
  });

  it("hands over keys, draws after them, and cuts the frame to the terminal", async () => {
    const keys: Key[] = [];
    const sizes: unknown[] = [];
    const s = open({
      onKeys: (k) => { keys.push(...k); },
      draw: (size) => { sizes.push(size); return Array.from({ length: 9 }, (_, i) => [{ text: `line${i} ${"x".repeat(40)}` }]); },
    });
    s.output.text = "";
    s.input.emit("data", Buffer.from("é"));
    expect(keys.length).toBe(1);
    expect(sizes).toEqual([{ width: 20, height: 4 }, { width: 20, height: 4 }]);
    expect(s.output.text).toContain("line3");
    expect(s.output.text).not.toContain("line4");
    s.output.emit("resize");
    expect(sizes.length).toBe(3);
    s.handle.quit();
    await s.done;
  });

  it("ticks until it closes, calls onClose before the restore, and never draws after it", async () => {
    vi.useFakeTimers();
    try {
      const onTick = vi.fn();
      let closedWhileOpen = false;
      const s = open({ onTick, onClose: () => { closedWhileOpen = !s.output.text.includes("\x1b[?1049l"); } });
      vi.advanceTimersByTime(250);
      expect(onTick).toHaveBeenCalledTimes(2);
      s.handle.quit();
      await s.done;
      expect(closedWhileOpen).toBe(true);
      const end = s.output.text;
      s.handle.redraw();
      vi.advanceTimersByTime(500);
      expect(s.output.text).toBe(end);
      expect(onTick).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
