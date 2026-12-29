import type { Backend } from "../config.js";
import type { EditTarget } from "../config-editor.js";
import type { ModelDraft, ModelTestResult } from "../model-check.js";
import { safeText, type Line, type Span, type Style } from "../watch-format.js";
import { displayWidth, padRight, truncate, wrap } from "../text.js";
import type { Key } from "../watch-state.js";
import type { AsyncResult, Effect, ModelRow, SettingsData, Tab } from "./types.js";
import {
  createForm,
  formView,
  formatModelAddress,
  keyStateWord,
  modelSourceText,
  profileRawEntry,
  reduceForm,
  type ModelFormState,
} from "./model-form.js";

/**
 * The Models tab (Task 10 of docs/superpowers/plans/2026-12-29-harness-settings.md): the list of
 * models with their key states and sources, the edit form (`src/settings/model-form.ts`), the test
 * screen and the delete question. The state is a union of screens so the add wizard (`a`, Task 11)
 * and the move offer (`m`) can join it later; the selection is by name and survives `refresh`.
 */

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

export interface TestScreenState {
  phase: "ask" | "running" | "done";
  /** The id of this request; results with another id are ignored. */
  id: number;
  name: string;
  backend: Backend;
  draft: ModelDraft;
  frame: number;
  startedAt: number;
  result?: ModelTestResult;
  /** Where the test was started from: the list, or the form it returns to. */
  from: "list" | ModelFormState;
}

export interface DeleteScreenState {
  name: string;
  target: EditTarget;
  /** True when the repo's override entry is removed and the shared model applies again. */
  removingOverride: boolean;
  /** The raw entry the delete expects on disk, taken when the screen opened. */
  rawEntry: unknown;
}

export type ModelsScreen =
  | { kind: "list"; selected: string; notice?: string }
  | { kind: "form"; form: ModelFormState }
  | { kind: "test"; test: TestScreenState }
  | { kind: "delete"; del: DeleteScreenState };

export interface ModelsState {
  screen: ModelsScreen;
  /** Request ids grow with every test started; only the newest result is used. */
  nextId: number;
}

function listScreen(selected: string, notice?: string): ModelsScreen {
  return notice === undefined ? { kind: "list", selected } : { kind: "list", selected, notice };
}

// ---------------------------------------------------------------------------
// The list view
// ---------------------------------------------------------------------------

const COL_NAME = 14;
const COL_MODEL = 20;
const COL_ADDR = 18;
const COL_KEY = 18;
const COL_SOURCE = 12;

function span(text: string, style?: Style): Span {
  return style === undefined ? { text } : { text, style };
}

/**
 * One list row: name, model, address or provider, key state, source. `level` 0 keeps every column,
 * 1 drops the address, 2 drops the address and the key state (the roles line goes with level 0
 * only: narrowing drops the roles first, then the address, then the key state).
 */
function rowBody(row: ModelRow, level: 0 | 1 | 2): string {
  const cells = [
    truncate(safeText(row.name), COL_NAME),
    truncate(safeText(row.profile.model), COL_MODEL),
    truncate(safeText(formatModelAddress(row.profile)), COL_ADDR),
    truncate(keyStateWord(row.key), COL_KEY),
    truncate(modelSourceText(row.source), COL_SOURCE),
  ];
  const widths = [COL_NAME, COL_MODEL, COL_ADDR, COL_KEY, COL_SOURCE];
  const cols = level === 0 ? [0, 1, 2, 3, 4] : level === 1 ? [0, 1, 3, 4] : [0, 1, 4];
  return cols.map((c, i) => padRight(cells[c]!, widths[c]!)).join("  ");
}

function rowLevel(row: ModelRow, width: number): 0 | 1 | 2 {
  const full = displayWidth("▌ " + rowBody(row, 0));
  if (width >= full) return 0;
  const noAddr = displayWidth("▌ " + rowBody(row, 1));
  if (width >= noAddr) return 1;
  return 2;
}

