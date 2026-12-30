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
  THINKING_DEFAULT,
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
const DS: Profile = {
  backend: "custom",
  baseUrl: "http://ds:9090",
  model: "ds-model",
  runtime: "deepseek-harness",
  native: { contextWindow: 100000, maxOutputTokens: 1000, thinkingFormat: "openai" },
};

const ROW_QWEN: ModelRow = { name: "local-qwen", profile: QWEN, source: "shared", key: "saved", roles: ["coder", "reviewer"] };
const ROW_GO: ModelRow = { name: "go-deepseek", profile: GO, source: "shared", key: "saved", roles: [] };
const ROW_CLAUDE: ModelRow = { name: "repo-claude", profile: CLAUDE, source: "repo", key: "login", roles: ["explorer"] };
const ROW_OVR: ModelRow = { name: "ovr", profile: GO, source: "repo-override", key: "missing", roles: [] };
const ROW_DS: ModelRow = { name: "ds", profile: DS, source: "shared", key: "not-needed", roles: [] };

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

const RAW_DS = {
  backend: "custom",
  baseUrl: "http://ds:9090",
  model: "ds-model",
  runtime: "deepseek-harness",
  native: { contextWindow: 100000, maxOutputTokens: 1000, thinkingFormat: "openai" },
};

// A common shape: the context limit at the top level and only the thinking format under native.
const DS_TOP: Profile = {
  backend: "custom",
  baseUrl: "http://ds:9090",
  model: "ds-model",
  runtime: "deepseek-harness",
  native: { contextWindow: 524288, maxOutputTokens: 49152, thinkingFormat: "openai" },
};
const ROW_DS_TOP: ModelRow = { name: "ds-top", profile: DS_TOP, source: "shared", key: "not-needed", roles: [] };
const RAW_DS_TOP = {
  backend: "custom",
  baseUrl: "http://ds:9090",
  model: "ds-model",
  runtime: "deepseek-harness",
  contextWindow: 524288,
  native: { thinkingFormat: "openai" },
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

/** The test screen's state when the screen is a test, typed for the assertions. */
function testOf(state: ModelsState): TestScreenState | undefined {
  return state.screen.kind === "test" ? state.screen.test : undefined;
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
    // The full source wording is shown, not cut to a fixed column.
    expect(text).toContain("this repo (over shared)");
    // The selected row's roles line; other rows show no line.
    expect(text.split("\n").filter((l) => l.includes("used by")).length).toBe(1);
  });

  it("drops roles, then address, then key state on narrow screens, cutting model then name", () => {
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
    const narrow = renderView(state, data, 65, 20);
    expect(narrow).not.toContain("key saved");
    expect(narrow).toContain("shared");
    // Still too narrow: the model column is cut first, the name stays.
    const cut = renderView(state, data, 50, 20);
    expect(cut).toContain("local-qwen");
    expect(cut).not.toContain("qwen4-35b-a3b");
    for (const line of cut.split("\n")) {
      expect(line.length).toBeLessThanOrEqual(50);
    }
    // Too narrow even for that: cut with an ellipsis, never wider than the screen.
    const tiny = renderView(state, data, 30, 20);
    expect(tiny).toContain("…");
    for (const line of tiny.split("\n")) {
      expect(line.length).toBeLessThanOrEqual(30);
    }
  });

  it("says so in one line when there are no models", () => {
    const data = makeData({ models: [] });
    const text = renderView(modelsTab.init(data), data, 80, 20);
    expect(text.trim()).toBe("No models yet. Press a to add one.");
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
    expect(hints[0]).toBe("a add  enter edit  t test  d delete  m move  tab next tab  esc quit");
  });
});

