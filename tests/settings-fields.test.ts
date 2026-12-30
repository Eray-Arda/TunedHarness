import { describe, expect, it } from "vitest";
import {
  checkReduce,
  checkView,
  cleanSecret,
  editText,
  editSecret,
  initialPick,
  maskedLine,
  pickItems,
  pickReduce,
  pickView,
  textLine,
  type TextField,
} from "../src/settings/fields.js";
import { displayWidth } from "../src/text.js";
import { renderLine } from "../src/watch-format.js";
import type { Key } from "../src/watch-state.js";

const ch = (c: string): Key => ({ name: "char", ch: c });
const enter: Key = { name: "enter" };
const escape: Key = { name: "escape" };
const up: Key = { name: "up" };
const down: Key = { name: "down" };
const space: Key = { name: "char", ch: " " };
const backspace: Key = { name: "backspace" };
const paste = (text: string): Key => ({ name: "paste", text });
const tab: Key = { name: "tab" };

describe("editText", () => {
  it("appends typed characters and pastes, dropping line breaks to spaces", () => {
    let f: TextField = { text: "ab" };
    f = editText(f, ch("c"))!;
    expect(f.text).toBe("abc");
    f = editText(f, paste("d\ne"))!;
    expect(f.text).toBe("abcd e");
  });

  it("deletes with backspace and ignores keys it does not use", () => {
    let f: TextField = { text: "abc" };
    f = editText(f, backspace)!;
    expect(f.text).toBe("ab");
    expect(editText(f, enter)).toBeUndefined();
    expect(editText(f, escape)).toBeUndefined();
    expect(editText(f, up)).toBeUndefined();
    expect(editText(f, tab)).toBeUndefined();
  });

  it("clears the field error when edited", () => {
    const f: TextField = { text: "x", error: "bad" };
    const next = editText(f, ch("y"))!;
    expect(next.error).toBeUndefined();
    expect(next.text).toBe("xy");
  });
});

describe("editSecret", () => {
  it("drops line breaks and surrounding whitespace from a paste instead of turning them into spaces", () => {
    let f: TextField = { text: "ab" };
    f = editSecret(f, paste("cd\nef"))!;
    expect(f.text).toBe("abcdef"); // no space inside, unlike editText
    f = editSecret(f, paste("\n gh \n"))!;
    expect(f.text).toBe("abcdefgh");
  });

  it("behaves like editText for characters and backspace, and clears the error", () => {
    let f: TextField = { text: "ab", error: "bad" };
    f = editSecret(f, ch("c"))!;
    expect(f.text).toBe("abc");
    expect(f.error).toBeUndefined();
    f = editSecret(f, backspace)!;
    expect(f.text).toBe("ab");
    expect(editSecret(f, enter)).toBeUndefined();
    expect(editSecret(f, escape)).toBeUndefined();
    expect(editSecret(f, up)).toBeUndefined();
  });

  it("leaves a paste of only line breaks unchanged", () => {
    const f: TextField = { text: "ab" };
    const next = editSecret(f, paste("\n\r\n"))!;
    expect(next.text).toBe("ab");
  });
});

describe("cleanSecret", () => {
  it("trims surrounding whitespace and drops line breaks", () => {
    expect(cleanSecret(" abc\n")).toBe("abc");
    expect(cleanSecret("  abc  ")).toBe("abc");
    expect(cleanSecret("ab\ncd")).toBe("abcd");
    expect(cleanSecret(" a\r\nb ")).toBe("ab");
  });

  it("keeps inner spaces", () => {
    expect(cleanSecret("a b")).toBe("a b");
  });
});

describe("maskedLine", () => {
  it("shows one bullet per character and never the value", () => {
    const line = maskedLine("Key: ", "secret", 40);
    const text = renderLine(line, 40, false);
    expect(text).toContain("Key: ");
    expect(text).toContain("•".repeat(6));
    expect(text).not.toContain("secret");
  });

  it("caps the bullets at 12", () => {
    const line = maskedLine("Key: ", "abcdefghijklmno", 40);
    const text = renderLine(line, 40, false);
    expect(text).toContain("•".repeat(12));
    expect(text).not.toContain("abcdefghijklmno");
    expect(text).not.toContain("abcdefghijkl");
  });

  it("never renders wider than the given width", () => {
    const line = maskedLine("Key: ", "abcdefghijklmnopqrstuvwxyz", 10);
    expect(displayWidth(renderLine(line, 10, false))).toBeLessThanOrEqual(10);
  });

  it("passes the label through safeText", () => {
    const line = maskedLine("Key\u0007: ", "secret", 40);
    const text = renderLine(line, 40, false);
    expect(text).toContain("Key: ");
    expect(text).not.toContain("\u0007");
  });
});

