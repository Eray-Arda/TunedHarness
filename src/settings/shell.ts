import { displayWidth, wrap } from "../text.js";
import { safeText, type Line, type Span, type Style } from "../watch-format.js";
import type { Key } from "../watch-state.js";
import { keysTab } from "./tab-keys.js";
import { limitsTab } from "./tab-limits.js";
import { mcpTab } from "./tab-mcp.js";
import { modelsTab } from "./tab-models.js";
import { rolesTab } from "./tab-roles.js";
import type { AsyncResult, Effect, SettingsData, Tab, TabId } from "./types.js";

/**
 * The pure state and view of the tab bar and the active tab: the header, the tab bar, the active
 * tab's body and the footer (status line or hints). It owns no IO; `app.ts` runs the effects.
 */

export const TAB_ORDER: TabId[] = ["models", "roles", "mcp", "keys", "limits"];

/** A tab with its state type erased, so the shell can hold all five in one registry. */
interface AnyTab {
  id: TabId;
  title: string;
  needsRepo: boolean;
  init(data: SettingsData): unknown;
  refresh(state: unknown, data: SettingsData): unknown;
  reduce(state: unknown, key: Key, data: SettingsData): { state: unknown; effects: Effect[] };
  receive?(state: unknown, result: AsyncResult, data: SettingsData): unknown;
  tick?(state: unknown): unknown;
  busy(state: unknown): boolean;
  view(state: unknown, data: SettingsData, size: { width: number; height: number }): Line[];
  hints(state: unknown, data: SettingsData): string[];
  clearSecrets?(state: unknown): unknown;
  failed?(state: unknown, message: string, data: SettingsData, code?: string): unknown;
}

/**
 * Widen a tab to the erased shape the shell holds. Method parameters are bivariant, so every
 * `Tab<S>` is assignable to `Tab<unknown>`; the state travels as `unknown` and the tab sees its
 * real state at runtime.
 */
function eraseTab(tab: Tab<unknown>): AnyTab {
  return {
    id: tab.id,
    title: tab.title,
    needsRepo: tab.needsRepo,
    init: (data) => tab.init(data),
    refresh: (state, data) => tab.refresh(state, data),
    reduce: (state, key, data) => tab.reduce(state, key, data),
    receive: tab.receive === undefined ? undefined : (state, result, data) => tab.receive!(state, result, data),
    tick: tab.tick === undefined ? undefined : (state) => tab.tick!(state),
    busy: (state) => tab.busy(state),
    view: (state, data, size) => tab.view(state, data, size),
    hints: (state, data) => tab.hints(state, data),
    clearSecrets: tab.clearSecrets === undefined ? undefined : (state) => tab.clearSecrets!(state),
    failed: tab.failed === undefined ? undefined : (state, message, data, code) => tab.failed!(state, message, data, code),
  };
}

const TABS: AnyTab[] = ([modelsTab, rolesTab, mcpTab, keysTab, limitsTab] as Tab<unknown>[]).map(eraseTab);

function tabById(id: TabId): AnyTab {
  return TABS.find((t) => t.id === id) ?? TABS[0]!;
}

export interface ShellStatus {
  kind: "info" | "error";
  text: string;
}

export interface ShellState {
  active: TabId;
  tabStates: { [K in TabId]?: unknown };
  status?: ShellStatus;
}

function inHarnessRepo(data: SettingsData): boolean {
  return data.repoRoot !== undefined && data.repoName !== undefined;
}

/**
 * True when the config file or `models.yaml` is invalid: every tab shows the error screen and
 * nothing may be written. Being outside a repo or in a repo without a harness config is not an
 * error, so Models and Keys keep working there.
 */
export function configBlocked(data: SettingsData): boolean {
  if (data.config !== undefined) return false;
  if (data.configError !== undefined) return data.configError;
  // Data built without the flag: a harness repo (its config file exists) whose config did not load.
  return inHarnessRepo(data);
}

/** True when a tab shows a blocked screen instead of its body (error screen or init screen). */
function tabBlocked(tab: AnyTab, data: SettingsData): boolean {
  return configBlocked(data) || (tab.needsRepo && data.config === undefined);
}

/**
 * True when the active tab shows a blocked screen (invalid config on any tab, or the init screen
 * on a repo tab outside a harness repo). The app reloads the data on every key press and about
 * every 2 s while this is true, so the tab shows as soon as the file becomes valid.
 */
export function activeTabBlocked(state: ShellState, data: SettingsData): boolean {
  return tabBlocked(tabById(state.active), data);
}

