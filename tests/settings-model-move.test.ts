import { describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HarnessConfig, Profile } from "../src/config.js";
import { runEffectSync, type EffectContext } from "../src/settings/actions.js";
import {
  modelsTab,
  type ModelsState,
} from "../src/settings/tab-models.js";
import type { MoveScreenState } from "../src/settings/model-move-view.js";
import type { AsyncResult, ModelRow, MovePlan, SettingsData } from "../src/settings/types.js";
import { displayWidth } from "../src/text.js";
import { renderLine, type Line } from "../src/watch-format.js";
import type { Key } from "../src/watch-state.js";

// ---------------------------------------------------------------------------
// Fixtures and helpers
// ---------------------------------------------------------------------------

const ch = (c: string): Key => ({ name: "char", ch: c });
const enter: Key = { name: "enter" };
const escape: Key = { name: "escape" };
const up: Key = { name: "up" };
const down: Key = { name: "down" };
const space: Key = { name: "char", ch: " " };
const tabKey: Key = { name: "tab" };

const PROFILE: Profile = { backend: "anthropic", model: "claude-opus-4-5" };

const SHARED_ROW: ModelRow = {
  name: "shared-model",
  profile: PROFILE,
  source: "shared",
  key: "login",
  roles: [],
};
const REPO_ROW: ModelRow = {
  name: "repo-model",
  profile: PROFILE,
  source: "repo",
  key: "login",
  roles: [],
};
const OVR_ROW: ModelRow = {
  name: "ovr",
  profile: PROFILE,
  source: "repo-override",
  key: "login",
  roles: [],
};