describe("the edit form", () => {
  it("hides fields that do not apply", () => {
    // custom + tokenEnv: address and key; no thinking format on the claude-code runtime.
    expect(visibleFields(QWEN).map((f) => f.id)).toEqual([
      "model", "address", "key", "contextWindow", "maxOutputTokens", "effort", "runtime",
    ]);
    // Thinking format only for custom + deepseek-harness.
    expect(visibleFields(DS).map((f) => f.id)).toContain("thinkingFormat");
    expect(visibleFields({ ...GO, runtime: "deepseek-harness" }).map((f) => f.id)).not.toContain("thinkingFormat");
    expect(visibleFields({ ...CLAUDE, runtime: "deepseek-harness" }).map((f) => f.id)).not.toContain("thinkingFormat");
    // Address only for custom; no address for the fixed backends.
    expect(visibleFields(GO).map((f) => f.id)).not.toContain("address");
    expect(visibleFields(CLAUDE).map((f) => f.id)).not.toContain("address");
    // Every backend except anthropic has a key row: a custom server may gain a key.
    expect(visibleFields(GO).map((f) => f.id)).toContain("key");
    expect(visibleFields(CLAUDE).map((f) => f.id)).not.toContain("key");
    expect(visibleFields({ backend: "custom", baseUrl: "http://h:8080", model: "m" }).map((f) => f.id)).toContain("key");
  });

  it("shows a key row for a custom server without a key and generates a variable name for a typed one", () => {
    const noKeyProfile: Profile = { backend: "custom", baseUrl: "http://nk:9090", model: "nk-model" };
    const row: ModelRow = { name: "nk", profile: noKeyProfile, source: "shared", key: "not-needed", roles: [] };
    const data = makeData({
      models: [row],
      rawShared: { profiles: { nk: { backend: "custom", baseUrl: "http://nk:9090", model: "nk-model" } } },
    });
    // rows: model(0), address(1), key(2), ctx(3), out(4), effort(5), runtime(6), saveTo(7), save(8), test(9)
    let state = press(modelsTab.init(data), data, enter);
    expect(openForm(state).visible).toContain("key");
    state = moveCursor(state, data, 2); // the key row
    state = press(state, data, enter); // the masked input opens
    for (const c of "nk-secret") state = press(state, data, ch(c));
    state = press(state, data, enter); // commit the typed key
    expect(openForm(state).typedKey).toBe("nk-secret");
    state = moveCursor(state, data, 6); // the save row
    const saved = modelsTab.reduce(state, enter, data);
    expect(saved.effects.map((e) => e.type)).toEqual(["saveKey", "edit"]);
    const keyEffect = saved.effects[0]!;
    if (keyEffect.type === "saveKey") {
      expect(keyEffect.name).toBe("NK_KEY");
      expect(keyEffect.destination).toBe("http://nk:9090");
    }
    const edit = saved.effects[1]!;
    expect(edit.type).toBe("edit");
    if (edit.type === "edit") {
      const tokenEnvEdit = edit.edits.find((e) => e.path.join(".") === "profiles.nk.tokenEnv");
      expect(tokenEnvEdit).toBeDefined();
      expect(tokenEnvEdit!.value).toBe("NK_KEY");
      expect(tokenEnvEdit!.expect).toEqual({ value: undefined });
    }
  });

  it("shows the name and backend, and the current values", () => {
    const data = makeData();
    const state = press(modelsTab.init(data), data, enter);
    const text = renderView(state, data, 100, 24);
    expect(text).toContain("Edit model 'local-qwen'");
    expect(text).toContain("name: local-qwen");
    expect(text).toContain("backend: custom");
    // The labels are padded to the widest one ("context limit"), then two spaces; no colon.
    expect(text).toContain(`model${" ".repeat(10)}qwen4-35b-a3b`);
    expect(text).toContain(`address${" ".repeat(8)}http://192.168.3.43:8080`);
    expect(text).toContain("context limit  128000");
    expect(text).toContain(`Save to${" ".repeat(8)}shared (all repos)`);
    expect(text).toContain("Save");
    expect(text).toContain("Test");
  });

  it("aligns the form as a label/value table", () => {
    const data = makeData({ models: [ROW_DS], rawShared: { profiles: { ds: RAW_DS } } });
    const state = press(modelsTab.init(data), data, enter);
    const text = renderView(state, data, 100, 24);
    // "thinking format" is the widest label; every field value starts at the same column.
    expect(text).toContain(`model${" ".repeat(12)}ds-model`);
    expect(text).toContain("thinking format  openai");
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
    expect(pathSave.state.screen.kind).toBe("list");
    expect(pathSave.state.draft).toBeDefined();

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
    expect(blocked.state.screen.kind).toBe("form");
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
    expect(saved.state.screen.kind).toBe("list");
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
    state = press(state, data, ch("n")); // no key, on the key row
    state = moveCursor(state, data, 6); // the Save row
    const noKeySave = modelsTab.reduce(state, enter, data);
    expect(noKeySave.effects.map((e) => e.type)).toEqual(["edit"]);
    expect(noKeySave.state.screen.kind).toBe("list");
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

  it("saves a typed key alone when no field changed", () => {
    const data = makeData();
    // custom: replacing the key of a model that already has one changes no field at all.
    let state = press(modelsTab.init(data), data, enter); // form on local-qwen
    state = moveCursor(state, data, 2); // the key row
    state = press(state, data, enter); // the masked input opens
    for (const c of "new-secret") state = press(state, data, ch(c));
    state = press(state, data, enter); // commit the typed key
    state = moveCursor(state, data, 6); // the Save row
    const saved = modelsTab.reduce(state, enter, data);
    expect(saved.state.screen.kind).toBe("list");
    expect(saved.effects.map((e) => e.type)).toEqual(["saveKey"]);
    const keyEffect = saved.effects[0]!;
    if (keyEffect.type === "saveKey") {
      expect(keyEffect.name).toBe("LOCAL_API_KEY");
      expect(keyEffect.destination).toBe("http://192.168.3.43:8080");
      expect(keyEffect.value).toBe("new-secret");
    }
    // opencode-go: the key lives under OPENCODE_API_KEY and the entry gains no tokenEnv.
    let go = modelsTab.init(data);
    go = press(go, data, down); // go-deepseek
    go = press(go, data, enter); // form
    go = moveCursor(go, data, 1); // the key row
    go = press(go, data, enter); // the masked input opens
    for (const c of "go-secret") go = press(go, data, ch(c));
    go = press(go, data, enter); // commit the typed key
    go = moveCursor(go, data, 6); // the Save row
    const goSaved = modelsTab.reduce(go, enter, data);
    expect(goSaved.state.screen.kind).toBe("list");
    expect(goSaved.effects.map((e) => e.type)).toEqual(["saveKey"]);
    const goKey = goSaved.effects[0]!;
    if (goKey.type === "saveKey") {
      expect(goKey.name).toBe("OPENCODE_API_KEY");
      expect(goKey.destination).toBe("opencode-go");
      expect(goKey.value).toBe("go-secret");
    }
  });

  it("does not ask for the key again when a key is already saved for the new destination", () => {
    const data = makeData({
      keys: [{ kind: "model", name: "LOCAL_API_KEY", destination: "http://other.test:9090", usedBy: [], state: "saved" }],
    });
    let state = press(modelsTab.init(data), data, enter);
    state = moveCursor(state, data, 1); // address row
    state = press(state, data, enter);
    for (let i = 0; i < 24; i++) state = press(state, data, backspace);
    for (const c of "http://other.test:9090") state = press(state, data, ch(c));
    state = press(state, data, enter); // commit
    state = moveCursor(state, data, 6); // the Save row
    const saved = modelsTab.reduce(state, enter, data);
    expect(saved.effects.map((e) => e.type)).toEqual(["edit"]);
    expect(saved.state.screen.kind).toBe("list");
  });

  it("the no-key choice works only on the key row of a custom server", () => {
    const data = makeData();
    let state = press(modelsTab.init(data), data, enter); // form on local-qwen, cursor at the model row
    // n on the model row does nothing.
    const onModel = modelsTab.reduce(state, ch("n"), data);
    expect(openForm(onModel.state).noKey).toBe(false);
    // n on the key row of a custom server chooses "no key", and the row shows it.
    state = moveCursor(state, data, 2); // the key row
    const chosen = modelsTab.reduce(state, ch("n"), data);
    expect(openForm(chosen.state).noKey).toBe(true);
    expect(renderView(chosen.state, data, 100, 20)).toContain("no key (n to undo)");
    // n again undoes it.
    const undone = modelsTab.reduce(chosen.state, ch("n"), data);
    expect(openForm(undone.state).noKey).toBe(false);
    // On a server that needs a key (opencode-go), n does nothing.
    let go = modelsTab.init(data);
    go = press(go, data, down); // go-deepseek
    go = press(go, data, enter); // form
    go = moveCursor(go, data, 1); // its key row
    const onGo = modelsTab.reduce(go, ch("n"), data);
    expect(openForm(onGo.state).noKey).toBe(false);
  });

  it("the Test row follows the key re-entry rule", () => {
    const data = makeData();
    let state = press(modelsTab.init(data), data, enter);
    state = moveCursor(state, data, 1); // address row
    state = press(state, data, enter);
    for (let i = 0; i < 24; i++) state = press(state, data, backspace);
    for (const c of "http://other.test:9090") state = press(state, data, ch(c));
    state = press(state, data, enter); // commit, cursor at the key row
    state = moveCursor(state, data, 7); // the Test row
    const blocked = modelsTab.reduce(state, enter, data);
    expect(blocked.state.screen.kind).toBe("form");
    expect(blocked.effects).toEqual([]);
    expect(openForm(blocked.state).error).toContain("key again");
    // With the key typed again, the test opens with the typed key.
    state = moveUp(state, data, 7); // back to the key row
    state = press(state, data, enter); // the masked input opens
    for (const c of "new-secret") state = press(state, data, ch(c));
    state = press(state, data, enter); // commit
    state = moveCursor(state, data, 7); // the Test row
    const tested = modelsTab.reduce(state, enter, data);
    expect(tested.state.screen.kind).toBe("test");
    expect(testOf(tested.state)?.draft.key).toBe("new-secret");
    expect(testOf(tested.state)?.draft.profile.baseUrl).toBe("http://other.test:9090");
  });

  it("a typed key stays only for the destination it was typed for (key then address, and after another change)", () => {
    const data = makeData();
    // Key first, then address to another destination: the typed key is dropped and entering it
    // again is required on Save and on Test.
    let state = press(modelsTab.init(data), data, enter); // form on local-qwen
    state = moveCursor(state, data, 2); // key row
    state = press(state, data, enter); // masked input
    for (const c of "typed-secret") state = press(state, data, ch(c));
    state = press(state, data, enter); // commit key
    expect(openForm(state).typedKey).toBe("typed-secret");
    state = moveUp(state, data, 1); // address row
    state = press(state, data, enter);
    for (let i = 0; i < 24; i++) state = press(state, data, backspace);
    for (const c of "http://other.test:9090") state = press(state, data, ch(c));
    state = press(state, data, enter); // commit address
    let form = openForm(state);
    expect(form.typedKey).toBeUndefined();
    expect(form.error).toContain("key again");
    expect(form.fieldErrors.key).toBeDefined();
    expect(renderView(state, data, 120, 24)).toContain("enter it again");
    // Save is refused and writes nothing.
    state = moveCursor(state, data, 6); // from the key row to the Save row
    const blockedSave = modelsTab.reduce(state, enter, data);
    expect(blockedSave.effects).toEqual([]);
    expect(openForm(blockedSave.state).error).toContain("key again");
    // Test is refused too.
    state = moveCursor(blockedSave.state, data, 1); // Test row (below Save)
    const blockedTest = modelsTab.reduce(state, enter, data);
    expect(blockedTest.effects).toEqual([]);
    expect(blockedTest.state.screen.kind).toBe("form");
    expect(openForm(blockedTest.state).error).toContain("key again");

    // Reverse order: address changed first, then a key typed for it, then the address changed
    // again: the key is dropped, never saved or tested against the third destination.
    let rev = press(modelsTab.init(data), data, enter);
    rev = moveCursor(rev, data, 1); // address row
    rev = press(rev, data, enter);
    for (let i = 0; i < 24; i++) rev = press(rev, data, backspace);
    for (const c of "http://second.test:9090") rev = press(rev, data, ch(c));
    rev = press(rev, data, enter); // commit, cursor at the key row
    rev = press(rev, data, enter); // masked input
    for (const c of "second-secret") rev = press(rev, data, ch(c));
    rev = press(rev, data, enter);
    expect(openForm(rev).typedKey).toBe("second-secret");
    rev = moveUp(rev, data, 1); // address row
    rev = press(rev, data, enter);
    for (let i = 0; i < "http://second.test:9090".length; i++) rev = press(rev, data, backspace);
    for (const c of "http://third.test:9090") rev = press(rev, data, ch(c));
    rev = press(rev, data, enter);
    expect(openForm(rev).typedKey).toBeUndefined();
    expect(openForm(rev).error).toContain("key again");
    rev = moveCursor(rev, data, 6); // Save row
    const revSave = modelsTab.reduce(rev, enter, data);
    expect(revSave.effects).toEqual([]);
    expect(openForm(revSave.state).error).toContain("key again");

    // The same address written differently has the same destination: the key stays and is saved
    // for that origin.
    let same = press(modelsTab.init(data), data, enter);
    same = moveCursor(same, data, 2); // key row
    same = press(same, data, enter);
    for (const c of "same-secret") same = press(same, data, ch(c));
    same = press(same, data, enter);
    same = moveUp(same, data, 1); // address row
    same = press(same, data, enter);
    for (let i = 0; i < 24; i++) same = press(same, data, backspace);
    for (const c of "HTTP://192.168.3.43:8080/") same = press(same, data, ch(c));
    same = press(same, data, enter);
    expect(openForm(same).typedKey).toBe("same-secret");
    expect(openForm(same).error).toBeUndefined();
    same = moveCursor(same, data, 6); // Save row
    const sameSave = modelsTab.reduce(same, enter, data);
    expect(sameSave.effects.map((e) => e.type)).toEqual(["saveKey", "edit"]);
    const sameKey = sameSave.effects[0]!;
    if (sameKey.type === "saveKey") {
      expect(sameKey.destination).toBe("http://192.168.3.43:8080");
      expect(sameKey.value).toBe("same-secret");
    }

    // Typed for another destination and then changed back to the original: the key was dropped
    // and must still be entered again (or "no key" chosen).
    let back = press(modelsTab.init(data), data, enter);
    back = moveCursor(back, data, 2); // key row
    back = press(back, data, enter);
    for (const c of "back-secret") back = press(back, data, ch(c));
    back = press(back, data, enter);
    back = moveUp(back, data, 1); // address row
    back = press(back, data, enter);
    for (let i = 0; i < 24; i++) back = press(back, data, backspace);
    for (const c of "http://second.test:9090") back = press(back, data, ch(c));
    back = press(back, data, enter); // drops the typed key
    expect(openForm(back).typedKey).toBeUndefined();
    back = moveUp(back, data, 1); // address row
    back = press(back, data, enter);
    for (let i = 0; i < "http://second.test:9090".length; i++) back = press(back, data, backspace);
    for (const c of "http://192.168.3.43:8080") back = press(back, data, ch(c));
    back = press(back, data, enter);
    expect(openForm(back).typedKey).toBeUndefined();
    expect(openForm(back).error).toContain("key again");
    back = moveCursor(back, data, 6); // Save row
    const backSave = modelsTab.reduce(back, enter, data);
    expect(backSave.effects).toEqual([]);
    expect(openForm(backSave.state).error).toContain("key again");
  });

  it("after switching the runtime to deepseek-harness the thinking format row shows the default, not blank", () => {
    const data = makeData(); // local-qwen is custom, claude-code by default
    let state = press(modelsTab.init(data), data, enter);
    // rows: model(0) address(1) key(2) ctx(3) out(4) effort(5) runtime(6) saveTo(7) save(8) test(9)
    state = moveCursor(state, data, 6); // runtime row
    state = press(state, data, enter); // picker opens on claude-code
    state = press(state, data, down); // deepseek-harness
    const chosen = modelsTab.reduce(state, enter, data);
    const form = openForm(chosen.state);
    expect(form.visible).toContain("thinkingFormat");
    expect(form.picks.thinkingFormat).toBe(THINKING_DEFAULT);
    expect(renderView(chosen.state, data, 100, 24)).toContain(`thinking format${" ".repeat(2)}${THINKING_DEFAULT}`);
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
    expect(emptied.state.screen.kind).toBe("list");
    const edit = emptied.effects[0]!;
    expect(edit.type).toBe("edit");
    if (edit.type === "edit") {
      expect(edit.edits).toEqual([
        { path: ["profiles", "local-qwen", "contextWindow"], value: undefined, expect: { value: 128000 } },
      ]);
    }
    // A number that is not a positive whole number is refused on the spot, under the field.
    state = press(modelsTab.init(data), data, enter);
    state = moveCursor(state, data, 3);
    state = press(state, data, enter);
    state = press(state, data, ch("1"));
    state = press(state, data, ch("x"));
    const bad = modelsTab.reduce(state, enter, data);
    expect(openForm(bad.state).editing).toBe("contextWindow");
    expect(openForm(bad.state).fieldErrors.contextWindow).toBe("must be a positive whole number");
    expect(bad.effects).toEqual([]);
  });

  it("keeps limits where the entry has them and writes only the changed fields", () => {
    // A common shape: the context limit at the top level, only the thinking format under native.
    const data = makeData({ models: [ROW_DS_TOP], rawShared: { profiles: { "ds-top": RAW_DS_TOP } } });
    // rows: model(0) address(1) key(2) ctx(3) out(4) effort(5) runtime(6) thinking(7) saveTo(8) save(9) test(10)
    let state = press(modelsTab.init(data), data, enter);
    state = moveCursor(state, data, 5); // the effort row
    state = press(state, data, enter); // the picker opens on high
    state = press(state, data, down); // max
    state = press(state, data, enter); // choose it
    state = moveCursor(state, data, 4); // the Save row
    const saved = modelsTab.reduce(state, enter, data);
    expect(saved.state.screen.kind).toBe("list");
    const edit = saved.effects[0]!;
    expect(edit.type).toBe("edit");
    if (edit.type === "edit") {
      // Only the effort is written: the top-level limit is not duplicated under native (which the
      // schema refuses), and the untouched keys keep their place.
      expect(edit.edits.map((e) => e.path.join("."))).toEqual(["profiles.ds-top.effort"]);
      expect(edit.edits[0]!.value).toBe("max");
      expect(edit.edits[0]!.expect).toEqual({ value: undefined });
    }
  });

  it("refuses a limit of zero or too large to be exact, on enter and on save", () => {
    const data = makeData();
    // On enter: "0" is refused under the field and the field stays open.
    let state = press(modelsTab.init(data), data, enter);
    state = moveCursor(state, data, 3); // context limit row
    state = press(state, data, enter); // start editing ("128000")
    for (let i = 0; i < 6; i++) state = press(state, data, backspace);
    state = press(state, data, ch("0"));
    const refused = modelsTab.reduce(state, enter, data);
    expect(openForm(refused.state).editing).toBe("contextWindow");
    expect(openForm(refused.state).fieldErrors.contextWindow).toBe("must be a positive whole number");
    expect(refused.effects).toEqual([]);
    // On save: the same refusal, with no effects.
    const dirty: ModelsState = {
      ...refused.state,
      screen: { kind: "form", form: { ...openForm(refused.state), editing: null, cursor: 8 } },
    };
    const saved = modelsTab.reduce(dirty, enter, data);
    expect(saved.effects).toEqual([]);
    expect(openForm(saved.state).fieldErrors.contextWindow).toBe("must be a positive whole number");
    expect(openForm(saved.state).error).toContain("positive whole number");
    // A number too large to be exact is refused the same way.
    state = press(state, data, backspace); // remove the "0"
    for (const c of "99999999999999999999") state = press(state, data, ch(c));
    const huge = modelsTab.reduce(state, enter, data);
    expect(openForm(huge.state).editing).toBe("contextWindow");
    expect(openForm(huge.state).fieldErrors.contextWindow).toBe("must be a positive whole number");
  });

  it("clears a field's error when esc restores the old text", () => {
    const data = makeData();
    let state = press(modelsTab.init(data), data, enter); // form on local-qwen
    state = moveCursor(state, data, 3); // context limit row ("128000")
    state = press(state, data, enter); // start editing
    for (let i = 0; i < 6; i++) state = press(state, data, backspace);
    state = press(state, data, ch("0"));
    const refused = press(state, data, enter); // invalid: error under the field, stays editing
    expect(openForm(refused).editing).toBe("contextWindow");
    expect(openForm(refused).fieldErrors.contextWindow).toBe("must be a positive whole number");
    const restored = press(refused, data, escape);
    expect(openForm(restored).editing).toBeNull();
    expect(openForm(restored).texts.contextWindow).toBe("128000");
    expect(openForm(restored).fieldErrors.contextWindow).toBeUndefined();
  });

  it("recomputes the visible fields when the runtime changes and never writes a hidden value", () => {
    const data = makeData();
    let state = press(modelsTab.init(data), data, enter); // form on local-qwen (claude-code)
    expect(openForm(state).visible).not.toContain("thinkingFormat");
    // The runtime row (6): open the picker on claude-code, move to deepseek-harness, choose it.
    state = moveCursor(state, data, 6);
    state = press(state, data, enter); // the picker opens on claude-code
    state = press(state, data, down); // deepseek-harness
    state = press(state, data, enter); // choose it
    expect(openForm(state).visible).toContain("thinkingFormat");
    // The thinking format row is now visible (7): pick a format.
    state = press(state, data, down);
    state = press(state, data, enter); // the picker opens on "(default)"
    state = press(state, data, down); // openai
    state = press(state, data, enter);
    expect(openForm(state).picks.thinkingFormat).toBe("openai");
    // Change the model so the save has something to write.
    state = moveUp(state, data, 7); // back to the model row
    state = press(state, data, enter); // edit the model
    state = press(state, data, ch("X"));
    state = press(state, data, enter); // commit, cursor at the address row
    // Switch the runtime back: the thinking format row disappears.
    state = moveCursor(state, data, 5); // the runtime row (6)
    state = press(state, data, enter); // the picker opens on deepseek-harness
    state = press(state, data, { name: "up" }); // claude-code
    state = press(state, data, enter); // choose it
    expect(openForm(state).visible).not.toContain("thinkingFormat");
    // Save: the hidden thinking format is not written, and the runtime is back to the default.
    state = moveCursor(state, data, 2); // the Save row (8)
    const saved = modelsTab.reduce(state, enter, data);
    expect(saved.state.screen.kind).toBe("list");
    const edit = saved.effects[0]!;
    expect(edit.type).toBe("edit");
    if (edit.type === "edit") {
      expect(edit.edits.map((e) => e.path.join("."))).toEqual(["profiles.local-qwen.model"]);
    }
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
    expect(refused.state.screen.kind).toBe("form");
    const form = openForm(refused.state);
    expect(form.fieldErrors.model).toBeDefined();
    expect(form.error).toBeDefined();
    const text = renderView(refused.state, data, 100, 24);
    expect(text).toContain("model");
  });

  it("asks before leaving a changed form with y, and stays with n or esc", () => {
    const data = makeData();
    // Unchanged: esc leaves without a question.
    const unchanged = modelsTab.reduce(press(modelsTab.init(data), data, enter), escape, data);
    expect(unchanged.state.screen.kind).toBe("list");
    // Changed: esc asks first; y leaves, n or esc stays.
    let state = press(modelsTab.init(data), data, enter);
    state = press(state, data, enter); // edit the model
    state = press(state, data, ch("X"));
    state = press(state, data, enter); // commit
    const asked = modelsTab.reduce(state, escape, data);
    expect(asked.state.screen.kind).toBe("form");
    expect(renderView(asked.state, data, 100, 20)).toContain("Unsaved changes");
    const left = modelsTab.reduce(asked.state, ch("y"), data);
    expect(left.state.screen.kind).toBe("list");
    const stayed = modelsTab.reduce(asked.state, escape, data);
    expect(stayed.state.screen.kind).toBe("form");
    expect(openForm(stayed.state).askLeave).toBe(false);
    const stayedN = modelsTab.reduce(asked.state, ch("n"), data);
    expect(stayedN.state.screen.kind).toBe("form");
    expect(openForm(stayedN.state).askLeave).toBe(false);
  });

  it("counts a changed Save-to choice as a change", () => {
    const data = makeData();
    let state = press(modelsTab.init(data), data, enter);
    state = moveCursor(state, data, 7); // the Save-to row
    state = press(state, data, enter); // the picker opens on shared
    state = press(state, data, down); // only this repo
    state = press(state, data, enter); // choose it
    expect(openForm(state).saveTo).toBe("repo");
    const asked = modelsTab.reduce(state, escape, data);
    expect(asked.state.screen.kind).toBe("form"); // esc asks, it does not leave
    expect(openForm(asked.state).askLeave).toBe(true);
  });

  it("submits to the list, keeps the form as a draft, and failed() restores it without the secret", () => {
    const data = makeData();
    let state = press(modelsTab.init(data), data, enter); // form on local-qwen
    // Change the model text.
    state = press(state, data, enter); // edit the model
    state = press(state, data, ch("X"));
    state = press(state, data, enter); // commit, cursor at the address row
    // Type a key.
    state = moveCursor(state, data, 1); // the key row
    state = press(state, data, enter); // the masked input opens
    for (const c of "s3cr3t") state = press(state, data, ch(c));
    state = press(state, data, enter); // commit the typed key
    expect(openForm(state).typedKey).toBe("s3cr3t");
    // clearSecrets drops the typed key from an open form too.
    expect(openForm(modelsTab.clearSecrets(state)).typedKey).toBeUndefined();
    // Submit.
    state = moveCursor(state, data, 6); // the Save row
    const submitted = modelsTab.reduce(state, enter, data);
    expect(submitted.effects.map((e) => e.type)).toEqual(["saveKey", "edit"]);
    expect(submitted.state.screen.kind).toBe("list");
    expect(submitted.state.draft).toBeDefined();
    // The typed key is gone from the state right after submit; the effect carries the value.
    expect(submitted.state.draft?.typedKey).toBeUndefined();
    expect(submitted.state.draft?.typedKeyDestination).toBeUndefined();
    expect(JSON.stringify(submitted.state)).not.toContain("s3cr3t");
    const submittedKey = submitted.effects[0]!;
    expect(submittedKey.type === "saveKey" ? submittedKey.value : undefined).toBe("s3cr3t");
    // The next key on the list drops the draft.
    const moved = modelsTab.reduce(submitted.state, down, data);
    expect(moved.state.draft).toBeUndefined();
    // A failed save restores the draft with everything typed, without the secret.
    const failed = modelsTab.failed(submitted.state, "boom", data);
    expect(failed.screen.kind).toBe("form");
    expect(failed.draft).toBeUndefined();
    const form = openForm(failed);
    expect(form.texts.model).toContain("X");
    expect(form.typedKey).toBeUndefined();
    // The shell shows the failure message itself; the form does not repeat it.
    expect(form.error).toBeUndefined();
    // The baselines never moved: the restored form still counts as changed.
    const asked = modelsTab.reduce(failed, escape, data);
    expect(asked.state.screen.kind).toBe("form");
    expect(openForm(asked.state).askLeave).toBe(true);
  });

  it("on CHANGED the edit form returns to the list showing the reloaded value; other failures restore the form", () => {
    const data = makeData();
    let state = press(modelsTab.init(data), data, enter);
    state = press(state, data, enter); // edit the model
    state = press(state, data, ch("X"));
    state = press(state, data, enter); // commit, cursor at the address row
    state = moveCursor(state, data, 1); // key row
    state = press(state, data, enter);
    for (const c of "s3cr3t") state = press(state, data, ch(c));
    state = press(state, data, enter);
    state = moveCursor(state, data, 6); // Save row
    const submitted = modelsTab.reduce(state, enter, data);
    expect(submitted.state.draft).toBeDefined();
    // The file changed outside; the reloaded data shows the new model id.
    const reloaded = makeData({
      models: [{ ...ROW_QWEN, profile: { ...QWEN, model: "qwen-reloaded" } }, ROW_GO, ROW_CLAUDE, ROW_OVR],
      rawShared: {
        profiles: {
          "local-qwen": { ...RAW_SHARED.profiles["local-qwen"], model: "qwen-reloaded" },
          "go-deepseek": RAW_SHARED.profiles["go-deepseek"],
        },
      },
    });
    const refreshed = modelsTab.refresh(submitted.state, reloaded);
    const changed = modelsTab.failed(refreshed, "The file was changed outside; nothing was written.", reloaded, "CHANGED");
    expect(changed.screen.kind).toBe("list");
    expect(changed.draft).toBeUndefined();
    expect(selectedName(changed)).toBe("local-qwen");
    expect(renderView(changed, reloaded, 120, 20)).toContain("qwen-reloaded");
    // Any other failure restores the form with everything typed, without the secret.
    const other = modelsTab.failed(refreshed, "boom", data);
    expect(other.screen.kind).toBe("form");
    expect(openForm(other).texts.model).toBe("qwen4-35b-a3bX");
    expect(openForm(other).typedKey).toBeUndefined();
    expect(JSON.stringify(other)).not.toContain("s3cr3t");
    // An open form on CHANGED also returns to the list on its model.
    const open = press(modelsTab.init(data), data, enter);
    const closed = modelsTab.failed(open, "changed", data, "CHANGED");
    expect(closed.screen.kind).toBe("list");
    expect(selectedName(closed)).toBe("local-qwen");
  });

  it("does not write back fields the user did not change after the file moved on", () => {
    const data = makeData(); // local-qwen with contextWindow 128000
    let state = press(modelsTab.init(data), data, enter); // the form opens with the old text
    state = press(state, data, enter); // edit the model
    state = press(state, data, ch("X"));
    state = press(state, data, enter); // commit, cursor at the address row
    // Meanwhile someone else changed the context limit in the file; the data reloaded.
    const movedOn = makeData({
      rawShared: {
        profiles: {
          "local-qwen": { ...RAW_SHARED.profiles["local-qwen"], contextWindow: 256000 },
          "go-deepseek": RAW_SHARED.profiles["go-deepseek"],
        },
      },
    });
    state = moveCursor(state, data, 7); // the Save row
    const saved = modelsTab.reduce(state, enter, movedOn);
    expect(saved.state.screen.kind).toBe("list");
    const edit = saved.effects[0]!;
    expect(edit.type).toBe("edit");
    if (edit.type === "edit") {
      // Only the model change is written; the other person's limit stays as it is on disk.
      expect(edit.edits.map((e) => e.path.join("."))).toEqual(["profiles.local-qwen.model"]);
      expect(edit.edits.some((e) => e.path.includes("contextWindow"))).toBe(false);
    }
  });

  it("keeps the cursor row visible when field errors shift the row lines", () => {
    const data = makeData();
    const state = press(modelsTab.init(data), data, enter); // form on local-qwen
    const form = openForm(state);
    // Errors under early rows push the row lines down; the window must follow the cursor row.
    const dirty: ModelsState = {
      ...state,
      screen: {
        kind: "form",
        form: {
          ...form,
          error: "This model is not valid.",
          fieldErrors: { model: "the model name is too short" },
          cursor: 9, // the Test row
        },
      },
    };
    const text = renderView(dirty, data, 20, 6);
    expect(text).toContain("Test");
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
    expect(renderView(state, data, 100, 24)).toContain(`effort${" ".repeat(9)}high`);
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

  it("opens unset number fields empty, marked Empty = default, and saves nothing unchanged", () => {
    const data = makeData();
    // go-deepseek has no limits in its raw entry: the fields open empty, the note dimmed.
    let state = modelsTab.init(data);
    state = press(state, data, down);
    state = press(state, data, enter); // form on go-deepseek
    const text = renderView(state, data, 100, 24);
    expect(text).toContain("context limit  Empty = default");
    expect(text).toContain(`output limit${" ".repeat(3)}Empty = default`);
    const note = modelsTab.view(state, data, { width: 100, height: 24 })
      .flatMap((line) => line)
      .find((s) => s.text === "Empty = default");
    expect(note?.style).toBe("dim");
    // While editing the empty field, its row shows the insertion mark instead of the note.
    const editing = press(moveCursor(state, data, 2), data, enter); // the context limit row
    const editingRow = renderView(editing, data, 100, 24).split("\n").find((l) => l.includes("▏"));
    expect(editingRow).toBeDefined();
    expect(editingRow).not.toContain("Empty = default");
    // Saving without a change is not an error: the form goes back to the list.
    state = moveCursor(state, data, 7); // the Save row
    const unchanged = modelsTab.reduce(state, enter, data);
    expect(unchanged.effects).toEqual([]);
    expect(unchanged.state.screen.kind).toBe("list");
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

  it("while editing a long text shows its end with the insertion mark, and no pencil", () => {
    const data = makeData();
    let state = press(modelsTab.init(data), data, enter); // form on local-qwen
    state = press(state, data, enter); // edit the model row
    const text = renderView(state, data, 20, 24);
    expect(text).not.toContain("✎");
    expect(text).toContain("▏");
    // The row with the mark stays inside the terminal and shows the end of the value.
    const row = text.split("\n").find((l) => l.includes("▏"));
    expect(row).toBeDefined();
    expect(row!.length).toBeLessThanOrEqual(20);
  });

  it("shows hints for what is open and keeps hint lines out of the bodies", () => {
    const data = makeData();
    // The rows: the generic form hints.
    let state = press(modelsTab.init(data), data, enter);
    expect(modelsTab.hints(state, data)[0]).toBe("up/down move  enter edit  esc back");
    // Editing a field.
    state = press(state, data, enter); // edit the model row
    expect(modelsTab.hints(state, data)[0]).toBe("enter done  esc cancel");
    expect(renderView(state, data, 100, 20)).not.toContain("enter done");
    state = press(state, data, escape); // cancel the edit
    // The key input: the key is saved only with the model, so it finishes like a field edit.
    state = moveCursor(state, data, 2); // the key row
    state = press(state, data, enter); // the masked input opens
    expect(modelsTab.hints(state, data)[0]).toBe("enter done  esc cancel");
    expect(renderView(state, data, 100, 20)).not.toContain("enter done");
    state = press(state, data, escape); // close the key input
    // On the key row of a custom server the row hints add "n no key".
    expect(modelsTab.hints(state, data)[0]).toBe("up/down move  enter edit  n no key  esc back");
    // The picker.
    state = moveCursor(state, data, 3); // the effort row
    state = press(state, data, enter); // the picker opens
    expect(modelsTab.hints(state, data)[0]).toBe("up/down choose  enter choose  esc cancel");
    expect(renderView(state, data, 100, 20)).not.toContain("enter choose");
    state = press(state, data, escape); // close the picker
    // The leave question.
    state = moveUp(state, data, 5); // the model row
    state = press(state, data, enter); // edit the model
    state = press(state, data, ch("X"));
    state = press(state, data, enter); // commit
    const askedState = modelsTab.reduce(state, escape, data).state;
    expect(modelsTab.hints(askedState, data)[0]).toBe("y leave  n stay");
    // The test and delete bodies carry no hint lines; the footer does.
    const asked = modelsTab.reduce(modelsTab.init(data), ch("t"), data);
    expect(renderView(asked.state, data, 100, 20)).not.toContain("enter start");
    expect(modelsTab.hints(asked.state, data)[0]).toBe("enter start  esc back");
    let del = modelsTab.init(data);
    del = press(del, data, down); // go-deepseek: no roles use it
    del = press(del, data, ch("d"));
    expect(renderView(del, data, 100, 20)).not.toContain("enter delete");
    expect(modelsTab.hints(del, data)[0]).toBe("y delete  n or esc back");
    // On the key row of a server that needs a key (opencode-go), "n" does not apply.
    let go = modelsTab.init(data);
    go = press(go, data, down);
    go = press(go, data, enter); // form on go-deepseek
    go = moveCursor(go, data, 1); // its key row
    expect(modelsTab.hints(go, data)[0]).toBe("up/down move  enter edit  esc back");
  });
});

describe("toEdits", () => {
  it("writes a brand-new entry whole in one edit, with nothing expected on disk", () => {
    const record = { backend: "custom", model: "m", baseUrl: "http://h:8080", tokenEnv: "M_KEY" };
    expect(toEdits("x", undefined, record)).toEqual([
      { path: ["profiles", "x"], value: record, expect: { value: undefined } },
    ]);
  });

  it("edits only the keys that differ from the entry on disk, each with expect", () => {
    const before = { backend: "custom", baseUrl: "http://h:8080", model: "m", contextWindow: 128000 };
    const record = { backend: "custom", baseUrl: "http://h:8080", model: "m2", contextWindow: 256000 };
    const edits = toEdits("x", before, record);
    expect(edits.map((e) => e.path.join("."))).toEqual(["profiles.x.model", "profiles.x.contextWindow"]);
    expect(edits[0]!.expect).toEqual({ value: "m" });
    expect(edits[1]!.value).toBe(256000);
    expect(edits[1]!.expect).toEqual({ value: 128000 });
    // An identical entry produces no edits; a removed key is an edit to undefined.
    expect(toEdits("x", before, { ...before })).toEqual([]);
    expect(toEdits("x", before, { backend: "custom", baseUrl: "http://h:8080", model: "m" })).toEqual([
      { path: ["profiles", "x", "contextWindow"], value: undefined, expect: { value: 128000 } },
    ]);
  });

  it("diffs nested records key by key", () => {
    const before = {
      backend: "custom",
      model: "m",
      native: { contextWindow: 100000, maxOutputTokens: 1000, thinkingFormat: "openai" },
    };
    const record = { backend: "custom", model: "m", native: { contextWindow: 200000, maxOutputTokens: 1000 } };
    expect(toEdits("x", before, record)).toEqual([
      { path: ["profiles", "x", "native", "contextWindow"], value: 200000, expect: { value: 100000 } },
      { path: ["profiles", "x", "native", "thinkingFormat"], value: undefined, expect: { value: "openai" } },
    ]);
  });
});

describe("the save destination", () => {
  it("'only this repo' writes the full entry into the repo; removing the override deletes it there", () => {
    const data = makeData();
    // A shared model: the Save-to picker switches to "only this repo", and the save writes one
    // whole entry into the repo config.
    let state = press(modelsTab.init(data), data, enter); // form on local-qwen, cursor at model
    state = moveCursor(state, data, 7); // the Save-to row
    expect(renderView(state, data, 120, 24)).toContain(`Save to${" ".repeat(8)}shared (all repos)`);
    state = press(state, data, enter); // the picker opens on the current value
    expect(renderView(state, data, 120, 24)).toContain("shared (all repos)");
    state = press(state, data, down); // move to "only this repo"
    state = press(state, data, enter); // choose it
    expect(renderView(state, data, 120, 24)).toContain(`Save to${" ".repeat(8)}only this repo`);
    state = moveCursor(state, data, 1); // the Save row
    const saved = modelsTab.reduce(state, enter, data);
    expect(saved.effects.map((e) => e.type)).toEqual(["edit"]);
    expect(saved.state.screen.kind).toBe("list");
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
    // y confirms; enter does not.
    const byEnter = modelsTab.reduce(removing.state, enter, data);
    expect(byEnter.effects).toEqual([]);
    const gone = modelsTab.reduce(removing.state, ch("y"), data);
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
    // The spinner advances on tick; tick returns the state itself.
    const ticked = modelsTab.tick(running.state);
    expect(testOf(ticked)?.frame).toBe(1);
    // Esc cancels with the cancel effect and returns to the list.
    const cancelled = modelsTab.reduce(running.state, escape, data);
    expect(cancelled.effects).toEqual([{ type: "cancel", id }]);
    expect(cancelled.state.screen.kind).toBe("list");
  });

  it("says the Claude test only checks the login, and nothing about a cost", () => {
    const data = makeData();
    let state = modelsTab.init(data);
    state = press(state, data, down);
    state = press(state, data, down); // repo-claude
    const asked = modelsTab.reduce(state, ch("t"), data);
    const text = renderView(asked.state, data, 100, 20);
    expect(text).toContain("only checks your login");
    expect(text).not.toContain("may cost a fraction of a cent");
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
    // receive returns the state itself.
    const current = modelsTab.receive(
      state,
      { type: "test", id: 1, result: { steps: [{ step: "reachable", ok: true }] } },
      data,
    );
    expect(testOf(current)?.phase).toBe("done");
    expect(testOf(current)?.result?.steps.length).toBe(1);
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

  it("clearSecrets drops the typed key from the test draft, its form and the saved draft", () => {
    const data = makeData();
    let state = press(modelsTab.init(data), data, enter); // form on local-qwen
    state = moveCursor(state, data, 2); // the key row
    state = press(state, data, enter); // the masked input opens
    for (const c of "s3cr3t") state = press(state, data, ch(c));
    state = press(state, data, enter); // commit the typed key
    state = moveCursor(state, data, 7); // the Test row
    const tested = modelsTab.reduce(state, enter, data);
    expect(tested.state.screen.kind).toBe("test");
    expect(testOf(tested.state)?.draft.key).toBe("s3cr3t");
    const cleared = modelsTab.clearSecrets(tested.state);
    expect(testOf(cleared)?.draft.key).toBeUndefined();
    const from = testOf(cleared)?.from;
    expect(from !== "list" && from.typedKey).toBeUndefined();
    expect(JSON.stringify(cleared)).not.toContain("s3cr3t");
    // The saved draft of a submitted form loses its secret too.
    const withDraft: ModelsState = {
      ...submittedDraftState(),
      draft: { ...openForm(state), typedKey: "s3cr3t" },
    };
    expect(modelsTab.clearSecrets(withDraft).draft?.typedKey).toBeUndefined();
  });
});

/** A list state with a submitted form's draft, for the clearSecrets test. */
function submittedDraftState(): ModelsState {
  return { screen: { kind: "list", selected: "local-qwen" }, nextId: 1 };
}

describe("deleting", () => {
  it("d is refused while a role uses the model, naming the roles", () => {
    const data = makeData();
    const refused = modelsTab.reduce(modelsTab.init(data), ch("d"), data);
    expect(refused.effects).toEqual([]);
    expect(refused.state.screen.kind).toBe("list");
    const text = renderView(refused.state, data, 120, 20);
    expect(text).toContain("is used by roles coder, reviewer");
    expect(text).toContain("local-qwen");
    // One role is named in the singular.
    const one = makeData({ models: [{ ...ROW_QWEN, roles: ["coder"] }] });
    const single = modelsTab.reduce(modelsTab.init(one), ch("d"), one);
    expect(renderView(single.state, one, 120, 20)).toContain("is used by role coder");
    expect(renderView(single.state, one, 120, 20)).not.toContain("roles coder");
  });

  it("d on a shared model warns that other repos may use it; the key stays; y confirms, n goes back", () => {
    const data = makeData();
    let state = modelsTab.init(data);
    state = press(state, data, down); // go-deepseek: no roles use it
    const asked = modelsTab.reduce(state, ch("d"), data);
    expect(asked.state.screen.kind).toBe("delete");
    const text = renderView(asked.state, data, 120, 20);
    expect(text).toContain("Other repos may use it");
    expect(text).toContain("Its key stays in the Keys tab");
    // n or esc goes back without an effect.
    const back = modelsTab.reduce(asked.state, ch("n"), data);
    expect(back.effects).toEqual([]);
    expect(back.state.screen.kind).toBe("list");
    const backEsc = modelsTab.reduce(asked.state, escape, data);
    expect(backEsc.effects).toEqual([]);
    expect(backEsc.state.screen.kind).toBe("list");
    // y confirms.
    const deleted = modelsTab.reduce(asked.state, ch("y"), data);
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

  it("after a failed delete the screen returns to the list and the next delete uses the reloaded entry", () => {
    const data = makeData();
    let state = press(modelsTab.init(data), data, down); // go-deepseek: no roles use it
    const asked = modelsTab.reduce(state, ch("d"), data);
    expect(asked.state.screen.kind).toBe("delete");
    // The file changed on disk while the question was open: the failure returns to the list.
    const rawAfter = {
      profiles: {
        ...RAW_SHARED.profiles,
        "go-deepseek": { backend: "opencode-go" as const, model: "deepseek-v4.1-flash-new" },
      },
    };
    const dataAfter = makeData({ rawShared: rawAfter });
    const back = modelsTab.failed(asked.state, "The file was changed outside; nothing was written.", dataAfter, "CHANGED");
    expect(back.screen.kind).toBe("list");
    expect(selectedName(back)).toBe("go-deepseek");
    // A plain failure also returns to the list (never keeps a stale rawEntry).
    const plainBack = modelsTab.failed(asked.state, "boom", dataAfter);
    expect(plainBack.screen.kind).toBe("list");
    expect(selectedName(plainBack)).toBe("go-deepseek");
    // Deleting again reads the reloaded raw entry as `expect`.
    const again = modelsTab.reduce(back, ch("d"), dataAfter);
    expect(again.state.screen.kind).toBe("delete");
    const deleted = modelsTab.reduce(again.state, ch("y"), dataAfter);
    const edit = deleted.effects[0]!;
    expect(edit.type).toBe("edit");
    if (edit.type === "edit") {
      expect(edit.edits[0]!.expect).toEqual({ value: rawAfter.profiles["go-deepseek"] });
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
    // The user's own shared models send this variable to the same server.
    writeFileSync(join(process.env.HARNESS_HOME!, "models.yaml"), `profiles:
  local-p: { backend: custom, baseUrl: "http://h:8080", model: qwen-local, tokenEnv: TEST_MODEL_KEY }
`);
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