export function initialShell(data: SettingsData, active: TabId = "models"): ShellState {
  const tabStates: { [K in TabId]?: unknown } = {};
  for (const tab of TABS) tabStates[tab.id] = tab.init(data);
  return { active, tabStates };
}

function setActive(state: ShellState, active: TabId, data: SettingsData): ShellState {
  if (state.active === active) return state;
  const tabStates = { ...state.tabStates };
  if (tabStates[active] === undefined) tabStates[active] = tabById(active).init(data);
  return { ...state, active, tabStates };
}

function switchTab(state: ShellState, delta: number, data: SettingsData): ShellState {
  const index = TAB_ORDER.indexOf(state.active);
  const next = TAB_ORDER[(index + delta + TAB_ORDER.length) % TAB_ORDER.length]!;
  return setActive(state, next, data);
}

/** Call `clearSecrets` on every tab, dropping any typed secret from the state. */
export function clearAllSecrets(state: ShellState): ShellState {
  const tabStates = { ...state.tabStates };
  for (const tab of TABS) {
    const current = tabStates[tab.id];
    if (current !== undefined && tab.clearSecrets !== undefined) {
      tabStates[tab.id] = tab.clearSecrets(current);
    }
  }
  return { ...state, tabStates };
}

/** After every save: reload is the caller's job; this refreshes every tab against the new data. */
export function refreshShell(state: ShellState, data: SettingsData): ShellState {
  const tabStates = { ...state.tabStates };
  for (const tab of TABS) {
    const current = tabStates[tab.id];
    if (current !== undefined) tabStates[tab.id] = tab.refresh(current, data);
  }
  return { ...state, tabStates };
}

/** Advance the active tab's spinner (called on the app's tick); unchanged when nothing spins. */
export function tickShell(state: ShellState): ShellState {
  const tab = tabById(state.active);
  const current = state.tabStates[state.active];
  if (current === undefined || tab.tick === undefined) return state;
  const next = tab.tick(current);
  if (next === current) return state;
  return { ...state, tabStates: { ...state.tabStates, [state.active]: next } };
}

/**
 * Deliver an asynchronous result to `tabId`'s `receive`, which drops outdated ids itself. The
 * result travels to the tab that started the work, even when another tab is active.
 */
export function deliverToShell(
  state: ShellState,
  tabId: TabId,
  result: AsyncResult,
  data: SettingsData,
): ShellState {
  const tab = tabById(tabId);
  const current = state.tabStates[tabId];
  if (current === undefined || tab.receive === undefined) return state;
  return { ...state, tabStates: { ...state.tabStates, [tabId]: tab.receive(current, result, data) } };
}

/**
 * The tab an asynchronous result belongs to: the one that started it. The app remembers the
 * issuing tab per request id (model list/test) and per probe; movePlan/moved results always go to
 * the models tab. An id nobody registered falls back to the models tab (model work) or the MCP tab
 * (probes), the only tabs that consume those results.
 */
export function routeResult(
  result: AsyncResult,
  requestTabs: ReadonlyMap<number, TabId>,
  probeTabs: ReadonlyMap<string, TabId>,
): TabId {
  switch (result.type) {
    case "models":
    case "test":
      return requestTabs.get(result.id) ?? "models";
    case "probe":
      return probeTabs.get(result.name) ?? "mcp";
    case "movePlan":
    case "moved":
      return "models";
  }
}

export function withShellStatus(state: ShellState, kind: ShellStatus["kind"], text: string): ShellState {
  return { ...state, status: { kind, text } };
}

export function clearShellStatus(state: ShellState): ShellState {
  if (state.status === undefined) return state;
  const { status: _drop, ...rest } = state;
  return rest;
}

/** Quit and tab navigation; always handled by the shell, even while a repo tab is blocked. */
function navigation(state: ShellState, key: Key, data: SettingsData): { state: ShellState; effects: Effect[] } | undefined {
  if (key.name === "escape") return { state, effects: [{ type: "quit" }] };
  if (key.name === "tab") return { state: switchTab(state, 1, data), effects: [] };
  if (key.name === "shift-tab") return { state: switchTab(state, -1, data), effects: [] };
  if (key.name === "char" && /^[1-5]$/.test(key.ch)) {
    return { state: setActive(state, TAB_ORDER[Number(key.ch) - 1]!, data), effects: [] };
  }
  return undefined;
}

/**
 * Reduce one key. Ctrl-C always quits and clears typed secrets. A repo tab whose config could not
 * load (no config, invalid config, broken shared models) shows its screen: only the tab's own
 * reduce is skipped, so escape, tab switching, digits and (on the MCP tab) `q` still work there.
 * A busy tab receives every key (tab and digits included); on a list screen the shell handles
 * quitting and tab switching.
 */
