import { describe, expect, it } from "vitest";
import {
  createKeyParser,
  initialState,
  parseKeys,
  reduce,
  syncSelection,
  type WatchState,
} from "../src/watch-state.js";

const ctx = { ids: ["job-a", "job-b", "job-c"], pageSize: 3 };

function viewState(over: Partial<WatchState> = {}): WatchState {
  return {
    screen: "view",
    selected: "job-a",
    scroll: 0,
    expanded: false,
    input: "",
    ...over,
  };
}

describe("parseKeys", () => {
  it("parses arrows, paging, enter, backspace, esc and ctrl keys", () => {
    expect(parseKeys("\x1b[A\x1b[B\x1b[5~\x1b[6~")).toEqual([
      { name: "up" },
      { name: "down" },
      { name: "pageup" },
      { name: "pagedown" },
    ]);
    expect(parseKeys("\r\x7f\x1b\x03\x0f\x18")).toEqual([
      { name: "enter" },
      { name: "backspace" },
      { name: "escape" },
      { name: "ctrl-c" },
      { name: "ctrl-o" },
      { name: "ctrl-x" },
    ]);
  });

  it("consumes unrecognised escape sequences whole without producing chars", () => {
    expect(parseKeys("\x1b[1;5A\x1b[3~x")).toEqual([{ name: "char", ch: "x" }]);
  });

  it("parses application cursor sequences and consumes other ESC O sequences whole", () => {
    expect(parseKeys("\x1bOA\x1bOB\x1bOCx")).toEqual([
      { name: "up" },
      { name: "down" },
      { name: "char", ch: "x" },
    ]);
    const feed = createKeyParser();
    expect(feed("\x1bO")).toEqual([]);
    expect(feed("A")).toEqual([{ name: "up" }]);
    expect(feed("\x1bO")).toEqual([]);
    expect(feed("B")).toEqual([{ name: "down" }]);
    expect(feed("\x1bO")).toEqual([]);
    expect(feed("C")).toEqual([]);
  });

  it("parses a multi-line bracketed paste as one paste key", () => {
    expect(parseKeys("\x1b[200~a\r\nb\x1b[201~")).toEqual([{ name: "paste", text: "a\nb" }]);
  });

  it("keeps a lone ESC at the end of a chunk as the escape key", () => {
    const feed = createKeyParser();
    expect(feed("\x1b")).toEqual([{ name: "escape" }]);
  });

  it("keeps a paste split across chunks as one paste key", () => {
    const feed = createKeyParser();
    expect(feed("\x1b[20")).toEqual([]);
    expect(feed("0~a\r\nb")).toEqual([]);
    expect(feed("\x1b[201~")).toEqual([{ name: "paste", text: "a\nb" }]);
  });

  it("parses a paste followed by enter on the same chunk", () => {
    expect(parseKeys("\x1b[200~a\r\nb\x1b[201~\r")).toEqual([
      { name: "paste", text: "a\nb" },
      { name: "enter" },
    ]);
  });
});

describe("reduce list screen", () => {
  it("moves selection clamped with up and down", () => {
    let s = initialState();
    let r = reduce(s, { name: "down" }, ctx);
    expect(r.state.selected).toBe("job-a");
    r = reduce(r.state, { name: "down" }, ctx);
    r = reduce(r.state, { name: "down" }, ctx);
    expect(r.state.selected).toBe("job-c");
    r = reduce(r.state, { name: "down" }, ctx);
    expect(r.state.selected).toBe("job-c");
    r = reduce(r.state, { name: "up" }, ctx);
    expect(r.state.selected).toBe("job-b");
  });

  it("opens the selected job on enter", () => {
    const s: WatchState = { ...initialState(), selected: "job-b" };
    const r = reduce(s, { name: "enter" }, ctx);
    expect(r.state.screen).toBe("view");
    expect(r.state.selected).toBe("job-b");
    expect(r.state.scroll).toBe(0);
    expect(r.state.input).toBe("");
    expect(r.effects).toEqual([]);
  });

  it("x twice stops; x, down, x does not", () => {
    const s: WatchState = { ...initialState(), selected: "job-a" };
    const first = reduce(s, { name: "char", ch: "x" }, ctx);
    expect(first.state.confirmStop).toBe("job-a");
    expect(first.effects).toEqual([]);
    const second = reduce(first.state, { name: "char", ch: "x" }, ctx);
    expect(second.effects).toEqual([{ type: "stop", jobId: "job-a" }]);
    expect(second.state.confirmStop).toBeUndefined();

    const again = reduce(s, { name: "char", ch: "x" }, ctx);
    const moved = reduce(again.state, { name: "down" }, ctx);
    expect(moved.state.confirmStop).toBeUndefined();
    expect(moved.state.selected).toBe("job-b");
    const xAgain = reduce(moved.state, { name: "char", ch: "x" }, ctx);
    expect(xAgain.effects).toEqual([]);
    expect(xAgain.state.confirmStop).toBe("job-b");
  });

  it("any other key cancels the stop confirmation", () => {
    const s: WatchState = { ...initialState(), selected: "job-a" };
    const first = reduce(s, { name: "char", ch: "x" }, ctx);
    const cancelled = reduce(first.state, { name: "up" }, ctx);
    expect(cancelled.state.confirmStop).toBeUndefined();
    const second = reduce(cancelled.state, { name: "char", ch: "x" }, ctx);
    expect(second.effects).toEqual([]);
  });

  it("q and ctrl-c quit; ctrl-c is interrupted", () => {
    const s = initialState();
    expect(reduce(s, { name: "char", ch: "q" }, ctx).effects).toEqual([
      { type: "quit", interrupted: false },
    ]);
    expect(reduce(s, { name: "ctrl-c" }, ctx).effects).toEqual([
      { type: "quit", interrupted: true },
    ]);
  });
});