function rolesLine(row: ModelRow, width: number): Line {
  const text = row.roles.length > 0
    ? `used by: ${safeText(row.roles.join(", "))}`
    : "not used by a role here";
  return [span("  "), span(truncate(text, Math.max(1, width - 2)), "dim")];
}

function listView(state: ModelsState, data: SettingsData, size: { width: number; height: number }): Line[] {
  const width = Math.max(1, Math.floor(size.width));
  const height = Math.max(0, Math.floor(size.height));
  if (height <= 0) return [];
  if (state.screen.kind !== "list") return [];
  const selected = state.screen.selected;
  const notice = state.screen.notice;
  const rows = data.models;
  if (rows.length === 0) {
    const lines: Line[] = [];
    if (notice !== undefined) lines.push([span(safeText(notice), "err")]);
    lines.push([span("No models yet.", "dim")]);
    return lines.slice(0, height);
  }
  const lines: Line[] = [];
  if (notice !== undefined) lines.push([span(safeText(notice), "err")]);
  let selectedLine = -1;
  for (const row of rows) {
    const isSelected = row.name === selected;
    const level = rowLevel(row, width);
    const body = rowBody(row, level);
    const marker = isSelected ? "▌ " : "  ";
    lines.push([
      span(marker, isSelected ? "accent" : undefined),
      span(truncate(body, Math.max(1, width - 2)), isSelected ? "bold" : undefined),
    ]);
    if (isSelected) {
      selectedLine = lines.length - 1;
      // The roles line is the first thing a narrow terminal drops: it stays only at level 0.
      if (level === 0) lines.push(rolesLine(row, width));
    }
  }
  if (lines.length > height) {
    const anchor = selectedLine >= 0 ? selectedLine : 0;
    const start = Math.min(Math.max(anchor - Math.floor(height / 2), 0), Math.max(0, lines.length - height));
    return lines.slice(start, start + height);
  }
  return lines;
}

// ---------------------------------------------------------------------------
// The test view
// ---------------------------------------------------------------------------

const SPINNER = ["-", "\\", "|", "/"];

function testView(state: ModelsState, size: { width: number; height: number }): Line[] {
  const width = Math.max(1, Math.floor(size.width));
  const height = Math.max(0, Math.floor(size.height));
  if (height <= 0 || state.screen.kind !== "test") return [];
  const test = state.screen.test;
  const name = safeText(test.name);
  const lines: Line[] = [];
  if (test.phase === "ask") {
    lines.push([span(`Test model '${name}'`, "bold")]);
    lines.push([span("This sends one small request and may cost a fraction of a cent.", undefined)]);
    if (test.backend === "anthropic") {
      lines.push([span("Claude: this only checks your login and sends nothing.", "dim")]);
    }
    lines.push([span("enter start  esc back", "dim")]);
  } else if (test.phase === "running") {
    const elapsed = Math.max(0, Math.floor((Date.now() - test.startedAt) / 1000));
    lines.push([span(`Testing '${name}'`, "bold")]);
    lines.push([span(`${SPINNER[test.frame % SPINNER.length]} ${elapsed}s`, "dim")]);
    lines.push([span("esc cancel", "dim")]);
  } else {
    lines.push([span(`Test result for '${name}'`, "bold")]);
    const result = test.result;
    if (result === undefined) {
      lines.push([span("The test ended without a result.", "dim")]);
    } else {
      for (const step of result.steps) {
        const status = step.ok ? "ok" : "failed";
        lines.push([
          span(`  ${safeText(step.step)}`, undefined),
          span(`  ${status}`, step.ok ? "ok" : "err"),
        ]);
        if (step.detail !== undefined) {
          for (const part of wrapText(step.detail, width).slice(0, 2)) {
            lines.push([span(`    ${part}`, "dim")]);
          }
        }
      }
      if (result.firstOutputMs !== undefined) {
        lines.push([span(`first output after ${result.firstOutputMs} ms`, "dim")]);
      }
    }
    lines.push([span("enter back  esc back", "dim")]);
  }
  return lines.slice(0, height);
}

