import type { Backend } from "../config.js";
import type { EditTarget } from "../config-editor.js";
import type { ModelDraft, ModelTestResult } from "../model-check.js";
import { safeText, type Line, type Span, type Style } from "../watch-format.js";
import { displayWidth, padRight, truncate, wrap } from "../text.js";
import type { Key } from "../watch-state.js";
import type { AsyncResult, Effect, ModelRow, SettingsData, Tab } from "./types.js";
import {
  createForm,
  formRows,
  formView,
  formatModelAddress,
  keyStateWord,
  modelSourceText,
  profileRawEntry,
  reduceForm,
  type ModelFormState,
} from "./model-form.js";
import {
  clearWizardSecrets,
  reduceWizard,
  receiveWizard,
  restoreWizardAfterFailure,
  startWizard,
  tickWizard,
  wizardHints,
  wizardName,
  wizardView,
  type WizardState,
} from "./model-wizard.js";
import {
  hasRepoModels,
  moveHints,
  moveView,
  receiveMove,
  reduceMove,
  startMove,
  validSelection,
  type MoveScreenState,
} from "./model-move-view.js";

/**
 * The Models tab (Task 10 of docs/superpowers/plans/2026-12-29-harness-settings.md): the list of
 * models with their key states and sources, the edit form (`src/settings/model-form.ts`), the test
 * screen and the delete question. The state is a union of screens so the add wizard (`a`, Task 11)
 * and the move offer (`m`) can join it later; the selection is by name and survives `refresh`.
 * A submitted form goes to the list and stays as a draft: `failed()` restores it when an effect
 * fails, and the next key on another screen drops it.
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
  | { kind: "delete"; del: DeleteScreenState }
  | { kind: "wizard"; wizard: WizardState }
  | { kind: "move"; move: MoveScreenState };

export interface ModelsState {
  screen: ModelsScreen;
  /** Request ids grow with every test started; only the newest result is used. */
  nextId: number;
  /** A submitted form kept aside while the list shows the result. */
  draft?: ModelFormState;
  /** A submitted wizard kept aside while the list shows the result. */
  wizardDraft?: WizardState;
}

function listScreen(selected: string, notice?: string): ModelsScreen {
  return notice === undefined ? { kind: "list", selected } : { kind: "list", selected, notice };
}

// ---------------------------------------------------------------------------
// The list view: one layout level for the whole list, widths from the content
// ---------------------------------------------------------------------------

interface ListLayout {
  nameW: number;
  modelW: number;
  addrW: number;
  keyW: number;
  srcW: number;
  /** "full" keeps every column, "noaddr"/"nokey" drop them in order, "cut" shrinks model then name. */
  level: "full" | "noaddr" | "nokey" | "cut";
  /** The cut-level widths, computed when the table does not fit even without address and key. */
  cutNameW: number;
  cutModelW: number;
}

function layoutFor(rows: ModelRow[], width: number): ListLayout {
  const widest = (get: (row: ModelRow) => string): number =>
    rows.reduce((m, row) => Math.max(m, displayWidth(safeText(get(row)))), 0);
  const nameW = widest((r) => r.name);
  const modelW = widest((r) => r.profile.model);
  const addrW = widest((r) => formatModelAddress(r.profile));
  const keyW = widest((r) => keyStateWord(r.key));
  const srcW = widest((r) => modelSourceText(r.source));
  const base = { nameW, modelW, addrW, keyW, srcW, cutNameW: nameW, cutModelW: modelW };
  const marker = 2;
  const gap = 2;
  const full = marker + nameW + gap + modelW + gap + addrW + gap + keyW + gap + srcW;
  if (width >= full) return { ...base, level: "full" };
  const noAddr = marker + nameW + gap + modelW + gap + keyW + gap + srcW;
  if (width >= noAddr) return { ...base, level: "noaddr" };
  const noKey = marker + nameW + gap + modelW + gap + srcW;
  if (width >= noKey) return { ...base, level: "nokey" };
  // Still does not fit: cut the model column first, then the name.
  const avail = Math.max(0, width - marker - gap - gap - srcW);
  const cutModelW = Math.min(modelW, Math.max(0, avail - nameW));
  const cutNameW = Math.min(nameW, Math.max(0, avail - cutModelW));
  return { ...base, level: "cut", cutNameW, cutModelW };
}