describe("pick list", () => {
  it("filters as the user types and resets the cursor to the top", () => {
    let p = initialPick();
    p = pickReduce(p, ch("a"), ["abc", "abd", "xyz"]).pick;
    expect(p.filter).toBe("a");
    expect(p.cursor).toBe(0);
    expect(pickItems(p, ["abc", "abd", "xyz"])).toEqual(["abc", "abd"]);
  });

  it("moves the cursor with arrows and clamps at the ends", () => {
    let p = initialPick();
    p = pickReduce(p, down, ["a", "b", "c"]).pick;
    expect(p.cursor).toBe(1);
    p = pickReduce(p, down, ["a", "b", "c"]).pick;
    p = pickReduce(p, down, ["a", "b", "c"]).pick;
    expect(p.cursor).toBe(2);
    p = pickReduce(p, up, ["a", "b", "c"]).pick;
    expect(p.cursor).toBe(1);
    p = { filter: "", cursor: 0 };
    p = pickReduce(p, up, ["a", "b", "c"]).pick;
    expect(p.cursor).toBe(0);
  });

  it("chooses the highlighted item on enter", () => {
    let p = initialPick();
    p = pickReduce(p, down, ["a", "b", "c"]).pick;
    const r = pickReduce(p, enter, ["a", "b", "c"]);
    expect(r.chosen).toBe("b");
  });

  it("widens the filter with backspace", () => {
    let p = { filter: "ab", cursor: 0 };
    p = pickReduce(p, backspace, ["abc"]).pick;
    expect(p.filter).toBe("a");
  });

  it("renders the filter line and the matches within the size", () => {
    const p = { filter: "", cursor: 0 };
    const lines = pickView(p, ["alpha", "beta"], { width: 20, height: 5 });
    const text = lines.map((l) => renderLine(l, 20, false)).join("\n");
    expect(text).toContain("alpha");
    expect(text).toContain("beta");
    expect(lines.length).toBeLessThanOrEqual(5);
    for (const l of lines) expect(displayWidth(renderLine(l, 20, false))).toBeLessThanOrEqual(20);
  });

  it("scrolls a long list and marks the cursor", () => {
    const items = Array.from({ length: 50 }, (_, i) => `item-${i}`);
    const p = { filter: "", cursor: 30 };
    const lines = pickView(p, items, { width: 30, height: 6 });
    const text = lines.map((l) => renderLine(l, 30, false)).join("\n");
    expect(text).toContain("item-30");
    expect(lines.length).toBeLessThanOrEqual(6);
  });

  it("passes item and filter text through safeText", () => {
    const p = { filter: "be\u0007ta", cursor: 0 };
    const lines = pickView(p, ["be\u0007ta"], { width: 30, height: 5 });
    const text = lines.map((l) => renderLine(l, 30, false)).join("\n");
    expect(text).not.toContain("\u0007");
    expect(text).toContain("beta");
  });
});

describe("check list", () => {
  it("toggles the highlighted item with space", () => {
    const r = checkReduce([], 0, space, ["a", "b"]);
    expect(r.ticked).toEqual(["a"]);
    const r2 = checkReduce(["a"], 0, space, ["a", "b"]);
    expect(r2.ticked).toEqual([]);
  });

  it("moves the cursor with arrows and clamps", () => {
    let r = checkReduce([], 0, down, ["a", "b", "c"]);
    expect(r.cursor).toBe(1);
    r = checkReduce([], 2, down, ["a", "b", "c"]);
    expect(r.cursor).toBe(2);
    r = checkReduce([], 0, up, ["a", "b", "c"]);
    expect(r.cursor).toBe(0);
  });

  it("leaves other keys unchanged", () => {
    const r = checkReduce(["a"], 1, enter, ["a", "b"]);
    expect(r.ticked).toEqual(["a"]);
    expect(r.cursor).toBe(1);
  });

  it("renders a checkbox line per item within the width", () => {
    const lines = checkView(["a"], 1, ["a", "bb"], 20);
    const text = lines.map((l) => renderLine(l, 20, false)).join("\n");
    expect(text).toContain("[x] a");
    expect(text).toContain("[ ] bb");
    for (const l of lines) expect(displayWidth(renderLine(l, 20, false))).toBeLessThanOrEqual(20);
  });

  it("passes item text through safeText", () => {
    const lines = checkView([], 0, ["a\u0007b"], 20);
    const text = lines.map((l) => renderLine(l, 20, false)).join("\n");
    expect(text).not.toContain("\u0007");
    expect(text).toContain("[ ] ab");
  });
});

describe("textLine", () => {
  const text = (line: ReturnType<typeof textLine>): string => line.map((s) => s.text).join("");

  it("shows the label dimmed, the whole text and the insertion mark when all fit", () => {
    const line = textLine("time limit", "45", 40);
    expect(text(line)).toBe("time limit 45▏");
    expect(line[0]!.style).toBe("dim"); // the label is dimmed
    expect(line[line.length - 1]!.style).toBe("accent"); // the mark invites typing
  });

  it("shows the insertion mark in an empty field, so typing is invited", () => {
    const line = textLine("time limit", "", 40);
    expect(text(line)).toBe("time limit ▏");
    expect(line[line.length - 1]!.style).toBe("accent");
  });

  it("passes the label and text through safeText", () => {
    const line = textLine("ti\u0007me", "va\u0007lue", 40);
    expect(text(line)).not.toContain("\u0007");
    expect(text(line)).toContain("time");
    expect(text(line)).toContain("value");
  });

  it("shows the END of a text that does not fit, with a leading ellipsis", () => {
    const line = textLine("cmd", "aaaaaaaaaaaaaaaaaaaaZZZZ", 12);
    expect(displayWidth(text(line))).toBeLessThanOrEqual(12);
    expect(text(line)).toContain("…");
    expect(text(line).endsWith("ZZZZ▏")).toBe(true); // the end, where typing happens, is kept
    expect(text(line)).not.toContain("aaaa"); // the front is cut off
  });

  it("never renders wider than the width, counting wide characters", () => {
    const line = textLine("label", "中中中中中中", 8);
    expect(displayWidth(text(line))).toBeLessThanOrEqual(8);
  });

  it("shows just the text when there is no label", () => {
    const line = textLine("", "abc", 40);
    expect(text(line)).toBe("abc▏");
  });
});
