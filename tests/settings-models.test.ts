import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runSettings } from "../src/settings/app.js";
import { modelsFile } from "../src/shared-models.js";
import type { HarnessConfig, Profile } from "../src/config.js";
import { renderLine } from "../src/watch-format.js";
import type { Key } from "../src/watch-state.js";
import type { ModelRow, SettingsData } from "../src/settings/types.js";
import { modelsTab, type ModelsState, type TestScreenState } from "../src/settings/tab-models.js";
import {
  generateKeyName,
  toEdits,
  visibleFields,
  type ModelFormState,
} from "../src/settings/model-form.js";

// ---------------------------------------------------------------------------
// Fixtures and helpers
// ---------------------------------------------------------------------------

const ch = (c: string): Key => ({ name: "char", ch: c });
const enter: Key = { name: "enter" };
const escape: Key = { name: "escape" };
const down: Key = { name: "down" };
const backspace: Key = { name: "backspace" };

const QWEN: Profile = {
  backend: "custom",
  baseUrl: "http://192.168.3.43:8080",
  model: "qwen4-35b-a3b",
  tokenEnv: "LOCAL_API_KEY",
  contextWindow: 128000,
};
const GO: Profile = { backend: "opencode-go", model: "deepseek-v4.1-flash" };
const CLAUDE: Profile = { backend: "anthropic", model: "claude-opus-4-5" };

const ROW_QWEN: ModelRow = { name: "local-qwen", profile: QWEN, source: "shared", key: "saved", roles: ["coder", "reviewer"] };
const ROW_GO: ModelRow = { name: "go-deepseek", profile: GO, source: "shared", key: "saved", roles: [] };
const ROW_CLAUDE: ModelRow = { name: "repo-claude", profile: CLAUDE, source: "repo", key: "login", roles: ["explorer"] };
const ROW_OVR: ModelRow = { name: "ovr", profile: GO, source: "repo-override", key: "missing", roles: [] };

const RAW_SHARED = {
  profiles: {
    "local-qwen": {
      backend: "custom",
      baseUrl: "http://192.168.3.43:8080",
      model: "qwen4-35b-a3b",
      tokenEnv: "LOCAL_API_KEY",
      contextWindow: 128000,
    },
    "go-deepseek": { backend: "opencode-go", model: "deepseek-v4.1-flash" },
  },
};

const RAW_REPO = {
  profiles: {
    "repo-claude": { backend: "anthropic", model: "claude-opus-4-5" },
    ovr: { backend: "opencode-go", model: "deepseek-v4.1-flash" },
  },
};

const CONFIG: HarnessConfig = {
  maxParallel: 3,
  roles: {
    coder: { profile: "local-qwen" },
    explorer: { profile: "repo-claude", readOnly: true },
  },
  profiles: { "repo-claude": CLAUDE, ovr: GO },
  helper: {
    timeoutMinutes: 30,
    stallMinutes: 15,
    allowedDomains: [],
    web: true,
    allowLocalBinding: false,
    mcpServers: {},
  },
  worktree: { link: [] },
};

function makeData(overrides: Partial<SettingsData> = {}): SettingsData {
  return {
    repoRoot: "/repo",
    repoName: "repo",
    config: CONFIG,
    models: [ROW_QWEN, ROW_GO, ROW_CLAUDE, ROW_OVR],
    roles: [
      { name: "coder", role: { profile: "local-qwen" } },
      { name: "explorer", role: { profile: "repo-claude" } },
    ],
    servers: [],
    keys: [],
    rawRepo: RAW_REPO,
    rawShared: RAW_SHARED,
    ...overrides,
  };
}

function renderView(state: ModelsState, data: SettingsData, width: number, height: number): string {
  return modelsTab
    .view(state, data, { width, height })
    .map((line) => renderLine(line, width, false))
    .join("\n");
}

/** The list screen's selected name, typed for the assertions. */
function selectedName(state: ModelsState): string {
  expect(state.screen.kind).toBe("list");
  return state.screen.kind === "list" ? state.screen.selected : "";
}

/** The open form's state, typed for the assertions. */
function openForm(state: ModelsState): ModelFormState {
  expect(state.screen.kind).toBe("form");
  return state.screen.kind === "form" ? state.screen.form : ({} as ModelFormState);
}

function press(state: ModelsState, data: SettingsData, key: Key): ModelsState {
  return modelsTab.reduce(state, key, data).state;
}

function moveCursor(state: ModelsState, data: SettingsData, times: number): ModelsState {
  let s = state;
  for (let i = 0; i < times; i++) s = press(s, data, down);
  return s;
}

function moveUp(state: ModelsState, data: SettingsData, times: number): ModelsState {
  let s = state;
  for (let i = 0; i < times; i++) s = press(s, data, { name: "up" });
  return s;
}