function span(text: string, style?: Style): Span {
  return style === undefined ? { text } : { text, style };
}

function sortHints(hints: string[]): string[] {
  return [...new Set(hints)].sort((a, b) => displayWidth(b) - displayWidth(a));
}

function cell(text: string, w: number): string {
  return w <= 0 ? "" : padRight(truncate(text, w), w);
}

function rowBody(row: ModelRow, layout: ListLayout): string {
  const name = cell(safeText(row.name), layout.level === "cut" ? layout.cutNameW : layout.nameW);
  const model = cell(safeText(row.profile.model), layout.level === "cut" ? layout.cutModelW : layout.modelW);
  const cells = [name, model];
  if (layout.level === "full") cells.push(cell(safeText(formatModelAddress(row.profile)), layout.addrW));
  if (layout.level === "full" || layout.level === "noaddr") {
    cells.push(cell(keyStateWord(row.key), layout.keyW));
  }
  cells.push(cell(modelSourceText(row.source), layout.srcW));
  return cells.filter((c) => c !== "").join("  ").trimEnd();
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
    lines.push([span("No models yet. Press a to add one.", "dim")]);
    return lines.slice(0, height);
  }
  const layout = layoutFor(rows, width);
  const lines: Line[] = [];
  if (notice !== undefined) lines.push([span(safeText(notice), "err")]);
  let selectedLine = -1;
  for (const row of rows) {
    const isSelected = row.name === selected;
    lines.push([
      span(isSelected ? "▌ " : "  ", isSelected ? "accent" : undefined),
      span(truncate(rowBody(row, layout), Math.max(1, width - 2)), isSelected ? "bold" : undefined),
    ]);
    if (isSelected) {
      selectedLine = lines.length - 1;
      // The roles line is the first thing a narrow terminal drops: it stays only at the full level.
      if (layout.level === "full") lines.push(rolesLine(row, width));
    }
  }
  if (lines.length > height) {
    const anchor = selectedLine >= 0 ? selectedLine : 0;
    const start = Math.min(Math.max(anchor - Math.floor(height / 2), 0), Math.max(0, lines.length - height));
    return lines.slice(start, start + height);
  }
  // The move offer goes under the rows, and is the first thing dropped when the screen is short:
  // it never pushes a model row or the notice off the screen.
  if (hasRepoModels(data) && lines.length + 1 <= height) {
    lines.push([span(truncate("m  move this repo's models to shared", width), "dim")]);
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
    // Claude only checks the login and sends nothing; everything else sends one small request.
    const sentence = test.backend === "anthropic"
      ? "Claude: this only checks your login and sends nothing."
      : "This sends one small request and may cost a fraction of a cent.";
    for (const part of wrap(sentence, width)) lines.push([span(part)]);
  } else if (test.phase === "running") {
    const elapsed = Math.max(0, Math.floor((Date.now() - test.startedAt) / 1000));
    lines.push([span(`Testing '${name}'`, "bold")]);
    lines.push([span(`${SPINNER[test.frame % SPINNER.length]} ${elapsed}s`, "dim")]);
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
          for (const part of wrap(safeText(step.detail), width).slice(0, 2)) {
            lines.push([span(`    ${part}`, "dim")]);
          }
        }
      }
      if (result.firstOutputMs !== undefined) {
        lines.push([span(`first output after ${result.firstOutputMs} ms`, "dim")]);
      }
    }
  }
  return lines.slice(0, height);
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
  const sentences: string[] = [];
  if (del.removingOverride) {
    sentences.push("The shared model applies again.");
  } else if (del.target === "shared") {
    sentences.push("Other repos may use it.");
    if (profileRawEntry(data.rawShared, del.name) !== undefined && isProfilesOne(data.rawShared)) {
      sentences.push("This is the only shared model; the file will hold none.");
    }
  } else if (profileRawEntry(data.rawRepo, del.name) !== undefined && isProfilesOne(data.rawRepo)) {
    sentences.push("This is the only model in this repo's config.");
  }
  sentences.push("Its key stays in the Keys tab.");
  for (const sentence of sentences) {
    for (const part of wrap(sentence, width)) lines.push([span(part)]);
  }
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