const CONFIG: HarnessConfig = {
  maxParallel: 3,
  roles: {},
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

const PLAN: MovePlan = {
  models: [
    { name: "repo-model", action: "move" },
    { name: "dup", action: "drop-duplicate" },
    { name: "ovr", action: "keep-override" },
  ],
  envKeys: [{ name: "REPO_KEY", destination: "http://h:8080" }],
  limits: { contextWindow: 200000, maxOutputTokens: 16000 },
};

const NOTHING: MovePlan = {
  models: [{ name: "ovr", action: "keep-override" }],
  envKeys: [],
};

const LONG_PLAN: MovePlan = {
  models: Array.from({ length: 20 }, (_, i) => ({
    name: `model-${String(i).padStart(2, "0")}`,
    action: i % 3 === 0 ? "move" : i % 3 === 1 ? "drop-duplicate" : "keep-override",
  })),
  envKeys: [{ name: "REPO_KEY", destination: "http://h:8080" }],
  limits: { contextWindow: 200000, maxOutputTokens: 16000 },
};

function makeData(overrides: Partial<SettingsData> = {}): SettingsData {
  return {
    repoRoot: "/repo",
    repoName: "repo",
    config: CONFIG,
    models: [SHARED_ROW, REPO_ROW],
    roles: [],
    servers: [],
    keys: [],
    rawRepo: { profiles: {} },
    rawShared: { profiles: {} },
    ...overrides,
  };
}

function render(state: ModelsState, data: SettingsData, width = 100, height = 30): string {
  return modelsTab
    .view(state, data, { width, height })
    .map((line) => renderLine(line, width, false))
    .join("\n");
}

function lineTexts(lines: Line[]): string[] {
  return lines.map((line) => line.map((part) => part.text).join(""));
}

function lineWidths(lines: Line[]): number[] {
  return lineTexts(lines).map((text) => displayWidth(text));
}

function press(state: ModelsState, data: SettingsData, key: Key): ModelsState {
  return modelsTab.reduce(state, key, data).state;
}

function moveOf(state: ModelsState): MoveScreenState {
  if (state.screen.kind !== "move") throw new Error("expected the move screen");
  return state.screen.move;
}

function selectedName(state: ModelsState): string {
  if (state.screen.kind !== "list") throw new Error("expected the list");
  return state.screen.selected;
}

function openResult(data: SettingsData) {
  return modelsTab.reduce(modelsTab.init(data), ch("m"), data);
}

function planState(data: SettingsData, plan: MovePlan): ModelsState {
  const opening = openResult(data);
  return modelsTab.receive(opening.state, { type: "movePlan", plan }, data);
}

/** The plan with the cursor walked down to option `index`. */
function toOption(state: ModelsState, data: SettingsData, plan: MovePlan, index: number): ModelsState {
  let next = state;
  for (let i = 0; i < plan.models.length + index; i++) next = press(next, data, down);
  return next;
}

function reportState(data: SettingsData, report: string[]): ModelsState {
  const plan = planState(data, PLAN);
  return modelsTab.receive(plan, { type: "moved", report }, data);
}

// ---------------------------------------------------------------------------
// The list offer
// ---------------------------------------------------------------------------

describe("the move offer on the model list", () => {
  it("is offered only when this repo's config defines models of its own", () => {
    const sharedOnly = makeData({ models: [SHARED_ROW] });
    const sharedList = modelsTab.init(sharedOnly);
    const sharedText = render(sharedList, sharedOnly);
    expect(sharedText).not.toContain("move this repo's models to shared");
    const sharedHints = modelsTab.hints(sharedList, sharedOnly);
    expect(sharedHints.join(" ")).not.toContain("m move");
    const sharedM = modelsTab.reduce(sharedList, ch("m"), sharedOnly);
    expect(sharedM.effects).toEqual([]);
    expect(sharedM.state.screen.kind).toBe("list");

    // Any repo model row offers it: a plain repo model...
    for (const models of [[SHARED_ROW, REPO_ROW], [SHARED_ROW, OVR_ROW]]) {
      const data = makeData({ models });
      const state = modelsTab.init(data);
      const lines = modelsTab.view(state, data, { width: 100, height: 20 });
      const offer = lines.find((line) => lineTexts([line])[0]!.includes("move this repo's models to shared"));
      expect(offer).toBeDefined();
      expect(lineTexts([offer!])[0]).toBe("m  move this repo's models to shared");
      expect(offer!.some((part) => part.style === "dim")).toBe(true);
      const hints = modelsTab.hints(state, data);
      expect(hints[0]).toContain("m move");
      expect(hints.some((hint) => hint.includes("m move"))).toBe(true);
    }
  });

  it("drops the offer line before a model row or the notice on a small screen", () => {
    const data = makeData({ models: [SHARED_ROW, REPO_ROW] });
    const base = modelsTab.init(data);
    // One notice, two rows and the selected row's roles line: four lines before the offer.
    const state: ModelsState = {
      ...base,
      screen: { kind: "list", selected: "shared-model", notice: "a notice" },
    };
    const tight = render(state, data, 100, 4);
    expect(tight).toContain("a notice");
    expect(tight).toContain("shared-model");
    expect(tight).toContain("repo-model");
    expect(tight).not.toContain("move this repo's models to shared");
    // One row more of room and the offer joins them.
    const roomy = render(state, data, 100, 5);
    expect(roomy).toContain("a notice");
    expect(roomy).toContain("shared-model");
    expect(roomy).toContain("repo-model");
    expect(roomy).toContain("m  move this repo's models to shared");
  });

  it("puts a add  esc quit before esc quit in the narrow hints", () => {
    const sharedOnly = makeData({ models: [SHARED_ROW] });
    const hints = modelsTab.hints(modelsTab.init(sharedOnly), sharedOnly);
    expect(hints).toEqual([
      "a add  enter edit  t test  d delete  tab next tab  esc quit",
      "a add  enter edit  t test  d delete  esc quit",
      "enter edit  t test  d delete  esc quit",
      "a add  esc quit",
      "esc quit",
    ]);
    // Longest first.
    const widths = hints.map((hint) => displayWidth(hint));
    expect(widths).toEqual([...widths].sort((a, b) => b - a));
  });

  it("m emits only planMove and opens the move screen loading; esc leaves", () => {
    const data = makeData();
    const opening = openResult(data);
    expect(opening.effects).toEqual([{ type: "planMove" }]);
    expect(opening.state.screen.kind).toBe("move");
    expect(moveOf(opening.state).phase).toBe("loading");
    expect(modelsTab.busy(opening.state)).toBe(true);
    expect(render(opening.state, data)).not.toContain("Move these models?");
    const left = modelsTab.reduce(opening.state, escape, data);
    expect(left.effects).toEqual([]);
    expect(left.state.screen.kind).toBe("list");
    expect(selectedName(left.state)).toBe("shared-model");
  });
});

// ---------------------------------------------------------------------------
// The plan screen
// ---------------------------------------------------------------------------

describe("the move plan screen", () => {
  it("shows every model's fate and the unticked options before asking, with no other effect emitted", () => {
    const data = makeData();
    const opening = openResult(data);
    expect(opening.effects).toEqual([{ type: "planMove" }]);
    const state = modelsTab.receive(opening.state, { type: "movePlan", plan: PLAN }, data);
    expect(moveOf(state).phase).toBe("plan");
    expect(opening.effects.some((effect) => effect.type === "applyMove")).toBe(false);
    const text = render(state, data, 100, 30);
    expect(text).toContain("Move this repo's models to shared");
    expect(text).toContain("repo-model  moves to shared");
    expect(text).toContain("dup  already shared, removed here");
    expect(text).toContain("ovr  differs from shared, stays in this repo");
    expect(text).toContain("save REPO_KEY for http://h:8080 from the environment");
    expect(text).toContain("store the inherited limits on the moved models (context 200000, output 16000)");
    expect(text).toContain("Move these models?");
    expect(text).not.toContain("[x]");
    expect(text.split("\n").filter((line) => line.includes("[ ]")).length).toBe(2);
  });

  it("shows only the limits that are present", () => {
    const data = makeData();
    const plan: MovePlan = {
      models: [{ name: "repo-model", action: "move" }],
      envKeys: [],
      limits: { contextWindow: 100000 },
    };
    const text = render(planState(data, plan), data);
    expect(text).toContain("store the inherited limits on the moved models (context 100000)");
    expect(text).not.toContain("output");
  });

  it("y emits exactly one applyMove carrying the shown plan and default options off", () => {
    const data = makeData();
    const state = planState(data, PLAN);
    const result = modelsTab.reduce(state, ch("y"), data);
    expect(result.effects).toEqual([
      { type: "applyMove", importKeys: false, storeLimits: false, expect: PLAN },
    ]);
    expect(result.effects.length).toBe(1);
    const effect = result.effects[0]!;
    if (effect.type === "applyMove") expect(effect.expect).toBe(PLAN);
    // A second y before the report arrives emits nothing.
    expect(modelsTab.reduce(result.state, ch("y"), data).effects).toEqual([]);
    // Uppercase Y confirms too.
    const upper = modelsTab.reduce(state, ch("Y"), data);
    expect(upper.effects).toEqual([
      { type: "applyMove", importKeys: false, storeLimits: false, expect: PLAN },
    ]);
  });

  it("never moves anything without y: n, N, esc, enter and other keys emit no effect", () => {
    const data = makeData();
    const state = planState(data, PLAN);
    for (const key of [ch("n"), ch("N"), escape]) {
      const result = modelsTab.reduce(state, key, data);
      expect(result.effects).toEqual([]);
      expect(result.state.screen.kind).toBe("list");
      expect(selectedName(result.state)).toBe("shared-model");
    }
    for (const key of [enter, ch("x"), ch("m"), tabKey, up, down]) {
      const result = modelsTab.reduce(state, key, data);
      expect(result.effects).toEqual([]);
      expect(result.state.screen.kind).toBe("move");
      expect(moveOf(result.state).phase).toBe("plan");
    }
    // Space on a model row changes nothing; on an option it toggles the box but moves nothing.
    const onModel = modelsTab.reduce(state, space, data);
    expect(onModel.effects).toEqual([]);
    expect(moveOf(onModel.state)).toEqual(moveOf(state));
    const toggled = modelsTab.reduce(toOption(state, data, PLAN, 0), space, data);
    expect(toggled.effects).toEqual([]);
    expect(moveOf(toggled.state).importKeys).toBe(true);
  });

  it("up/down moves the cursor and space toggles each option when ticked", () => {
    const data = makeData();
    expect(moveOf(planState(data, PLAN)).cursor).toBe(0); // the first model
    const first = PLAN.models.length; // the rows after the models are the options
    const state = toOption(planState(data, PLAN), data, PLAN, 0);
    expect(moveOf(state).cursor).toBe(first);
    expect(moveOf(state).importKeys).toBe(false);
    expect(moveOf(state).storeLimits).toBe(false);

    // Tick keys only.
    const keys = press(state, data, space);
    expect(moveOf(keys).importKeys).toBe(true);
    expect(render(keys, data)).toContain("[x] save REPO_KEY for http://h:8080 from the environment");
    const keysY = modelsTab.reduce(keys, ch("y"), data);
    expect(keysY.effects).toEqual([
      { type: "applyMove", importKeys: true, storeLimits: false, expect: PLAN },
    ]);

    // Move down to limits, tick it.
    const downed = press(state, data, down);
    expect(moveOf(downed).cursor).toBe(first + 1);
    const limits = press(downed, data, space);
    expect(moveOf(limits).storeLimits).toBe(true);
    expect(moveOf(limits).importKeys).toBe(false);
    expect(render(limits, data)).toContain("[x] store the inherited limits");
    const limitsY = modelsTab.reduce(limits, ch("y"), data);
    expect(limitsY.effects).toEqual([
      { type: "applyMove", importKeys: false, storeLimits: true, expect: PLAN },
    ]);

    // Both ticked.
    const both = press(keys, data, down);
    const bothTicked = press(both, data, space);
    const bothY = modelsTab.reduce(bothTicked, ch("y"), data);
    expect(bothY.effects).toEqual([
      { type: "applyMove", importKeys: true, storeLimits: true, expect: PLAN },
    ]);

    // The cursor stops at the last option.
    expect(moveOf(press(downed, data, down)).cursor).toBe(first + 1);
    expect(moveOf(press(downed, data, up)).cursor).toBe(first);
    // Unticking works too.
    expect(moveOf(press(keys, data, space)).importKeys).toBe(false);
  });

  it("says there is nothing to move and y does nothing when every model is an override", () => {
    const data = makeData();
    const state = planState(data, NOTHING);
    const text = render(state, data);
    expect(text).toContain("Nothing to move: every model here differs from the shared one.");
    expect(text).not.toContain("Move these models?");
    expect(text).not.toContain("[ ]");
    const y = modelsTab.reduce(state, ch("y"), data);
    expect(y.effects).toEqual([]);
    expect(y.state.screen.kind).toBe("move");
    expect(moveOf(y.state).phase).toBe("plan");
    // n or esc still goes back to the list.
    expect(press(state, data, ch("n")).screen.kind).toBe("list");
    expect(press(state, data, escape).screen.kind).toBe("list");
  });

  it("uses safeText for names and never shows a key value", () => {
    const data = makeData();
    const plan: MovePlan = {
      models: [{ name: "\u001b[31mevil\u001b[0m", action: "move" }],
      envKeys: [{ name: "MY_\u001b[32mKEY", destination: "http://h:8080" }],
    };
    const text = render(planState(data, plan), data, 100, 30);
    expect(text).not.toContain("\u001b");
    expect(text).toContain("evil  moves to shared");
    expect(text).toContain("save MY_KEY for http://h:8080 from the environment");
  });

  it("shows the whole address a key goes to, and that sharing the model is what sends it there", () => {
    const data = makeData();
    const destination = "https://api.good.example.with.a.very.long.name.attacker.example:8443";
    const plan: MovePlan = { models: [{ name: "a", action: "move" }], envKeys: [{ name: "REPO_KEY", destination }] };
    const state = planState(data, plan);
    const joined = render(state, data, 40, 20).split("\n").map((line) => line.trim()).join("");
    expect(joined).toContain(destination);
    expect(render(state, data, 100, 20)).toContain("if not saved, still sent there from the environment");
    // Once ticked the value is saved, so the note goes.
    const ticked = press(toOption(state, data, plan, 0), data, space);
    expect(render(ticked, data, 100, 20)).not.toContain("still sent there");
  });

  it("every row of a long plan can be reached, with exact counts of what is hidden", () => {
    const data = makeData();
    const models = Array.from({ length: 10 }, (_, i) => ({ name: `model-${i}`, action: "move" as const }));
    const plans: MovePlan[] = [
      { models, envKeys: [] },
      { models, envKeys: [{ name: "K", destination: "http://h:1" }], limits: { contextWindow: 5 } },
    ];
    for (const plan of plans) {
      const total = models.length + (plan.envKeys.length > 0 ? 2 : 0);
      // At this width the key option takes four lines: its label and its note wrap to two each.
      const totalLines = total + (plan.envKeys.length > 0 ? 3 : 0);
      for (const height of [3, 4, 5, 8, 11, 13, 14]) {
        let state = planState(data, plan);
        for (let row = 0; row < total; row++) {
          const texts = lineTexts(modelsTab.view(state, data, { width: 40, height }));
          expect(texts.length).toBeLessThanOrEqual(height);
          for (const text of texts) expect(displayWidth(text)).toBeLessThanOrEqual(40);
          expect(texts[0]).toBe("Move this repo's models to shared");
          expect(texts[texts.length - 1]).toBe("Move these models?");
          const focused = texts.filter((text) => text.startsWith("▸ "));
          expect(focused.length).toBe(1);
          if (row < models.length) expect(focused[0]).toContain(`model-${row}  moves to shared`);
          const hidden = texts.map((text) => /^… (\d+) more (above|below)$/.exec(text)).filter((m) => m !== null);
          const shown = texts.length - 2 - hidden.length;
          // From two markers' room on, the counts and the shown rows add up to the whole plan.
          if (height >= 5) {
            expect(shown + hidden.reduce((sum, m) => sum + Number(m[1]), 0)).toBe(totalLines);
          }
          state = press(state, data, down);
        }
        expect(moveOf(state).cursor).toBe(total - 1); // it stops at the last row
      }
    }
    const at = (state: ModelsState) => lineTexts(modelsTab.view(state, data, { width: 40, height: 8 })).slice(1, -1);
    let state = planState(data, plans[0]!);
    expect(at(state)).toEqual([
      "▸ model-0  moves to shared", ...[1, 2, 3, 4].map((i) => `  model-${i}  moves to shared`), "… 5 more below",
    ]);
    for (let i = 0; i < 5; i++) state = press(state, data, down);
    expect(at(state)).toEqual([
      "… 5 more above", "▸ model-5  moves to shared", ...[6, 7, 8, 9].map((i) => `  model-${i}  moves to shared`),
    ]);
    state = press(planState(data, plans[1]!), data, down);
    for (let i = 0; i < 4; i++) state = press(state, data, down);
    expect(at(state)).toEqual([
      "… 4 more above", "  model-4  moves to shared", "▸ model-5  moves to shared",
      "  model-6  moves to shared", "  model-7  moves to shared", "… 7 more below",
    ]);
  });

  it("offers space only on an option and up/down only when there is more than one row", () => {
    const data = makeData();
    const plan = planState(data, PLAN);
    expect(modelsTab.hints(plan, data)[0]).toBe("up/down move  y move  n or esc back");
    expect(modelsTab.hints(toOption(plan, data, PLAN, 0), data)[0])
      .toBe("up/down move  space tick  y move  n or esc back");
    const single: MovePlan = { models: [{ name: "a", action: "move" }], envKeys: [] };
    expect(modelsTab.hints(planState(data, single), data)[0]).toBe("y move  n or esc back");
  });

  it("cuts a long plan with … N more and keeps the question visible at 40x12", () => {
    const data = makeData();
    const state = planState(data, LONG_PLAN);
    const lines = modelsTab.view(state, data, { width: 40, height: 12 });
    expect(lines.length).toBeLessThanOrEqual(12);
    for (const width of lineWidths(lines)) expect(width).toBeLessThanOrEqual(40);
    const text = lineTexts(lines).join("\n");
    expect(text).toContain("Move these models?");
    expect(text).toContain("more");
    expect(text).toContain("…");
  });
});

// ---------------------------------------------------------------------------
// Results, report, refresh and failure
// ---------------------------------------------------------------------------

describe("results, the report and failures", () => {
  it("ignores a plan result on any other screen, including after esc", () => {
    const data = makeData();
    const list = modelsTab.init(data);
    expect(modelsTab.receive(list, { type: "movePlan", plan: PLAN }, data)).toBe(list);
    const form = press(list, data, enter);
    expect(modelsTab.receive(form, { type: "movePlan", plan: PLAN }, data)).toBe(form);

    const opening = openResult(data);
    const left = press(opening.state, data, escape);
    expect(left.screen.kind).toBe("list");
    const late = modelsTab.receive(left, { type: "movePlan", plan: PLAN }, data);
    expect(late).toBe(left);
    expect(late.screen.kind).toBe("list");
  });

  it("shows the report, survives refresh, stays busy, and returns to the list on enter or esc", () => {
    const data = makeData();
    const report = ["Moved model 'repo-model' to the shared models file and removed it from the repo config."];
    const state = reportState(data, report);
    expect(moveOf(state).phase).toBe("report");
    expect(modelsTab.busy(state)).toBe(true);
    expect(render(state, data)).toContain(report[0]!);

    const refreshed = modelsTab.refresh(state, data);
    expect(refreshed.screen.kind).toBe("move");
    expect(moveOf(refreshed).phase).toBe("report");
    expect(moveOf(refreshed).report).toEqual(report);
    expect(render(refreshed, data)).toContain(report[0]!);

    // refresh keeps the loading and plan screens too.
    const opening = openResult(data);
    expect(modelsTab.refresh(opening.state, data)).toBe(opening.state);
    const plan = planState(data, PLAN);
    expect(modelsTab.refresh(plan, data)).toBe(plan);

    const back = modelsTab.reduce(state, enter, data);
    expect(back.effects).toEqual([]);
    expect(back.state.screen.kind).toBe("list");
    expect(selectedName(back.state)).toBe("shared-model");
    const backEsc = modelsTab.reduce(state, escape, data);
    expect(backEsc.state.screen.kind).toBe("list");
    expect(selectedName(backEsc.state)).toBe("shared-model");

    // When the selected row is gone after the move, the list falls back to a valid row.
    const withoutSelected = makeData({ models: [OVR_ROW] });
    const fallback = modelsTab.reduce(state, enter, withoutSelected);
    expect(fallback.state.screen.kind).toBe("list");
    expect(selectedName(fallback.state)).toBe("ovr");
  });

  it("wraps report lines and scrolls a long report with up and down", () => {
    const data = makeData();
    const report = Array.from({ length: 20 }, (_, i) => `Report ${i}`);
    const state = reportState(data, report);
    const top = modelsTab.view(state, data, { width: 40, height: 6 });
    expect(lineTexts(top).join("\n")).toContain("Report 0");
    expect(lineTexts(top).join("\n")).not.toContain("Report 6");

    const downed = press(state, data, down);
    const next = modelsTab.view(downed, data, { width: 40, height: 6 });
    expect(lineTexts(next).join("\n")).toContain("Report 1");
    expect(lineTexts(next)).toContain("▸ Report 1");
    const upped = press(downed, data, up);
    expect(lineTexts(modelsTab.view(upped, data, { width: 40, height: 6 })).join("\n")).toContain("Report 0");

    // Scrolling reaches the end and never shows a blank screen.
    let bottom = state;
    for (let i = 0; i < 20; i++) bottom = press(bottom, data, down);
    const bottomLines = modelsTab.view(bottom, data, { width: 40, height: 6 });
    expect(lineTexts(bottomLines).join("\n")).toContain("Report 19");
    expect(bottomLines.length).toBe(6);
    for (let i = 0; i < 20; i++) bottom = press(bottom, data, down);
    expect(moveOf(bottom).cursor).toBe(19);
    // However often down was pressed at the end, one up moves at once.
    const upOne = modelsTab.view(press(bottom, data, up), data, { width: 40, height: 6 });
    expect(lineTexts(upOne)).toContain("▸ Report 18");

    // Walking through long entries shows every wrapped line at some point.
    const long = Array.from({ length: 12 }, (_, i) =>
      Array.from({ length: 14 }, (_, w) => `e${i}w${w}xxxx`).join(" "));
    let walk = reportState(data, long);
    const seen = new Set<string>();
    for (let i = 0; i < long.length; i++) {
      const lines = modelsTab.view(walk, data, { width: 40, height: 8 });
      expect(lines.length).toBe(8);
      for (const width of lineWidths(lines)) expect(width).toBeLessThanOrEqual(40);
      for (const word of lineTexts(lines).join(" ").match(/e\d+w\d+xxxx/g) ?? []) seen.add(word);
      walk = press(walk, data, down);
    }
    expect(seen.size).toBe(12 * 14);

    // Long lines wrap inside the width.
    const wrapped = reportState(data, ["a very long report line ".repeat(8)]);
    const wrappedLines = modelsTab.view(wrapped, data, { width: 40, height: 12 });
    for (const width of lineWidths(wrappedLines)) expect(width).toBeLessThanOrEqual(40);
    expect(wrappedLines.length).toBeGreaterThan(1);
  });

  it("a failure returns to the list without repeating the message", () => {
    const data = makeData();
    for (const state of [planState(data, PLAN), openResult(data).state, reportState(data, ["done"])]) {
      const failed = modelsTab.failed(state, "The file was changed outside; nothing was written.", data);
      expect(failed.screen.kind).toBe("list");
      expect(selectedName(failed)).toBe("shared-model");
      const text = render(failed, data);
      expect(text).not.toContain("changed outside");
      expect(text).not.toContain("Move these models?");
    }
  });

  it("every phase fits 40x12 and 80x24 with displayWidth", () => {
    const data = makeData();
    const longReport = reportState(
      data,
      Array.from({ length: 30 }, (_, i) => `Report line ${i}: a message long enough to wrap in a narrow panel.`),
    );
    const states: ModelsState[] = [
      openResult(data).state,
      planState(data, PLAN),
      planState(data, NOTHING),
      planState(data, LONG_PLAN),
      reportState(data, ["Moved model 'repo-model' to the shared models file."]),
      longReport,
    ];
    for (const state of states) {
      for (const size of [{ width: 40, height: 12 }, { width: 80, height: 24 }]) {
        const lines = modelsTab.view(state, data, size);
        expect(lines.length).toBeLessThanOrEqual(size.height);
        for (const width of lineWidths(lines)) expect(width).toBeLessThanOrEqual(size.width);
      }
    }
    // The nothing-to-move sentence and the question both fit.
    const nothingText = render(planState(data, NOTHING), data, 80, 24);
    expect(nothingText).toContain("Nothing to move: every model here differs from the shared one.");
    const planText = render(planState(data, LONG_PLAN), data, 40, 12);
    expect(planText).toContain("Move these models?");
  });

  it("hints are longest first and never in the body", () => {
    const data = makeData();
    const states: ModelsState[] = [
      openResult(data).state,
      planState(data, PLAN),
      planState(data, NOTHING),
      reportState(data, ["Moved model 'repo-model'."]),
    ];
    for (const state of states) {
      const hints = modelsTab.hints(state, data);
      expect(hints.length).toBeGreaterThan(0);
      const widths = hints.map((hint) => displayWidth(hint));
      expect(widths).toEqual([...widths].sort((a, b) => b - a));
      expect(new Set(hints).size).toBe(hints.length);
      const body = render(state, data, 100, 30);
      for (const hint of hints) expect(body).not.toContain(hint);
    }
  });
});

// ---------------------------------------------------------------------------
// Effects use the process environment, never the MCP store
// ---------------------------------------------------------------------------

describe("move effects", () => {
  it("planMove plans with the process environment, not the MCP key store, and returns no done text", () => {
    const savedHome = process.env.HARNESS_HOME;
    const savedKey = process.env.MOVE_TEST_KEY;
    const dirs: string[] = [];
    try {
      const home = mkdtempSync(join(tmpdir(), "th-move-home-"));
      dirs.push(home);
      const repo = mkdtempSync(join(tmpdir(), "th-move-repo-"));
      dirs.push(repo);
      mkdirSync(join(repo, ".harness"), { recursive: true });
      writeFileSync(
        join(repo, ".harness", "config.yaml"),
        `maxParallel: 3
roles:
  coder: { profile: p }
profiles:
  p: { backend: custom, baseUrl: "http://h:8080", model: m, tokenEnv: MOVE_TEST_KEY }
helper:
  mcpServers:
    srv:
      command: npx
      env: [MOVE_TEST_KEY]
`,
      );
      writeFileSync(join(home, "secrets.env"), "MOVE_TEST_KEY=stored-secret\n");
      process.env.HARNESS_HOME = home;
      delete process.env.MOVE_TEST_KEY;
      const delivered: AsyncResult[] = [];
      const statuses: string[] = [];
      const config: HarnessConfig = {
        maxParallel: 3,
        roles: { coder: { profile: "p" } },
        profiles: {
          p: {
            backend: "custom",
            baseUrl: "http://h:8080",
            model: "m",
            tokenEnv: "MOVE_TEST_KEY",
          },
        },
        helper: {
          timeoutMinutes: 30,
          stallMinutes: 15,
          allowedDomains: [],
          web: true,
          allowLocalBinding: false,
          mcpServers: { srv: { command: "npx", env: ["MOVE_TEST_KEY"] } },
        },
        worktree: { link: [] },
      };
      const ctx: EffectContext = {
        cwd: repo,
        repoRoot: repo,
        env: process.env,
        config,
        deliver: (result) => { delivered.push(result); },
        cancel: () => undefined,
        trackAbort: () => undefined,
        requestQuit: () => undefined,
        setStatus: (_kind, text) => { statuses.push(text); },
        reload: () => undefined,
        startProbe: () => undefined,
      };
      // The key is only in the MCP store (which launchEnv overlays): it must not be offered.
      const done = runEffectSync({ type: "planMove" }, ctx);
      expect(done).toBeUndefined();
      expect(statuses).toEqual([]);
      expect(delivered.length).toBe(1);
      const first = delivered[0]!;
      if (first.type !== "movePlan") throw new Error("expected a movePlan result");
      expect(first.plan.envKeys).toEqual([]);

      // With the key in the process environment, it is offered like the Keys tab's importKey.
      process.env.MOVE_TEST_KEY = "env-secret";
      delivered.length = 0;
      runEffectSync({ type: "planMove" }, ctx);
      expect(delivered.length).toBe(1);
      const second = delivered[0]!;
      if (second.type !== "movePlan") throw new Error("expected a movePlan result");
      expect(second.plan.envKeys).toEqual([{ name: "MOVE_TEST_KEY", destination: "http://h:8080" }]);
      // No value in any result.
      expect(JSON.stringify(delivered)).not.toContain("env-secret");
      expect(JSON.stringify(delivered)).not.toContain("stored-secret");
    } finally {
      if (savedHome === undefined) delete process.env.HARNESS_HOME;
      else process.env.HARNESS_HOME = savedHome;
      if (savedKey === undefined) delete process.env.MOVE_TEST_KEY;
      else process.env.MOVE_TEST_KEY = savedKey;
      for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
    }
  });

  it("planMove requires a repo and a missing config follows the failure path", () => {
    const savedHome = process.env.HARNESS_HOME;
    const dirs: string[] = [];
    try {
      const home = mkdtempSync(join(tmpdir(), "th-move-home-"));
      dirs.push(home);
      const repo = mkdtempSync(join(tmpdir(), "th-move-repo-"));
      dirs.push(repo);
      process.env.HARNESS_HOME = home;
      const ctx: EffectContext = {
        cwd: repo,
        repoRoot: repo,
        env: process.env,
        deliver: () => undefined,
        cancel: () => undefined,
        trackAbort: () => undefined,
        requestQuit: () => undefined,
        setStatus: () => undefined,
        reload: () => undefined,
        startProbe: () => undefined,
      };
      expect(() => runEffectSync({ type: "planMove" }, ctx)).toThrow(/No config/);
      const noRepo: EffectContext = { ...ctx, repoRoot: undefined };
      expect(() => runEffectSync({ type: "planMove" }, noRepo)).toThrow(/no harness config/);
    } finally {
      if (savedHome === undefined) delete process.env.HARNESS_HOME;
      else process.env.HARNESS_HOME = savedHome;
      for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
    }
  });
});