/** The test screen's state when the screen is a test, typed for the assertions. */
function testOf(state: ModelsState): TestScreenState | undefined {
  return state.screen.kind === "test" ? state.screen.test : undefined;
}

describe("the model list", () => {
  it("shows name, model, address or provider, key state, source and roles", () => {
    const data = makeData();
    const state = modelsTab.init(data);
    expect(selectedName(state)).toBe("local-qwen");
    const text = renderView(state, data, 100, 20);
    expect(text).toContain("local-qwen");
    expect(text).toContain("qwen4-35b-a3b");
    expect(text).toContain("192.168.3.43:8080");
    expect(text).toContain("key saved");
    expect(text).toContain("shared");
    expect(text).toContain("used by: coder, reviewer");
    // Providers replace the address for the fixed-address backends.
    expect(text).toContain("OpenCode Go");
    expect(text).toContain("Claude");
    expect(text).toContain("key missing");
    // The selected row's roles line; other rows show no line.
    expect(text.split("\n").filter((l) => l.includes("used by")).length).toBe(1);
  });

  it("drops roles, then address, then key state on narrow screens", () => {
    const data = makeData();
    const state = modelsTab.init(data);
    const wide = renderView(state, data, 100, 20);
    expect(wide).toContain("used by: coder, reviewer");
    expect(wide).toContain("192.168.3.43:8080");
    expect(wide).toContain("key saved");
    // Narrower: the roles line and the address go first, the key state stays.
    const mid = renderView(state, data, 75, 20);
    expect(mid).not.toContain("used by");
    expect(mid).not.toContain("192.168.3.43");
    expect(mid).toContain("key saved");
    expect(mid).toContain("shared");
    // Narrower still: the key state goes last.
    const narrow = renderView(state, data, 55, 20);
    expect(narrow).not.toContain("key saved");
    expect(narrow).toContain("shared");
    // Too narrow for the smallest row: cut with an ellipsis, never wider than the screen.
    const tiny = renderView(state, data, 30, 20);
    expect(tiny).toContain("…");
    for (const line of tiny.split("\n")) {
      expect(line.length).toBeLessThanOrEqual(30);
    }
  });

  it("says so in one line when there are no models", () => {
    const data = makeData({ models: [] });
    const text = renderView(modelsTab.init(data), data, 80, 20);
    expect(text.trim()).toBe("No models yet.");
  });

  it("selects by name and survives refresh", () => {
    const data = makeData();
    let state = modelsTab.init(data);
    state = press(state, data, down);
    expect(selectedName(state)).toBe("go-deepseek");
    state = modelsTab.refresh(state, data);
    expect(selectedName(state)).toBe("go-deepseek");
    // The selection survives a reload that reorders or replaces the rows.
    const reordered = makeData({ models: [ROW_GO, ROW_QWEN] });
    state = modelsTab.refresh(state, reordered);
    expect(selectedName(state)).toBe("go-deepseek");
    // A selected row that is gone falls back to the first model.
    const gone = makeData({ models: [ROW_CLAUDE] });
    state = modelsTab.refresh(state, gone);
    expect(selectedName(state)).toBe("repo-claude");
  });

  it("is busy whenever anything but the list is open", () => {
    const data = makeData();
    expect(modelsTab.busy(modelsTab.init(data))).toBe(false);
    const form = press(modelsTab.init(data), data, enter);
    expect(modelsTab.busy(form)).toBe(true);
    const tested = press(press(modelsTab.init(data), data, ch("t")), data, enter);
    expect(modelsTab.busy(tested)).toBe(true);
    const deleted = press(press(modelsTab.init(data), data, down), data, ch("d"));
    expect(modelsTab.busy(deleted)).toBe(true);
  });

  it("lists the list hints longest first", () => {
    const data = makeData();
    const hints = modelsTab.hints(modelsTab.init(data), data);
    expect(hints[0]).toBe("enter edit  t test  d delete  tab next tab  esc quit");
  });
});

