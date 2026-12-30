import type { HarnessConfig, Profile, ProfileSource } from "../config.js";
import type { ConfigEdit, EditTarget } from "../config-editor.js";
import type { ProbeResult } from "../helper-mcp/probe.js";
import type { Effect as ConsoleEffect, ConsoleServer } from "../mcp-console-state.js";
import type { ModelDraft, ModelListResult, ModelTestResult } from "../model-check.js";
import type { ModelKeySource } from "../model-keys.js";
import type { MovePlan } from "../model-move.js";
import type { Mode } from "../state.js";
import type { Line } from "../watch-format.js";
import type { Key } from "../watch-state.js";

/**
 * The contract every settings tab uses (Task 6 of
 * docs/superpowers/plans/2026-12-29-harness-settings.md). A tab is a pure reducer plus a pure
 * view; one IO shell (`app.ts`) runs their effects against the core.
 */

/** The five tabs, in tab-bar order. */
export type TabId = "models" | "roles" | "mcp" | "keys" | "limits";

/** One model row of the Models tab: the merged profile plus where it came from and its key state. */
export interface ModelRow {
  name: string;
  profile: Profile;
  source: ProfileSource;
  key: ModelKeySource;
  /** Roles in this repo that use the model. */
  roles: string[];
}

/** One row of the Keys tab: a model credential (name + destination) or an MCP variable. */
export interface KeyRow {
  kind: "model" | "mcp";
  name: string;
  /** Destination for model keys; absent for MCP keys. */
  destination?: string;
  /** Model or server names that use this key; empty when nothing here uses it. */
  usedBy: string[];
  /** "env-refused": set in the environment, but not used for this destination (see `envKeyAllowed`). */
  state: "saved" | "env" | "env-refused" | "missing";
}

/** Everything the tabs show, loaded once and reloaded after every save. */
export interface SettingsData {
  /** Absent outside a git repository. */
  repoRoot?: string;
  /** Absent outside a harness repo (a repo with `.harness/config.yaml`). */
  repoName?: string;
  /** Invalid config: the file and the message. */
  error?: string;
  /**
   * True when the repo config or `models.yaml` could not be loaded. Every tab then shows the error
   * screen and writes nothing until the file is fixed. Other errors (a damaged key store, for
   * example) stay a banner above the tab.
   */
  configError?: boolean;
  models: ModelRow[];
  roles: { name: string; role: HarnessConfig["roles"][string] }[];
  servers: ConsoleServer[];
  keys: KeyRow[];
  config?: HarnessConfig;
  rawRepo: unknown;
  rawShared: unknown;
  mode?: Mode;
}

/** One effect the shell runs against the core, in order; the list stops at the first failure. */
export type Effect =
  | { type: "quit" }
  | { type: "edit"; target: EditTarget; edits: ConfigEdit[]; done: string }
  | { type: "saveKey"; kind: "model" | "mcp"; name: string; destination?: string; value: string; done: string }
  | { type: "deleteKey"; kind: "model" | "mcp"; name: string; destination?: string; done: string }
  /** The action reads the value from the environment; the effect carries no value. */
  | { type: "importKey"; kind: "model" | "mcp"; name: string; destination?: string; done: string }
  | { type: "setMode"; mode: Mode }
  /**
   * Asynchronous model work. `id` is unique per request: a tab must never reuse an id while a
   * request with that id may still settle. Results and cleanups are matched to the request that
   * started them, and delivered to the tab that started them (not to whichever tab is active).
   */
  | { type: "listModels"; id: number; draft: ModelDraft }
  | { type: "testModel"; id: number; draft: ModelDraft }
  | { type: "cancel"; id: number }
  | { type: "planMove" }
  | { type: "applyMove"; importKeys: boolean; storeLimits: boolean; expect: MovePlan }
  /** The existing MCP console's effects, run by the shell unchanged. */
  | { type: "mcp"; effect: ConsoleEffect };

/**
 * Results of asynchronous work. Each result is delivered to the tab that started the work (the
 * shell remembers the issuing tab per request id and per probe), not to whichever tab is active.
 */
export type AsyncResult =
  | { type: "models"; id: number; result: ModelListResult }
  | { type: "test"; id: number; result: ModelTestResult }
  | { type: "movePlan"; plan: MovePlan }
  | { type: "moved"; report: string[] }
  | { type: "probe"; name: string; result: ProbeResult };

/**
 * Moving a repo's models to shared (Task 13). The core defines the shape in `src/model-move.ts`;
 * it is re-exported here so Tasks 10-13 import one contract module, with no import cycle.
 */
export type { MovePlan };

/** One tab: pure state and pure view behind the shell's single IO loop. */
export interface Tab<S> {
  id: TabId;
  title: string;
  /** True for tabs that edit this repo's config (Roles, MCP servers, Limits). */
  needsRepo: boolean;
  init(data: SettingsData): S;
  /** After every save; keeps the selection and any open form. */
  refresh(state: S, data: SettingsData): S;
  reduce(state: S, key: Key, data: SettingsData): { state: S; effects: Effect[] };
  receive?(state: S, result: AsyncResult, data: SettingsData): S;
  /** Spinner frames while slow work runs. */
  tick?(state: S): S;
  /** True while a form or question is open: tab switching is off. */
  busy(state: S): boolean;
  view(state: S, data: SettingsData, size: { width: number; height: number }): Line[];
  /** Footer hints, longest first. */
  hints(state: S, data: SettingsData): string[];
  /** Drop typed secrets from the state (called on every tab at quit). */
  clearSecrets?(state: S): S;
  /**
   * Called on the active tab when one of its effects failed, after the reload: a form uses it to
   * stay open with everything typed, or to go back to its list. `code` is the HarnessError code
   * when the failure came from one (`"CHANGED"` means the file changed outside: the reloaded value
   * is shown instead of reopening the stale form).
   */
  failed?(state: S, message: string, data: SettingsData, code?: string): S;
}

// Re-exported so later tabs import one contract module.
export type { ModelDraft, ListedModel, ModelListResult, TestStep, ModelTestResult } from "../model-check.js";
export type { ConfigEdit, EditTarget } from "../config-editor.js";
export type { Mode } from "../state.js";
export type { ConsoleServer } from "../mcp-console-state.js";
export type { Profile, ProfileSource } from "../config.js";
