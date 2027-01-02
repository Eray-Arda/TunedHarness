import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { configSchema, type HarnessConfig } from "../src/config.js";
import { limitsRows, limitsTab, NOTIFY_EVENTS, type LimitsState } from "../src/settings/tab-limits.js";
import { displayWidth } from "../src/text.js";
import { runSettings } from "../src/settings/app.js";
import type { Effect, SettingsData } from "../src/settings/types.js";
import type { Line } from "../src/watch-format.js";
import type { Key } from "../src/watch-state.js";

const ch = (c: string): Key => ({ name: "char", ch: c });
const enter: Key = { name: "enter" };
const up: Key = { name: "up" };
const down: Key = { name: "down" };
const space: Key = { name: "char", ch: " " };
const backspace: Key = { name: "backspace" };

/** Row indexes into `limitsRows`, for readable navigation in the tests. */
const ROW = {
  maxParallel: 0,
  timeoutMinutes: 1,
  stallMinutes: 2,
  maxTurns: 3,
  maxBudgetUsd: 4,
  web: 5,
  allowedDomains: 6,
  allowLocalBinding: 7,
  verifyCommand: 8,
  verifyTimeout: 9,
  verifyPreMerge: 10,
  verifyPostMerge: 11,
  verifySecondRun: 12,
  verifyCache: 13,
  detectTests: 14,
  notifyCommand: 15,
  notifyOn: 16,
  notifyTimeout: 17,
  setup: 18,
  teardown: 19,
  link: 20,
  copy: 21,
  retainDays: 22,
  mode: 23,
} as const;

/** Build SettingsData whose `config` is the schema's effective view of `rawRepo`. */
function makeData(rawRepo: unknown, overrides: Partial<SettingsData> = {}): SettingsData {
  const config = configSchema.parse(rawRepo) as unknown as HarnessConfig;
  return {
    repoRoot: "/repo",
    repoName: "repo",
    models: [],
    roles: [],
    servers: [],
    keys: [],
    rawRepo,
    rawShared: {},
    config,
    ...overrides,
  };
}

function press(state: LimitsState, key: Key, data: SettingsData): LimitsState {
  return limitsTab.reduce(state, key, data).state;
}

function moveTo(state: LimitsState, target: number, data: SettingsData): LimitsState {
  let s = state;
  while (s.cursor < target) s = press(s, down, data);
  while (s.cursor > target) s = press(s, up, data);
  return s;
}

/** Open the row at `rowIndex` (move the cursor there, then enter) and return the result. */
function openRow(rowIndex: number, data: SettingsData): { state: LimitsState; effects: Effect[] } {
  const state = moveTo(limitsTab.init(data), rowIndex, data);
  return limitsTab.reduce(state, enter, data);
}

const textOf = (lines: Line[]): string => lines.map((l) => l.map((s) => s.text).join("")).join("\n");
const viewText = (state: LimitsState, data: SettingsData, width: number, height: number): string =>
  textOf(limitsTab.view(state, data, { width, height }));

// ---------------------------------------------------------------------------
// Coverage: the table covers every scalar key of the config schema.
// ---------------------------------------------------------------------------

/** The object shape of a schema, however this zod build stores it, or undefined for a leaf. */
function getShape(schema: unknown): Record<string, unknown> | undefined {
  const s = schema as Record<string, unknown>;
  const def = s._def as Record<string, unknown> | undefined;
  // Call methods with their receiver so `this` survives the loose cast.
  if (typeof s.shape === "function") return (s.shape as () => Record<string, unknown>).call(s);
  if (def && typeof def.shape === "function") return (def.shape as () => Record<string, unknown>).call(def);
  if (def && typeof def.shape === "object" && def.shape !== null) return def.shape as Record<string, unknown>;
  if (typeof s.shape === "object" && s.shape !== null) return s.shape as Record<string, unknown>;
  return undefined;
}

/**
 * The wrapped schema of an optional/default/nullable, or undefined for a leaf: only
 * `_def.innerType`. Zod 4's arrays also have an `unwrap()` (returning the element), so the
 * fallback must not be used here or the walk steps past the array.
 */
function getInner(schema: unknown): unknown {
  const s = schema as Record<string, unknown>;
  const def = s._def as Record<string, unknown> | undefined;
  if (def && "innerType" in def) return def.innerType;
  return undefined;
}

/**
 * Walk a zod schema to its leaf paths: descend into object shapes, unwrap optional/default/
 * nullable, and treat everything else (string, number, boolean, enum, array, record, transform)
 * as a leaf key. Throws nothing: an unknown shape becomes a leaf, so a new key still shows up.
 */
function leafPaths(schema: unknown): string[][] {
  if (schema === null || schema === undefined) return [[]];
  const shape = getShape(schema);
  if (shape !== undefined) {
    return Object.entries(shape).flatMap(([key, child]) => leafPaths(child).map((p) => [key, ...p]));
  }
  const inner = getInner(schema);
  if (inner !== undefined) return leafPaths(inner);
  return [[]];
}