describe("the edit form", () => {
  it("hides fields that do not apply", () => {
    // custom + tokenEnv: address and key; no thinking format on the claude-code runtime.
    expect(visibleFields(QWEN).map((f) => f.id)).toEqual([
      "model", "address", "key", "contextWindow", "maxOutputTokens", "effort", "runtime",
    ]);
    // Thinking format only for custom + deepseek-harness.
    const native = {
      backend: "custom" as const,
      baseUrl: "http://h:8080",
      model: "m",
      runtime: "deepseek-harness" as const,
      native: { contextWindow: 1000, maxOutputTokens: 100 },
    };
    expect(visibleFields(native).map((f) => f.id)).toContain("thinkingFormat");
    expect(visibleFields({ ...GO, runtime: "deepseek-harness" }).map((f) => f.id)).not.toContain("thinkingFormat");
    expect(visibleFields({ ...CLAUDE, runtime: "deepseek-harness" }).map((f) => f.id)).not.toContain("thinkingFormat");
    // Address only for custom; no address for the fixed backends.
    expect(visibleFields(GO).map((f) => f.id)).not.toContain("address");
    expect(visibleFields(CLAUDE).map((f) => f.id)).not.toContain("address");
    // The key field needs a credential name: opencode-go and deepseek have one, anthropic and
    // a keyless custom server do not.
    expect(visibleFields(GO).map((f) => f.id)).toContain("key");
    expect(visibleFields(CLAUDE).map((f) => f.id)).not.toContain("key");
    expect(visibleFields({ backend: "custom", baseUrl: "http://h:8080", model: "m" }).map((f) => f.id)).not.toContain("key");
  });

  it("shows the name and backend, and the current values", () => {
    const data = makeData();
    const state = press(modelsTab.init(data), data, enter);
    const text = renderView(state, data, 100, 24);
    expect(text).toContain("Edit model 'local-qwen'");
    expect(text).toContain("name: local-qwen");
    expect(text).toContain("backend: custom");
    expect(text).toContain("model: qwen4-35b-a3b");
    expect(text).toContain("address: http://192.168.3.43:8080");
    expect(text).toContain("context limit: 128000");
    expect(text).toContain("Save to: shared (all repos)");
    expect(text).toContain("Save");
    expect(text).toContain("Test");
  });

  it("asks for the key again when the origin changes, and not when only the path does", () => {
    const data = makeData();
    // Path-only change: the origin stays, the save goes through without asking for the key.
    let state = press(modelsTab.init(data), data, enter); // form on local-qwen, cursor at model
    state = moveCursor(state, data, 1); // address row
    state = press(state, data, enter); // start editing the address
    for (const c of "/v2") state = press(state, data, ch(c));
    state = press(state, data, enter); // commit, cursor moves to the key row
    state = moveCursor(state, data, 6); // the Save row
    const pathSave = modelsTab.reduce(state, enter, data);
    expect(pathSave.effects.map((e) => e.type)).toEqual(["edit"]);
    expect(pathSave.state.screen.kind).toBe("form");

    // Origin change: the saved key belongs to the old destination, so the save is refused.
    state = press(modelsTab.init(data), data, enter);
    state = moveCursor(state, data, 1);
    state = press(state, data, enter);
    for (let i = 0; i < 24; i++) state = press(state, data, backspace); // clear the address
    for (const c of "http://other.test:9090") state = press(state, data, ch(c));
    state = press(state, data, enter); // commit
    state = moveCursor(state, data, 6); // the Save row
    const blocked = modelsTab.reduce(state, enter, data);
    expect(blocked.effects).toEqual([]);
    const form = openForm(blocked.state);
    expect(form.error).toContain("key again");
    expect(form.fieldErrors.key).toBeDefined();

    // Typing the key unblocks it: saveKey goes first, with the new destination, then the edit.
    state = moveUp(state, data, 6); // back up to the key row
    state = press(state, data, enter); // the masked input opens
    for (const c of "new-secret") state = press(state, data, ch(c));
    state = press(state, data, enter); // commit the typed key
    state = moveCursor(state, data, 6); // the Save row
    const saved = modelsTab.reduce(state, enter, data);
    expect(saved.effects.map((e) => e.type)).toEqual(["saveKey", "edit"]);
    const keyEffect = saved.effects[0]!;
    expect(keyEffect.type).toBe("saveKey");
    if (keyEffect.type === "saveKey") {
      expect(keyEffect.destination).toBe("http://other.test:9090");
      expect(keyEffect.name).toBe("LOCAL_API_KEY");
    }

    // "no key" is the other way out for a custom server: the tokenEnv key is deleted.
    state = press(modelsTab.init(data), data, enter);
    state = moveCursor(state, data, 1);
    state = press(state, data, enter);
    for (let i = 0; i < 24; i++) state = press(state, data, backspace);
    for (const c of "http://other.test:9090") state = press(state, data, ch(c));
    state = press(state, data, enter); // commit
    state = press(state, data, ch("n")); // no key
    state = moveCursor(state, data, 6); // the Save row
    const noKeySave = modelsTab.reduce(state, enter, data);
    expect(noKeySave.effects.map((e) => e.type)).toEqual(["edit"]);
    const edit = noKeySave.effects[0]!;
    expect(edit.type).toBe("edit");
    if (edit.type === "edit") {
      expect(edit.target).toBe("shared");
      const tokenEnvEdit = edit.edits.find((e) => e.path.join(".") === "profiles.local-qwen.tokenEnv");
      expect(tokenEnvEdit).toBeDefined();
      expect(tokenEnvEdit!.value).toBeUndefined();
      expect(tokenEnvEdit!.expect).toEqual({ value: "LOCAL_API_KEY" });
    }
  });

  it("moves cursor up with the up key", () => {
    const data = makeData();
    let state = press(modelsTab.init(data), data, enter);
    state = moveCursor(state, data, 2);
    state = press(state, data, { name: "up" });
    expect(openForm(state).cursor).toBe(1);
  });

  it("deletes the limit key when the field is emptied, and refuses a number that is not whole", () => {
    const data = makeData();
    // Empty the context limit: the save deletes the key, with the old value as expect.
    let state = press(modelsTab.init(data), data, enter);
    state = moveCursor(state, data, 3); // context limit row
    state = press(state, data, enter); // start editing
    for (let i = 0; i < 6; i++) state = press(state, data, backspace); // clear 128000
    state = press(state, data, enter); // commit the empty value
    state = moveCursor(state, data, 4); // the Save row
    const emptied = modelsTab.reduce(state, enter, data);
    expect(emptied.effects.map((e) => e.type)).toEqual(["edit"]);
    const edit = emptied.effects[0]!;
    expect(edit.type).toBe("edit");
    if (edit.type === "edit") {
      expect(edit.edits).toEqual([
        { path: ["profiles", "local-qwen", "contextWindow"], value: undefined, expect: { value: 128000 } },
      ]);
    }
    // A number that does not parse whole is refused on the spot, under the field.
    state = press(modelsTab.init(data), data, enter);
    state = moveCursor(state, data, 3);
    state = press(state, data, enter);
    state = press(state, data, ch("1"));
    state = press(state, data, ch("x"));
    const bad = modelsTab.reduce(state, enter, data);
    const form = openForm(bad.state);
    expect(form.editing).toBe("contextWindow");
    expect(form.fieldErrors.contextWindow).toBe("must be a whole number");
    expect(bad.effects).toEqual([]);
  });

  it("validates with the profile schema and shows the message under the field", () => {
    const data = makeData();
    // Empty the model: the schema refuses it and the message lands under the model field.
    let state = press(modelsTab.init(data), data, enter);
    state = press(state, data, enter); // start editing the model
    for (let i = 0; i < 14; i++) state = press(state, data, backspace); // clear qwen4-35b-a3b
    state = press(state, data, enter); // commit
    state = moveCursor(state, data, 7); // the Save row
    const refused = modelsTab.reduce(state, enter, data);
    expect(refused.effects).toEqual([]);
    const form = openForm(refused.state);
    expect(form.fieldErrors.model).toBeDefined();
    expect(form.error).toBeDefined();
    const text = renderView(refused.state, data, 100, 24);
    expect(text).toContain("model");
  });

  it("asks before leaving a changed form and leaves an unchanged one at once", () => {
    const data = makeData();
    // Unchanged: esc leaves without a question.
    const unchanged = modelsTab.reduce(press(modelsTab.init(data), data, enter), escape, data);
    expect(unchanged.state.screen.kind).toBe("list");
    // Changed: esc asks first; enter confirms the leave.
    let state = press(modelsTab.init(data), data, enter);
    state = press(state, data, enter); // edit the model
    state = press(state, data, ch("X"));
    state = press(state, data, enter); // commit
    const asked = modelsTab.reduce(state, escape, data);
    expect(asked.state.screen.kind).toBe("form");
    expect(renderView(asked.state, data, 100, 20)).toContain("Unsaved changes");
    const left = modelsTab.reduce(asked.state, enter, data);
    expect(left.state.screen.kind).toBe("list");
    // Esc again while asking stays in the form.
    const stayed = modelsTab.reduce(asked.state, escape, data);
    expect(stayed.state.screen.kind).toBe("form");
    expect(openForm(stayed.state).askLeave).toBe(false);
  });

  it("keeps an open form with everything typed when an effect fails, and drops the typed key", () => {
    const data = makeData();
    let state = press(modelsTab.init(data), data, enter);
    state = press(state, data, enter); // edit the model
    state = press(state, data, ch("X"));
    state = press(state, data, enter); // commit
    // Type a key, then fail: the form stays open with the typed model, the key is dropped.
    state = moveCursor(state, data, 1); // key row
    state = press(state, data, enter); // masked input
    for (const c of "s3cr3t") state = press(state, data, ch(c));
    state = press(state, data, enter); // commit the key
    expect(openForm(state).typedKey).toBe("s3cr3t");
    const failed = modelsTab.failed(state, "boom", data);
    expect(failed.screen.kind).toBe("form");
    const form = openForm(failed);
    expect(form.texts.model).toContain("X");
    expect(form.typedKey).toBeUndefined();
    // The shell shows the failure message itself; the form does not repeat it.
    expect(form.error).toBeUndefined();
    // clearSecrets drops the typed key from an open form too.
    const cleared = modelsTab.clearSecrets(state);
    expect(openForm(cleared).typedKey).toBeUndefined();
    expect(JSON.stringify(cleared)).not.toContain("s3cr3t");
  });

  it("generates a credential variable name from the model's name", () => {
    expect(generateKeyName("local-qwen", [])).toBe("LOCAL_QWEN_KEY");
    expect(generateKeyName("local-qwen", ["LOCAL_QWEN_KEY"])).toBe("LOCAL_QWEN_KEY_2");
    expect(generateKeyName("123x", [])).toBe("K_123X_KEY");
  });

  it("opens pickers on the current value, so open and enter change nothing", () => {
    const data = makeData();
    // The effort picker opens on "high": enter selects it again, changing nothing.
    let state = press(modelsTab.init(data), data, enter);
    state = moveCursor(state, data, 5); // the effort row
    state = press(state, data, enter); // open the picker on "high"
    expect(renderView(state, data, 100, 24)).toContain("effort: high");
    const same = modelsTab.reduce(state, enter, data);
    expect(same.effects).toEqual([]);
    expect(openForm(same.state).picks.effort).toBe("high");
    // Down moves to "max"; enter chooses it.
    const moved = modelsTab.reduce(state, down, data);
    const chosen = modelsTab.reduce(moved.state, enter, data);
    expect(openForm(chosen.state).picks.effort).toBe("max");
    // The Save-to picker opens on the current value too.
    state = press(modelsTab.init(data), data, enter);
    state = moveCursor(state, data, 7); // the Save-to row
    state = press(state, data, enter); // open on "shared (all repos)"
    const saveToSame = modelsTab.reduce(state, enter, data);
    expect(openForm(saveToSame.state).saveTo).toBe("shared");
  });

  it("opens unset number fields empty, marked Empty = default, and emits no edit unchanged", () => {
    const data = makeData();
    // go-deepseek has no limits in its raw entry: the fields open empty.
    let state = modelsTab.init(data);
    state = press(state, data, down);
    state = press(state, data, enter); // form on go-deepseek
    const text = renderView(state, data, 100, 24);
    expect(text).toContain("context limit: Empty = default");
    expect(text).toContain("output limit: Empty = default");
    // Saving without a change lists nothing: no effects, one note.
    state = moveCursor(state, data, 7); // the Save row
    const unchanged = modelsTab.reduce(state, enter, data);
    expect(unchanged.effects).toEqual([]);
    expect(openForm(unchanged.state).error).toBe("Nothing changed.");
  });

  it("shows the end of a text field longer than the terminal", () => {
    const data = makeData();
    const state = press(modelsTab.init(data), data, enter); // form on local-qwen
    const text = renderView(state, data, 20, 24);
    const line = text.split("\n").find((l) => l.includes("8080"));
    expect(line).toBeDefined();
    // The leading "…" marks the cut; the end of the address stays visible.
    expect(line!.trimStart().startsWith("…")).toBe(true);
    for (const l of text.split("\n")) {
      expect(l.length).toBeLessThanOrEqual(20);
    }
  });
});

