import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { HarnessConfig, Profile } from "../src/config.js";
import { modelPresets, normalizeAddress, suggestKeyName, suggestName } from "../src/model-presets.js";
import { visibleProviders } from "../src/providers.js";
import { generateKeyName } from "../src/settings/model-form.js";
import { modelsTab, type ModelsState } from "../src/settings/tab-models.js";
import type { WizardState } from "../src/settings/model-wizard.js";
import type { Effect, KeyRow, ListedModel, ModelRow, SettingsData } from "../src/settings/types.js";
import { displayWidth } from "../src/text.js";
import { renderLine, type Line } from "../src/watch-format.js";
import type { Key } from "../src/watch-state.js";

// ---------------------------------------------------------------------------
// Fixtures and helpers
// ---------------------------------------------------------------------------

const ch = (c: string): Key => ({ name: "char", ch: c });
const enter: Key = { name: "enter" };
const escape: Key = { name: "escape" };
const down: Key = { name: "down" };
const up: Key = { name: "up" };
const space: Key = { name: "char", ch: " " };
const backspace: Key = { name: "backspace" };

const QWEN: Profile = {
  backend: "custom",
  baseUrl: "http://192.168.3.43:8080",
  model: "qwen4-35b-a3b",
  tokenEnv: "LOCAL_API_KEY",
  contextWindow: 128000,
};
const QWEN_ROW: ModelRow = {
  name: "local-qwen",
  profile: QWEN,
  source: "shared",
  key: "saved",
  roles: ["coder"],
};