/** The element schema of an array: zod 4 stores it as `_def.element`. */
function arrayElementOf(schema: unknown): unknown {
  const s = schema as Record<string, unknown>;
  const def = s._def as Record<string, unknown> | undefined;
  if (def && typeof def.element === "object" && def.element !== null) return def.element;
  return undefined;
}

/** The values of an enum schema: zod 4 exposes them as `.options`. */
function enumValuesOf(schema: unknown): string[] {
  const s = schema as Record<string, unknown>;
  if (Array.isArray(s.options)) return (s.options as unknown[]).map(String);
  return [];
}

/** Unwrap optional/default/nullable layers until no inner schema is left. */
function unwrapInner(schema: unknown): unknown {
  let current = schema;
  while (current !== null && current !== undefined) {
    const inner = getInner(current);
    if (inner === undefined) break;
    current = inner;
  }
  return current;
}

/**
 * The `notify.on` enum values, read straight from the config schema. The key is an array inside a
 * default inside an optional, so each layer is unwrapped before the next one is taken.
 */
function schemaNotifyOnValues(): string[] {
  const notifyObj = unwrapInner(getShape(configSchema)?.notify); // optional -> object
  if (notifyObj === undefined) return [];
  const onSchema = unwrapInner(getShape(notifyObj)?.on); // default -> array
  if (onSchema === undefined) return [];
  return enumValuesOf(arrayElementOf(onSchema));
}

describe("coverage", () => {
  it("covers every scalar key of the config schema outside roles, profiles and mcpServers", () => {
    const excluded = new Set(["roles", "profiles", "helper.mcpServers"]);
    const schemaPaths = leafPaths(configSchema)
      .map((p) => p.join("."))
      .filter((p) => !excluded.has(p));
    const tablePaths = limitsRows.filter((r) => r.kind !== "mode").map((r) => r.path.join("."));
    // The walker found the keys, and the table matches them exactly: a config key added later is
    // absent from the table and fails this.
    expect(schemaPaths).toContain("maxParallel");
    expect(schemaPaths.length).toBe(tablePaths.length);
    expect(new Set(schemaPaths)).toEqual(new Set(tablePaths));
  });

  it("lists the mode row last and marks the unsandboxed commands", () => {
    expect(limitsRows[limitsRows.length - 1]!.kind).toBe("mode");
    const unsandboxed = limitsRows.filter((r) => r.unsandboxed === true).map((r) => r.path.join("."));
    expect(unsandboxed).toEqual(["notify.command", "worktree.teardown"]);
  });

  it("NOTIFY_EVENTS equals the notify.on enum in the config schema", () => {
    const schemaValues = schemaNotifyOnValues();
    // The walker found the enum; if it did not, this fails loudly rather than passing vacuously.
    expect(schemaValues.length).toBeGreaterThan(0);
    expect([...NOTIFY_EVENTS]).toEqual(schemaValues);
  });
});

// ---------------------------------------------------------------------------
// The list: effective values, defaults, "set a command first", sandbox marks.
// ---------------------------------------------------------------------------