export function reduceShell(
  state: ShellState,
  key: Key,
  data: SettingsData,
): { state: ShellState; effects: Effect[] } {
  if (key.name === "ctrl-c") {
    return { state: clearAllSecrets(state), effects: [{ type: "quit" }] };
  }
  const tab = tabById(state.active);
  const tabState = state.tabStates[state.active];

  if (tabBlocked(tab, data)) {
    // Blocked screen: the tab's own reduce is skipped, navigation and quitting are not.
    const nav = navigation(state, key, data);
    if (nav !== undefined) return nav;
    if (state.active === "mcp" && key.name === "char" && key.ch === "q") {
      return { state, effects: [{ type: "quit" }] };
    }
    return { state, effects: [] };
  }

  if (tabState !== undefined && tab.busy(tabState)) {
    const result = tab.reduce(tabState, key, data);
    return {
      state: { ...state, tabStates: { ...state.tabStates, [state.active]: result.state } },
      effects: result.effects,
    };
  }

  const nav = navigation(state, key, data);
  if (nav !== undefined) return nav;

  if (tabState === undefined) return { state, effects: [] };
  const result = tab.reduce(tabState, key, data);
  return {
    state: { ...state, tabStates: { ...state.tabStates, [state.active]: result.state } },
    effects: result.effects,
  };
}

/** After a failed effect: the active tab decides how to recover (stay open with what is typed). */
export function failActiveTab(
  state: ShellState,
  message: string,
  data: SettingsData,
  code?: string,
): ShellState {
  const tab = tabById(state.active);
  const current = state.tabStates[state.active];
  if (current === undefined || tab.failed === undefined) return state;
  return {
    ...state,
    tabStates: { ...state.tabStates, [state.active]: tab.failed(current, message, data, code) },
  };
}

// ---------------------------------------------------------------------------
// View
// ---------------------------------------------------------------------------

function span(text: string, style?: Style): Span {
  return style === undefined ? { text } : { text, style };
}

function lineWidth(line: Line): number {
  let w = 0;
  for (const sp of line) w += displayWidth(sp.text);
  return w;
}

function headerLine(width: number, data: SettingsData): Line {
  const left: Line = [span(" harness settings", "bold")];
  // The right side is the repo's name, and nothing outside a harness repo.
  const right = data.repoName !== undefined ? safeText(data.repoName) : undefined;
  if (right !== undefined) {
    const lw = lineWidth(left);
    const rw = displayWidth(right);
    if (lw + 1 + rw <= width) {
      return [...left, span(" ".repeat(width - lw - rw)), span(right, "dim")];
    }
  }
  return left;
}

function tabBarLine(state: ShellState, width: number): Line {
  const parts: Line = [];
  TAB_ORDER.forEach((id, i) => {
    const tab = tabById(id);
    const active = id === state.active;
    if (i > 0) parts.push(span("  "));
    parts.push(span(active ? `[${tab.title}]` : tab.title, active ? "accent" : "dim"));
  });
  if (lineWidth(parts) <= width) return parts;
  // Too narrow for the whole bar: the active tab with its position when it fits, else the bare
  // bracketed title, else cut.
  const title = tabById(state.active).title;
  const index = TAB_ORDER.indexOf(state.active);
  const bracketed = `[${title}]`;
  const withPosition = `${bracketed} ${index + 1}/${TAB_ORDER.length}`;
  if (displayWidth(withPosition) <= width) return [span(withPosition, "accent")];
  if (displayWidth(bracketed) <= width) return [span(bracketed, "accent")];
  return fitLine([span(withPosition, "accent")], width);
}

/**
 * Cut a line's spans to `width` columns, ending in `…` when anything is dropped. Once a character
 * did not fit, the line stops completely: no later span is appended after the gap.
 */
export function fitLine(line: Line, width: number): Line {
  if (width <= 0) return [];
  if (lineWidth(line) <= width) return line;
  if (width === 1) return [span("…")];
  const budget = width - 1; // reserve the ellipsis
  const out: Line = [];
  let w = 0;
  for (const sp of line) {
    let text = "";
    let stopped = false;
    for (const ch of sp.text) {
      const cw = displayWidth(ch);
      if (w + cw > budget) {
        stopped = true;
        break;
      }
      text += ch;
      w += cw;
    }
    if (text.length > 0) {
      const cut: Span = { text };
      if (sp.style !== undefined) cut.style = sp.style;
      out.push(cut);
    }
    if (stopped || w >= budget) break;
  }
  out.push(span("…"));
  return out;
}