const CONFIG: HarnessConfig = {
  maxParallel: 3,
  roles: {
    coder: { profile: "local-qwen" },
    explorer: { profile: "local-qwen", readOnly: true },
  },
  profiles: {},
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

const RAW_REPO = {
  roles: {
    coder: { profile: "local-qwen" },
    explorer: { profile: "local-qwen", readOnly: true },
  },
  profiles: {},
};

const RAW_SHARED = {
  profiles: {
    "local-qwen": {
      backend: "custom",
      baseUrl: "http://192.168.3.43:8080",
      model: "qwen4-35b-a3b",
      tokenEnv: "LOCAL_API_KEY",
      contextWindow: 128000,
    },
  },
};

function makeData(overrides: Partial<SettingsData> = {}): SettingsData {
  return {
    repoRoot: "/repo",
    repoName: "repo",
    config: CONFIG,
    models: [QWEN_ROW],
    roles: [
      { name: "coder", role: { profile: "local-qwen" } },
      { name: "explorer", role: { profile: "local-qwen", readOnly: true } },
    ],
    servers: [],
    keys: [],
    rawRepo: RAW_REPO,
    rawShared: RAW_SHARED,
    ...overrides,
  };
}

function press(state: ModelsState, data: SettingsData, key: Key): ModelsState {
  return modelsTab.reduce(state, key, data).state;
}

function typeText(state: ModelsState, data: SettingsData, text: string): ModelsState {
  let s = state;
  for (const c of text) s = press(s, data, ch(c));
  return s;
}

function replaceText(state: ModelsState, data: SettingsData, current: string, next: string): ModelsState {
  let s = state;
  for (let i = 0; i < Array.from(current).length; i++) s = press(s, data, backspace);
  return typeText(s, data, next);
}

function wizardOf(state: ModelsState): WizardState {
  if (state.screen.kind !== "wizard") throw new Error("expected the wizard");
  return state.screen.wizard;
}

function selectedName(state: ModelsState): string {
  if (state.screen.kind !== "list") throw new Error("expected the list");
  return state.screen.selected;
}

function render(state: ModelsState, data: SettingsData, width = 100, height = 30): string {
  return modelsTab
    .view(state, data, { width, height })
    .map((line) => renderLine(line, width, false))
    .join("\n");
}

function lineWidths(lines: Line[]): number[] {
  return lines.map((line) => line.reduce((w, part) => w + displayWidth(part.text), 0));
}

function startAdd(data: SettingsData): ModelsState {
  return press(modelsTab.init(data), data, ch("a"));
}

function choosePreset(state: ModelsState, data: SettingsData, id: string): ModelsState {
  const target = modelPresets().findIndex((p) => p.id === id);
  expect(target).toBeGreaterThanOrEqual(0);
  let s = state;
  let cursor = wizardOf(s).presetCursor;
  while (cursor < target) {
    s = press(s, data, down);
    cursor++;
  }
  while (cursor > target) {
    s = press(s, data, up);
    cursor--;
  }
  return press(s, data, enter);
}

function startCustom(data: SettingsData, address = "http://h:8080"): ModelsState {
  let s = startAdd(data);
  s = choosePreset(s, data, "custom");
  expect(wizardOf(s).step).toBe("address");
  s = typeText(s, data, address);
  s = press(s, data, enter);
  expect(wizardOf(s).step).toBe("key");
  return s;
}

function startCustomToModel(
  data: SettingsData,
  opts: { address?: string; secret?: string; effects?: Effect[] } = {},
): { state: ModelsState; listId: number; listEffect: Extract<Effect, { type: "listModels" }> } {
  let s = startCustom(data, opts.address ?? "http://h:8080");
  s = press(s, data, enter); // "enter a key" (first option when no saved key matches)
  expect(wizardOf(s).keyEntering).toBe(true);
  s = typeText(s, data, opts.secret ?? "model-secret");
  const r = modelsTab.reduce(s, enter, data);
  if (opts.effects !== undefined) opts.effects.push(...r.effects);
  const effect = r.effects.find((e) => e.type === "listModels");
  if (effect === undefined || effect.type !== "listModels") throw new Error("expected listModels");
  return { state: r.state, listId: effect.id, listEffect: effect };
}

function deliverModels(
  state: ModelsState,
  data: SettingsData,
  id: number,
  models: ListedModel[],
): ModelsState {
  return modelsTab.receive(state, { type: "models", id, result: { ok: true, models } }, data);
}

function continueLimits(state: ModelsState, data: SettingsData): ModelsState {
  let s = press(state, data, down);
  s = press(s, data, down);
  return press(s, data, enter);
}

/** Claude has no address, no key and no list request: preset -> typing -> limits. */
function claudeToLimits(data: SettingsData, model = "claude-opus-4-5"): ModelsState {
  let s = startAdd(data);
  s = choosePreset(s, data, "claude");
  expect(wizardOf(s).step).toBe("model");
  s = typeText(s, data, model);
  s = press(s, data, enter);
  expect(wizardOf(s).step).toBe("limits");
  return s;
}

function customToLimits(
  data: SettingsData,
  models: ListedModel[] = [{ id: "my-model", contextWindow: 131072, maxOutputTokens: 8192 }],
  opts: { address?: string; secret?: string } = {},
): ModelsState {
  const { state, listId } = startCustomToModel(data, opts);
  let s = deliverModels(state, data, listId, models);
  s = press(s, data, enter);
  expect(wizardOf(s).step).toBe("limits");
  return s;
}

/** Choose the first key option (the environment key, when no saved one exists) to the summary. */
function envKeyToSummary(data: SettingsData): ModelsState {
  let s = startCustom(data, "http://h:8080");
  const chose = modelsTab.reduce(s, enter, data);
  const effect = chose.effects[0]!;
  const id = effect.type === "listModels" ? effect.id : -1;
  s = deliverModels(chose.state, data, id, [{ id: "my-model" }]);
  s = press(s, data, enter); // limits
  s = continueLimits(s, data); // name
  s = press(s, data, enter); // test
  s = press(s, data, ch("s")); // roles
  s = press(s, data, enter); // summary
  expect(wizardOf(s).step).toBe("summary");
  return s;
}

function backToKey(state: ModelsState, data: SettingsData): ModelsState {
  let s = state;
  for (let i = 0; i < 12 && wizardOf(s).step !== "key"; i++) s = press(s, data, escape);
  expect(wizardOf(s).step).toBe("key");
  return s;
}

/** Walk through every wizard step with a typed key and return the state at each point. */
function allWizardStates(data: SettingsData, secret: string): ModelsState[] {
  const states: ModelsState[] = [];
  const snap = (s: ModelsState): ModelsState => {
    states.push(s);
    return s;
  };
  let s = snap(startAdd(data));
  s = snap(choosePreset(s, data, "custom"));
  s = snap(typeText(s, data, "http://h:8080/v1"));
  s = snap(press(s, data, enter)); // key choices
  s = snap(press(s, data, enter)); // key input open
  s = snap(typeText(s, data, secret)); // key being typed (masked)
  let result = modelsTab.reduce(s, enter, data); // model loading
  s = snap(result.state);
  const listEffect = result.effects[0]!;
  const listId = listEffect.type === "listModels" ? listEffect.id : -1;
  s = snap(
    deliverModels(s, data, listId, [{ id: "my-model", contextWindow: 131072, maxOutputTokens: 8192 }]),
  );
  s = snap(press(s, data, enter)); // choose my-model -> limits
  s = snap(continueLimits(s, data)); // name
  s = snap(press(s, data, enter)); // test ask
  result = modelsTab.reduce(s, ch("y"), data); // test running
  s = snap(result.state);
  const testEffect = result.effects[0]!;
  const testId = testEffect.type === "testModel" ? testEffect.id : -1;
  s = snap(
    modelsTab.receive(
      s,
      {
        type: "test",
        id: testId,
        result: {
          steps: [
            { step: "reachable", ok: true },
            { step: "key", ok: true },
            { step: "model", ok: true },
            { step: "stream", ok: true },
            { step: "tools", ok: false, detail: "The reply had no tool call \u001b[31m(failed)." },
          ],
        },
      },
      data,
    ),
  ); // done, failed
  result = modelsTab.reduce(s, ch("t"), data); // retry, fresh id
  s = snap(result.state);
  const retryEffect = result.effects[0]!;
  const retryId = retryEffect.type === "testModel" ? retryEffect.id : -1;
  s = snap(
    modelsTab.receive(
      s,
      {
        type: "test",
        id: retryId,
        result: {
          steps: [
            { step: "reachable", ok: true },
            { step: "key", ok: true },
            { step: "model", ok: true },
            { step: "stream", ok: true },
            { step: "tools", ok: true },
          ],
          firstOutputMs: 42,
        },
      },
      data,
    ),
  ); // done, ok
  s = snap(press(s, data, enter)); // roles
  s = snap(press(s, data, space)); // tick coder
  s = snap(press(s, data, enter)); // summary
  return states;
}

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

describe("address normalization", () => {
  it.each([
    ["http://h:8080/v1", "http://h:8080"],
    ["http://h:8080/v1/messages/", "http://h:8080"],
    ["h:8080", "http://h:8080"],
    ["https://x.test/api/v1", "https://x.test/api"],
  ])("normalizes %s to %s", (input, expected) => {
    expect(normalizeAddress(input)).toEqual({ baseUrl: expected });
  });

  it.each(["ftp://h", "http://user:pw@h", "", "http://h?x=1"])("rejects address %s", (input) => {
    const result = normalizeAddress(input);
    expect("error" in result).toBe(true);
  });

  it("accepts IPv6 addresses and host names without a scheme", () => {
    expect(normalizeAddress("[::1]:8080/v1")).toEqual({ baseUrl: "http://[::1]:8080" });
    expect(normalizeAddress("http://[2001:db8::1]:9000/v1/messages")).toEqual({
      baseUrl: "http://[2001:db8::1]:9000",
    });
    expect(normalizeAddress("::1")).toEqual({ baseUrl: "http://[::1]" });
    expect(normalizeAddress("example.test/v1")).toEqual({ baseUrl: "http://example.test" });
    expect(normalizeAddress("http://h#frag")).toHaveProperty("error");
  });
});

describe("name suggestions", () => {
  it("suggests qwen4-35b-a3b, then qwen4-35b-a3b-2 when taken", () => {
    expect(suggestName("qwen4-35b-a3b", [])).toBe("qwen4-35b-a3b");
    expect(suggestName("qwen4-35b-a3b", ["qwen4-35b-a3b"])).toBe("qwen4-35b-a3b-2");
    expect(suggestName("qwen4-35b-a3b", ["qwen4-35b-a3b", "qwen4-35b-a3b-2"])).toBe("qwen4-35b-a3b-3");
    expect(suggestName("Qwen/Qwen3 35B", [])).toBe("qwen-qwen3-35b");
  });

  it("uses the same generateKeyName function for suggestKeyName", () => {
    expect(suggestKeyName).toBe(generateKeyName);
    expect(suggestKeyName("local-qwen", [])).toBe("LOCAL_QWEN_KEY");
    expect(suggestKeyName("local-qwen", ["LOCAL_QWEN_KEY"])).toBe("LOCAL_QWEN_KEY_2");
  });
});

// ---------------------------------------------------------------------------
// Steps and skipping
// ---------------------------------------------------------------------------

describe("wizard steps", () => {
  it("skips address for presets, and key for Claude", () => {
    const data = makeData();
    let state = startAdd(data);
    let text = render(state, data);
    expect(text).toContain("Add a model");
    expect(text).toContain("step 1 of 8");

    state = choosePreset(state, data, "opencode-go");
    expect(wizardOf(state).step).toBe("key");
    expect(render(state, data)).toContain("step 2 of 8");

    state = press(state, data, escape);
    expect(wizardOf(state).step).toBe("preset");
    state = choosePreset(state, data, "claude");
    expect(wizardOf(state).step).toBe("model");
    expect(render(state, data)).toContain("step 2 of 7");

    state = press(state, data, escape);
    expect(wizardOf(state).step).toBe("preset");
    state = choosePreset(state, data, "custom");
    expect(wizardOf(state).step).toBe("address");
    expect(render(state, data)).toContain("step 2 of 9");

    state = press(state, data, escape);
    expect(wizardOf(state).step).toBe("preset");
    state = choosePreset(state, data, "deepseek");
    expect(wizardOf(state).step).toBe("key");
  });

  it("shows the normalized address when it differs from what was typed", () => {
    const data = makeData();
    let state = startAdd(data);
    state = choosePreset(state, data, "custom");
    state = typeText(state, data, "h:8080/v1");
    const text = render(state, data, 80, 20);
    expect(text).toContain("Will use http://h:8080");
    state = press(state, data, enter);
    expect(wizardOf(state).step).toBe("key");
    expect(wizardOf(state).baseUrl).toBe("http://h:8080");

    // An invalid address stays on the address step with the reason under the field.
    let bad = startAdd(data);
    bad = choosePreset(bad, data, "custom");
    bad = typeText(bad, data, "ftp://h");
    const refused = modelsTab.reduce(bad, enter, data);
    expect(wizardOf(refused.state).step).toBe("address");
    expect(wizardOf(refused.state).address.error).toBeDefined();
    expect(refused.effects).toEqual([]);
    expect(render(refused.state, data, 80, 20)).toContain("http");
  });

  it("shows the roles step with each role's current model and none ticked at first", () => {
    const data = makeData({
      roles: [
        { name: "coder", role: { profile: "local-qwen" } },
        { name: "explorer", role: { profile: "other-model" } },
      ],
    });
    let state = claudeToLimits(data, "claude-opus-4-5");
    state = continueLimits(state, data);
    state = press(state, data, enter); // name -> test
    state = press(state, data, ch("s")); // skip test -> roles
    expect(wizardOf(state).step).toBe("roles");
    const text = render(state, data, 100, 20);
    expect(text).toContain("coder");
    expect(text).toContain("local-qwen");
    expect(text).toContain("explorer");
    expect(text).toContain("other-model");
    expect(text).not.toContain("[x]");
    expect(text).toContain("[ ]");
    let ticked = press(state, data, space);
    expect(wizardOf(ticked).rolesTicked).toEqual(["coder"]);
    expect(render(ticked, data, 100, 20)).toContain("[x]");
    ticked = press(ticked, data, down);
    ticked = press(ticked, data, space);
    expect(wizardOf(ticked).rolesTicked).toEqual(["coder", "explorer"]);
    // Space again untickles.
    ticked = press(ticked, data, space);
    expect(wizardOf(ticked).rolesTicked).toEqual(["coder"]);
  });

  it("leaves the roles step out outside a repo or without a loaded config", () => {
    const data = makeData({
      repoRoot: undefined,
      repoName: undefined,
      config: undefined,
      roles: [],
      rawRepo: {},
    });
    let state = claudeToLimits(data, "claude-opus-4-5");
    state = continueLimits(state, data);
    state = press(state, data, enter); // name -> test
    expect(wizardOf(state).step).toBe("test");
    state = press(state, data, ch("s")); // skip -> summary, no roles step
    expect(wizardOf(state).step).toBe("summary");
    expect(render(state, data, 100, 20)).not.toContain("roles");
  });
});

// ---------------------------------------------------------------------------
// Key step
// ---------------------------------------------------------------------------

describe("the key step", () => {
  it("offers the saved key only when one matches the destination", () => {
    const savedKey: KeyRow = {
      kind: "model",
      name: "LOCAL_API_KEY",
      destination: "http://h:8080",
      usedBy: [],
      state: "saved",
    };
    const data = makeData({ keys: [savedKey] });
    let state = startCustom(data, "http://h:8080/v1");
    let text = render(state, data, 100, 20);
    expect(text).toContain("use the one already saved");
    expect(text).toContain("enter a key");
    expect(text).toContain("no key needed");

    // Choosing the saved key advances with the saved key's name as tokenEnv.
    const result = modelsTab.reduce(state, enter, data);
    expect(wizardOf(result.state).step).toBe("model");
    const effect = result.effects[0]!;
    expect(effect.type).toBe("listModels");
    if (effect.type === "listModels") {
      expect(effect.draft.key).toBeUndefined();
      expect(effect.draft.profile.tokenEnv).toBe("LOCAL_API_KEY");
      expect(effect.draft.profile.baseUrl).toBe("http://h:8080");
    }

    // Another destination does not offer the saved key.
    let other = startCustom(data, "http://other.test:9090");
    const otherText = render(other, data, 100, 20);
    expect(otherText).not.toContain("use the one already saved");
    expect(otherText).toContain("enter a key");
    expect(otherText).toContain("no key needed");

    // A fixed backend does not take a key saved for a custom destination.
    let go = startAdd(data);
    go = choosePreset(go, data, "opencode-go");
    expect(render(go, data, 100, 20)).not.toContain("use the one already saved");
  });

  it("takes the saved key's name for a custom server in the summary and profile", () => {
    const savedKey: KeyRow = {
      kind: "model",
      name: "MY_SAVED_KEY",
      destination: "http://h:8080",
      usedBy: [],
      state: "saved",
    };
    const data = makeData({ keys: [savedKey] });
    let state = startCustom(data, "http://h:8080");
    const chose = modelsTab.reduce(state, enter, data); // cursor 0: use the one already saved
    const listEffect = chose.effects[0]!;
    const listId = listEffect.type === "listModels" ? listEffect.id : -1;
    state = deliverModels(chose.state, data, listId, [{ id: "my-model" }]);
    state = press(state, data, enter); // select model -> limits
    state = continueLimits(state, data); // name
    state = press(state, data, enter); // test
    state = press(state, data, ch("s")); // roles
    state = press(state, data, enter); // summary
    const text = render(state, data, 100, 30);
    expect(text).toContain("already saved");
    const saved = modelsTab.reduce(state, enter, data);
    const edit = saved.effects[0]!;
    expect(edit.type).toBe("edit");
    if (edit.type === "edit") {
      const profile = edit.edits[0]!.value as Record<string, unknown>;
      expect(profile.tokenEnv).toBe("MY_SAVED_KEY");
    }
  });

  it("uses DEEPSEEK_API_KEY for DeepSeek and OPENCODE_API_KEY for OpenCode Go", () => {
    // DeepSeek: typed key -> saveKey under DEEPSEEK_API_KEY, destination deepseek.
    const data = makeData();
    let ds = startAdd(data);
    ds = choosePreset(ds, data, "deepseek");
    expect(wizardOf(ds).step).toBe("key");
    ds = press(ds, data, enter); // enter a key
    ds = typeText(ds, data, "ds-secret");
    const dsResult = modelsTab.reduce(ds, enter, data);
    const dsList = dsResult.effects[0]!;
    const dsId = dsList.type === "listModels" ? dsList.id : -1;
    ds = deliverModels(dsResult.state, data, dsId, [{ id: "deepseek-v4" }]);
    ds = press(ds, data, enter); // limits
    ds = continueLimits(ds, data); // name
    ds = press(ds, data, enter); // test ask
    ds = press(ds, data, ch("s")); // skip -> roles
    ds = press(ds, data, enter); // roles none -> summary
    const dsText = render(ds, data, 100, 30);
    expect(dsText).toContain("entered (saved as DEEPSEEK_API_KEY)");
    const dsSaved = modelsTab.reduce(ds, enter, data);
    const dsKey = dsSaved.effects[0]!;
    expect(dsKey.type).toBe("saveKey");
    if (dsKey.type === "saveKey") {
      expect(dsKey.name).toBe("DEEPSEEK_API_KEY");
      expect(dsKey.destination).toBe("deepseek");
      expect(dsKey.value).toBe("ds-secret");
    }
    const dsEdit = dsSaved.effects[1]!;
    expect(dsEdit.type).toBe("edit");
    if (dsEdit.type === "edit") {
      const profile = dsEdit.edits[0]!.value as Record<string, unknown>;
      expect(profile.tokenEnv).toBe("DEEPSEEK_API_KEY");
      expect(profile.runtime).toBe("deepseek-harness");
    }

    // OpenCode Go: typed key -> saveKey under OPENCODE_API_KEY, destination opencode-go.
    let go = startAdd(data);
    go = choosePreset(go, data, "opencode-go");
    go = press(go, data, enter);
    go = typeText(go, data, "go-secret");
    const goResult = modelsTab.reduce(go, enter, data);
    const goList = goResult.effects[0]!;
    const goId = goList.type === "listModels" ? goList.id : -1;
    go = deliverModels(goResult.state, data, goId, [{ id: "go-model" }]);
    go = press(go, data, enter);
    go = continueLimits(go, data);
    go = press(go, data, enter);
    go = press(go, data, ch("s"));
    go = press(go, data, enter);
    expect(render(go, data, 100, 30)).toContain("entered (saved as OPENCODE_API_KEY)");
    const goSaved = modelsTab.reduce(go, enter, data);
    const goKey = goSaved.effects[0]!;
    expect(goKey.type).toBe("saveKey");
    if (goKey.type === "saveKey") {
      expect(goKey.name).toBe("OPENCODE_API_KEY");
      expect(goKey.destination).toBe("opencode-go");
      expect(goKey.value).toBe("go-secret");
    }
  });

  it("drops the typed key when the address changes", () => {
    const data = makeData();
    const secret = "ADDR-SECRET-123";
    const { state: loading, listId } = startCustomToModel(data, { secret });
    expect(wizardOf(loading).step).toBe("model");
    expect(wizardOf(loading).modelPhase).toBe("loading");
    let state = modelsTab.reduce(loading, escape, data).state; // cancel, back to key
    expect(wizardOf(state).step).toBe("key");
    state = press(state, data, escape); // key -> address
    expect(wizardOf(state).step).toBe("address");
    expect(wizardOf(state).typedKey).toBe(secret);
    // Append /api: the normalized address changes, so the typed key must be entered again.
    state = typeText(state, data, "/api");
    state = press(state, data, enter);
    expect(wizardOf(state).step).toBe("key");
    expect(wizardOf(state).typedKey).toBeUndefined();
    expect(wizardOf(state).keyChoice).toBeNull();
    expect(JSON.stringify(state)).not.toContain(secret);
    expect(render(state, data, 100, 20)).toContain("enter the key again");
    expect(listId).toBeGreaterThan(0);
  });

  it("drops the typed key when the wizard is left or finished", () => {
    const data = makeData();
    const secret = "DROP-SECRET-456";
    const { state: summaryState } = (() => {
      const { state: loading, listId } = startCustomToModel(data, { secret });
      let s = deliverModels(loading, data, listId, [{ id: "my-model" }]);
      s = press(s, data, enter); // limits
      s = continueLimits(s, data); // name
      s = press(s, data, enter); // test
      s = press(s, data, ch("s")); // roles
      s = press(s, data, enter); // summary
      return { state: s };
    })();
    expect(wizardOf(summaryState).step).toBe("summary");
    expect(wizardOf(summaryState).typedKey).toBe(secret);
    expect(render(summaryState, data, 100, 30)).not.toContain(secret);

    // clearSecrets on the wizard screen.
    const cleared = modelsTab.clearSecrets(summaryState);
    expect(JSON.stringify(cleared)).not.toContain(secret);
    expect(render(cleared, data, 100, 30)).not.toContain(secret);
    expect(modelsTab.clearSecrets(cleared)).toEqual(cleared);

    // clearSecrets while typing into the masked input.
    let typing = startCustom(data);
    typing = press(typing, data, enter); // key input open
    typing = typeText(typing, data, secret);
    expect(JSON.stringify(typing)).toContain(secret);
    expect(render(typing, data, 100, 20)).not.toContain(secret);
    const typingCleared = modelsTab.clearSecrets(typing);
    expect(JSON.stringify(typingCleared)).not.toContain(secret);
    expect(render(typingCleared, data, 100, 20)).not.toContain(secret);

    // Leaving asks on the first step and drops the key.
    let leaving = summaryState;
    // summary -> ... -> preset by repeated escape; when steps are left the typed key stays until leave.
    for (let i = 0; i < 12 && wizardOf(leaving).step !== "preset"; i++) {
      leaving = press(leaving, data, escape);
    }
    expect(wizardOf(leaving).step).toBe("preset");
    expect(wizardOf(leaving).entered).toBe(true);
    const asked = modelsTab.reduce(leaving, escape, data);
    expect(wizardOf(asked.state).askLeave).toBe(true);
    expect(modelsTab.hints(asked.state, data)[0]).toBe("y leave  n stay");
    expect(render(asked.state, data, 100, 20)).not.toContain(secret);
    const left = modelsTab.reduce(asked.state, ch("y"), data);
    expect(left.state.screen.kind).toBe("list");
    expect(selectedName(left.state)).toBe("local-qwen");
    expect(JSON.stringify(left.state)).not.toContain(secret);
    expect(left.effects).toEqual([]);

    // Finishing drops the key from the state; only the effects carry the value.
    const saved = modelsTab.reduce(summaryState, enter, data);
    expect(saved.state.screen.kind).toBe("list");
    expect(selectedName(saved.state)).toBe("my-model");
    expect(JSON.stringify(saved.state)).not.toContain(secret);
    expect(saved.state.wizardDraft).toBeDefined();
    expect(render(saved.state, data, 100, 30)).not.toContain(secret);
  });

  it("writes nothing before the summary is confirmed", () => {
    const data = makeData();
    const effects: { type: string }[] = [];
    const collect = (s: ModelsState, key: Key): ModelsState => {
      const result = modelsTab.reduce(s, key, data);
      effects.push(...result.effects);
      return result.state;
    };
    let state = startAdd(data);
    state = choosePreset(state, data, "custom");
    state = typeText(state, data, "http://h:8080");
    state = collect(state, enter); // address -> key
    state = collect(state, enter); // key input open
    state = typeText(state, data, "no-write-secret");
    state = collect(state, enter); // key -> model loading
    state = collect(state, enter); // ignored while loading
    const loading = state;
    expect(wizardOf(loading).step).toBe("model");
    // Use the last state's list effect id.
    const listId = wizardOf(loading).modelListId;
    state = deliverModels(loading, data, listId, [{ id: "my-model" }]);
    state = collect(state, enter); // limits
    state = collect(state, down);
    state = collect(state, down);
    state = collect(state, enter); // continue -> name
    state = collect(state, enter); // name -> test
    state = collect(state, ch("s")); // skip test -> roles
    state = collect(state, space); // tick coder
    state = collect(state, enter); // roles -> summary
    expect(wizardOf(state).step).toBe("summary");
    expect(effects.length).toBeGreaterThan(0);
    for (const effect of effects) {
      expect(["listModels", "testModel", "cancel"]).toContain(effect.type);
    }
    expect(effects.map((e) => e.type)).toEqual(["listModels"]);
  });

  it("esc while entering a key returns to the options, keeping a committed key", () => {
    const data = makeData();
    let state = startCustom(data);
    state = press(state, data, enter); // "enter a key"
    state = typeText(state, data, "half-typed");
    expect(wizardOf(state).keyEntering).toBe(true);
    expect(modelsTab.hints(state, data)[0]).toBe("enter done  esc back");
    const backed = modelsTab.reduce(state, escape, data);
    expect(backed.effects).toEqual([]);
    expect(wizardOf(backed.state).step).toBe("key");
    expect(wizardOf(backed.state).keyEntering).toBe(false);
    expect(wizardOf(backed.state).keyInput).toBe("");
    expect(wizardOf(backed.state).typedKey).toBeUndefined();
    const optionsText = render(backed.state, data, 100, 20);
    expect(optionsText).toContain("enter a key");
    expect(optionsText).toContain("no key needed");
    // "no key needed" is reachable again.
    const noKey = press(press(backed.state, data, down), data, enter);
    expect(wizardOf(noKey).step).toBe("model");
    expect(wizardOf(noKey).keyChoice).toBe("none");

    // A committed typed key survives esc from the input, and the options are reachable again.
    let typed = startCustom(data);
    typed = press(typed, data, enter);
    typed = typeText(typed, data, "committed");
    typed = press(typed, data, enter); // model loading; typedKey committed
    expect(wizardOf(typed).typedKey).toBe("committed");
    const back = modelsTab.reduce(typed, escape, data).state; // loading -> key step
    expect(wizardOf(back).step).toBe("key");
    const open = press(back, data, enter); // open input prefilled with the committed key
    expect(wizardOf(open).keyEntering).toBe(true);
    expect(modelsTab.hints(open, data)[0]).toBe("enter done  esc back");
    const options = modelsTab.reduce(open, escape, data).state;
    expect(wizardOf(options).keyEntering).toBe(false);
    expect(wizardOf(options).keyInput).toBe("");
    expect(wizardOf(options).typedKey).toBe("committed");
    expect(render(options, data, 100, 20)).toContain("no key needed");
  });

  it("offers an environment key, saves no key, and shows it in the summary", () => {
    const envKey: KeyRow = {
      kind: "model",
      name: "LOCAL_API_KEY",
      destination: "http://h:8080",
      usedBy: [],
      state: "env",
    };
    const data = makeData({ keys: [envKey] });
    const state = startCustom(data, "http://h:8080");
    const keyText = render(state, data, 100, 20);
    expect(keyText).toContain("use LOCAL_API_KEY from the environment");
    // Choose it (first option: no saved key exists).
    const chose = modelsTab.reduce(state, enter, data);
    expect(wizardOf(chose.state).step).toBe("model");
    expect(wizardOf(chose.state).keyChoice).toBe("env");
    const effect = chose.effects[0]!;
    expect(effect.type).toBe("listModels");
    if (effect.type === "listModels") {
      expect(effect.draft.key).toBeUndefined();
      expect(effect.draft.profile.tokenEnv).toBe("LOCAL_API_KEY");
    }
    const summary = envKeyToSummary(data);
    const summaryText = render(summary, data, 100, 30);
    expect(summaryText).toContain("from the environment (LOCAL_API_KEY)");
    const saved = modelsTab.reduce(summary, enter, data);
    expect(saved.effects.map((e) => e.type)).toEqual(["edit"]);
    const edit = saved.effects[0]!;
    expect(edit.type).toBe("edit");
    if (edit.type === "edit") {
      const profile = edit.edits[0]!.value as Record<string, unknown>;
      expect(profile.tokenEnv).toBe("LOCAL_API_KEY");
    }

    // If the environment row is gone at the summary, it is treated as missing.
    const gone = makeData({ keys: [] });
    expect(render(summary, gone, 100, 30)).toContain("enter it again");
    const blocked = modelsTab.reduce(summary, enter, gone);
    expect(blocked.effects).toEqual([]);
    expect(blocked.state.screen.kind).toBe("wizard");
    expect(render(blocked.state, gone, 100, 30)).toContain("enter it again");
  });

  it("offers the saved key instead of the environment key for the same name and destination", () => {
    const saved: KeyRow = {
      kind: "model",
      name: "LOCAL_API_KEY",
      destination: "http://h:8080",
      usedBy: [],
      state: "saved",
    };
    const env: KeyRow = {
      kind: "model",
      name: "LOCAL_API_KEY",
      destination: "http://h:8080",
      usedBy: [],
      state: "env",
    };
    for (const keys of [[saved, env], [env, saved]]) {
      const data = makeData({ keys });
      const text = render(startCustom(data, "http://h:8080"), data, 100, 20);
      expect(text).toContain("use the one already saved");
      expect(text).not.toContain("from the environment");
    }
  });

  it("offers environment keys for fixed backends only with the fixed name and destination", () => {
    const goEnv: KeyRow = {
      kind: "model",
      name: "OPENCODE_API_KEY",
      destination: "opencode-go",
      usedBy: [],
      state: "env",
    };
    const data = makeData({ keys: [goEnv] });
    let state = startAdd(data);
    state = choosePreset(state, data, "opencode-go");
    expect(render(state, data, 100, 20)).toContain("use OPENCODE_API_KEY from the environment");

    const wrongName = makeData({ keys: [{ ...goEnv, name: "OTHER_KEY" }] });
    let other = startAdd(wrongName);
    other = choosePreset(other, wrongName, "opencode-go");
    expect(render(other, wrongName, 100, 20)).not.toContain("from the environment");

    const wrongDest = makeData({ keys: [{ ...goEnv, destination: "http://h:8080" }] });
    let third = startAdd(wrongDest);
    third = choosePreset(third, wrongDest, "opencode-go");
    expect(render(third, wrongDest, 100, 20)).not.toContain("from the environment");

    // An environment key for a custom destination is not offered on a fixed backend.
    const customEnv = makeData({
      keys: [{ kind: "model", name: "LOCAL_API_KEY", destination: "http://h:8080", usedBy: [], state: "env" }],
    });
    let fourth = startAdd(customEnv);
    fourth = choosePreset(fourth, customEnv, "opencode-go");
    expect(render(fourth, customEnv, 100, 20)).not.toContain("from the environment");
  });
});

// ---------------------------------------------------------------------------
// Model step
// ---------------------------------------------------------------------------

describe("the model step", () => {
  it("filters hundreds of models by typing, scrolls, and always offers 'type a name'", () => {
    const data = makeData();
    const { state: loading, listId } = startCustomToModel(data);
    const models: ListedModel[] = Array.from({ length: 300 }, (_, i) => ({
      id: `model-${String(i).padStart(3, "0")}`,
    }));
    let state = deliverModels(loading, data, listId, models);
    let text = render(state, data, 80, 12);
    expect(text).toContain("type a name");
    expect(text).toContain("model-000");
    expect(text).not.toContain("model-299");
    expect(text).toContain("more");

    state = typeText(state, data, "model-123");
    text = render(state, data, 80, 12);
    expect(text).toContain("model-123");
    expect(text).not.toContain("model-000");
    expect(text).toContain("type a name");

    state = typeText(state, data, "zzz");
    text = render(state, data, 80, 12);
    expect(text).toContain("(no matches)");
    expect(text).toContain("type a name");

    // Scroll with down arrows; the view stays inside 40x12 and keeps the type option.
    let scrolled = deliverModels(loading, data, listId, models);
    for (let i = 0; i < 25; i++) scrolled = press(scrolled, data, down);
    const view = modelsTab.view(scrolled, data, { width: 40, height: 12 });
    expect(view.length).toBeLessThanOrEqual(12);
    expect(lineWidths(view).every((w) => w <= 40)).toBe(true);
    expect(render(scrolled, data, 40, 12)).toContain("type a name");

    // Selecting a filtered model chooses it and advances to limits.
    let pick = deliverModels(loading, data, listId, models);
    pick = typeText(pick, data, "model-042");
    pick = press(pick, data, enter);
    expect(wizardOf(pick).step).toBe("limits");
    expect(wizardOf(pick).model).toBe("model-042");

    // "type a name" opens the typing input, prefilled with the filter when useful.
    let typed = deliverModels(loading, data, listId, [
      { id: "alpha" },
      { id: "beta" },
    ]);
    typed = typeText(typed, data, "not-on-list");
    typed = press(typed, data, down); // move past the no-match? filtered length 0 + type option: stays
    typed = press(typed, data, enter); // cursor is on "type a name"
    expect(wizardOf(typed).modelPhase).toBe("typing");
    expect(wizardOf(typed).modelText).toBe("not-on-list");
    typed = press(typed, data, enter);
    expect(wizardOf(typed).step).toBe("limits");
    expect(wizardOf(typed).model).toBe("not-on-list");
  });

  it("goes to typing with the reason when the list fails", () => {
    const data = makeData();
    const { state: loading, listId } = startCustomToModel(data);
    const reason = "The server responded with HTTP 500: bad \u001b[31mthing";
    const failed = modelsTab.receive(
      loading,
      { type: "models", id: listId, result: { ok: false, message: reason } },
      data,
    );
    expect(wizardOf(failed).step).toBe("model");
    expect(wizardOf(failed).modelPhase).toBe("typing");
    const text = render(failed, data, 80, 20);
    expect(text).toContain("The server responded with HTTP 500");
    expect(text).toContain("bad");
    expect(text).not.toContain("\u001b");
    expect(text).toContain("▏");
    // Typing a name still works.
    let state = typeText(failed, data, "manual-model");
    state = press(state, data, enter);
    expect(wizardOf(state).step).toBe("limits");
    expect(wizardOf(state).model).toBe("manual-model");
  });

  it("shows a spinner with seconds while loading and esc cancels it", () => {
    const data = makeData();
    const { state: loading, listId } = startCustomToModel(data);
    const view = render(loading, data, 80, 20);
    expect(view).toContain("Loading models");
    expect(view).toContain("0s");
    const ticked = modelsTab.tick(loading);
    expect(wizardOf(ticked).modelFrame).toBe(1);
    const cancelled = modelsTab.reduce(loading, escape, data);
    expect(cancelled.effects).toEqual([{ type: "cancel", id: listId }]);
    expect(wizardOf(cancelled.state).step).toBe("key");
  });

  it("ignores a late model list result with an old id", () => {
    const data = makeData();
    const { state: loading, listId } = startCustomToModel(data);
    const cancelled = modelsTab.reduce(loading, escape, data);
    expect(wizardOf(cancelled.state).step).toBe("key");
    // Go forward again: pressing enter on the key choice opens the prefilled input; enter commits.
    let state = press(cancelled.state, data, enter);
    expect(wizardOf(state).keyEntering).toBe(true);
    const second = modelsTab.reduce(state, enter, data);
    const secondEffect = second.effects[0]!;
    expect(secondEffect.type).toBe("listModels");
    const secondId = secondEffect.type === "listModels" ? secondEffect.id : -1;
    expect(secondId).not.toBe(listId);
    state = second.state;
    const stale = modelsTab.receive(
      state,
      { type: "models", id: listId, result: { ok: true, models: [{ id: "late" }] } },
      data,
    );
    expect(stale).toBe(state);
    expect(wizardOf(stale).modelPhase).toBe("loading");
    const current = modelsTab.receive(
      state,
      { type: "models", id: secondId, result: { ok: true, models: [{ id: "fresh" }] } },
      data,
    );
    expect(wizardOf(current).modelPhase).toBe("list");
    expect(render(current, data, 80, 20)).toContain("fresh");
  });
});

// ---------------------------------------------------------------------------
// Limits, name, test, summary
// ---------------------------------------------------------------------------

describe("limits and name", () => {
  it("prefills limits the server reported, and accepts blanks", () => {
    const data = makeData();
    let state = customToLimits(
      data,
      [{ id: "qwen-x", contextWindow: 131072, maxOutputTokens: 8192 }],
      { secret: "limits-secret" },
    );
    let text = render(state, data, 80, 20);
    expect(text).toContain("131072");
    expect(text).toContain("8192");

    // Clear the context limit: enter edit, erase, commit; cursor moves to output.
    state = press(state, data, enter);
    for (let i = 0; i < 6; i++) state = press(state, data, backspace);
    state = press(state, data, enter);
    // Clear the output limit: enter edit, erase, commit; cursor moves to Continue.
    state = press(state, data, enter);
    for (let i = 0; i < 4; i++) state = press(state, data, backspace);
    state = press(state, data, enter);
    state = press(state, data, enter); // Continue
    expect(wizardOf(state).step).toBe("name");
    expect(wizardOf(state).limitText).toEqual({ contextWindow: "", maxOutputTokens: "" });
    expect(render(state, data, 80, 20)).toContain("qwen-x");

    state = press(state, data, enter); // name -> test
    state = press(state, data, ch("s")); // skip test -> roles
    state = press(state, data, enter); // roles -> summary
    const saved = modelsTab.reduce(state, enter, data);
    const edit = saved.effects.find((e) => e.type === "edit");
    expect(edit).toBeDefined();
    if (edit !== undefined && edit.type === "edit") {
      const profile = edit.edits[0]!.value as Record<string, unknown>;
      expect(profile.contextWindow).toBeUndefined();
      expect(profile.maxOutputTokens).toBeUndefined();
    }
  });

  it("validates limits like the edit form and refuses output larger than context", () => {
    const data = makeData();
    let state = claudeToLimits(data);
    // A non-number under a field is refused on enter, staying in the field like the edit form.
    state = press(state, data, enter); // edit context (empty)
    state = typeText(state, data, "0");
    let refused = modelsTab.reduce(state, enter, data);
    expect(wizardOf(refused.state).limitsEditing).toBe("contextWindow");
    expect(wizardOf(refused.state).limitErrors.contextWindow).toBe("must be a positive whole number");
    expect(refused.effects).toEqual([]);
    expect(render(refused.state, data, 100, 20)).toContain("must be a positive whole number");
    state = press(refused.state, data, backspace);
    state = typeText(state, data, "1000");
    state = press(state, data, enter); // commit context, cursor output
    state = press(state, data, enter); // edit output
    state = typeText(state, data, "5000");
    state = press(state, data, enter); // commit output, cursor Continue
    refused = modelsTab.reduce(state, enter, data); // Continue refused
    expect(wizardOf(refused.state).step).toBe("limits");
    expect(wizardOf(refused.state).limitErrors.maxOutputTokens).toContain("must be <=");
    expect(refused.effects).toEqual([]);
    expect(render(refused.state, data, 100, 20)).toContain("must be <=");
    // Fix it and continue.
    state = press(refused.state, data, enter); // edit output
    for (let i = 0; i < 4; i++) state = press(state, data, backspace);
    state = typeText(state, data, "500");
    state = press(state, data, enter); // commit, cursor Continue
    state = press(state, data, enter); // Continue
    expect(wizardOf(state).step).toBe("name");
  });

  it("suggests a unique valid name and shows the error under the field", () => {
    const data = makeData({
      models: [
        QWEN_ROW,
        {
          name: "my-model",
          profile: { ...QWEN, model: "other" },
          source: "shared",
          key: "saved",
          roles: [],
        },
      ],
    });
    let state = claudeToLimits(data, "my-model");
    state = continueLimits(state, data);
    expect(wizardOf(state).step).toBe("name");
    expect(wizardOf(state).name).toBe("my-model-2");
    expect(render(state, data, 100, 20)).toContain("my-model-2");

    // Invalid characters are refused with the message under the field.
    state = replaceText(state, data, "my-model-2", "Bad Name");
    let refused = modelsTab.reduce(state, enter, data);
    expect(wizardOf(refused.state).step).toBe("name");
    expect(wizardOf(refused.state).nameError).toContain("lowercase");
    expect(refused.effects).toEqual([]);
    expect(render(refused.state, data, 100, 20)).toContain("lowercase");

    // A name already used by any model is refused too.
    state = replaceText(refused.state, data, "Bad Name", "my-model");
    refused = modelsTab.reduce(state, enter, data);
    expect(wizardOf(refused.state).step).toBe("name");
    expect(wizardOf(refused.state).nameError).toContain("already exists");
    expect(render(refused.state, data, 100, 20)).toContain("already exists");

    // A fresh name is accepted.
    state = replaceText(refused.state, data, "my-model", "new-model");
    const accepted = modelsTab.reduce(state, enter, data);
    expect(wizardOf(accepted.state).step).toBe("test");
    expect(accepted.effects).toEqual([]);
  });

  it("esc while editing a limit leaves the field, restores its text and clears its error", () => {
    const data = makeData();
    let state = customToLimits(
      data,
      [{ id: "my-model", contextWindow: 131072, maxOutputTokens: 8192 }],
      { secret: "s" },
    );
    // Start editing the context limit (cursor 0), type an invalid value, commit to raise an error.
    state = press(state, data, enter);
    expect(wizardOf(state).limitsEditing).toBe("contextWindow");
    for (let i = 0; i < 6; i++) state = press(state, data, backspace);
    state = typeText(state, data, "0");
    const refused = modelsTab.reduce(state, enter, data);
    expect(wizardOf(refused.state).limitsEditing).toBe("contextWindow");
    expect(wizardOf(refused.state).limitErrors.contextWindow).toBe("must be a positive whole number");

    // Esc restores the text it had when editing began, clears the error, and stays on limits.
    const escaped = modelsTab.reduce(refused.state, escape, data);
    expect(escaped.effects).toEqual([]);
    expect(wizardOf(escaped.state).step).toBe("limits");
    expect(wizardOf(escaped.state).limitsEditing).toBeNull();
    expect(wizardOf(escaped.state).limitText.contextWindow).toBe("131072");
    expect(wizardOf(escaped.state).limitErrors.contextWindow).toBeUndefined();
    expect(render(escaped.state, data, 100, 20)).toContain("131072");

    // An error-free edit also restores on esc.
    let editing = press(escaped.state, data, down); // output limit row
    editing = press(editing, data, enter); // editing 8192
    editing = press(editing, data, backspace);
    const restored = modelsTab.reduce(editing, escape, data);
    expect(wizardOf(restored.state).step).toBe("limits");
    expect(wizardOf(restored.state).limitsEditing).toBeNull();
    expect(wizardOf(restored.state).limitText.maxOutputTokens).toBe("8192");

    // Esc on the rows (not editing) goes back a step.
    const back = modelsTab.reduce(restored.state, escape, data);
    expect(wizardOf(back.state).step).toBe("model");
  });
});

describe("the test step", () => {
  it("runs the test with a fresh id, shows the steps, retries after failure, and skips with s or n", () => {
    const data = makeData();
    const secret = "test-secret";
    let state = customToLimits(data, [{ id: "my-model" }], { secret });
    state = continueLimits(state, data); // name
    state = press(state, data, enter); // test ask
    expect(wizardOf(state).step).toBe("test");
    const askText = render(state, data, 100, 20);
    expect(askText).toContain("may cost a fraction of a cent");

    const first = modelsTab.reduce(state, ch("y"), data);
    expect(first.effects.length).toBe(1);
    const firstEffect = first.effects[0]!;
    expect(firstEffect.type).toBe("testModel");
    const firstId = firstEffect.type === "testModel" ? firstEffect.id : -1;
    if (firstEffect.type === "testModel") {
      expect(firstEffect.draft.key).toBe(secret);
      expect(firstEffect.draft.profile.model).toBe("my-model");
    }
    expect(wizardOf(first.state).testPhase).toBe("running");
    expect(render(first.state, data, 100, 20)).toContain("0s");
    const ticked = modelsTab.tick(first.state);
    expect(wizardOf(ticked).testFrame).toBe(1);

    // A failed result shows each step and the detail, with the three actions.
    const failed = modelsTab.receive(
      first.state,
      {
        type: "test",
        id: firstId,
        result: {
          steps: [
            { step: "reachable", ok: true },
            { step: "key", ok: true },
            { step: "model", ok: true },
            { step: "stream", ok: true },
            { step: "tools", ok: false, detail: "The reply contained no tool call." },
          ],
        },
      },
      data,
    );
    expect(wizardOf(failed).testPhase).toBe("done");
    const failedText = render(failed, data, 100, 24);
    expect(failedText).toContain("reachable");
    expect(failedText).toContain("tools");
    expect(failedText).toContain("failed");
    expect(failedText).toContain("The reply contained no tool call.");
    const hints = modelsTab.hints(failed, data);
    expect(hints[0]).toBe("enter continue anyway  t again  esc back");
    expect(hints.join(" ")).toContain("enter continue anyway");
    expect(hints.join(" ")).toContain("t again");
    expect(hints.join(" ")).toContain("esc back");

    // "t again" runs a fresh test with a new id.
    const retry = modelsTab.reduce(failed, ch("t"), data);
    expect(retry.effects.length).toBe(1);
    const retryEffect = retry.effects[0]!;
    expect(retryEffect.type).toBe("testModel");
    const retryId = retryEffect.type === "testModel" ? retryEffect.id : -1;
    expect(retryId).not.toBe(firstId);
    // Esc while running cancels and stays on the test step in phase ask.
    expect(modelsTab.hints(retry.state, data)).toEqual(["esc cancel"]);
    const cancelled = modelsTab.reduce(retry.state, escape, data);
    expect(cancelled.effects).toEqual([{ type: "cancel", id: retryId }]);
    expect(wizardOf(cancelled.state).step).toBe("test");
    expect(wizardOf(cancelled.state).testPhase).toBe("ask");

    // "enter continue anyway" advances from a failed result.
    const continued = modelsTab.reduce(failed, enter, data);
    expect(continued.effects).toEqual([]);
    expect(wizardOf(continued.state).step).toBe("roles");

    // "esc back" returns to the name step from a failed result.
    const backed = modelsTab.reduce(failed, escape, data);
    expect(wizardOf(backed.state).step).toBe("name");

    // s and n skip without running a test.
    const skippedS = modelsTab.reduce(state, ch("s"), data);
    expect(skippedS.effects).toEqual([]);
    expect(wizardOf(skippedS.state).step).toBe("roles");
    const skippedN = modelsTab.reduce(state, ch("n"), data);
    expect(skippedN.effects).toEqual([]);
    expect(wizardOf(skippedN.state).step).toBe("roles");

    // A successful result continues on enter.
    const runningAgain = modelsTab.reduce(state, ch("y"), data);
    const againId = wizardOf(runningAgain.state).testId;
    const ok = modelsTab.receive(
      runningAgain.state,
      {
        type: "test",
        id: againId,
        result: { steps: [{ step: "reachable", ok: true }, { step: "tools", ok: true }], firstOutputMs: 12 },
      },
      data,
    );
    expect(render(ok, data, 100, 20)).toContain("first output after 12 ms");
    expect(modelsTab.hints(ok, data)[0]).toBe("enter continue  esc back");
    const okEnter = modelsTab.reduce(ok, enter, data);
    expect(wizardOf(okEnter.state).step).toBe("roles");
  });

  it("tests Claude's login only, without cost wording", () => {
    const data = makeData();
    let state = claudeToLimits(data);
    state = continueLimits(state, data);
    state = press(state, data, enter); // test ask
    const text = render(state, data, 100, 20);
    expect(text).toContain("only checks your login");
    expect(text).not.toContain("may cost a fraction of a cent");
    const started = modelsTab.reduce(state, ch("y"), data);
    const effect = started.effects[0]!;
    expect(effect.type).toBe("testModel");
    if (effect.type === "testModel") {
      expect(effect.draft.profile.backend).toBe("anthropic");
      expect(effect.draft.profile.model).toBe("claude-opus-4-5");
    }
    const id = effect.type === "testModel" ? effect.id : -1;
    const done = modelsTab.receive(
      started.state,
      { type: "test", id, result: { steps: [{ step: "installed", ok: true }] } },
      data,
    );
    expect(render(done, data, 100, 20)).toContain("installed");
    const next = modelsTab.reduce(done, enter, data);
    expect(wizardOf(next.state).step).toBe("roles");
  });

  it("ignores a late test result with an old id", () => {
    const data = makeData();
    let state = claudeToLimits(data);
    state = continueLimits(state, data);
    state = press(state, data, enter); // test ask
    let result = modelsTab.reduce(state, ch("y"), data);
    const firstEffect = result.effects[0]!;
    const firstId = firstEffect.type === "testModel" ? firstEffect.id : -1;
    state = result.state;
    const cancelled = modelsTab.reduce(state, escape, data);
    expect(wizardOf(cancelled.state).step).toBe("test");
    expect(wizardOf(cancelled.state).testPhase).toBe("ask");
    state = cancelled.state;
    result = modelsTab.reduce(state, ch("y"), data);
    const secondEffect = result.effects[0]!;
    const secondId = secondEffect.type === "testModel" ? secondEffect.id : -1;
    expect(secondId).not.toBe(firstId);
    state = result.state;
    const stale = modelsTab.receive(
      state,
      { type: "test", id: firstId, result: { steps: [{ step: "installed", ok: true }] } },
      data,
    );
    expect(stale).toBe(state);
    expect(wizardOf(stale).testPhase).toBe("running");
    const current = modelsTab.receive(
      state,
      { type: "test", id: secondId, result: { steps: [{ step: "installed", ok: true }] } },
      data,
    );
    expect(wizardOf(current).testPhase).toBe("done");
  });

  it("accepts upper-case Y, S and N on the test question and Y and N on the leave question", () => {
    const data = makeData();
    let state = claudeToLimits(data);
    state = continueLimits(state, data); // name
    state = press(state, data, enter); // test ask
    const skippedS = modelsTab.reduce(state, ch("S"), data);
    expect(skippedS.effects).toEqual([]);
    expect(wizardOf(skippedS.state).step).toBe("roles");
    const skippedN = modelsTab.reduce(state, ch("N"), data);
    expect(skippedN.effects).toEqual([]);
    expect(wizardOf(skippedN.state).step).toBe("roles");
    const ran = modelsTab.reduce(state, ch("Y"), data);
    expect(ran.effects[0]!.type).toBe("testModel");
    expect(wizardOf(ran.state).testPhase).toBe("running");

    let leave = startAdd(data);
    leave = choosePreset(leave, data, "custom");
    leave = press(leave, data, escape); // address -> preset (something was entered)
    leave = press(leave, data, escape); // asks
    expect(wizardOf(leave).askLeave).toBe(true);
    const stayed = modelsTab.reduce(leave, ch("N"), data);
    expect(wizardOf(stayed.state).askLeave).toBe(false);
    expect(wizardOf(stayed.state).step).toBe("preset");
    const askedAgain = modelsTab.reduce(stayed.state, escape, data);
    expect(wizardOf(askedAgain.state).askLeave).toBe(true);
    const left = modelsTab.reduce(askedAgain.state, ch("Y"), data);
    expect(left.state.screen.kind).toBe("list");
  });
});

describe("the summary and saving", () => {
  it("emits key, shared model, then roles, in that order", () => {
    const data = makeData();
    const secret = "s3cr3t-key";
    let state = customToLimits(
      data,
      [{ id: "qwen4-35b-a3b", contextWindow: 131072, maxOutputTokens: 8192 }],
      { address: "http://h:8080/v1", secret },
    );
    state = continueLimits(state, data); // name
    expect(wizardOf(state).name).toBe("qwen4-35b-a3b");
    state = press(state, data, enter); // test
    state = press(state, data, ch("s")); // skip -> roles
    expect(wizardOf(state).step).toBe("roles");
    state = press(state, data, space); // tick coder
    state = press(state, data, down);
    state = press(state, data, space); // tick explorer
    state = press(state, data, enter); // summary
    expect(wizardOf(state).step).toBe("summary");
    const text = render(state, data, 100, 30);
    expect(text).toContain("qwen4-35b-a3b");
    expect(text).toContain("custom");
    expect(text).toContain("http://h:8080");
    expect(text).toContain("entered (saved as QWEN4_35B_A3B_KEY)");
    expect(text).toContain("context 131072");
    expect(text).toContain("output 8192");
    expect(text).toContain("coder, explorer");

    const saved = modelsTab.reduce(state, enter, data);
    expect(saved.effects.map((e) => e.type)).toEqual(["saveKey", "edit", "edit"]);
    const saveKey = saved.effects[0]!;
    expect(saveKey.type).toBe("saveKey");
    if (saveKey.type === "saveKey") {
      expect(saveKey.kind).toBe("model");
      expect(saveKey.name).toBe("QWEN4_35B_A3B_KEY");
      expect(saveKey.destination).toBe("http://h:8080");
      expect(saveKey.value).toBe(secret);
    }
    const shared = saved.effects[1]!;
    expect(shared.type).toBe("edit");
    if (shared.type === "edit") {
      expect(shared.target).toBe("shared");
      expect(shared.edits.length).toBe(1);
      expect(shared.edits[0]!.path).toEqual(["profiles", "qwen4-35b-a3b"]);
      expect(shared.edits[0]!.expect).toEqual({ value: undefined });
      expect(shared.edits[0]!.value).toEqual({
        backend: "custom",
        runtime: "claude-code",
        model: "qwen4-35b-a3b",
        baseUrl: "http://h:8080",
        tokenEnv: "QWEN4_35B_A3B_KEY",
        contextWindow: 131072,
        maxOutputTokens: 8192,
      });
    }
    const rolesEdit = saved.effects[2]!;
    expect(rolesEdit.type).toBe("edit");
    if (rolesEdit.type === "edit") {
      expect(rolesEdit.target).toBe("repo");
      expect(rolesEdit.edits).toEqual([
        { path: ["roles", "coder", "profile"], value: "qwen4-35b-a3b", expect: { value: "local-qwen" } },
        { path: ["roles", "explorer", "profile"], value: "qwen4-35b-a3b", expect: { value: "local-qwen" } },
      ]);
    }
    expect(saved.state.screen.kind).toBe("list");
    expect(selectedName(saved.state)).toBe("qwen4-35b-a3b");
    expect(saved.state.wizardDraft).toBeDefined();
  });

  it("omits the roles edit when none is ticked, and outside a repo", () => {
    const data = makeData();
    let state = customToLimits(data, [{ id: "my-model" }], { secret: "secret" });
    state = continueLimits(state, data);
    state = press(state, data, enter); // test
    state = press(state, data, ch("s")); // roles
    expect(wizardOf(state).step).toBe("roles");
    state = press(state, data, enter); // no role ticked -> summary
    expect(wizardOf(state).step).toBe("summary");
    const saved = modelsTab.reduce(state, enter, data);
    expect(saved.effects.map((e) => e.type)).toEqual(["saveKey", "edit"]);
    const edit = saved.effects[1]!;
    expect(edit.type).toBe("edit");
    if (edit.type === "edit") expect(edit.target).toBe("shared");

    // Outside a repo: no roles step at all, and only the shared edit.
    const outside = makeData({
      repoRoot: undefined,
      repoName: undefined,
      config: undefined,
      roles: [],
      rawRepo: {},
    });
    let out = claudeToLimits(outside);
    out = continueLimits(out, outside);
    out = press(out, outside, enter); // test
    out = press(out, outside, ch("s")); // skip -> summary (roles omitted)
    expect(wizardOf(out).step).toBe("summary");
    const outSaved = modelsTab.reduce(out, enter, outside);
    expect(outSaved.effects.map((e) => e.type)).toEqual(["edit"]);
    const outEdit = outSaved.effects[0]!;
    expect(outEdit.type).toBe("edit");
    if (outEdit.type === "edit") {
      expect(outEdit.target).toBe("shared");
      expect(outEdit.edits.length).toBe(1);
      expect(outEdit.edits[0]!.path).toEqual(["profiles", "claude-opus-4-5"]);
      expect(outEdit.edits[0]!.expect).toEqual({ value: undefined });
    }
  });

  it("shows the key as 'entered', 'already saved' or 'not needed' in the summary", () => {
    // entered (saved as NAME)
    const enteredData = makeData();
    let entered = customToLimits(enteredData, [{ id: "my-model" }], { secret: "secret" });
    entered = continueLimits(entered, enteredData);
    entered = press(entered, enteredData, enter);
    entered = press(entered, enteredData, ch("s"));
    entered = press(entered, enteredData, enter);
    expect(render(entered, enteredData, 100, 30)).toContain("entered (saved as MY_MODEL_KEY)");

    // already saved
    const savedData = makeData({
      keys: [
        { kind: "model", name: "SAVED_KEY", destination: "http://h:8080", usedBy: [], state: "saved" },
      ],
    });
    let already = startCustom(savedData, "http://h:8080");
    const chose = modelsTab.reduce(already, enter, savedData); // cursor 0: saved key
    const listEffect = chose.effects[0]!;
    const listId = listEffect.type === "listModels" ? listEffect.id : -1;
    already = deliverModels(chose.state, savedData, listId, [{ id: "my-model" }]);
    already = press(already, savedData, enter); // limits
    already = continueLimits(already, savedData); // name
    already = press(already, savedData, enter); // test
    already = press(already, savedData, ch("s")); // roles
    already = press(already, savedData, enter); // summary
    const alreadyText = render(already, savedData, 100, 30);
    expect(alreadyText).toContain("already saved");
    expect(alreadyText).not.toContain("entered");

    // not needed: custom "no key needed"
    const noKeyData = makeData();
    let noKey = startCustom(noKeyData, "http://h:8080");
    noKey = press(noKey, noKeyData, down); // options: enter a key, no key needed
    let noKeyResult = modelsTab.reduce(noKey, enter, noKeyData);
    const noKeyList = noKeyResult.effects[0]!;
    const noKeyId = noKeyList.type === "listModels" ? noKeyList.id : -1;
    noKey = deliverModels(noKeyResult.state, noKeyData, noKeyId, []);
    noKey = press(noKey, noKeyData, enter); // type a name
    noKey = typeText(noKey, noKeyData, "my-model");
    noKey = press(noKey, noKeyData, enter); // limits
    noKey = continueLimits(noKey, noKeyData); // name
    noKey = press(noKey, noKeyData, enter); // test
    noKey = press(noKey, noKeyData, ch("s")); // roles
    noKey = press(noKey, noKeyData, enter); // summary
    const noKeyText = render(noKey, noKeyData, 100, 30);
    expect(noKeyText).toContain("not needed");
    const noKeySaved = modelsTab.reduce(noKey, enter, noKeyData);
    expect(noKeySaved.effects.map((e) => e.type)).toEqual(["edit"]);
    const noKeyEdit = noKeySaved.effects[0]!;
    if (noKeyEdit.type === "edit") {
      const profile = noKeyEdit.edits[0]!.value as Record<string, unknown>;
      expect(profile.tokenEnv).toBeUndefined();
    }

    // Claude has no key either.
    const claudeData = makeData();
    let claude = claudeToLimits(claudeData);
    claude = continueLimits(claude, claudeData);
    claude = press(claude, claudeData, enter);
    claude = press(claude, claudeData, ch("s"));
    claude = press(claude, claudeData, enter);
    expect(render(claude, claudeData, 100, 30)).toContain("not needed");
  });

  it("says on the summary that the model is saved for all repos", () => {
    const data = makeData();
    let state = claudeToLimits(data);
    state = continueLimits(state, data);
    state = press(state, data, enter); // test
    state = press(state, data, ch("s")); // roles
    state = press(state, data, enter); // summary
    const lines = modelsTab.view(state, data, { width: 80, height: 30 });
    const part = lines.flat().find((sp) => sp.text === "Saved for all repos");
    expect(part).toBeDefined();
    expect(part?.style).toBe("dim");
    expect(render(state, data, 80, 30)).toContain("Saved for all repos");
  });
});

// ---------------------------------------------------------------------------
// Failure recovery
// ---------------------------------------------------------------------------

describe("failure recovery", () => {
  function submittedWithKey(data: SettingsData, secret = "FAIL-SECRET"): {
    state: ModelsState;
    effects: Effect[];
  } {
    let state = customToLimits(data, [{ id: "my-model", contextWindow: 131072, maxOutputTokens: 8192 }], {
      secret,
    });
    state = continueLimits(state, data);
    state = press(state, data, enter); // test
    state = press(state, data, ch("s")); // roles
    state = press(state, data, space); // tick coder
    state = press(state, data, enter); // summary
    expect(wizardOf(state).step).toBe("summary");
    const result = modelsTab.reduce(state, enter, data);
    expect(result.state.screen.kind).toBe("list");
    expect(result.effects.map((e) => e.type)).toEqual(["saveKey", "edit", "edit"]);
    return { state: result.state, effects: result.effects };
  }

  it("restores the wizard on the summary without the key when the key or model was not saved", () => {
    const data = makeData();
    const secret = "FAIL-SECRET";
    const { state: submitted } = submittedWithKey(data, secret);

    // saveKey or the shared edit failed: neither the model nor the key is on disk.
    const refreshed = modelsTab.refresh(submitted, data);
    const failed = modelsTab.failed(refreshed, "boom-unique-message", data);
    expect(failed.screen.kind).toBe("wizard");
    expect(wizardOf(failed).step).toBe("summary");
    expect(wizardOf(failed).typedKey).toBeUndefined();
    expect(wizardOf(failed).keyChoice).toBe("typed");
    expect(wizardOf(failed).name).toBe("my-model");
    expect(wizardOf(failed).model).toBe("my-model");
    expect(wizardOf(failed).baseUrl).toBe("http://h:8080");
    expect(wizardOf(failed).limitText).toEqual({ contextWindow: "131072", maxOutputTokens: "8192" });
    expect(wizardOf(failed).rolesTicked).toEqual(["coder"]);
    expect(JSON.stringify(failed)).not.toContain(secret);
    // The shell shows the failure message; the wizard does not repeat it.
    const summaryText = render(failed, data, 100, 30);
    expect(summaryText).not.toContain("boom-unique-message");
    expect(summaryText).toContain("enter it again");

    // Going back to the key step says to enter it again.
    const keyState = backToKey(failed, data);
    const keyText = render(keyState, data, 100, 20);
    expect(keyText).toContain("enter it again");
    expect(JSON.stringify(keyState)).not.toContain(secret);
  });

  it("shows the key as already saved when data.keys has it after a failure", () => {
    const data = makeData();
    const secret = "FAIL-SECRET";
    const { state: submitted } = submittedWithKey(data, secret);

    // saveKey succeeded, the shared edit failed: the key store has the key, the model does not.
    const dataWithKey = makeData({
      keys: [
        {
          kind: "model",
          name: "MY_MODEL_KEY",
          destination: "http://h:8080",
          usedBy: [],
          state: "saved",
        },
      ],
    });
    const refreshed = modelsTab.refresh(submitted, dataWithKey);
    const failed = modelsTab.failed(refreshed, "boom-unique-message", dataWithKey);
    expect(failed.screen.kind).toBe("wizard");
    expect(wizardOf(failed).step).toBe("summary");
    expect(wizardOf(failed).typedKey).toBeUndefined();
    expect(wizardOf(failed).keyChoice).toBe("saved");
    expect(JSON.stringify(failed)).not.toContain(secret);
    const summaryText = render(failed, dataWithKey, 100, 30);
    expect(summaryText).toContain("already saved");
    expect(summaryText).not.toContain("enter it again");
    expect(summaryText).not.toContain("boom-unique-message");

    const keyState = backToKey(failed, dataWithKey);
    const keyText = render(keyState, dataWithKey, 100, 20);
    expect(keyText).toContain("use the one already saved");
    expect(keyText).not.toContain("enter it again");
  });

  it("goes to the list when the model was saved and only the roles edit failed", () => {
    const data = makeData();
    const secret = "FAIL-SECRET";
    const { state: submitted } = submittedWithKey(data, secret);
    const savedProfile: Profile = {
      backend: "custom",
      runtime: "claude-code",
      model: "my-model",
      baseUrl: "http://h:8080",
      tokenEnv: "MY_MODEL_KEY",
      contextWindow: 131072,
      maxOutputTokens: 8192,
    };
    const newRow: ModelRow = {
      name: "my-model",
      profile: savedProfile,
      source: "shared",
      key: "saved",
      roles: [],
    };
    const dataWithModel = makeData({
      models: [QWEN_ROW, newRow],
      keys: [
        { kind: "model", name: "MY_MODEL_KEY", destination: "http://h:8080", usedBy: [], state: "saved" },
        { kind: "model", name: "LOCAL_API_KEY", destination: "http://192.168.3.43:8080", usedBy: ["local-qwen"], state: "saved" },
      ],
    });
    const refreshed = modelsTab.refresh(submitted, dataWithModel);
    // refresh() drops the draft once the model is in the reloaded data, not only failed().
    expect(refreshed.screen.kind).toBe("list");
    expect(refreshed.wizardDraft).toBeUndefined();
    const failed = modelsTab.failed(refreshed, "roles edit failed", dataWithModel);
    expect(failed.screen.kind).toBe("list");
    expect(selectedName(failed)).toBe("my-model");
    expect(failed.wizardDraft).toBeUndefined();
    expect(JSON.stringify(failed)).not.toContain(secret);
  });

  it("keeps its recovery for CHANGED: restores the summary when the model was not saved", () => {
    const data = makeData();
    const { state: submitted } = submittedWithKey(data);
    const refreshed = modelsTab.refresh(submitted, data);
    const failed = modelsTab.failed(refreshed, "changed", data, "CHANGED");
    expect(failed.screen.kind).toBe("wizard");
    expect(wizardOf(failed).step).toBe("summary");
    expect(wizardOf(failed).typedKey).toBeUndefined();
    expect(JSON.stringify(failed)).not.toContain("FAIL-SECRET");
  });

  it("keeps its recovery for CHANGED when the model was saved: goes to the list on that model", () => {
    const data = makeData();
    const { state: submitted } = submittedWithKey(data);
    const newRow: ModelRow = {
      name: "my-model",
      profile: { backend: "custom", model: "my-model", baseUrl: "http://h:8080" },
      source: "shared",
      key: "saved",
      roles: [],
    };
    const dataWithModel = makeData({ models: [QWEN_ROW, newRow] });
    const refreshed = modelsTab.refresh(submitted, dataWithModel);
    const failed = modelsTab.failed(refreshed, "changed", dataWithModel, "CHANGED");
    expect(failed.screen.kind).toBe("list");
    expect(selectedName(failed)).toBe("my-model");
    expect(failed.wizardDraft).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Rendering rules
// ---------------------------------------------------------------------------

describe("rendering", () => {
  it("shows the summary error above the rows and ends with a dim '… N more' when rows do not fit", () => {
    const envKey: KeyRow = {
      kind: "model",
      name: "LOCAL_API_KEY",
      destination: "http://h:8080",
      usedBy: [],
      state: "env",
    };
    const data = makeData({ keys: [envKey] });
    const summary = envKeyToSummary(data);
    // The environment row is gone at the summary: saving is refused and the summary keeps an error.
    const gone = makeData({ keys: [] });
    const blocked = modelsTab.reduce(summary, enter, gone).state;
    expect(blocked.screen.kind).toBe("wizard");
    expect(wizardOf(blocked).step).toBe("summary");
    // At a body of 8 rows (the 40x12 screen after header, tab bar and footer), the error shows
    // above the rows and the rows that do not fit end in a dim "… N more" line.
    const short = modelsTab.view(blocked, gone, { width: 40, height: 8 });
    const shortText = short.map((line) => renderLine(line, 40, false)).join("\n");
    expect(shortText).toContain("The key was not saved");
    expect(shortText.indexOf("The key was not saved")).toBeLessThan(shortText.indexOf("name"));
    expect(shortText).toMatch(/… \d+ more/);
    const lastSpans = short[short.length - 1]!;
    expect(lastSpans.map((s) => s.text).join("")).toMatch(/^… \d+ more$/);
    expect(lastSpans.every((s) => s.style === "dim")).toBe(true);
    // At the full 40x12 height the error is still shown in full above the rows.
    const fullText = render(blocked, gone, 40, 12);
    expect(fullText).toContain("The key was not saved");
    expect(fullText).toContain("name");
  });

  it("never shows the typed key in a view or hint on any step", () => {
    const data = makeData();
    const secret = "SUPER-SECRET-KEY-987654";
    const states = allWizardStates(data, secret);
    expect(states.length).toBeGreaterThanOrEqual(9);
    for (const state of states) {
      const rendered = render(state, data, 100, 30);
      expect(rendered).not.toContain(secret);
      expect(modelsTab.hints(state, data).join(" ")).not.toContain(secret);
      const spans = modelsTab.view(state, data, { width: 100, height: 30 }).flatMap((line) => line.map((part) => part.text));
      expect(spans.join(" ")).not.toContain(secret);
    }
    // The state itself does hold the key until it is submitted; after finishing it does not.
    expect(JSON.stringify(states[states.length - 1])).toContain(secret);
    const saved = modelsTab.reduce(states[states.length - 1]!, enter, data);
    expect(JSON.stringify(saved.state)).not.toContain(secret);
  });

  it("fits 40x12 on every step, keeps hints in the footer longest first, and sanitizes server text", () => {
    const data = makeData();
    const secret = "SUPER-SECRET-KEY-987654";
    const states = allWizardStates(data, secret);
    let leave = startAdd(data);
    leave = choosePreset(leave, data, "custom");
    leave = press(leave, data, escape); // address -> preset (something was entered)
    leave = press(leave, data, escape); // asks
    expect(wizardOf(leave).askLeave).toBe(true);
    const all = [...states, leave];
    for (const state of all) {
      const size = { width: 40, height: 12 };
      const view = modelsTab.view(state, data, size);
      expect(view.length).toBeLessThanOrEqual(12);
      for (const width of lineWidths(view)) expect(width).toBeLessThanOrEqual(40);
      const rendered = view.map((line) => renderLine(line, 40, false)).join("\n");
      for (const line of rendered.split("\n")) expect(line.length).toBeLessThanOrEqual(40);
      expect(rendered).not.toContain("\u001b");
      // Hints are not repeated in the body; the array is longest first.
      const hints = modelsTab.hints(state, data);
      for (let i = 1; i < hints.length; i++) {
        expect(displayWidth(hints[i - 1]!)).toBeGreaterThanOrEqual(displayWidth(hints[i]!));
      }
      for (const hint of hints) expect(rendered).not.toContain(hint);
    }
  });

  it("starts from the models list with a on an empty list too", () => {
    const data = makeData({ models: [], roles: [], rawShared: {} });
    const listText = render(modelsTab.init(data), data, 80, 20);
    expect(listText).toContain("No models yet. Press a to add one.");
    const wizard = startAdd(data);
    expect(wizardOf(wizard).step).toBe("preset");
  });
});

describe("the providers of the setup", () => {
  const before = process.env.HARNESS_ALL_PROVIDERS;
  beforeEach(() => { process.env.HARNESS_ALL_PROVIDERS = "1"; });
  afterEach(() => {
    if (before === undefined) delete process.env.HARNESS_ALL_PROVIDERS;
    else process.env.HARNESS_ALL_PROVIDERS = before;
  });

  it("offers the same providers as harness init", () => {
    expect(modelPresets().map((p) => p.id)).toEqual(visibleProviders().map((p) => p.id));
  });

  it("keeps the DeepSeek runtime preset only while DeepSeek itself is not offered", () => {
    expect(modelPresets({}).find((p) => p.id === "deepseek")).toMatchObject({ backend: "deepseek", runtime: "deepseek-harness" });
    expect(modelPresets().filter((p) => p.backend === "deepseek")).toEqual([]);
  });

  it("fills in a provider's address and key name, and asks for neither", () => {
    const data = makeData();
    let s = choosePreset(startAdd(data), data, "openrouter");
    expect(wizardOf(s).step).toBe("key");
    const shown = modelsTab.view(s, data, { width: 100, height: 30 }).map((l) => renderLine(l, 100, false)).join("\n");
    expect(shown).not.toContain("no key needed");
    s = press(s, data, enter); // enter a key
    s = typeText(s, data, "sk-typed");
    const r = modelsTab.reduce(s, enter, data);
    expect(wizardOf(r.state).step).toBe("model");
    expect(r.effects).toEqual([expect.objectContaining({
      type: "listModels",
      draft: {
        key: "sk-typed",
        profile: expect.objectContaining({ backend: "custom", baseUrl: "https://openrouter.ai/api", tokenEnv: "OPENROUTER_API_KEY" }),
      },
    })]);
  });

  it("goes back from the key to the providers", () => {
    const data = makeData();
    const s = press(choosePreset(startAdd(data), data, "openrouter"), data, escape);
    expect(wizardOf(s).step).toBe("preset");
  });
});
