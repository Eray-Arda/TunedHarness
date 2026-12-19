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

function st(over: Partial<WatchState> = {}): WatchState {
  return { ...initialState(), selected: "job-a", open: true, ...over };
}

describe("parseKeys", () => {
  it("parses arrows, paging, enter, backspace, esc, tab and ctrl keys", () => {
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

  it("parses tab and shift-tab", () => {
    expect(parseKeys("\t")).toEqual([{ name: "tab" }]);
    expect(parseKeys("\x1b[Z")).toEqual([{ name: "shift-tab" }]);
    expect(parseKeys("\t\x1b[Z")).toEqual([{ name: "tab" }, { name: "shift-tab" }]);
  });

  it("keeps tab and shift-tab split across chunks", () => {
    const feed = createKeyParser();
    expect(feed("\x1b[")).toEqual([]);
    expect(feed("Z")).toEqual([{ name: "shift-tab" }]);
    expect(feed("\x1b")).toEqual([{ name: "escape" }]);
    expect(feed("\t")).toEqual([{ name: "tab" }]);
    expect(feed("\x1b[Z")).toEqual([{ name: "shift-tab" }]);
  });

  it("consumes unrecognised escape sequences whole without producing chars", () => {
    expect(parseKeys("\x1b[1;5A\x1b[3~x")).toEqual([{ name: "char", ch: "x" }]);
  });

  it("parses SGR mouse press, release and wheel events without typing them as text", () => {
    expect(parseKeys("\x1b[<0;12;5M\x1b[<0;12;5m\x1b[<64;1;2M")).toEqual([
      { name: "mouse", button: 0, x: 12, y: 5, press: true },
      { name: "mouse", button: 0, x: 12, y: 5, press: false },
      { name: "mouse", button: 64, x: 1, y: 2, press: true },
    ]);
    expect(parseKeys("\x1b[<0;12;5Mx")).toEqual([
      { name: "mouse", button: 0, x: 12, y: 5, press: true },
      { name: "char", ch: "x" },
    ]);
  });

  it("keeps a mouse sequence split across chunks as one mouse key", () => {
    const feed = createKeyParser();
    expect(feed("\x1b[<0;12")).toEqual([]);
    expect(feed(";5M")).toEqual([{ name: "mouse", button: 0, x: 12, y: 5, press: true }]);
    expect(feed("x")).toEqual([{ name: "char", ch: "x" }]);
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

describe("reduce one-screen helpers", () => {
  it("starts with no selection, no drafts and scroll at zero", () => {
    expect(initialState()).toEqual({ scroll: 0, open: false, expanded: false, drafts: {} });
  });

  it("in the list, arrows move the selection without opening it, stopping at the ends", () => {
    const list = st({ open: false });
    let r = reduce(list, { name: "down" }, ctx);
    expect(r.state.selected).toBe("job-b");
    expect(r.state.open).toBe(false);
    r = reduce(r.state, { name: "down" }, ctx);
    expect(r.state.selected).toBe("job-c");
    r = reduce(r.state, { name: "down" }, ctx);
    expect(r.state.selected).toBe("job-c");
    r = reduce(r.state, { name: "up" }, ctx);
    expect(r.state.selected).toBe("job-b");
    expect(reduce(list, { name: "up" }, ctx).state.selected).toBe("job-a");
    expect(reduce(st({ open: false, selected: undefined }), { name: "down" }, ctx).state.selected).toBe("job-a");
  });

  it("tab does nothing in the list", () => {
    expect(reduce(st({ open: false }), { name: "tab" }, ctx).state).toEqual(st({ open: false }));
  });

  it("tab toggles interrupt mode in the open message box and enter sends with it", () => {
    const on = reduce(st({ drafts: { "job-a": "hi" } }), { name: "tab" }, ctx);
    expect(on.state.interrupt).toBe(true);
    expect(on.effects).toEqual([]);
    const sent = reduce(on.state, { name: "enter" }, ctx);
    expect(sent.effects).toEqual([{ type: "send", jobId: "job-a", text: "hi", interrupt: true }]);
    expect(sent.state.interrupt).toBeUndefined();
    expect(sent.state.drafts).toEqual({});
    const off = reduce(on.state, { name: "tab" }, ctx);
    expect(off.state).toEqual(st({ drafts: { "job-a": "hi" } }));
  });

  it("opening or closing the message box resets the mode to queue", () => {
    const opened = reduce(st({ open: false, interrupt: true }), { name: "enter" }, ctx);
    expect(opened.state.open).toBe(true);
    expect(opened.state.interrupt).toBeUndefined();
    const back = reduce(st({ interrupt: true }), { name: "escape" }, ctx);
    expect(back.state.open).toBe(false);
    expect(back.state.interrupt).toBeUndefined();
  });

  it("enter opens the selected helper and escape returns to the list", () => {
    const opened = reduce(st({ open: false, scroll: 7 }), { name: "enter" }, ctx);
    expect(opened.state.open).toBe(true);
    expect(opened.state.scroll).toBe(0);
    expect(opened.effects).toEqual([]);
    const back = reduce({ ...opened.state, scroll: 3 }, { name: "escape" }, ctx);
    expect(back.state.open).toBe(false);
    expect(back.state.scroll).toBe(0);
    expect(back.effects).toEqual([]);
    expect(reduce(st({ open: false, selected: undefined }), { name: "enter" }, ctx).state.open).toBe(false);
  });

  it("the list ignores typing, so no draft is written there", () => {
    const r = reduce(st({ open: false }), { name: "char", ch: "q" }, ctx);
    expect(r.state.drafts).toEqual({});
    expect(r.effects).toEqual([]);
  });

  it("keeps a draft per helper, so a send always goes to the helper whose draft is shown", () => {
    let s = st();
    for (const ch of "one") s = reduce(s, { name: "char", ch }, ctx).state;
    for (const k of ["escape", "down", "enter"] as const) s = reduce(s, { name: k }, ctx).state;
    for (const ch of "two") s = reduce(s, { name: "char", ch }, ctx).state;
    expect(s.drafts).toEqual({ "job-a": "one", "job-b": "two" });

    const sentB = reduce(s, { name: "enter" }, ctx);
    expect(sentB.effects).toEqual([{ type: "send", jobId: "job-b", text: "two" }]);
    expect(sentB.state.drafts["job-b"]).toBeUndefined();
    expect(sentB.state.drafts["job-a"]).toBe("one");

    let back = sentB.state;
    for (const k of ["escape", "up", "enter"] as const) back = reduce(back, { name: k }, ctx).state;
    expect(back.selected).toBe("job-a");
    const sentA = reduce(back, { name: "enter" }, ctx);
    expect(sentA.effects).toEqual([{ type: "send", jobId: "job-a", text: "one" }]);
    expect(sentA.state.drafts).toEqual({});
  });

  it("q, x and typing edit the selected helper's draft without quitting", () => {
    let s = st();
    for (const ch of "qx") {
      const r = reduce(s, { name: "char", ch }, ctx);
      expect(r.effects).toEqual([]);
      s = r.state;
    }
    expect(s.drafts["job-a"]).toBe("qx");
    expect(s.selected).toBe("job-a");
  });

  it("a paste then enter sends one message with both lines", () => {
    const feed = createKeyParser();
    let s = st();
    for (const key of [...feed("\x1b[200~a\r\nb"), ...feed("\x1b[201~")]) {
      const r = reduce(s, key, ctx);
      expect(r.effects).toEqual([]);
      s = r.state;
    }
    expect(s.drafts["job-a"]).toBe("a\nb");
    const sent = reduce(s, { name: "enter" }, ctx);
    expect(sent.effects).toEqual([{ type: "send", jobId: "job-a", text: "a\nb" }]);
    expect(sent.state.drafts["job-a"]).toBeUndefined();
  });

  it("enter does not send a blank input", () => {
    const r = reduce(st({ drafts: { "job-a": "   " } }), { name: "enter" }, ctx);
    expect(r.effects).toEqual([]);
    expect(r.state.drafts["job-a"]).toBe("   ");
  });

  it("backspace removes the last character of the selected draft", () => {
    let r = reduce(st({ drafts: { "job-a": "ab" } }), { name: "backspace" }, ctx);
    expect(r.state.drafts["job-a"]).toBe("a");
    r = reduce(st(), { name: "backspace" }, ctx);
    expect(r.state.drafts).toEqual({});
  });

  it("ctrl-x twice stops the selected helper; anything else cancels", () => {
    const s = st();
    const first = reduce(s, { name: "ctrl-x" }, ctx);
    expect(first.state.confirmStop).toBe("job-a");
    expect(first.effects).toEqual([]);
    const second = reduce(first.state, { name: "ctrl-x" }, ctx);
    expect(second.effects).toEqual([{ type: "stop", jobId: "job-a" }]);
    expect(second.state.confirmStop).toBeUndefined();

    const typed = reduce(first.state, { name: "char", ch: "a" }, ctx);
    expect(typed.state.confirmStop).toBeUndefined();
    expect(reduce(typed.state, { name: "ctrl-x" }, ctx).effects).toEqual([]);

    let switched = { state: first.state, effects: [] as unknown[] };
    for (const k of ["escape", "escape", "down"] as const) switched = reduce(switched.state, { name: k }, ctx);
    expect(switched.state.confirmStop).toBeUndefined();
    const xAgain = reduce(switched.state, { name: "ctrl-x" }, ctx);
    expect(xAgain.effects).toEqual([]);
    expect(xAgain.state.confirmStop).toBe("job-b");
  });

  it("ctrl-o toggles expanded", () => {
    let r = reduce(st(), { name: "ctrl-o" }, ctx);
    expect(r.state.expanded).toBe(true);
    r = reduce(r.state, { name: "ctrl-o" }, ctx);
    expect(r.state.expanded).toBe(false);
  });

  it("escape cancels a pending stop first, then goes back to the list keeping drafts, then quits", () => {
    const pending = reduce(st(), { name: "ctrl-x" }, ctx).state;
    const cancelled = reduce(pending, { name: "escape" }, ctx);
    expect(cancelled.effects).toEqual([]);
    expect(cancelled.state.confirmStop).toBeUndefined();
    expect(cancelled.state.selected).toBe("job-a");
    expect(cancelled.state.open).toBe(true);

    const withDraft = st({ drafts: { "job-a": "draft", "job-b": "other" } });
    const back = reduce(withDraft, { name: "escape" }, ctx);
    expect(back.effects).toEqual([]);
    expect(back.state.open).toBe(false);
    expect(back.state.drafts).toEqual({ "job-a": "draft", "job-b": "other" });

    const quit = reduce(back.state, { name: "escape" }, ctx);
    expect(quit.effects).toEqual([{ type: "quit", interrupted: false }]);
    expect(reduce(st({ open: false, confirmStop: "job-a" }), { name: "escape" }, ctx).effects).toEqual([]);
  });

  it("scrolls up and down with arrows and paging, clamped at zero", () => {
    let r = reduce(st(), { name: "up" }, ctx);
    expect(r.state.scroll).toBe(1);
    r = reduce(r.state, { name: "pageup" }, ctx);
    expect(r.state.scroll).toBe(4);
    r = reduce(r.state, { name: "pagedown" }, ctx);
    expect(r.state.scroll).toBe(1);
    r = reduce(r.state, { name: "down" }, ctx);
    expect(r.state.scroll).toBe(0);
    r = reduce(r.state, { name: "down" }, ctx);
    expect(r.state.scroll).toBe(0);
    r = reduce(st({ scroll: 1 }), { name: "pagedown" }, ctx);
    expect(r.state.scroll).toBe(0);
  });

  it("ctrl-c quits interrupted", () => {
    const r = reduce(st({ drafts: { "job-a": "draft" } }), { name: "ctrl-c" }, ctx);
    expect(r.effects).toEqual([{ type: "quit", interrupted: true }]);
  });
});

describe("syncSelection", () => {
  it("keeps the selection while the job record exists, even when it is not shown", () => {
    const s = st({ selected: "b" });
    expect(syncSelection(s, ["a", "c"], ["a", "b", "c"], ["a", "b", "c"]).selected).toBe("b");
    expect(syncSelection(s, [], ["a", "b"], ["a", "b"]).selected).toBe("b");
  });

  it("moves selection to a neighbour when the selected job record is gone", () => {
    const s = st({ selected: "b" });
    expect(syncSelection(s, ["a", "c"], ["a", "b", "c"], ["a", "c"]).selected).toBe("c");
    const a = st({ selected: "a" });
    expect(syncSelection(a, ["b", "c"], ["a", "b", "c"], ["b", "c"]).selected).toBe("b");
    const c = st({ selected: "c" });
    expect(syncSelection(c, ["a", "b"], ["a", "b", "c"], ["a", "b"]).selected).toBe("b");
  });

  it("clears the selection when every job record is gone", () => {
    const s = st({ selected: "b" });
    expect(syncSelection(s, [], ["a", "b"], []).selected).toBeUndefined();
  });

  it("first selection is the first running job, else the first shown", () => {
    const s = initialState();
    expect(syncSelection(s, ["a", "b"], [], ["a", "b"], "b").selected).toBe("b");
    expect(syncSelection(s, ["a", "b"], [], ["a", "b"]).selected).toBe("a");
    expect(syncSelection(s, ["a", "b"], [], ["a", "b"], "zzz").selected).toBe("a");
  });

  it("does not change a selection that is still present", () => {
    const s = st({ selected: "a" });
    expect(syncSelection(s, ["a", "b"], ["a", "b"], ["a", "b"], "b")).toBe(s);
  });
});