describe("the limits list", () => {
  it("shows the effective value and marks defaults", () => {
    // timeoutMinutes is set (45); maxParallel, stallMinutes, web and allowLocalBinding are unset
    // and fall back to their schema defaults; maxTurns has no default.
    const data = makeData({ helper: { timeoutMinutes: 45 } });
    const text = viewText(limitsTab.init(data), data, 100, 40);
    expect(text).toContain("45 minutes");
    expect(text).toContain("3 (default)"); // maxParallel
    expect(text).toContain("15 minutes (default)"); // stallMinutes
    expect(text).toContain("yes (default)"); // web
    expect(text).toContain("no (default)"); // allowLocalBinding
    expect(text).toContain("no cap"); // maxTurns, no default
    expect(text).not.toContain("45 minutes (default)"); // set, so not marked
  });

  it("shows unset values without a default as none or no cap", () => {
    const data = makeData({});
    const text = viewText(limitsTab.init(data), data, 100, 40);
    expect(text).toContain("no cap"); // maxTurns
    expect(text).toContain("none"); // budget cap, setup, teardown, days to keep, empty lists
  });

  it("marks lists and events that come from a default", () => {
    // notify.on is unset, so the events come from the schema default (all three).
    const data = makeData({ notify: { command: "echo hi" } });
    const text = viewText(limitsTab.init(data), data, 100, 40);
    expect(text).toContain("done, failed, stalled (default)");
    // allowed domains is unset and its default is the empty list.
    expect(text).toContain("none (default)");
  });

  it("says 'set a command first' for other verify and notify rows without a command", () => {
    const data = makeData({});
    const text = viewText(limitsTab.init(data), data, 100, 40);
    expect(text).toContain("set a command first");
    // Pressing enter on one of those rows shows the same message instead of opening a field.
    const opened = openRow(ROW.verifyTimeout, data);
    expect(opened.state.form).toBeUndefined();
    expect(opened.state.notice).toBe("set a command first");
    const notify = openRow(ROW.notifyOn, data);
    expect(notify.state.form).toBeUndefined();
    expect(notify.state.notice).toBe("set a command first");
  });

  it("says 'set a command first' for the verify bool rows without a verify section, on enter and space", () => {
    const data = makeData({});
    for (const row of [ROW.verifyPreMerge, ROW.verifyPostMerge, ROW.verifySecondRun, ROW.verifyCache]) {
      for (const key of [enter, space]) {
        const state = moveTo(limitsTab.init(data), row, data);
        const r = limitsTab.reduce(state, key, data);
        expect(r.effects).toEqual([]);
        expect(r.state.notice).toBe("set a command first");
        expect(r.state.cursor).toBe(row);
        expect(viewText(r.state, data, 100, 40)).toContain("set a command first");
      }
    }
    // With a verify command the same rows toggle normally.
    const withVerify = makeData({ verify: { command: "npm test" } });
    const toggled = limitsTab.reduce(moveTo(limitsTab.init(withVerify), ROW.verifyPreMerge, withVerify), space, withVerify);
    expect(toggled.effects).toHaveLength(1);
  });

  it("marks notify and teardown as running outside the sandbox", () => {
    const data = makeData({});
    const lines = limitsTab.view(limitsTab.init(data), data, { width: 120, height: 40 });
    const marked = lines.map((l) => l.map((s) => s.text).join("")).filter((l) => l.includes("runs outside the sandbox"));
    // Exactly the two unsandboxed rows carry the mark in the list.
    expect(marked.length).toBe(2);
    expect(marked.some((l) => l.includes("command"))).toBe(true); // notify command
    expect(marked.some((l) => l.includes("teardown"))).toBe(true);
  });

  it("aligns the whole list once, or not at all when it does not fit", () => {
    const data = makeData({});
    // Wide enough for the longest label plus a 12-column value: every row's label is padded to the
    // widest label, so all values start at the same column.
    const wide = limitsTab.view(limitsTab.init(data), data, { width: 60, height: 40 });
    const wideRows = wide.filter((l) => l.length === 5); // indent, marker, label, gap, value
    expect(wideRows.length).toBe(limitsRows.length);
    for (const l of wideRows) {
      expect(displayWidth(l[2]!.text)).toBe(displayWidth("parallel helpers")); // the widest label
    }
    // Too narrow for that: no row aligns, and no label carries padding spaces.
    const narrow = limitsTab.view(limitsTab.init(data), data, { width: 30, height: 40 });
    const narrowRows = narrow.filter((l) => l.length === 5);
    expect(narrowRows.length).toBe(limitsRows.length);
    for (const l of narrowRows) {
      expect(l[2]!.text).toBe(l[2]!.text.trimEnd()); // the raw label, no padding
    }
  });

  it("scrolls a long list with the cursor visible", () => {
    const data = makeData({});
    // Move to the last row, then render a short screen: the cursor row must still be shown.
    let state = moveTo(limitsTab.init(data), ROW.mode, data);
    const text = viewText(state, data, 100, 8);
    expect(text).toContain("mode");
    expect(text).toContain("▸");
  });
});

// ---------------------------------------------------------------------------
// Hints.
// ---------------------------------------------------------------------------

describe("hints", () => {
  it("lists the list hints longest first, with tab switching in the longer ones", () => {
    const data = makeData({});
    // A non-yes/no row: no "space toggle" in the longest hint.
    expect(limitsTab.hints(limitsTab.init(data), data)).toEqual([
      "enter edit  up/down move  tab next tab  esc quit",
      "enter edit  tab next tab  esc quit",
      "enter edit  esc quit",
    ]);
    // A yes/no row: "space toggle" joins the longest hint.
    const onBool = moveTo(limitsTab.init(data), ROW.web, data);
    expect(limitsTab.hints(onBool, data)[0]).toBe("enter edit  space toggle  up/down move  tab next tab  esc quit");
    // Longest first, always.
    for (const hints of [limitsTab.hints(limitsTab.init(data), data), limitsTab.hints(onBool, data)]) {
      const widths = hints.map(displayWidth);
      expect(widths).toEqual([...widths].sort((a, b) => b - a));
    }
  });
});

// ---------------------------------------------------------------------------
// Editing: numbers, empties, schema messages, lists, booleans.
// ---------------------------------------------------------------------------