describe("toEdits", () => {
  it("writes only the changed keys, each with expect", () => {
    const before = { backend: "custom", baseUrl: "http://h:8080", model: "m", contextWindow: 128000 };
    const after: Profile = { backend: "custom", baseUrl: "http://h:8080", model: "m2", contextWindow: 256000 };
    const edits = toEdits("x", before, after, "shared");
    expect(edits.map((e) => e.path.join("."))).toEqual(["profiles.x.model", "profiles.x.contextWindow"]);
    expect(edits[0]!.expect).toEqual({ value: "m" });
    expect(edits[1]!.value).toBe(256000);
    expect(edits[1]!.expect).toEqual({ value: 128000 });
    // An unchanged profile produces no edits at all.
    expect(toEdits("x", before, { backend: "custom", baseUrl: "http://h:8080", model: "m", contextWindow: 128000 }, "shared")).toEqual([]);
  });

  it("edits native.contextWindow when the entry uses native, contextWindow otherwise", () => {
    const nativeBefore = {
      backend: "custom",
      baseUrl: "http://h:8080",
      model: "m",
      runtime: "deepseek-harness",
      native: { contextWindow: 100000, maxOutputTokens: 1000 },
    };
    const nativeAfter: Profile = {
      backend: "custom",
      baseUrl: "http://h:8080",
      model: "m",
      runtime: "deepseek-harness",
      contextWindow: 200000,
      maxOutputTokens: 1000,
    };
    const nativeEdits = toEdits("x", nativeBefore, nativeAfter, "shared");
    expect(nativeEdits.map((e) => e.path.join("."))).toEqual(["profiles.x.native.contextWindow"]);
    expect(nativeEdits[0]!.value).toBe(200000);
    expect(nativeEdits[0]!.expect).toEqual({ value: 100000 });
    // The top-level form of the same change.
    const plainBefore = { backend: "custom", baseUrl: "http://h:8080", model: "m", contextWindow: 100000 };
    const plainAfter: Profile = { backend: "custom", baseUrl: "http://h:8080", model: "m", contextWindow: 200000 };
    const plainEdits = toEdits("x", plainBefore, plainAfter, "shared");
    expect(plainEdits.map((e) => e.path.join("."))).toEqual(["profiles.x.contextWindow"]);
  });

  it("writes a brand-new repo entry whole, with nothing expected on disk", () => {
    const edits = toEdits("x", undefined, QWEN, "repo");
    expect(edits.length).toBe(1);
    expect(edits[0]!.path).toEqual(["profiles", "x"]);
    expect(edits[0]!.expect).toEqual({ value: undefined });
    expect(edits[0]!.value).toMatchObject({
      backend: "custom",
      model: "qwen4-35b-a3b",
      baseUrl: "http://192.168.3.43:8080",
      tokenEnv: "LOCAL_API_KEY",
    });
  });
});