function wrapText(text: string, width: number): string[] {
  return wrap(safeText(text), Math.max(1, width));
}

// ---------------------------------------------------------------------------
// The delete view
// ---------------------------------------------------------------------------

function deleteView(state: ModelsState, data: SettingsData, size: { width: number; height: number }): Line[] {
  const width = Math.max(1, Math.floor(size.width));
  const height = Math.max(0, Math.floor(size.height));
  if (height <= 0 || state.screen.kind !== "delete") return [];
  const del = state.screen.del;
  const name = safeText(del.name);
  const lines: Line[] = [];
  lines.push([
    span(del.removingOverride ? `Remove this repo's override of '${name}'?` : `Delete model '${name}'?`, "bold"),
  ]);
  if (del.removingOverride) {
    lines.push([span("The shared model applies again.", undefined)]);
  } else if (del.target === "shared") {
    lines.push([span("Other repos may use it.", undefined)]);
    const shared = profileRawEntry(data.rawShared, del.name);
    const raw = data.rawShared;
    if (shared !== undefined && isProfilesOne(raw)) {
      lines.push([span("This is the only shared model; the file will hold none.", "dim")]);
    }
  } else {
    const raw = data.rawRepo;
    if (profileRawEntry(raw, del.name) !== undefined && isProfilesOne(raw)) {
      lines.push([span("This is the only model in this repo's config.", "dim")]);
    }
  }
  lines.push([span("Its key stays in the Keys tab.", "dim")]);
  lines.push([span("enter delete  esc back", "dim")]);
  return lines.slice(0, height);
}

function isProfilesOne(raw: unknown): boolean {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return false;
  const profiles = (raw as { profiles?: unknown }).profiles;
  if (typeof profiles !== "object" || profiles === null || Array.isArray(profiles)) return false;
  return Object.keys(profiles).length === 1;
}

// ---------------------------------------------------------------------------
// The reducer
// ---------------------------------------------------------------------------

function deleteScreen(data: SettingsData, name: string, source: string, removingOverride: boolean): ModelsScreen {
  const target: EditTarget = removingOverride || source !== "shared" ? "repo" : "shared";
  const rawEntry = target === "shared"
    ? profileRawEntry(data.rawShared, name)
    : profileRawEntry(data.rawRepo, name);
  return { kind: "delete", del: { name, target, removingOverride, rawEntry } };
}

function backFromTest(state: ModelsState): ModelsState {
  const test = state.screen.kind === "test" ? state.screen.test : undefined;
  if (test === undefined) return state;
  if (test.from === "list") return { ...state, screen: listScreen(test.name) };
  return { ...state, screen: { kind: "form", form: test.from } };
}

function reduceList(state: ModelsState, key: Key, data: SettingsData): { state: ModelsState; effects: Effect[] } {
  if (state.screen.kind !== "list") return { state, effects: [] };
  const screen = state.screen;
  const rows = data.models;
  const cleared = listScreen(screen.selected);
  if (key.name === "up" || key.name === "down") {
    if (rows.length === 0) return { state, effects: [] };
    const names = rows.map((r) => r.name);
    let at = names.indexOf(screen.selected);
    if (at === -1) at = 0;
    else at = Math.min(Math.max(at + (key.name === "up" ? -1 : 1), 0), names.length - 1);
    return { state: { ...state, screen: listScreen(names[at]!) }, effects: [] };
  }
  const row = rows.find((r) => r.name === screen.selected);
  if (row === undefined) return { state: { ...state, screen: cleared }, effects: [] };
  if (key.name === "enter") {
    return { state: { ...state, screen: { kind: "form", form: createForm(row, data) } }, effects: [] };
  }
  if (key.name === "char" && key.ch === "t") {
    return {
      state: {
        ...state,
        screen: {
          kind: "test",
          test: {
            phase: "ask",
            id: 0,
            name: row.name,
            backend: row.profile.backend,
            draft: { profile: row.profile },
            frame: 0,
            startedAt: 0,
            from: "list",
          },
        },
      },
      effects: [],
    };
  }
  if (key.name === "char" && key.ch === "d") {
    // Removing a repo's override never removes the model: the shared one still applies.
    if (row.source === "repo-override") {
      return { state: { ...state, screen: deleteScreen(data, row.name, row.source, true) }, effects: [] };
    }
    if (row.roles.length > 0) {
      const names = row.roles.join(", ");
      return {
        state: {
          ...state,
          screen: listScreen(screen.selected, `Model '${row.name}' is used by roles ${names}; change their model first.`),
        },
        effects: [],
      };
    }
    return { state: { ...state, screen: deleteScreen(data, row.name, row.source, false) }, effects: [] };
  }
  return { state: { ...state, screen: cleared }, effects: [] };
}