describe("editing a field", () => {
  it("saves a changed number with the value that was shown as expect", () => {
    const data = makeData({ helper: { timeoutMinutes: 45 } });
    const opened = openRow(ROW.timeoutMinutes, data);
    expect(opened.state.form?.field.text).toBe("45"); // the shown raw value prefills the field
    let state = opened.state;
    state = press(state, backspace, data);
    state = press(state, backspace, data);
    state = press(state, ch("6"), data);
    state = press(state, ch("0"), data);
    const r = limitsTab.reduce(state, enter, data);
    expect(r.effects.length).toBe(1);
    const edit = r.effects[0]!;
    expect(edit.type).toBe("edit");
    if (edit.type !== "edit") throw new Error("expected an edit effect");
    expect(edit.target).toBe("repo");
    expect(edit.edits).toHaveLength(1);
    expect(edit.edits[0]!.path).toEqual(["helper", "timeoutMinutes"]);
    expect(edit.edits[0]!.value).toBe(60);
    expect(edit.edits[0]!.expect).toEqual({ value: 45 }); // the raw value the user was looking at
    expect(edit.done).toBe("Saved Helpers: time limit"); // group disambiguates the three "time limit" rows
    expect(r.state.form).toBeUndefined(); // the field closes on save
  });

  it("an emptied field deletes the key", () => {
    const data = makeData({ helper: { timeoutMinutes: 45 } });
    const opened = openRow(ROW.timeoutMinutes, data);
    let state = opened.state;
    state = press(state, backspace, data);
    state = press(state, backspace, data);
    const r = limitsTab.reduce(state, enter, data);
    expect(r.effects.length).toBe(1);
    const edit = r.effects[0]!;
    if (edit.type !== "edit") throw new Error("expected an edit effect");
    expect(edit.edits[0]!.path).toEqual(["helper", "timeoutMinutes"]);
    expect(edit.edits[0]!.value).toBeUndefined(); // deleting the key
    expect(edit.edits[0]!.expect).toEqual({ value: 45 });
    expect(edit.done).toBe("Removed Helpers: time limit");
  });

  it("an unset field opens empty, so enter without typing writes nothing", () => {
    // maxParallel is unset (its default is 3): the field must open empty, not "3".
    const data = makeData({ helper: { timeoutMinutes: 45 } });
    const opened = openRow(ROW.maxParallel, data);
    expect(opened.state.form?.field.text).toBe("");
    const r = limitsTab.reduce(opened.state, enter, data);
    expect(r.effects).toEqual([]); // nothing emitted: the default is not written into the file
    expect(r.state.form).toBeUndefined(); // the field closes
  });

  it("enter with the value already in the file closes the form and emits nothing", () => {
    const data = makeData({ helper: { timeoutMinutes: 45 } });
    const opened = openRow(ROW.timeoutMinutes, data);
    expect(opened.state.form?.field.text).toBe("45"); // set, so it prefills
    const r = limitsTab.reduce(opened.state, enter, data); // unchanged
    expect(r.effects).toEqual([]);
    expect(r.state.form).toBeUndefined();
  });

  it("emptying a field whose key is already absent emits nothing", () => {
    // maxTurns is unset: the field opens empty and emptying it is a no-op.
    const data = makeData({});
    const opened = openRow(ROW.maxTurns, data);
    expect(opened.state.form?.field.text).toBe("");
    const r = limitsTab.reduce(opened.state, enter, data);
    expect(r.effects).toEqual([]);
    expect(r.state.form).toBeUndefined();
  });

  it("shows what emptying does under the field, for set and unset keys alike", () => {
    // timeoutMinutes is set to 45, but emptying it returns to the default 30.
    const data = makeData({ helper: { timeoutMinutes: 45 } });
    const opened = openRow(ROW.timeoutMinutes, data);
    expect(viewText(opened.state, data, 100, 10)).toContain("Empty = default (30 minutes)");
    // maxTurns has no default: emptying removes it.
    const turns = openRow(ROW.maxTurns, data);
    expect(viewText(turns.state, data, 100, 10)).toContain("Empty = no cap");
  });

  it("shows the schema's message for an invalid value and stays in the field", () => {
    const data = makeData({ helper: { timeoutMinutes: 45 } });
    const opened = openRow(ROW.maxParallel, data);
    let state = opened.state;
    state = press(state, ch("0"), data); // the field was empty (maxParallel unset), so just "0"
    const r = limitsTab.reduce(state, enter, data);
    expect(r.effects).toEqual([]); // nothing emitted
    expect(r.state.form).toBeDefined(); // stays in the field
    // The message is the schema's own for maxParallel: 0.
    const parsed = configSchema.safeParse({ ...(data.rawRepo as object), maxParallel: 0 });
    if (parsed.success) throw new Error("expected the schema to reject 0");
    const expected = parsed.error.issues.find((i) => i.path.join(".") === "maxParallel")?.message ?? "";
    expect(r.state.form?.error).toBe(expected);
    expect(expected.length).toBeGreaterThan(0);
  });

  it("rejects text that is not a number instead of taking its prefix (timeouts accept fractions)", () => {
    const data = makeData({ helper: { timeoutMinutes: 45 } });
    // Open the field (prefilled "45"), clear it, then type "12abc".
    let state = moveTo(limitsTab.init(data), ROW.timeoutMinutes, data);
    state = limitsTab.reduce(state, enter, data).state;
    for (let i = 0; i < 2; i++) state = press(state, backspace, data);
    for (const c of "12abc") state = press(state, ch(c), data);
    const r = limitsTab.reduce(state, enter, data);
    expect(r.effects).toEqual([]);
    // timeoutMinutes is a schema number (z.number().positive()), not an int, so the message is
    // "Enter a number"; "12abc" is still an error, not 12.
    expect(r.state.form?.error).toBe("Enter a number");
    expect(r.state.form).toBeDefined(); // stays in the field
  });

  it("accepts decimals for the schema number rows, and still requires whole numbers where the schema says int", () => {
    const cases: { row: number; raw: unknown; path: string[]; oldValue: number; typed: string; value: number }[] = [
      { row: ROW.timeoutMinutes, raw: { helper: { timeoutMinutes: 30 } }, path: ["helper", "timeoutMinutes"], oldValue: 30, typed: "1.5", value: 1.5 },
      { row: ROW.stallMinutes, raw: { helper: { stallMinutes: 15 } }, path: ["helper", "stallMinutes"], oldValue: 15, typed: "2.5", value: 2.5 },
      { row: ROW.verifyTimeout, raw: { verify: { command: "npm test", timeoutMinutes: 10 } }, path: ["verify", "timeoutMinutes"], oldValue: 10, typed: "0.5", value: 0.5 },
      { row: ROW.notifyTimeout, raw: { notify: { command: "echo hi", timeoutSeconds: 10 } }, path: ["notify", "timeoutSeconds"], oldValue: 10, typed: "2.5", value: 2.5 },
      { row: ROW.retainDays, raw: { worktree: { retainDays: 30 } }, path: ["worktree", "retainDays"], oldValue: 30, typed: "7.5", value: 7.5 },
    ];
    for (const c of cases) {
      const data = makeData(c.raw);
      const opened = openRow(c.row, data);
      expect(opened.state.form?.field.text).toBe(String(c.oldValue));
      let state = opened.state;
      for (let i = 0; i < String(c.oldValue).length; i++) state = press(state, backspace, data);
      for (const chOf of c.typed) state = press(state, ch(chOf), data);
      const r = limitsTab.reduce(state, enter, data);
      expect(r.effects).toHaveLength(1);
      const edit = r.effects[0]!;
      expect(edit.type).toBe("edit");
      if (edit.type === "edit") {
        expect(edit.edits[0]!.path).toEqual(c.path);
        expect(edit.edits[0]!.value).toBe(c.value);
        expect(edit.edits[0]!.expect).toEqual({ value: c.oldValue });
      }
    }
    // maxParallel and maxTurns are z.number().int(): fractions are refused.
    for (const row of [ROW.maxParallel, ROW.maxTurns]) {
      const data = makeData({});
      let state = openRow(row, data).state;
      for (const chOf of "1.5") state = press(state, ch(chOf), data);
      const r = limitsTab.reduce(state, enter, data);
      expect(r.effects).toEqual([]);
      expect(r.state.form?.error).toBe("Enter a whole number");
    }
  });

  it("space toggles a boolean directly from the list", () => {
    const data = makeData({ helper: { timeoutMinutes: 45 } }); // web unset -> effective true
    const state = moveTo(limitsTab.init(data), ROW.web, data);
    const r = limitsTab.reduce(state, space, data);
    expect(r.effects.length).toBe(1);
    const edit = r.effects[0]!;
    if (edit.type !== "edit") throw new Error("expected an edit effect");
    expect(edit.edits[0]!.path).toEqual(["helper", "web"]);
    expect(edit.edits[0]!.value).toBe(false); // was on (default), now off
    expect(edit.edits[0]!.expect).toEqual({ value: undefined }); // web was not set in the file
    expect(edit.done).toBe("Saved Helpers: web access");
    // enter on a boolean toggles too.
    const state2 = moveTo(limitsTab.init(data), ROW.allowLocalBinding, data);
    const r2 = limitsTab.reduce(state2, enter, data);
    const edit2 = r2.effects[0]!;
    if (edit2.type !== "edit") throw new Error("expected an edit effect");
    expect(edit2.edits[0]!.value).toBe(true); // allowLocalBinding default false -> on
  });

  it("edits lists comma-separated, trimmed, dropping empty items", () => {
    const data = makeData({ helper: { allowedDomains: [] } });
    const opened = openRow(ROW.allowedDomains, data);
    let state = press(opened.state, ch("a"), data);
    state = press(state, ch("."), data);
    state = press(state, ch("c"), data);
    state = press(state, ch(","), data);
    state = press(state, ch(" "), data);
    state = press(state, ch("b"), data);
    state = press(state, ch(","), data);
    state = press(state, ch(","), data); // a trailing empty item is dropped
    const r = limitsTab.reduce(state, enter, data);
    expect(r.effects.length).toBe(1);
    const edit = r.effects[0]!;
    if (edit.type !== "edit") throw new Error("expected an edit effect");
    expect(edit.edits[0]!.path).toEqual(["helper", "allowedDomains"]);
    expect(edit.edits[0]!.value).toEqual(["a.c", "b"]);
  });

  it("says a stored list item with a comma is edited in the file only", () => {
    const data = makeData({ helper: { allowedDomains: ["a,b"] } });
    const opened = openRow(ROW.allowedDomains, data);
    expect(opened.state.form).toBeUndefined(); // no field opens
    expect(opened.state.notice).toBe("edited in the file only");
  });

  it("ticks events with checkReduce and needs at least one", () => {
    const data = makeData({ notify: { command: "echo hi", on: ["done"] } });
    const opened = openRow(ROW.notifyOn, data);
    expect(opened.state.form?.kind).toBe("checks");
    expect(opened.state.form?.ticked).toEqual(["done"]);
    // Untick the only event, then try to save: refused, stays in the form.
    let state = press(opened.state, space, data);
    let r = limitsTab.reduce(state, enter, data);
    expect(r.effects).toEqual([]);
    expect(r.state.form?.error).toBe("Tick at least one event");
    // Tick "failed" instead and save.
    state = press(state, down, data);
    state = press(state, space, data);
    r = limitsTab.reduce(state, enter, data);
    expect(r.effects.length).toBe(1);
    const edit = r.effects[0]!;
    if (edit.type !== "edit") throw new Error("expected an edit effect");
    expect(edit.edits[0]!.path).toEqual(["notify", "on"]);
    expect(edit.edits[0]!.value).toEqual(["failed"]);
    expect(edit.edits[0]!.expect).toEqual({ value: ["done"] });
  });
});