function errorScreenLines(error: string, width: number): Line[] {
  const lines: Line[] = [[span("Invalid config", "err")]];
  for (const part of wrap(safeText(error), Math.max(1, width))) {
    lines.push([span(part, "err")]);
  }
  lines.push([span("Nothing is written until the file is fixed.", "dim")]);
  return lines;
}

function initScreenLines(width: number): Line[] {
  const text = "Run `harness init` to set up this repo, then open `harness settings` again.";
  return wrap(text, Math.max(1, width)).map((line) => [span(line, "dim")] as Line);
}

function fitBody(lines: Line[], budget: number): Line[] {
  if (budget <= 0) return [];
  if (lines.length <= budget) return lines;
  if (budget === 1) return lines.slice(0, 1);
  const remaining = lines.length - (budget - 1);
  return [...lines.slice(0, budget - 1), [span(`… ${remaining} more lines`, "dim")]];
}

/** One red line above a usable tab's body: the load error, wrapped, at most 3 lines. */
function errorBannerLines(error: string, width: number): Line[] {
  return wrap(safeText(error), Math.max(1, width))
    .slice(0, 3)
    .map((part) => [span(part, "err")] as Line);
}

/** The body lines for the active tab, or the error / init screen for a repo tab that cannot work. */
function bodyLines(state: ShellState, data: SettingsData, width: number, budget: number): Line[] {
  const tab = tabById(state.active);
  if (configBlocked(data)) {
    // An invalid config file or models.yaml opens the error screen on every tab.
    return errorScreenLines(data.error ?? "This repo's config is unavailable.", width);
  }
  if (tab.needsRepo && data.config === undefined) {
    // No config loaded at all and no config error: outside a harness repo (or a repo without a
    // harness config) the repo tabs show the init screen.
    return initScreenLines(width);
  }
  // Any other load error (a damaged key store, for example) shows as one red line above the body;
  // the tab stays usable.
  const banner = data.error !== undefined ? errorBannerLines(data.error, width) : [];
  const tabState = state.tabStates[state.active];
  if (tabState === undefined) return banner;
  return [...banner, ...tab.view(tabState, data, { width, height: Math.max(0, budget - banner.length) })];
}

/** An error status wraps over up to 3 lines above the bottom, taking the space from the body. */
function statusBannerLines(state: ShellState, width: number): Line[] {
  const status = state.status;
  if (status === undefined || status.kind !== "error") return [];
  return wrap(safeText(status.text), Math.max(1, width))
    .slice(0, 3)
    .map((part) => [span(part, "err")] as Line);
}

/**
 * The whole frame: header, tab bar, a blank line, the active tab's body (or the error / init
 * screen), an error status banner above the bottom, and the footer (info status, else the active
 * tab's longest fitting hint). Never wider than `size.width`, never taller than `size.height`;
 * heights from 5 rows up lay out fully.
 */
export function viewShell(
  state: ShellState,
  data: SettingsData,
  size: { width: number; height: number },
): Line[] {
  const width = Number.isFinite(size.width) && size.width > 0 ? Math.floor(size.width) : 80;
  const height = Number.isFinite(size.height) ? Math.max(0, Math.floor(size.height)) : 24;
  if (height <= 0) return [];

  const lines: Line[] = [headerLine(width, data)];
  if (height >= 2) lines.push(tabBarLine(state, width));
  if (height >= 4) lines.push([]); // the blank line under the tab bar
  const bodyStart = lines.length;
  const banner = statusBannerLines(state, width);
  const bodyBudget = Math.max(0, height - bodyStart - 1 - banner.length);
  lines.push(...fitBody(bodyLines(state, data, width, bodyBudget), bodyBudget));
  lines.push(...banner);
  while (lines.length < height - 1) lines.push([]);
  lines.push(footerLine(state, data, width));
  return lines.slice(0, height);
}

function footerLine(state: ShellState, data: SettingsData, width: number): Line {
  // A blocked repo tab uses only navigation keys; the tab's own hints would offer actions it
  // cannot run.
  if (activeTabBlocked(state, data)) {
    return fitLine([span("tab next tab  esc quit", "dim")], width);
  }
  // Error statuses render as the banner above the bottom; the footer keeps the info status.
  if (state.status !== undefined && state.status.kind === "info") {
    return [span(safeText(state.status.text), "ok")];
  }
  const tab = tabById(state.active);
  const tabState = state.tabStates[state.active];
  if (tabState === undefined) return [];
  const hints = tab.hints(tabState, data);
  const chosen = hints.find((h) => displayWidth(h) <= width) ?? hints[hints.length - 1] ?? "";
  return [span(chosen, "dim")];
}