describe("the save destination", () => {
  it("'only this repo' writes the full entry into the repo; removing the override deletes it there", () => {
    const data = makeData();
    // A shared model: the Save-to row switches to "only this repo", and the save writes one
    // whole entry into the repo config.
    let state = press(modelsTab.init(data), data, enter); // form on local-qwen, cursor at model
    state = moveCursor(state, data, 7); // the Save-to row
    expect(renderView(state, data, 120, 24)).toContain("Save to: shared (all repos)");
    state = press(state, data, enter); // the picker opens on the current value
    expect(renderView(state, data, 120, 24)).toContain("shared (all repos)");
    state = press(state, data, down); // move to "only this repo"
    state = press(state, data, enter); // choose it
    expect(renderView(state, data, 120, 24)).toContain("Save to: only this repo");
    state = moveCursor(state, data, 1); // the Save row
    const saved = modelsTab.reduce(state, enter, data);
    expect(saved.effects.map((e) => e.type)).toEqual(["edit"]);
    const edit = saved.effects[0]!;
    expect(edit.type).toBe("edit");
    if (edit.type === "edit") {
      expect(edit.target).toBe("repo");
      expect(edit.edits.length).toBe(1);
      expect(edit.edits[0]!.path).toEqual(["profiles", "local-qwen"]);
      expect(edit.edits[0]!.expect).toEqual({ value: undefined });
      expect(edit.edits[0]!.value).toMatchObject({ backend: "custom", model: "qwen4-35b-a3b" });
    }
    // The override row: removing it deletes the repo entry, expecting the raw entry on disk.
    let ovr = modelsTab.init(data);
    ovr = press(ovr, data, down);
    ovr = press(ovr, data, down);
    ovr = press(ovr, data, down); // ovr is the fourth row
    ovr = press(ovr, data, enter); // form on ovr
    ovr = moveCursor(ovr, data, 9); // the Remove the override row
    expect(renderView(ovr, data, 120, 24)).toContain("Remove the override");
    const removing = modelsTab.reduce(ovr, enter, data);
    expect(removing.state.screen.kind).toBe("delete");
    const text = renderView(removing.state, data, 120, 24);
    expect(text).toContain("The shared model applies again");
    expect(text).toContain("Its key stays in the Keys tab");
    const gone = modelsTab.reduce(removing.state, enter, data);
    expect(gone.effects.map((e) => e.type)).toEqual(["edit"]);
    const del = gone.effects[0]!;
    expect(del.type).toBe("edit");
    if (del.type === "edit") {
      expect(del.target).toBe("repo");
      expect(del.edits.length).toBe(1);
      expect(del.edits[0]!.path).toEqual(["profiles", "ovr"]);
      expect(del.edits[0]!.value).toBeUndefined();
      expect(del.edits[0]!.expect).toEqual({ value: RAW_REPO.profiles.ovr });
    }
  });
});