// ---------------------------------------------------------------------------
// Commands: multiline, section removal.
// ---------------------------------------------------------------------------

describe("commands", () => {
  it("shows a multiline command's first line and edits it in the file only", () => {
    const data = makeData({ verify: { command: "line one\nline two" } });
    const text = viewText(limitsTab.init(data), data, 100, 40);
    expect(text).toContain("line one…"); // first line with an ellipsis in the list
    const opened = openRow(ROW.verifyCommand, data);
    expect(opened.state.form?.readOnly).toBe(true);
    expect(opened.state.form?.note).toContain("several lines");
    expect(opened.state.form?.field.text).toBe("line one");
    // The read-only form cannot save: its hint says enter or esc goes back, not "enter save".
    const hints = limitsTab.hints(opened.state, data);
    expect(hints[0]).toBe("enter or esc back");
    expect(hints.join(" ")).not.toContain("enter save");
  });

  it("emptying verify.command deletes the whole verify section, after a confirmation", () => {
    // All four other check rows are set, so the confirmation names every one of them.
    const rawVerify = { command: "npm test", timeoutMinutes: 10, preMerge: true, postMerge: false, cache: true };
    const data = makeData({ verify: rawVerify });
    const opened = openRow(ROW.verifyCommand, data);
    let state = opened.state;
    for (let i = 0; i < "npm test".length; i++) state = press(state, backspace, data);
    const asked = limitsTab.reduce(state, enter, data);
    expect(asked.state.form).toBeUndefined();
    expect(asked.state.question?.kind).toBe("deleteSection");
    // The question uses the group's name and lists only what is actually set in the file.
    expect(asked.state.question?.title).toBe("Remove the check command?");
    expect(asked.state.question?.detail).toBe("This also removes: time limit, before merge, after merge, cache.");
    expect(asked.effects).toEqual([]); // nothing written until confirmed
    const r = limitsTab.reduce(asked.state, ch("y"), data);
    expect(r.effects.length).toBe(1);
    const edit = r.effects[0]!;
    if (edit.type !== "edit") throw new Error("expected an edit effect");
    expect(edit.edits[0]!.path).toEqual(["verify"]); // the whole section, not just the command
    expect(edit.edits[0]!.value).toBeUndefined();
    expect(edit.edits[0]!.expect).toEqual({ value: rawVerify });
    expect(edit.done).toBe("Removed the check command");
  });

  it("emptying notify.command asks the same for the notify section", () => {
    const rawNotify = { command: "echo hi", on: ["done", "failed"], timeoutSeconds: 10 };
    const data = makeData({ notify: rawNotify });
    const opened = openRow(ROW.notifyCommand, data);
    let state = opened.state;
    for (let i = 0; i < "echo hi".length; i++) state = press(state, backspace, data);
    const asked = limitsTab.reduce(state, enter, data);
    expect(asked.state.question?.kind).toBe("deleteSection");
    expect(asked.state.question?.title).toBe("Remove the notification command?");
    expect(asked.state.question?.detail).toBe("This also removes: events, time limit.");
    const r = limitsTab.reduce(asked.state, ch("y"), data);
    const edit = r.effects[0]!;
    if (edit.type !== "edit") throw new Error("expected an edit effect");
    expect(edit.edits[0]!.path).toEqual(["notify"]);
    expect(edit.edits[0]!.expect).toEqual({ value: rawNotify });
    expect(edit.done).toBe("Removed the notification command");
  });

  it("a cancelled confirmation writes nothing", () => {
    const data = makeData({ verify: { command: "npm test" } });
    const opened = openRow(ROW.verifyCommand, data);
    let state = opened.state;
    for (let i = 0; i < "npm test".length; i++) state = press(state, backspace, data);
    const asked = limitsTab.reduce(state, enter, data);
    expect(asked.state.question?.kind).toBe("deleteSection");
    const r = limitsTab.reduce(asked.state, ch("n"), data);
    expect(r.effects).toEqual([]);
    expect(r.state.question).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Mode.
// ---------------------------------------------------------------------------

describe("the mode row", () => {
  it("shows unknown when the mode is not set", () => {
    const data = makeData({}, { mode: undefined });
    const text = viewText(limitsTab.init(data), data, 100, 40);
    expect(text).toContain("unknown");
  });

  it("changing mode asks first, says what changes, and emits setMode", () => {
    const data = makeData({}, { mode: "supervised" });
    const opened = openRow(ROW.mode, data);
    expect(opened.state.question?.kind).toBe("mode");
    expect(opened.state.question?.title).toBe("Switch to autonomous?");
    expect(opened.state.question?.detail.length).toBeGreaterThan(0); // one sentence on what changes
    expect(opened.effects).toEqual([]); // nothing until confirmed
    const r = limitsTab.reduce(opened.state, ch("y"), data);
    expect(r.effects).toEqual([{ type: "setMode", mode: "autonomous" }]);
    // From autonomous, it asks to switch to supervised.
    const data2 = makeData({}, { mode: "autonomous" });
    const opened2 = openRow(ROW.mode, data2);
    expect(opened2.state.question?.title).toBe("Switch to supervised?");
  });

  it("keeps the keys out of the question body: the footer hints carry them", () => {
    const data = makeData({}, { mode: "supervised" });
    const opened = openRow(ROW.mode, data);
    const text = viewText(opened.state, data, 100, 10);
    expect(text).toContain("Switch to autonomous?");
    expect(text).not.toContain("y yes"); // the body no longer repeats the footer
    expect(limitsTab.hints(opened.state, data)).toEqual(["y yes  n no  esc back"]);
  });
});

// ---------------------------------------------------------------------------
// busy(), refresh() and failed().
// ---------------------------------------------------------------------------

describe("busy, refresh and failed", () => {
  it("is busy while a field or question is open and not on the list", () => {
    const data = makeData({ helper: { timeoutMinutes: 45 } });
    expect(limitsTab.busy(limitsTab.init(data))).toBe(false);
    const opened = openRow(ROW.timeoutMinutes, data);
    expect(limitsTab.busy(opened.state)).toBe(true);
    const data2 = makeData({ verify: { command: "npm test" } });
    const asked = openRow(ROW.verifyCommand, data2);
    let s = asked.state;
    for (let i = 0; i < "npm test".length; i++) s = press(s, backspace, data2);
    const q = limitsTab.reduce(s, enter, data2);
    expect(limitsTab.busy(q.state)).toBe(true); // the confirmation is busy too
  });

  it("failed reopens the submitted field with the typed text, not the message", () => {
    const data = makeData({ helper: { timeoutMinutes: 45 } });
    const opened = openRow(ROW.timeoutMinutes, data);
    let state = press(opened.state, ch("9"), data); // "459"
    const r = limitsTab.reduce(state, enter, data); // submits 459
    expect(r.effects.length).toBe(1);
    // The effect failed: the form reopens with the typed text. The message is not put into the
    // form (the shell shows it in red above the footer), so form.error stays empty.
    const recovered = limitsTab.failed(r.state, "The file was changed outside; nothing was written.", data);
    expect(recovered.form?.field.text).toBe("459");
    expect(recovered.form?.error).toBeUndefined();
    expect(limitsTab.busy(recovered)).toBe(true);
  });

  it("failed with CHANGED returns to the list with the selection kept and shows the reloaded value", () => {
    const data = makeData({ helper: { timeoutMinutes: 45 } });
    const opened = openRow(ROW.timeoutMinutes, data);
    let state = press(opened.state, ch("9"), data); // "459"
    const r = limitsTab.reduce(state, enter, data);
    expect(r.effects.length).toBe(1);
    const reloaded = makeData({ helper: { timeoutMinutes: 60 } });
    const refreshed = limitsTab.refresh(r.state, reloaded);
    const changed = limitsTab.failed!(refreshed, "The file was changed outside; nothing was written.", reloaded, "CHANGED");
    expect(changed.form).toBeUndefined();
    expect(changed.question).toBeUndefined();
    expect(changed.draft).toBeUndefined();
    expect(changed.cursor).toBe(ROW.timeoutMinutes);
    expect(limitsTab.busy(changed)).toBe(false);
    expect(viewText(changed, reloaded, 100, 40)).toContain("60 minutes");
  });

  it("refresh keeps the selection and an open form", () => {
    const data = makeData({ helper: { timeoutMinutes: 45 } });
    const opened = openRow(ROW.timeoutMinutes, data);
    const state = press(opened.state, ch("7"), data);
    const refreshed = limitsTab.refresh(state, data);
    expect(refreshed.form?.field.text).toBe("457");
    expect(refreshed.cursor).toBe(state.cursor);
  });
});

// ---------------------------------------------------------------------------
// The real app: change the time limit through runSettings and keep the comments.
// ---------------------------------------------------------------------------

const ENV_KEYS = ["HARNESS_HOME"];
let dirs: string[] = [];
let home: string;
let repo: string;
const active: { input: FakeInput; promise: Promise<void> }[] = [];

class FakeInput {
  isTTY = true;
  private listeners = new Set<(d: Buffer | string) => void>();
  setRawMode(): void {}
  on(_e: "data", cb: (d: Buffer | string) => void): void {
    this.listeners.add(cb);
  }
  off(_e: "data", cb: (d: Buffer | string) => void): void {
    this.listeners.delete(cb);
  }
  resume(): void {}
  pause(): void {}
  emitData(d: Buffer | string): void {
    for (const cb of [...this.listeners]) cb(d);
  }
}

function makeOutput(columns = 100, rows = 30): { chunks: string[]; stream: NodeJS.WriteStream } {
  const chunks: string[] = [];
  const stream = {
    isTTY: true,
    columns,
    rows,
    write(s: string) {
      chunks.push(s);
      return true;
    },
    on(): void {},
    off(): void {},
  };
  return { chunks, stream: stream as unknown as NodeJS.WriteStream };
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
async function waitFor(check: () => boolean, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (check()) return;
    await sleep(10);
  }
  if (!check()) throw new Error("waitFor timed out");
}

const configFile = (): string => join(repo, ".harness", "config.yaml");

describe("runSettings drives the limits tab", () => {
  beforeEach(() => {
    for (const k of ENV_KEYS) delete process.env[k];
    home = mkdtempSync(join(tmpdir(), "th-limits-home-"));
    dirs.push(home);
    process.env.HARNESS_HOME = home;
    const d = mkdtempSync(join(tmpdir(), "th-limits-"));
    dirs.push(d);
    repo = join(d, "repo");
    mkdirSync(repo);
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
    execFileSync("git", ["config", "user.name", "T"], { cwd: repo });
    execFileSync("git", ["config", "user.email", "t@example.com"], { cwd: repo });
    execFileSync("git", ["config", "commit.gpgsign", "false"], { cwd: repo });
    // repoRootOf refuses a repo without commits, so make an initial commit.
    mkdirSync(join(repo, ".harness"), { recursive: true });
    writeFileSync(join(repo, ".gitignore"), ".harness/\n");
    execFileSync("git", ["add", ".gitignore"], { cwd: repo });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repo });
  });

  afterEach(async () => {
    while (active.length) {
      const app = active.pop()!;
      app.input.emitData("\x03");
      await app.promise.catch(() => undefined);
    }
    for (const k of ENV_KEYS) delete process.env[k];
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it("changes the time limit and keeps the comments", async () => {
    writeFileSync(
      configFile(),
      `maxParallel: 3
roles:
  coder: { profile: p }
profiles:
  p: { backend: anthropic, model: m }
helper:
  # helpers are killed after this long
  timeoutMinutes: 30
  stallMinutes: 15
# a standalone trailing comment
`,
    );
    const input = new FakeInput();
    const output = makeOutput();
    const promise = runSettings({
      cwd: repo,
      tab: "limits",
      input: input as unknown as NodeJS.ReadStream,
      output: output.stream,
    });
    active.push({ input, promise });
    input.emitData("\x1b[B"); // down -> time limit
    input.emitData("\r"); // enter -> open the field (prefilled "30")
    input.emitData("\x7f"); // backspace
    input.emitData("\x7f"); // backspace -> empty
    input.emitData("45"); // type the new value
    input.emitData("\r"); // enter -> save
    await waitFor(() => {
      try {
        return readFileSync(configFile(), "utf8").includes("timeoutMinutes: 45");
      } catch {
        return false;
      }
    });
    const text = readFileSync(configFile(), "utf8");
    expect(text).toContain("timeoutMinutes: 45");
    // Comments and unrelated keys survive the edit.
    expect(text).toContain("# helpers are killed after this long");
    expect(text).toContain("# a standalone trailing comment");
    expect(text).toContain("stallMinutes: 15");
    expect(text).toContain("maxParallel: 3");
    input.emitData("\x03");
    await promise;
    active.pop();
  });
});