function reduceTest(state: ModelsState, key: Key): { state: ModelsState; effects: Effect[] } {
  if (state.screen.kind !== "test") return { state, effects: [] };
  const test = state.screen.test;
  if (test.phase === "ask") {
    if (key.name === "enter") {
      const id = state.nextId;
      return {
        state: {
          ...state,
          nextId: id + 1,
          screen: {
            kind: "test",
            test: { ...test, phase: "running", id, startedAt: Date.now(), frame: 0 },
          },
        },
        effects: [{ type: "testModel", id, draft: test.draft }],
      };
    }
    if (key.name === "escape") return { state: backFromTest(state), effects: [] };
    return { state, effects: [] };
  }
  if (test.phase === "running") {
    if (key.name === "escape") {
      return { state: backFromTest(state), effects: [{ type: "cancel", id: test.id }] };
    }
    return { state, effects: [] };
  }
  // done: back to where the test was started from.
  if (key.name === "enter" || key.name === "escape") return { state: backFromTest(state), effects: [] };
  return { state, effects: [] };
}

function reduceDelete(state: ModelsState, key: Key): { state: ModelsState; effects: Effect[] } {
  if (state.screen.kind !== "delete") return { state, effects: [] };
  const del = state.screen.del;
  if (key.name === "enter") {
    const done = del.removingOverride
      ? `removed the override of '${del.name}'`
      : `deleted model '${del.name}'`;
    return {
      state: { ...state, screen: listScreen(del.name) },
      effects: [{
        type: "edit",
        target: del.target,
        edits: [{ path: ["profiles", del.name], value: undefined, expect: { value: del.rawEntry } }],
        done,
      }],
    };
  }
  if (key.name === "escape") return { state: { ...state, screen: listScreen(del.name) }, effects: [] };
  return { state, effects: [] };
}

// ---------------------------------------------------------------------------
// The tab
// ---------------------------------------------------------------------------