function usedRolesNotice(row: ModelRow): string {
  return row.roles.length === 1
    ? `Model '${row.name}' is used by role ${row.roles[0]}; change its model first.`
    : `Model '${row.name}' is used by roles ${row.roles.join(", ")}; change their model first.`;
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
  if (key.name === "char" && key.ch === "a") {
    return {
      state: { ...state, screen: { kind: "wizard", wizard: startWizard(data, screen.selected) } },
      effects: [],
    };
  }
  if (key.name === "char" && key.ch === "m") {
    // Offered only when this repo's config has models of its own; otherwise m does nothing.
    if (!hasRepoModels(data)) return { state, effects: [] };
    return {
      state: { ...state, screen: { kind: "move", move: startMove(screen.selected) } },
      effects: [{ type: "planMove" }],
    };
  }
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
      return {
        state: { ...state, screen: listScreen(screen.selected, usedRolesNotice(row)) },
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
  // y confirms; n or esc goes back (enter is one slip after `d`, so it does not confirm).
  if (key.name === "char" && key.ch === "y") {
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
  if ((key.name === "char" && key.ch === "n") || key.name === "escape") {
    return { state: { ...state, screen: listScreen(del.name) }, effects: [] };
  }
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
    // The selection is by name and survives the reload; a row that is gone falls back to the
    // first. The submitted form's draft stays until a key on another screen drops it or failed()
    // restores it (refresh runs before failed()). A submitted wizard's draft is dropped once its
    // model is in the reloaded data: nothing is left to recover.
    if (state.screen.kind !== "list") return state;
    const selected = state.screen.selected;
    const exists = data.models.some((r) => r.name === selected);
    const next = exists ? selected : (data.models[0]?.name ?? "");
    let wizardDraft = state.wizardDraft;
    if (wizardDraft !== undefined) {
      const draftName = wizardName(wizardDraft);
      if (data.models.some((r) => r.name === draftName)) wizardDraft = undefined;
    }
    return { ...state, screen: listScreen(next), wizardDraft };
  },

  reduce(state: ModelsState, key: Key, data: SettingsData): { state: ModelsState; effects: Effect[] } {
    // The draft of a submitted form or wizard lives on until a key on another screen drops it.
    let current = state;
    if (current.draft !== undefined && current.screen.kind !== "form") {
      current = { ...current, draft: undefined };
    }
    if (current.wizardDraft !== undefined) {
      current = { ...current, wizardDraft: undefined };
    }
    switch (current.screen.kind) {
      case "list":
        return reduceList(current, key, data);
      case "form": {
        const result = reduceForm(current.screen.form, key, data);
        if (result.action?.kind === "leave") {
          return { state: { ...current, screen: listScreen(result.state.rowName) }, effects: result.effects };
        }
        if (result.action?.kind === "submitted") {
          return {
            state: { ...current, screen: listScreen(result.state.rowName), draft: result.state },
            effects: result.effects,
          };
        }
        if (result.action?.kind === "test") {
          const form = result.state;
          return {
            state: {
              ...current,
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
            state: { ...current, screen: deleteScreen(data, result.state.rowName, "repo-override", true) },
            effects: result.effects,
          };
        }
        return { state: { ...current, screen: { kind: "form", form: result.state } }, effects: result.effects };
      }
      case "test":
        return reduceTest(current, key);
      case "delete":
        return reduceDelete(current, key);
      case "wizard": {
        const result = reduceWizard(current.screen.wizard, key, data);
        if (result.action?.kind === "leave") {
          return {
            state: { ...current, screen: listScreen(result.action.selected) },
            effects: result.effects,
          };
        }
        if (result.action?.kind === "saved") {
          return {
            state: { ...current, screen: listScreen(result.action.name), wizardDraft: result.state },
            effects: result.effects,
          };
        }
        return {
          state: { ...current, screen: { kind: "wizard", wizard: result.state } },
          effects: result.effects,
        };
      }
      case "move": {
        const result = reduceMove(current.screen.move, key, data);
        if (result.leave !== undefined) {
          return { state: { ...current, screen: listScreen(result.leave) }, effects: result.effects };
        }
        return {
          state: { ...current, screen: { kind: "move", move: result.state } },
          effects: result.effects,
        };
      }
    }
  },

  receive(state: ModelsState, result: AsyncResult, data: SettingsData): ModelsState {
    // Every request gets a new id; a result with another id is ignored.
    if (state.screen.kind === "wizard" && (result.type === "models" || result.type === "test")) {
      const wizard = receiveWizard(state.screen.wizard, result, data);
      if (wizard === state.screen.wizard) return state;
      return { ...state, screen: { kind: "wizard", wizard } };
    }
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
    if (state.screen.kind === "move" && (result.type === "movePlan" || result.type === "moved")) {
      const move = receiveMove(state.screen.move, result, data);
      if (move === state.screen.move) return state;
      return { ...state, screen: { kind: "move", move } };
    }
    return state;
  },

  tick(state: ModelsState): ModelsState {
    if (state.screen.kind === "wizard") {
      const wizard = tickWizard(state.screen.wizard);
      if (wizard === state.screen.wizard) return state;
      return { ...state, screen: { kind: "wizard", wizard } };
    }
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
      case "wizard":
        return wizardView(state.screen.wizard, data, size);
      case "move":
        return moveView(state.screen.move, data, size);
    }
  },

  /** The hints match what is open: key input, picker, editing, the leave question, or the rows. */
  hints(state: ModelsState, data: SettingsData): string[] {
    // Longest first: the footer picks the longest hint that fits.
    if (state.screen.kind === "list") {
      if (hasRepoModels(data)) {
        return sortHints([
          "a add  enter edit  t test  d delete  m move  tab next tab  esc quit",
          "a add  enter edit  t test  d delete  m move  esc quit",
          "enter edit  t test  d delete  m move  esc quit",
          "a add  m move  esc quit",
          "m move  esc quit",
          "a add  esc quit",
          "esc quit",
        ]);
      }
      return sortHints([
        "a add  enter edit  t test  d delete  tab next tab  esc quit",
        "a add  enter edit  t test  d delete  esc quit",
        "enter edit  t test  d delete  esc quit",
        "a add  esc quit",
        "esc quit",
      ]);
    }
    if (state.screen.kind === "wizard") return wizardHints(state.screen.wizard, data);
    if (state.screen.kind === "move") return moveHints(state.screen.move, data);
    if (state.screen.kind === "form") {
      const form = state.screen.form;
      // The typed key is saved only with the model, so the key input finishes like a field edit.
      if (form.keyInput !== null) return ["enter done  esc cancel", "esc cancel"];
      if (form.pickInput !== null) return ["up/down choose  enter choose  esc cancel", "esc cancel"];
      if (form.editing !== null) return ["enter done  esc cancel", "esc cancel"];
      if (form.askLeave) return ["y leave  n stay", "n stay"];
      // On the key row of a custom server, "n" chooses "no key".
      if (form.backend === "custom" && formRows(form)[form.cursor] === "key") {
        return ["up/down move  enter edit  n no key  esc back", "esc back"];
      }
      return ["up/down move  enter edit  esc back", "esc back"];
    }
    if (state.screen.kind === "test") {
      const phase = state.screen.test.phase;
      if (phase === "ask") return ["enter start  esc back", "esc back"];
      if (phase === "running") return ["esc cancel"];
      return ["enter back  esc back", "esc back"];
    }
    return ["y delete  n or esc back"];
  },

  /** Drop typed keys: the form's, the test draft's, the test screen's form, and the saved drafts'. */
  clearSecrets(state: ModelsState): ModelsState {
    let next = state;
    if (next.draft !== undefined) {
      next = {
        ...next,
        draft: { ...next.draft, typedKey: undefined, typedKeyDestination: undefined, keyInput: null },
      };
    }
    if (next.wizardDraft !== undefined) {
      next = { ...next, wizardDraft: clearWizardSecrets(next.wizardDraft) };
    }
    if (next.screen.kind === "form") {
      const form = next.screen.form;
      next = {
        ...next,
        screen: {
          kind: "form",
          form: {
            ...form,
            typedKey: undefined,
            typedKeyDestination: undefined,
            keyInput: form.keyInput !== null ? { text: "" } : null,
          },
        },
      };
    } else if (next.screen.kind === "test") {
      const test = next.screen.test;
      const from = test.from !== "list"
        ? {
          ...test.from,
          typedKey: undefined,
          typedKeyDestination: undefined,
          keyInput: test.from.keyInput !== null ? { text: "" } : null,
        }
        : test.from;
      next = { ...next, screen: { kind: "test", test: { ...test, draft: { profile: test.draft.profile }, from } } };
    } else if (next.screen.kind === "wizard") {
      next = {
        ...next,
        screen: { kind: "wizard", wizard: clearWizardSecrets(next.screen.wizard) },
      };
    }
    return next;
  },

  /**
   * A failed effect: the shell shows the message. A submitted form or wizard comes back from its
   * draft with everything typed but without the secret; an open form stays open and drops the
   * secret. A submitted wizard whose model is already saved returns to the list on that model.
   * A failed delete returns to the list so the next try reads the raw entry again. On CHANGED (the
   * file changed outside) the edit form returns to the list with its selection, which shows the
   * reloaded value instead of reopening stale typed text; the wizard keeps its recovery.
   */
  failed(state: ModelsState, _message: string, data: SettingsData, code?: string): ModelsState {
    if (state.screen.kind === "delete") {
      return { ...state, screen: listScreen(state.screen.del.name) };
    }
    if (state.screen.kind === "move") {
      // The shell shows the failure once; the move screen returns to the list without repeating it.
      return {
        ...state,
        screen: listScreen(validSelection(data, state.screen.move.backSelected)),
      };
    }
    if (state.screen.kind === "wizard") {
      return {
        ...state,
        screen: { kind: "wizard", wizard: clearWizardSecrets(state.screen.wizard) },
      };
    }
    if (state.wizardDraft !== undefined) {
      const draft = state.wizardDraft;
      const name = wizardName(draft);
      if (data.models.some((r) => r.name === name)) {
        return { ...state, wizardDraft: undefined, screen: listScreen(name) };
      }
      return {
        ...state,
        wizardDraft: undefined,
        screen: { kind: "wizard", wizard: restoreWizardAfterFailure(draft, data) },
      };
    }
    if (code === "CHANGED") {
      if (state.draft !== undefined) {
        // refresh() already moved the selection on the list; only the stale draft is dropped.
        return { ...state, draft: undefined };
      }
      if (state.screen.kind === "form") {
        return { ...state, screen: listScreen(state.screen.form.rowName) };
      }
      return state;
    }
    if (state.screen.kind === "form") {
      const form = state.screen.form;
      return {
        ...state,
        screen: {
          kind: "form",
          form: {
            ...form,
            typedKey: undefined,
            typedKeyDestination: undefined,
            keyInput: null,
            pickInput: null,
            askLeave: false,
          },
        },
      };
    }
    if (state.draft !== undefined) {
      const form = state.draft;
      return {
        ...state,
        draft: undefined,
        screen: {
          kind: "form",
          form: {
            ...form,
            typedKey: undefined,
            typedKeyDestination: undefined,
            keyInput: null,
            pickInput: null,
            askLeave: false,
          },
        },
      };
    }
    return state;
  },
};