describe("the test screen", () => {
  it("t shows each step as it is reported, says the request may cost a fraction of a cent, and esc cancels", () => {
    const data = makeData();
    const asked = modelsTab.reduce(modelsTab.init(data), ch("t"), data);
    expect(asked.state.screen.kind).toBe("test");
    const text = renderView(asked.state, data, 100, 20);
    expect(text).toContain("This sends one small request and may cost a fraction of a cent.");
    const running = modelsTab.reduce(asked.state, enter, data);
    expect(running.effects.map((e) => e.type)).toEqual(["testModel"]);
    const startEffect = running.effects[0]!;
    expect(startEffect.type).toBe("testModel");
    const id = startEffect.type === "testModel" ? startEffect.id : -1;
    expect(testOf(running.state)?.phase).toBe("running");
    // The spinner advances on tick.
    const ticked = modelsTab.tick(running.state);
    expect(testOf(ticked.state)?.frame).toBe(1);
    // Esc cancels with the cancel effect and returns to the list.
    const cancelled = modelsTab.reduce(running.state, escape, data);
    expect(cancelled.effects).toEqual([{ type: "cancel", id }]);
    expect(cancelled.state.screen.kind).toBe("list");
  });

  it("says the Claude test only checks the login", () => {
    const data = makeData();
    let state = modelsTab.init(data);
    state = press(state, data, down);
    state = press(state, data, down); // repo-claude
    const asked = modelsTab.reduce(state, ch("t"), data);
    expect(renderView(asked.state, data, 100, 20)).toContain("only checks your login");
  });

  it("ignores a test result with an old id", () => {
    const data = makeData();
    let state = modelsTab.init(data);
    state = press(state, data, ch("t"));
    state = press(state, data, enter); // running with the first id
    expect(testOf(state)?.id).toBe(1);
    // A result with another id changes nothing.
    const stale = modelsTab.receive(state, { type: "test", id: 99, result: { steps: [] } }, data);
    expect(stale).toBe(state);
    const current = modelsTab.receive(
      state,
      { type: "test", id: 1, result: { steps: [{ step: "reachable", ok: true }] } },
      data,
    );
    expect(testOf(current.state)?.phase).toBe("done");
    expect(testOf(current.state)?.result?.steps.length).toBe(1);
  });

  it("shows every step with ok or failed, its detail, and the time to first output", () => {
    const data = makeData();
    let state = modelsTab.init(data);
    state = press(state, data, ch("t"));
    state = press(state, data, enter);
    state = modelsTab.receive(
      state,
      {
        type: "test",
        id: 1,
        result: {
          steps: [
            { step: "reachable", ok: true },
            { step: "key", ok: true },
            { step: "model", ok: true },
            { step: "stream", ok: true },
            { step: "tools", ok: false, detail: "The reply contained no tool call." },
          ],
          firstOutputMs: 123,
        },
      },
      data,
    );
    const text = renderView(state, data, 100, 24);
    expect(text).toContain("reachable");
    expect(text).toContain("key");
    expect(text).toContain("model");
    expect(text).toContain("stream");
    expect(text).toContain("tools");
    expect(text).toContain("ok");
    expect(text).toContain("failed");
    expect(text).toContain("The reply contained no tool call.");
    expect(text).toContain("first output after 123 ms");
  });
});