describe("reduce view screen", () => {
  it("q and x are typing in the view", () => {
    let s = viewState();
    for (const ch of ["q", "x"]) {
      const r = reduce(s, { name: "char", ch }, ctx);
      expect(r.effects).toEqual([]);
      expect(r.state.input).toBe(s.input + ch);
      s = r.state;
    }
    expect(s.input).toBe("qx");
    expect(s.screen).toBe("view");
  });

  it("a paste then enter sends one message with both lines", () => {
    const feed = createKeyParser();
    let s = viewState();
    for (const key of [...feed("\x1b[200~a\r\nb"), ...feed("\x1b[201~")]) {
      const r = reduce(s, key, ctx);
      expect(r.effects).toEqual([]);
      s = r.state;
    }
    expect(s.input).toBe("a\nb");
    const sent = reduce(s, { name: "enter" }, ctx);
    expect(sent.effects).toEqual([{ type: "send", jobId: "job-a", text: "a\nb" }]);
    expect(sent.state.input).toBe("");
  });

  it("enter does not send a blank input", () => {
    const r = reduce(viewState({ input: "   " }), { name: "enter" }, ctx);
    expect(r.effects).toEqual([]);
    expect(r.state.input).toBe("   ");
  });

  it("backspace removes the last character", () => {
    let r = reduce(viewState({ input: "ab" }), { name: "backspace" }, ctx);
    expect(r.state.input).toBe("a");
    r = reduce(viewState({ input: "" }), { name: "backspace" }, ctx);
    expect(r.state.input).toBe("");
  });

  it("ctrl-x twice stops; anything else cancels", () => {
    const s = viewState();
    const first = reduce(s, { name: "ctrl-x" }, ctx);
    expect(first.state.confirmStop).toBe("job-a");
    expect(first.effects).toEqual([]);
    const second = reduce(first.state, { name: "ctrl-x" }, ctx);
    expect(second.effects).toEqual([{ type: "stop", jobId: "job-a" }]);

    const typed = reduce(first.state, { name: "char", ch: "a" }, ctx);
    expect(typed.state.confirmStop).toBeUndefined();
    const third = reduce(typed.state, { name: "ctrl-x" }, ctx);
    expect(third.effects).toEqual([]);
  });

  it("ctrl-o toggles expanded", () => {
    let r = reduce(viewState(), { name: "ctrl-o" }, ctx);
    expect(r.state.expanded).toBe(true);
    r = reduce(r.state, { name: "ctrl-o" }, ctx);
    expect(r.state.expanded).toBe(false);
  });

  it("escape returns to the list and clears the input", () => {
    const s = viewState({ input: "draft", expanded: true, scroll: 4 });
    const r = reduce(s, { name: "escape" }, ctx);
    expect(r.state.screen).toBe("list");
    expect(r.state.selected).toBe("job-a");
    expect(r.state.input).toBe("");
    expect(r.state.scroll).toBe(0);
    expect(r.state.expanded).toBe(false);
  });

  it("scrolls up and down with arrows and paging, clamped at zero", () => {
    let r = reduce(viewState(), { name: "up" }, ctx);
    expect(r.state.scroll).toBe(1);
    r = reduce(r.state, { name: "pageup" }, ctx);
    expect(r.state.scroll).toBe(4);
    r = reduce(r.state, { name: "pagedown" }, ctx);
    expect(r.state.scroll).toBe(1);
    r = reduce(r.state, { name: "down" }, ctx);
    expect(r.state.scroll).toBe(0);
    r = reduce(r.state, { name: "down" }, ctx);
    expect(r.state.scroll).toBe(0);
    r = reduce(viewState({ scroll: 1 }), { name: "pagedown" }, ctx);
    expect(r.state.scroll).toBe(0);
  });

  it("ctrl-c quits from the view", () => {
    const r = reduce(viewState(), { name: "ctrl-c" }, ctx);
    expect(r.effects).toEqual([{ type: "quit", interrupted: true }]);
  });
});

describe("syncSelection", () => {
  it("moves selection to a neighbour when the selected job leaves the list", () => {
    const s: WatchState = { ...initialState(), selected: "b" };
    const next = syncSelection(s, ["a", "c"], ["a", "b", "c"]);
    expect(next.selected).toBe("c");
  });

  it("keeps the selection when it is still present", () => {
    const s: WatchState = { ...initialState(), selected: "b" };
    expect(syncSelection(s, ["a", "b"], ["a", "b"]).selected).toBe("b");
  });

  it("selects a neighbour at either end and clears when the list empties", () => {
    const s: WatchState = { ...initialState(), selected: "a" };
    expect(syncSelection(s, ["b", "c"], ["a", "b", "c"]).selected).toBe("b");
    const last: WatchState = { ...initialState(), selected: "c" };
    expect(syncSelection(last, ["a", "b"], ["a", "b", "c"]).selected).toBe("b");
    expect(syncSelection(s, [], ["a"]).selected).toBeUndefined();
  });

  it("does not change the selection while the opened view is active", () => {
    const s = viewState({ selected: "b" });
    expect(syncSelection(s, ["a", "c"], ["a", "b", "c"]).selected).toBe("b");
    expect(syncSelection(s, [], ["a", "b", "c"]).selected).toBe("b");
  });

  it("selects the first job when nothing was selected", () => {
    const s = initialState();
    expect(syncSelection(s, ["a", "b"], []).selected).toBe("a");
  });
});