export const modelsTab: Tab<ModelsState> = {
  id: "models",
  title: "Models",
  needsRepo: false,

  init(data: SettingsData): ModelsState {
    const first = data.models[0]?.name ?? "";
    return { screen: listScreen(first), nextId: 1 };
  },

  refresh(state: ModelsState, data: SettingsData): ModelsState {
    // The selection is by name and survives the reload; a row that is gone falls back to the first.
    if (state.screen.kind !== "list") return state;
    const selected = state.screen.selected;
    const exists = data.models.some((r) => r.name === selected);
    const next = exists ? selected : (data.models[0]?.name ?? "");
    return { ...state, screen: listScreen(next) };
  },

  reduce(state: ModelsState, key: Key, data: SettingsData): { state: ModelsState; effects: Effect[] } {
    switch (state.screen.kind) {
      case "list":
        return reduceList(state, key, data);
      case "form": {
        const result = reduceForm(state.screen.form, key, data);
        if (result.action?.kind === "leave") {
          return { state: { ...state, screen: listScreen(result.state.rowName) }, effects: result.effects };
        }
        if (result.action?.kind === "test") {
          const form = result.state;
          return {
            state: {
              ...state,
              screen: {
                kind: "test",
                test: {
                  phase: "ask",
                  id: 0,
                  name: form.rowName,
                  backend: form.backend,
                  draft: result.action.draft,
                  frame: 0,
                  startedAt: 0,
                  from: form,
                },
              },
            },
            effects: result.effects,
          };
        }
        if (result.action?.kind === "removeOverride") {
          return {
            state: { ...state, screen: deleteScreen(data, result.state.rowName, "repo-override", true) },
            effects: result.effects,
          };
        }
        return { state: { ...state, screen: { kind: "form", form: result.state } }, effects: result.effects };
      }
      case "test":
        return reduceTest(state, key);
      case "delete":
        return reduceDelete(state, key);
    }
  },

  receive(state: ModelsState, result: AsyncResult, _data: SettingsData): ModelsState {
    // Every request gets a new id; a result with another id is ignored.
    if (
      result.type === "test" &&
      state.screen.kind === "test" &&
      state.screen.test.phase === "running" &&
      result.id === state.screen.test.id
    ) {
      return {
        ...state,
        screen: { kind: "test", test: { ...state.screen.test, phase: "done", result: result.result } },
      };
    }
    return state;
  },

  tick(state: ModelsState): ModelsState {
    if (state.screen.kind === "test" && state.screen.test.phase === "running") {
      return { ...state, screen: { kind: "test", test: { ...state.screen.test, frame: state.screen.test.frame + 1 } } };
    }
    return state;
  },

  /** Busy whenever anything but the list is open: tab switching is off there. */
  busy(state: ModelsState): boolean {
    return state.screen.kind !== "list";
  },

  view(state: ModelsState, data: SettingsData, size: { width: number; height: number }): Line[] {
    switch (state.screen.kind) {
      case "list":
        return listView(state, data, size);
      case "form":
        return formView(state.screen.form, data, size);
      case "test":
        return testView(state, size);
      case "delete":
        return deleteView(state, data, size);
    }
  },

  hints(state: ModelsState, _data: SettingsData): string[] {
    // Longest first: the footer picks the longest hint that fits.
    if (state.screen.kind === "list") {
      return [
        "enter edit  t test  d delete  tab next tab  esc quit",
        "enter edit  t test  d delete  esc quit",
        "esc quit",
      ];
    }
    if (state.screen.kind === "form") {
      return ["up/down move  enter edit  esc back", "esc back"];
    }
    if (state.screen.kind === "test") {
      const phase = state.screen.test.phase;
      if (phase === "ask") return ["enter start  esc back", "esc back"];
      if (phase === "running") return ["esc cancel"];
      return ["enter back  esc back", "esc back"];
    }
    return ["enter delete  esc back", "esc back"];
  },

  /** Drop the typed key from the form and the test draft; the masked input's text goes too. */
  clearSecrets(state: ModelsState): ModelsState {
    if (state.screen.kind === "form") {
      const form = state.screen.form;
      return {
        ...state,
        screen: {
          kind: "form",
          form: {
            ...form,
            typedKey: undefined,
            keyInput: form.keyInput !== null ? { text: "" } : null,
          },
        },
      };
    }
    if (state.screen.kind === "test") {
      const test = state.screen.test;
      return { ...state, screen: { kind: "test", test: { ...test, draft: { profile: test.draft.profile } } } };
    }
    return state;
  },

  /**
   * A failed effect: the shell already shows the message in red, so an open form only stays open
   * with everything typed (the typed secret is dropped, saved or not); the other screens stay.
   */
  failed(state: ModelsState, _message: string, _data: SettingsData): ModelsState {
    if (state.screen.kind !== "form") return state;
    const form = state.screen.form;
    return {
      ...state,
      screen: {
        kind: "form",
        form: { ...form, typedKey: undefined, keyInput: null, pickInput: null, askLeave: false, pendingSave: false },
      },
    };
  },
};