describe("deleting", () => {
  it("d is refused while a role uses the model, naming the roles", () => {
    const data = makeData();
    const refused = modelsTab.reduce(modelsTab.init(data), ch("d"), data);
    expect(refused.effects).toEqual([]);
    expect(refused.state.screen.kind).toBe("list");
    const text = renderView(refused.state, data, 120, 20);
    expect(text).toContain("used by roles coder, reviewer");
    expect(text).toContain("local-qwen");
  });

  it("d on a shared model warns that other repos may use it; the key stays", () => {
    const data = makeData();
    let state = modelsTab.init(data);
    state = press(state, data, down); // go-deepseek: no roles use it
    const asked = modelsTab.reduce(state, ch("d"), data);
    expect(asked.state.screen.kind).toBe("delete");
    const text = renderView(asked.state, data, 120, 20);
    expect(text).toContain("Other repos may use it");
    expect(text).toContain("Its key stays in the Keys tab");
    const deleted = modelsTab.reduce(asked.state, enter, data);
    expect(deleted.effects.map((e) => e.type)).toEqual(["edit"]);
    expect(deleted.state.screen.kind).toBe("list");
    const edit = deleted.effects[0]!;
    expect(edit.type).toBe("edit");
    if (edit.type === "edit") {
      expect(edit.target).toBe("shared");
      expect(edit.edits.length).toBe(1);
      expect(edit.edits[0]!.path).toEqual(["profiles", "go-deepseek"]);
      expect(edit.edits[0]!.value).toBeUndefined();
      // The whole entry is deleted with the raw entry as expect; the key is untouched.
      expect(edit.edits[0]!.expect).toEqual({ value: RAW_SHARED.profiles["go-deepseek"] });
    }
  });
});

// ---------------------------------------------------------------------------
// Through the real app (runSettings), as tests/settings-app.test.ts does
// ---------------------------------------------------------------------------

const ENV_KEYS = ["HARNESS_HOME", "LOCAL_API_KEY", "TEST_MODEL_KEY", "OPENCODE_API_KEY", "DEEPSEEK_API_KEY"];

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function waitFor(check: () => boolean, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (check()) return;
    await sleep(10);
  }
  if (!check()) throw new Error("waitFor timed out");
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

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

function makeOutput(columns = 100, rows = 30): {
  chunks: string[];
  stream: NodeJS.WriteStream;
} {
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

const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const visible = (s: string): string => s.replace(ANSI_RE, "");

const K = {
  enter: "\r",
  escape: "\x1b",
  ctrlC: "\x03",
  backspace: "\x7f",
  up: "\x1b[A",
  down: "\x1b[B",
};

let dirs: string[] = [];
const saved: Record<string, string | undefined> = {};
let home: string;
let repo: string;
const active: { input: FakeInput; promise: Promise<void> }[] = [];

beforeEach(() => {
  for (const k of ENV_KEYS) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
  home = mkdtempSync(join(tmpdir(), "th-models-home-"));
  dirs.push(home);
  process.env.HARNESS_HOME = home;
  const d = mkdtempSync(join(tmpdir(), "th-models-"));
  dirs.push(d);
  repo = join(d, "repo");
  mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.name", "T");
  git(repo, "config", "user.email", "t@example.com");
  git(repo, "config", "commit.gpgsign", "false");
  mkdirSync(join(repo, ".harness"), { recursive: true });
  writeFileSync(join(repo, ".gitignore"), ".harness/\n");
  git(repo, "add", ".gitignore");
  git(repo, "commit", "-q", "-m", "init");
});

afterEach(async () => {
  while (active.length) {
    const app = active.pop()!;
    app.input.emitData(K.ctrlC);
    await app.promise.catch(() => undefined);
  }
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const configFile = (): string => join(repo, ".harness", "config.yaml");
const writeConfig = (text: string): void => writeFileSync(configFile(), text);
const sharedText = (): string => readFileSync(modelsFile(process.env), "utf8");

describe("through the app", () => {
  it("saves only the changed fields and keeps the entry's comments", async () => {
    writeFileSync(
      modelsFile(process.env),
      `# Shared models for every repo.
profiles:
  # The local Qwen server
  local-qwen:
    backend: custom
    baseUrl: http://h:8080
    model: qwen4-35b-a3b
    tokenEnv: LOCAL_API_KEY
    contextWindow: 128000
`,
    );
    writeConfig(`maxParallel: 3
roles:
  coder: { profile: local-qwen }
`);
    const input = new FakeInput();
    const output = makeOutput();
    const promise = runSettings({ cwd: repo, input: input as unknown as NodeJS.ReadStream, output: output.stream });
    active.push({ input, promise });
    // Open the form on the shared model, edit the context limit, save.
    input.emitData(K.enter); // open the form (local-qwen is selected)
    input.emitData(K.down);
    input.emitData(K.down);
    input.emitData(K.down); // the context limit row
    input.emitData(K.enter); // start editing
    for (let i = 0; i < 6; i++) input.emitData(K.backspace); // clear 128000
    input.emitData("256000");
    input.emitData(K.enter); // commit, cursor moves to the output limit row
    input.emitData(K.down);
    input.emitData(K.down);
    input.emitData(K.down);
    input.emitData(K.down); // the Save row
    input.emitData(K.enter); // save
    await waitFor(() => sharedText().includes("contextWindow: 256000"));
    const text = sharedText();
    expect(text).toContain("contextWindow: 256000");
    expect(text).not.toContain("contextWindow: 128000");
    // The comments and the untouched lines keep their bytes.
    expect(text).toContain("# Shared models for every repo.");
    expect(text).toContain("# The local Qwen server");
    expect(text).toContain("tokenEnv: LOCAL_API_KEY");
    // The status line says when the change applies.
    await waitFor(() => visible(output.chunks.join("")).includes("Applies from the next helper"));
    expect(visible(output.chunks.join("")).toLowerCase()).toContain("applies from the next helper");
    input.emitData(K.ctrlC);
    await promise;
    active.pop();
  });

  it("tests a model with an injected fetch and shows the steps", async () => {
    process.env.TEST_MODEL_KEY = "sk-test-value";
    writeConfig(`maxParallel: 3
roles: {}
profiles:
  local-p: { backend: custom, baseUrl: "http://h:8080", model: qwen-local, tokenEnv: TEST_MODEL_KEY }
`);
    const sse = [
      'data: {"type":"message_start","message":{}}\n\n',
      'data: {"type":"content_block_start","index":0,"content_block":{"type":"text"}}\n\n',
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}\n\n',
      'data: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"t1","name":"report_ready","input":{}}}\n\n',
      'data: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{}"}}\n\n',
    ].join("");
    const fetchImpl: typeof fetch = async () => new Response(sse, { status: 200 });
    const input = new FakeInput();
    const output = makeOutput(100, 30);
    const promise = runSettings({
      cwd: repo,
      input: input as unknown as NodeJS.ReadStream,
      output: output.stream,
      fetch: fetchImpl,
    });
    active.push({ input, promise });
    input.emitData("t");
    await waitFor(() => visible(output.chunks.join("")).includes("may cost a fraction of a cent"));
    input.emitData(K.enter); // start the test
    await waitFor(() => visible(output.chunks.join("")).includes("tools"));
    const text = visible(output.chunks.join(""));
    expect(text).toContain("reachable");
    expect(text).toContain("key");
    expect(text).toContain("model");
    expect(text).toContain("stream");
    expect(text).toContain("tools");
    expect(text).toContain("first output after");
    expect(text).not.toContain("failed");
    // The key value never appears in any frame.
    expect(text).not.toContain("sk-test-value");
    input.emitData(K.enter); // back to the list
    input.emitData(K.ctrlC);
    await promise;
    active.pop();
  });
});