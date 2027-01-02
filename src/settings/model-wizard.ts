import {
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_MAX_OUTPUT_TOKENS,
  credentialName,
  parseProfiles,
  type Backend,
  type Profile,
  type Runtime,
} from "../config.js";
import { destinationOf } from "../model-keys.js";
import { modelPresets, normalizeAddress, suggestKeyName, suggestName } from "../model-presets.js";
import type { ModelPreset } from "../model-presets.js";
import { displayWidth, padRight, truncate, wrap } from "../text.js";
import { safeText, type Line, type Span, type Style } from "../watch-format.js";
import type { Key } from "../watch-state.js";
import {
  cleanSecret,
  editSecret,
  editText,
  maskedLine,
  pickItems,
  textLine,
  checkReduce,
  type TextField,
} from "./fields.js";
import { profileRawEntry, toEdits } from "./model-form.js";
import type {
  AsyncResult,
  Effect,
  KeyRow,
  ListedModel,
  ModelDraft,
  ModelTestResult,
  SettingsData,
} from "./types.js";

/**
 * The add-model wizard: pure
 * state, reducer, view and hints for the guided flow behind `a` on the Models tab. One question per
 * screen; nothing is written until the summary is confirmed. The typed key lives in this state
 * only until submit, is never rendered (masked input shows bullets), and is cleared by
 * clearWizardSecrets, on leaving, on failure recovery and after finishing.
 */

export { modelPresets, normalizeAddress, suggestKeyName, suggestName } from "../model-presets.js";

export type WizardStep =
  | "preset"
  | "address"
  | "key"
  | "model"
  | "limits"
  | "name"
  | "test"
  | "roles"
  | "summary";

export type KeyChoice = "saved" | "env" | "typed" | "none" | null;
type KeyOptionId = "saved" | "env" | "enter" | "none";

export interface WizardState {
  /** The list row selected before the wizard opened, restored if the wizard is left. */
  backSelected: string;
  /** The confirmed preset id (empty until a preset is chosen). */
  presetId: string;
  presetCursor: number;
  backend: Backend;
  runtime: Runtime;
  /** True once the user selected or entered something; leaving from the first step then asks. */
  entered: boolean;
  step: WizardStep;

  address: TextField;
  /** The normalized address committed with enter. */
  baseUrl?: string;

  keyChoice: KeyChoice;
  keyCursor: number;
  /** Characters typed into the masked input; never rendered, only counted. */
  keyInput: string;
  keyEntering: boolean;
  keyError?: string;
  keySavedName?: string;
  keyEnvName?: string;
  keyNotice?: string;
  typedKey?: string;
  /** Changes whenever the key choice changes; part of the model-list/test contexts. */
  keyEpoch: number;

  model: string;
  modelPhase: "idle" | "loading" | "list" | "typing";
  modelList?: ListedModel[];
  modelListContext?: string;
  modelPick: string;
  modelCursor: number;
  modelListError?: string;
  modelText: string;
  modelError?: string;
  modelListId: number;
  modelStartedAt: number;
  modelFrame: number;

  limitText: { contextWindow: string; maxOutputTokens: string };
  limitErrors: { contextWindow?: string; maxOutputTokens?: string };
  limitsCursor: number;
  limitsEditing: "contextWindow" | "maxOutputTokens" | null;
  limitsTouched: boolean;
  /** The field text and touched state when the current in-place edit started, for esc. */
  limitEditStart: string;
  limitEditTouched: boolean;

  name: string;
  nameForModel?: string;
  nameError?: string;

  testPhase: "ask" | "running" | "done";
  testId: number;
  testStartedAt: number;
  testFrame: number;
  testResult?: ModelTestResult;
  testContext?: string;

  rolesTicked: string[];
  rolesCursor: number;

  askLeave: boolean;
  error?: string;
  /** Request ids grow across every listModels/testModel request of this wizard. */
  nextId: number;
}

export type WizardAction =
  | { kind: "leave"; selected: string }
  | { kind: "saved"; name: string };

export interface WizardReduceResult {
  state: WizardState;
  effects: Effect[];
  action?: WizardAction;
}

type KeyPlan =
  | { kind: "not-needed" }
  | { kind: "already-saved"; name: string; destination: string }
  | { kind: "from-env"; name: string; destination: string }
  | { kind: "entered"; name: string; destination: string; value: string }
  | { kind: "missing" };

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), Math.max(min, max));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function rawAt(raw: unknown, path: string[]): unknown {
  let current: unknown = raw;
  for (const segment of path) {
    if (!isRecord(current)) return undefined;
    const desc = Object.getOwnPropertyDescriptor(current, segment);
    if (desc === undefined || !("value" in desc)) return undefined;
    current = desc.value;
  }
  return current;
}

/** The preset under the cursor on the first step, the chosen one afterwards. */
function presetOf(state: WizardState): ModelPreset {
  const presets = modelPresets();
  const chosen = state.step === "preset" ? undefined : presets.find((p) => p.id === state.presetId);
  return chosen ?? presets[clamp(state.presetCursor, 0, presets.length - 1)]!;
}

/** The key name of a known provider; undefined for the user's own server and for Claude. */
const fixedCredName = (state: WizardState): string | undefined => presetOf(state).tokenEnv;

function currentDestination(state: WizardState): string | undefined {
  if (state.backend === "custom") {
    if (state.baseUrl === undefined) return undefined;
    return destinationOf({ backend: "custom", baseUrl: state.baseUrl });
  }
  return destinationOf({ backend: state.backend });
}

function savedRow(data: SettingsData, name: string, destination: string): KeyRow | undefined {
  return data.keys.find(
    (k) => k.kind === "model" && k.name === name && k.destination === destination && k.state === "saved",
  );
}

function envRow(data: SettingsData, name: string, destination: string): KeyRow | undefined {
  return data.keys.find(
    (k) => k.kind === "model" && k.name === name && k.destination === destination && k.state === "env",
  );
}

/**
 * Environment-backed model keys for the current destination: fixed backends only with their fixed
 * credential name. A saved key of the same name and destination wins, so no env option is offered
 * alongside it.
 */
function envRowsFor(state: WizardState, data: SettingsData): KeyRow[] {
  const destination = currentDestination(state);
  if (destination === undefined) return [];
  const fixed = fixedCredName(state);
  const seen = new Set<string>();
  const out: KeyRow[] = [];
  for (const key of data.keys) {
    if (key.kind !== "model" || key.state !== "env" || key.destination !== destination) continue;
    if (fixed !== undefined && key.name !== fixed) continue;
    if (seen.has(key.name)) continue;
    if (savedRow(data, key.name, destination) !== undefined) continue;
    seen.add(key.name);
    out.push(key);
  }
  return out;
}

/** The saved model key for the wizard's current destination, when there is one. */
function savedKeyFor(state: WizardState, data: SettingsData): KeyRow | undefined {
  const destination = currentDestination(state);
  if (destination === undefined) return undefined;
  const fixed = fixedCredName(state);
  const matches = data.keys.filter(
    (k) =>
      k.kind === "model" &&
      k.state === "saved" &&
      k.destination === destination &&
      (fixed === undefined || k.name === fixed),
  );
  if (matches.length === 0) return undefined;
  if (state.backend === "custom" && state.keySavedName !== undefined) {
    return matches.find((k) => k.name === state.keySavedName) ?? matches[0];
  }
  return matches[0];
}

function takenCredentialNames(data: SettingsData): string[] {
  const names: string[] = [];
  for (const row of data.models) {
    const cred = credentialName(row.profile);
    if (cred !== undefined) names.push(cred);
    if (typeof row.profile.tokenEnv === "string") names.push(row.profile.tokenEnv);
  }
  return names;
}

/**
 * The credential variable name for the draft profile. Custom servers use the saved key's name
 * when choosing the saved key, and otherwise a fresh name generated from the model's name.
 */
function customCredentialName(state: WizardState, data: SettingsData): string | undefined {
  if (state.keyChoice === "none") return undefined;
  if (state.keyChoice === "saved") {
    return state.keySavedName ?? savedKeyFor(state, data)?.name;
  }
  if (state.keyChoice === "env") {
    return state.keyEnvName ?? envRowsFor(state, data)[0]?.name;
  }
  if (state.keyChoice === "typed") {
    const baseName =
      state.name.trim() !== "" ? state.name.trim() : state.model.trim() !== "" ? state.model.trim() : "model";
    return fixedCredName(state) ?? suggestKeyName(baseName, takenCredentialNames(data));
  }
  return undefined;
}

function keyPlan(state: WizardState, data: SettingsData): KeyPlan {
  if (state.backend === "anthropic") return { kind: "not-needed" };
  if (state.backend === "custom" && state.keyChoice === "none") return { kind: "not-needed" };
  const destination = currentDestination(state);
  if (destination === undefined) return { kind: "missing" };
  const name =
    state.backend === "custom" ? customCredentialName(state, data) : fixedCredName(state);
  if (state.keyChoice === "typed") {
    if (state.typedKey !== undefined && name !== undefined) {
      return { kind: "entered", name, destination, value: state.typedKey };
    }
    if (name !== undefined && savedRow(data, name, destination) !== undefined) {
      return { kind: "already-saved", name, destination };
    }
    return { kind: "missing" };
  }
  if (state.keyChoice === "saved") {
    const savedName = state.keySavedName ?? savedKeyFor(state, data)?.name;
    if (savedName !== undefined && savedRow(data, savedName, destination) !== undefined) {
      return { kind: "already-saved", name: savedName, destination };
    }
    if (name !== undefined && savedRow(data, name, destination) !== undefined) {
      return { kind: "already-saved", name, destination };
    }
    return { kind: "missing" };
  }
  if (state.keyChoice === "env") {
    const envName = state.keyEnvName ?? envRowsFor(state, data)[0]?.name;
    if (envName !== undefined && envRow(data, envName, destination) !== undefined) {
      return { kind: "from-env", name: envName, destination };
    }
    return { kind: "missing" };
  }
  return { kind: "missing" };
}

function parseLimit(text: string): { value?: number; error?: string } {
  const t = text.trim();
  if (t === "") return {};
  if (!/^\d+$/.test(t)) return { error: "must be a positive whole number" };
  const n = Number(t);
  if (!Number.isSafeInteger(n) || n <= 0) return { error: "must be a positive whole number" };
  return { value: n };
}

const RESERVED_MODEL_NAMES = new Set(["__proto__", "constructor", "prototype"]);
const MODEL_NAME_RE = /^[a-z0-9][a-z0-9_-]*$/;

/** Undefined when the name is valid and unused, else the message shown under the field. */
function validateModelName(name: string, data: SettingsData): string | undefined {
  if (name === "") return "Enter a name.";
  if (RESERVED_MODEL_NAMES.has(name)) return `The name '${name}' is reserved and cannot be a model.`;
  if (!MODEL_NAME_RE.test(name)) {
    return "Names start with a letter or digit and use lowercase letters, digits, '-' and '_'.";
  }
  if (data.models.some((r) => r.name === name)) return `A model named '${name}' already exists.`;
  return undefined;
}

function stepsFor(preset: ModelPreset, data: SettingsData): WizardStep[] {
  const steps: WizardStep[] = ["preset"];
  if (preset.backend === "custom" && preset.baseUrl === undefined) steps.push("address");
  if (preset.backend !== "anthropic") steps.push("key");
  steps.push("model", "limits", "name", "test");
  if (data.repoRoot !== undefined && data.config !== undefined) steps.push("roles");
  steps.push("summary");
  return steps;
}

function modelContext(state: WizardState): string {
  return `${state.backend}|${state.runtime}|${state.baseUrl ?? ""}|${state.keyEpoch}`;
}

function testContextKey(state: WizardState): string {
  return `${state.backend}|${state.runtime}|${state.baseUrl ?? ""}|${state.model}|${state.keyEpoch}`;
}

function keyOptions(
  state: WizardState,
  data: SettingsData,
): { id: KeyOptionId; label: string; name?: string }[] {
  const options: { id: KeyOptionId; label: string; name?: string }[] = [];
  if (savedKeyFor(state, data) !== undefined) options.push({ id: "saved", label: "use the one already saved" });
  for (const key of envRowsFor(state, data)) {
    options.push({
      id: "env",
      label: `use ${key.name} from the environment`,
      name: key.name,
    });
  }
  options.push({ id: "enter", label: "enter a key" });
  if (presetOf(state).id === "custom") options.push({ id: "none", label: "no key needed" });
  return options;
}

function buildRecord(state: WizardState, data: SettingsData): Record<string, unknown> {
  const plan = keyPlan(state, data);
  const record: Record<string, unknown> = {
    backend: state.backend,
    runtime: state.runtime,
    model: state.model,
  };
  if (state.backend === "custom" && state.baseUrl !== undefined) record.baseUrl = state.baseUrl;
  let tokenEnv: string | undefined;
  if (state.backend === "deepseek") tokenEnv = "DEEPSEEK_API_KEY";
  else if (state.backend === "custom" && plan.kind !== "not-needed" && plan.kind !== "missing") tokenEnv = plan.name;
  if (tokenEnv !== undefined) record.tokenEnv = tokenEnv;
  const ctx = parseLimit(state.limitText.contextWindow);
  if (ctx.value !== undefined) record.contextWindow = ctx.value;
  const out = parseLimit(state.limitText.maxOutputTokens);
  if (out.value !== undefined) record.maxOutputTokens = out.value;
  return record;
}

function buildDraft(state: WizardState, data: SettingsData): ModelDraft {
  const record = buildRecord(state, data);
  const profile: Profile = {
    backend: state.backend,
    runtime: state.runtime,
    model: state.model,
  };
  if (typeof record.baseUrl === "string") profile.baseUrl = record.baseUrl;
  if (typeof record.tokenEnv === "string") profile.tokenEnv = record.tokenEnv;
  if (typeof record.contextWindow === "number") profile.contextWindow = record.contextWindow;
  if (typeof record.maxOutputTokens === "number") profile.maxOutputTokens = record.maxOutputTokens;
  const draft: ModelDraft = { profile };
  if (state.keyChoice === "typed" && state.typedKey !== undefined) draft.key = state.typedKey;
  return draft;
}

function testFailed(result: ModelTestResult | undefined): boolean {
  return result !== undefined && result.steps.some((step) => !step.ok);
}

/** Drop the typed key value (committed or still being typed) from the state. */
export function clearWizardSecrets(state: WizardState): WizardState {
  if (state.typedKey === undefined && state.keyInput === "") return state;
  return { ...state, typedKey: undefined, keyInput: "" };
}

/** The final model name the wizard would save. */
export function wizardName(state: WizardState): string {
  return state.name.trim();
}

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------

export function startWizard(_data: SettingsData, backSelected = ""): WizardState {
  const first = modelPresets()[0]!;
  return {
    backSelected,
    presetId: "",
    presetCursor: 0,
    backend: first.backend,
    runtime: first.runtime,
    entered: false,
    step: "preset",
    address: { text: "" },
    baseUrl: undefined,
    keyChoice: null,
    keyCursor: 0,
    keyInput: "",
    keyEntering: false,
    keyError: undefined,
    keySavedName: undefined,
    keyEnvName: undefined,
    keyNotice: undefined,
    typedKey: undefined,
    keyEpoch: 0,
    model: "",
    modelPhase: "idle",
    modelList: undefined,
    modelListContext: undefined,
    modelPick: "",
    modelCursor: 0,
    modelListError: undefined,
    modelText: "",
    modelError: undefined,
    modelListId: 0,
    modelStartedAt: 0,
    modelFrame: 0,
    limitText: { contextWindow: "", maxOutputTokens: "" },
    limitErrors: {},
    limitsCursor: 0,
    limitsEditing: null,
    limitsTouched: false,
    limitEditStart: "",
    limitEditTouched: false,
    name: "",
    nameForModel: undefined,
    nameError: undefined,
    testPhase: "ask",
    testId: 0,
    testStartedAt: 0,
    testFrame: 0,
    testResult: undefined,
    testContext: undefined,
    rolesTicked: [],
    rolesCursor: 0,
    askLeave: false,
    error: undefined,
    nextId: 1,
  };
}

function resetForPreset(
  state: WizardState,
  preset: ModelPreset,
): WizardState {
  return {
    ...state,
    backend: preset.backend,
    runtime: preset.runtime,
    address: { text: "" },
    baseUrl: preset.baseUrl,
    keyChoice: null,
    keyCursor: 0,
    keyInput: "",
    keyEntering: false,
    keyError: undefined,
    keySavedName: undefined,
    keyEnvName: undefined,
    keyNotice: undefined,
    typedKey: undefined,
    model: "",
    modelPhase: "idle",
    modelList: undefined,
    modelListContext: undefined,
    modelPick: "",
    modelCursor: 0,
    modelListError: undefined,
    modelText: "",
    modelError: undefined,
    modelListId: 0,
    modelStartedAt: 0,
    modelFrame: 0,
    limitText: { contextWindow: "", maxOutputTokens: "" },
    limitErrors: {},
    limitsCursor: 0,
    limitsEditing: null,
    limitsTouched: false,
    limitEditStart: "",
    limitEditTouched: false,
    name: "",
    nameForModel: undefined,
    nameError: undefined,
    testPhase: "ask",
    testId: 0,
    testStartedAt: 0,
    testFrame: 0,
    testResult: undefined,
    testContext: undefined,
    rolesTicked: [],
    rolesCursor: 0,
    askLeave: false,
    error: undefined,
  };
}

// ---------------------------------------------------------------------------
// Step preparation and navigation
// ---------------------------------------------------------------------------

function prepareModel(state: WizardState, data: SettingsData, effects: Effect[]): WizardState {
  const context = modelContext(state);
  if (state.backend === "anthropic") {
    return {
      ...state,
      modelPhase: "typing",
      modelListContext: context,
      modelList: undefined,
      modelListError: undefined,
      modelError: undefined,
      modelText: state.modelText !== "" ? state.modelText : state.model,
      modelListId: 0,
    };
  }
  if (
    state.modelListContext === context &&
    (state.modelPhase === "list" || state.modelPhase === "typing")
  ) {
    return state;
  }
  const id = state.nextId;
  effects.push({ type: "listModels", id, draft: buildDraft(state, data) });
  return {
    ...state,
    nextId: id + 1,
    modelPhase: "loading",
    modelListId: id,
    modelListContext: context,
    modelStartedAt: Date.now(),
    modelFrame: 0,
    modelList: undefined,
    modelListError: undefined,
    modelPick: "",
    modelCursor: 0,
    modelError: undefined,
  };
}

function prepareLimits(state: WizardState): WizardState {
  if (state.limitsTouched) {
    return {
      ...state,
      limitsEditing: null,
      limitErrors: {},
      limitsCursor: clamp(state.limitsCursor, 0, 2),
      limitEditStart: "",
      limitEditTouched: false,
    };
  }
  const listed = state.modelList?.find((m) => m.id === state.model);
  const contextWindow = listed?.contextWindow !== undefined ? String(listed.contextWindow) : "";
  const maxOutputTokens = listed?.maxOutputTokens !== undefined ? String(listed.maxOutputTokens) : "";
  return {
    ...state,
    limitText: { contextWindow, maxOutputTokens },
    limitErrors: {},
    limitsEditing: null,
    limitsCursor: 0,
    limitEditStart: "",
    limitEditTouched: false,
  };
}

function prepareName(state: WizardState, data: SettingsData): WizardState {
  if (state.nameForModel === state.model) return state;
  const taken = data.models.map((r) => r.name);
  return {
    ...state,
    name: suggestName(state.model, taken),
    nameForModel: state.model,
    nameError: undefined,
  };
}

function prepareTest(state: WizardState): WizardState {
  const context = testContextKey(state);
  if (state.testContext === context) return state;
  return {
    ...state,
    testContext: context,
    testPhase: "ask",
    testId: 0,
    testStartedAt: 0,
    testFrame: 0,
    testResult: undefined,
  };
}

function prepareRoles(state: WizardState, data: SettingsData): WizardState {
  const known = new Set(data.roles.map((r) => r.name));
  const rolesTicked = state.rolesTicked.filter((r) => known.has(r));
  const rolesCursor = clamp(state.rolesCursor, 0, Math.max(0, data.roles.length - 1));
  if (rolesTicked.length === state.rolesTicked.length && rolesCursor === state.rolesCursor) return state;
  return { ...state, rolesTicked, rolesCursor };
}

function prepareStep(state: WizardState, data: SettingsData, effects: Effect[]): WizardState {
  switch (state.step) {
    case "model":
      return prepareModel(state, data, effects);
    case "limits":
      return prepareLimits(state);
    case "name":
      return prepareName(state, data);
    case "test":
      return prepareTest(state);
    case "roles":
      return prepareRoles(state, data);
    case "summary":
      return { ...state, error: undefined };
    default:
      return state;
  }
}

function advance(state: WizardState, data: SettingsData, effects: Effect[]): WizardState {
  const steps = stepsFor(presetOf(state), data);
  const at = steps.indexOf(state.step);
  if (at < 0 || at + 1 >= steps.length) return state;
  const next: WizardState = { ...state, step: steps[at + 1]! };
  return prepareStep(next, data, effects);
}

function goPrev(state: WizardState, data: SettingsData): WizardState {
  const steps = stepsFor(presetOf(state), data);
  const at = steps.indexOf(state.step);
  if (at <= 0) return state;
  const prev = steps[at - 1]!;
  if (prev === "preset") {
    const index = modelPresets().findIndex((p) => p.id === state.presetId);
    return { ...state, step: prev, presetCursor: index >= 0 ? index : 0 };
  }
  return { ...state, step: prev };
}

function escapeStep(state: WizardState, data: SettingsData): WizardReduceResult {
  if (state.step === "key" && state.keyEntering) {
    return { state: { ...state, keyEntering: false, keyInput: "", keyError: undefined }, effects: [] };
  }
  if (state.step === "limits" && state.limitsEditing !== null) {
    const field = state.limitsEditing;
    const limitErrors = { ...state.limitErrors };
    delete limitErrors[field];
    return {
      state: {
        ...state,
        limitsEditing: null,
        limitText: { ...state.limitText, [field]: state.limitEditStart },
        limitErrors,
        limitsTouched: state.limitEditTouched,
        limitEditStart: "",
        limitEditTouched: false,
      },
      effects: [],
    };
  }
  if (state.step === "model") {
    if (state.modelPhase === "loading") {
      const id = state.modelListId;
      const cleared: WizardState = {
        ...state,
        modelPhase: "idle",
        modelListContext: undefined,
        modelListId: 0,
        modelListError: undefined,
      };
      return { state: goPrev(cleared, data), effects: id > 0 ? [{ type: "cancel", id }] : [] };
    }
    if (
      state.modelPhase === "typing" &&
      state.modelList !== undefined &&
      state.modelListContext === modelContext(state)
    ) {
      return { state: { ...state, modelPhase: "list" }, effects: [] };
    }
  }
  if (state.step === "test" && state.testPhase === "running") {
    const id = state.testId;
    return {
      state: {
        ...state,
        testPhase: "ask",
        testId: 0,
        testStartedAt: 0,
        testFrame: 0,
        testResult: undefined,
      },
      effects: id > 0 ? [{ type: "cancel", id }] : [],
    };
  }
  if (state.step === "limits") {
    return { state: goPrev(state, data), effects: [] };
  }
  return { state: goPrev(state, data), effects: [] };
}

// ---------------------------------------------------------------------------
// Step reducers
// ---------------------------------------------------------------------------

function reducePreset(state: WizardState, key: Key, data: SettingsData): WizardReduceResult {
  const presets = modelPresets();
  const last = presets.length - 1;
  const cursor = clamp(state.presetCursor, 0, last);
  if (key.name === "up" || key.name === "down") {
    const delta = key.name === "up" ? -1 : 1;
    return { state: { ...state, presetCursor: clamp(cursor + delta, 0, last) }, effects: [] };
  }
  if (key.name === "enter") {
    const preset = presets[cursor]!;
    const base = state.presetId === preset.id ? state : resetForPreset(state, preset);
    const next: WizardState = {
      ...base,
      backend: preset.backend,
      runtime: preset.runtime,
      presetId: preset.id,
      presetCursor: cursor,
      entered: true,
      askLeave: false,
      error: undefined,
    };
    const effects: Effect[] = [];
    return { state: advance(next, data, effects), effects };
  }
  return { state, effects: [] };
}

function reduceAddress(state: WizardState, key: Key, data: SettingsData): WizardReduceResult {
  const edited = editText(state.address, key);
  if (edited !== undefined) {
    return { state: { ...state, address: edited, entered: true, error: undefined }, effects: [] };
  }
  if (key.name !== "enter") return { state, effects: [] };
  const result = normalizeAddress(state.address.text);
  if ("error" in result) {
    return {
      state: { ...state, address: { ...state.address, error: result.error }, entered: true },
      effects: [],
    };
  }
  const baseUrl = result.baseUrl;
  let next: WizardState = {
    ...state,
    address: { ...state.address, error: undefined },
    baseUrl,
    entered: true,
    error: undefined,
  };
  if (state.baseUrl !== undefined && state.baseUrl !== baseUrl) {
    const oldDestination = destinationOf({ backend: "custom", baseUrl: state.baseUrl });
    const newDestination = destinationOf({ backend: "custom", baseUrl });
    const hadTyped =
      state.typedKey !== undefined || state.keyChoice === "typed" || state.keyInput !== "" || state.keyEntering;
    if (hadTyped) {
      next = {
        ...next,
        typedKey: undefined,
        keyChoice: null,
        keyInput: "",
        keyEntering: false,
        keySavedName: undefined,
        keyEnvName: undefined,
        keyError: undefined,
        keyNotice: "The address changed: enter the key again.",
        keyEpoch: state.keyEpoch + 1,
      };
    } else if (oldDestination !== newDestination) {
      next = {
        ...next,
        keyChoice: state.keyChoice === "saved" || state.keyChoice === "env" ? null : state.keyChoice,
        keySavedName: undefined,
        keyEnvName: undefined,
        keyEntering: false,
        keyError: undefined,
        keyNotice: undefined,
        keyEpoch: state.keyEpoch + 1,
      };
    }
  }
  const effects: Effect[] = [];
  return { state: advance(next, data, effects), effects };
}

function reduceKey(state: WizardState, key: Key, data: SettingsData): WizardReduceResult {
  const options = keyOptions(state, data);
  const lastOption = Math.max(0, options.length - 1);
  const cursor = clamp(state.keyCursor, 0, lastOption);
  if (state.keyEntering) {
    const edited = editSecret({ text: state.keyInput, error: state.keyError }, key);
    if (edited !== undefined) {
      return { state: { ...state, keyInput: edited.text, keyError: undefined, entered: true }, effects: [] };
    }
    if (key.name === "enter") {
      const cleaned = cleanSecret(state.keyInput);
      if (cleaned === "") {
        return { state: { ...state, keyError: "The key cannot be empty." }, effects: [] };
      }
      const next: WizardState = {
        ...state,
        keyChoice: "typed",
        typedKey: cleaned,
        keyInput: "",
        keyEntering: false,
        keyError: undefined,
        keySavedName: undefined,
        keyEnvName: undefined,
        keyNotice: undefined,
        keyEpoch: state.keyEpoch + 1,
        entered: true,
        error: undefined,
      };
      const effects: Effect[] = [];
      return { state: advance(next, data, effects), effects };
    }
    return { state, effects: [] };
  }
  if (key.name === "up" || key.name === "down") {
    const delta = key.name === "up" ? -1 : 1;
    return { state: { ...state, keyCursor: clamp(cursor + delta, 0, lastOption) }, effects: [] };
  }
  if (key.name !== "enter") return { state, effects: [] };
  const option = options[cursor];
  if (option === undefined) return { state, effects: [] };
  if (option.id === "saved") {
    const saved = savedKeyFor(state, data);
    const name = saved?.name ?? state.keySavedName;
    if (name === undefined) return { state, effects: [] };
    const next: WizardState = {
      ...state,
      keyChoice: "saved",
      keySavedName: name,
      keyEnvName: undefined,
      typedKey: undefined,
      keyInput: "",
      keyEntering: false,
      keyError: undefined,
      keyNotice: undefined,
      keyEpoch: state.keyEpoch + 1,
      entered: true,
      error: undefined,
    };
    const effects: Effect[] = [];
    return { state: advance(next, data, effects), effects };
  }
  if (option.id === "env") {
    if (option.name === undefined) return { state, effects: [] };
    const next: WizardState = {
      ...state,
      keyChoice: "env",
      keyEnvName: option.name,
      keySavedName: undefined,
      typedKey: undefined,
      keyInput: "",
      keyEntering: false,
      keyError: undefined,
      keyNotice: undefined,
      keyEpoch: state.keyEpoch + 1,
      entered: true,
      error: undefined,
    };
    const effects: Effect[] = [];
    return { state: advance(next, data, effects), effects };
  }
  if (option.id === "enter") {
    return {
      state: {
        ...state,
        keyEntering: true,
        keyInput: state.typedKey ?? state.keyInput,
        keyError: undefined,
      },
      effects: [],
    };
  }
  const next: WizardState = {
    ...state,
    keyChoice: "none",
    keySavedName: undefined,
    keyEnvName: undefined,
    typedKey: undefined,
    keyInput: "",
    keyEntering: false,
    keyError: undefined,
    keyNotice: undefined,
    keyEpoch: state.keyEpoch + 1,
    entered: true,
    error: undefined,
  };
  const effects: Effect[] = [];
  return { state: advance(next, data, effects), effects };
}

function reduceModel(state: WizardState, key: Key, data: SettingsData): WizardReduceResult {
  if (state.modelPhase === "loading" || state.modelPhase === "idle") return { state, effects: [] };
  if (state.modelPhase === "typing") {
    const edited = editText({ text: state.modelText, error: state.modelError }, key);
    if (edited !== undefined) {
      return { state: { ...state, modelText: edited.text, modelError: undefined, entered: true }, effects: [] };
    }
    if (key.name !== "enter") return { state, effects: [] };
    const model = state.modelText.trim();
    if (model === "") {
      return { state: { ...state, modelError: "Enter a model name." }, effects: [] };
    }
    const changed = model !== state.model;
    let next: WizardState = { ...state, model, modelError: undefined, modelText: model, entered: true };
    if (changed) {
      next = { ...next, limitsTouched: false, limitErrors: {}, limitsEditing: null };
    }
    const effects: Effect[] = [];
    return { state: advance(next, data, effects), effects };
  }
  const models = state.modelList ?? [];
  const filtered = pickItems({ filter: state.modelPick, cursor: 0 }, models.map((m) => m.id));
  const total = filtered.length + 1;
  const cursor = clamp(state.modelCursor, 0, total - 1);
  if (key.name === "char") {
    return {
      state: { ...state, modelPick: state.modelPick + key.ch, modelCursor: 0, entered: true },
      effects: [],
    };
  }
  if (key.name === "paste") {
    return {
      state: {
        ...state,
        modelPick: state.modelPick + key.text.replace(/[\r\n]+/g, " "),
        modelCursor: 0,
        entered: true,
      },
      effects: [],
    };
  }
  if (key.name === "backspace") {
    const modelPick = Array.from(state.modelPick).slice(0, -1).join("");
    return { state: { ...state, modelPick, modelCursor: 0, entered: true }, effects: [] };
  }
  if (key.name === "up" || key.name === "down") {
    const delta = key.name === "up" ? -1 : 1;
    return { state: { ...state, modelCursor: clamp(cursor + delta, 0, total - 1) }, effects: [] };
  }
  if (key.name === "enter") {
    if (cursor >= filtered.length) {
      return {
        state: {
          ...state,
          modelPhase: "typing",
          modelText: state.modelPick.trim() !== "" ? state.modelPick.trim() : state.model,
          modelError: undefined,
          entered: true,
        },
        effects: [],
      };
    }
    const model = filtered[cursor]!;
    const changed = model !== state.model;
    let next: WizardState = { ...state, model, modelError: undefined, entered: true };
    if (changed) {
      next = { ...next, limitsTouched: false, limitErrors: {}, limitsEditing: null };
    }
    const effects: Effect[] = [];
    return { state: advance(next, data, effects), effects };
  }
  return { state, effects: [] };
}

function reduceLimits(state: WizardState, key: Key, data: SettingsData): WizardReduceResult {
  const cursor = clamp(state.limitsCursor, 0, 2);
  if (state.limitsEditing !== null) {
    const field = state.limitsEditing;
    const edited = editText({ text: state.limitText[field], error: state.limitErrors[field] }, key);
    if (edited !== undefined) {
      return {
        state: {
          ...state,
          limitText: { ...state.limitText, [field]: edited.text },
          limitErrors: { ...state.limitErrors, [field]: undefined },
          limitsTouched: true,
          entered: true,
        },
        effects: [],
      };
    }
    if (key.name !== "enter") return { state, effects: [] };
    const parsed = parseLimit(state.limitText[field]);
    if (parsed.error !== undefined) {
      return {
        state: { ...state, limitErrors: { ...state.limitErrors, [field]: parsed.error } },
        effects: [],
      };
    }
    const trimmed = state.limitText[field].trim();
    return {
      state: {
        ...state,
        limitText: { ...state.limitText, [field]: trimmed },
        limitErrors: { ...state.limitErrors, [field]: undefined },
        limitsEditing: null,
        limitsCursor: Math.min(cursor + 1, 2),
        limitsTouched: true,
        limitEditStart: "",
        limitEditTouched: false,
        entered: true,
      },
      effects: [],
    };
  }
  if (key.name === "up" || key.name === "down") {
    const delta = key.name === "up" ? -1 : 1;
    return { state: { ...state, limitsCursor: clamp(cursor + delta, 0, 2) }, effects: [] };
  }
  if (key.name !== "enter") return { state, effects: [] };
  if (cursor === 0 || cursor === 1) {
    const field = cursor === 0 ? "contextWindow" : "maxOutputTokens";
    return {
      state: {
        ...state,
        limitsEditing: field,
        limitsCursor: cursor,
        limitEditStart: state.limitText[field],
        limitEditTouched: state.limitsTouched,
      },
      effects: [],
    };
  }
  const parsedCtx = parseLimit(state.limitText.contextWindow);
  const parsedOut = parseLimit(state.limitText.maxOutputTokens);
  const limitErrors: { contextWindow?: string; maxOutputTokens?: string } = {};
  if (parsedCtx.error !== undefined) limitErrors.contextWindow = parsedCtx.error;
  if (parsedOut.error !== undefined) limitErrors.maxOutputTokens = parsedOut.error;
  if (limitErrors.contextWindow === undefined && limitErrors.maxOutputTokens === undefined) {
    const effCtx =
      state.runtime === "deepseek-harness" ? (parsedCtx.value ?? DEFAULT_CONTEXT_WINDOW) : parsedCtx.value;
    const effOut =
      state.runtime === "deepseek-harness" ? (parsedOut.value ?? DEFAULT_MAX_OUTPUT_TOKENS) : parsedOut.value;
    if (effCtx !== undefined && effOut !== undefined && effOut > effCtx) {
      limitErrors.maxOutputTokens = `maxOutputTokens must be <= contextWindow (${effOut} > ${effCtx})`;
    }
  }
  if (limitErrors.contextWindow !== undefined || limitErrors.maxOutputTokens !== undefined) {
    return {
      state: {
        ...state,
        limitErrors,
        limitsCursor: limitErrors.contextWindow !== undefined ? 0 : 1,
      },
      effects: [],
    };
  }
  const next: WizardState = {
    ...state,
    limitErrors: {},
    limitsEditing: null,
    limitEditStart: "",
    limitEditTouched: false,
    entered: true,
  };
  const effects: Effect[] = [];
  return { state: advance(next, data, effects), effects };
}

function reduceName(state: WizardState, key: Key, data: SettingsData): WizardReduceResult {
  const edited = editText({ text: state.name, error: state.nameError }, key);
  if (edited !== undefined) {
    return {
      state: {
        ...state,
        name: edited.text,
        nameError: undefined,
        nameForModel: state.model,
        entered: true,
      },
      effects: [],
    };
  }
  if (key.name !== "enter") return { state, effects: [] };
  const name = state.name.trim();
  const error = validateModelName(name, data);
  if (error !== undefined) {
    return { state: { ...state, name, nameError: error, nameForModel: state.model }, effects: [] };
  }
  const next: WizardState = {
    ...state,
    name,
    nameError: undefined,
    nameForModel: state.model,
    entered: true,
    error: undefined,
  };
  const effects: Effect[] = [];
  return { state: advance(next, data, effects), effects };
}

function startTest(state: WizardState, data: SettingsData): WizardReduceResult {
  const id = state.nextId;
  const effects: Effect[] = [{ type: "testModel", id, draft: buildDraft(state, data) }];
  return {
    state: {
      ...state,
      nextId: id + 1,
      testId: id,
      testPhase: "running",
      testStartedAt: Date.now(),
      testFrame: 0,
      testResult: undefined,
      entered: true,
      error: undefined,
    },
    effects,
  };
}

function reduceTest(state: WizardState, key: Key, data: SettingsData): WizardReduceResult {
  if (state.testPhase === "ask") {
    if (key.name === "char" && (key.ch === "y" || key.ch === "Y")) return startTest(state, data);
    if (key.name === "char" && (key.ch === "s" || key.ch === "S" || key.ch === "n" || key.ch === "N")) {
      const effects: Effect[] = [];
      return { state: advance({ ...state, entered: true }, data, effects), effects };
    }
    return { state, effects: [] };
  }
  if (state.testPhase === "running") return { state, effects: [] };
  if (key.name === "enter") {
    const effects: Effect[] = [];
    return { state: advance({ ...state, entered: true }, data, effects), effects };
  }
  if (key.name === "char" && key.ch === "t" && testFailed(state.testResult)) return startTest(state, data);
  return { state, effects: [] };
}

function reduceRoles(state: WizardState, key: Key, data: SettingsData): WizardReduceResult {
  if (key.name === "enter") {
    const effects: Effect[] = [];
    return { state: advance({ ...state, entered: true }, data, effects), effects };
  }
  const roleNames = data.roles.map((r) => r.name);
  const cursor = clamp(state.rolesCursor, 0, Math.max(0, roleNames.length - 1));
  const moved = checkReduce(state.rolesTicked, cursor, key, roleNames);
  const changed = moved.ticked !== state.rolesTicked || moved.cursor !== cursor;
  if (!changed) return { state, effects: [] };
  return {
    state: {
      ...state,
      rolesTicked: moved.ticked,
      rolesCursor: moved.cursor,
      entered: state.entered || moved.ticked !== state.rolesTicked,
    },
    effects: [],
  };
}

function reduceSummary(state: WizardState, key: Key, data: SettingsData): WizardReduceResult {
  if (key.name !== "enter") return { state, effects: [] };
  const name = state.name.trim();
  const nameError = validateModelName(name, data);
  if (nameError !== undefined) return { state: { ...state, error: nameError }, effects: [] };
  const plan = keyPlan(state, data);
  if (plan.kind === "missing") {
    return {
      state: { ...state, error: "The key was not saved. Go back and enter it again." },
      effects: [],
    };
  }
  const record = buildRecord(state, data);
  try {
    parseProfiles({ profiles: { [name]: record } }, "model");
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return { state: { ...state, error: message }, effects: [] };
  }
  const effects: Effect[] = [];
  if (plan.kind === "entered") {
    effects.push({
      type: "saveKey",
      kind: "model",
      name: plan.name,
      destination: plan.destination,
      value: plan.value,
      done: `saved key ${plan.name}`,
    });
  }
  const edits = toEdits(name, profileRawEntry(data.rawShared, name), record);
  effects.push({ type: "edit", target: "shared", edits, done: `saved model '${name}'` });
  const ticked = data.roles.map((r) => r.name).filter((r) => state.rolesTicked.includes(r));
  if (ticked.length > 0 && data.repoRoot !== undefined && data.config !== undefined) {
    const roleEdits = ticked.map((role) => ({
      path: ["roles", role, "profile"],
      value: name,
      expect: { value: rawAt(data.rawRepo, ["roles", role, "profile"]) },
    }));
    effects.push({
      type: "edit",
      target: "repo",
      edits: roleEdits,
      done: `assigned ${ticked.join(", ")} to '${name}'`,
    });
  }
  const next: WizardState = {
    ...clearWizardSecrets(state),
    step: "summary",
    name,
    keyInput: "",
    keyEntering: false,
    limitsEditing: null,
    askLeave: false,
    error: undefined,
  };
  return { state: next, effects, action: { kind: "saved", name } };
}

// ---------------------------------------------------------------------------
// The wizard reducer
// ---------------------------------------------------------------------------

export function reduceWizard(state: WizardState, key: Key, data: SettingsData): WizardReduceResult {
  if (state.askLeave) {
    if (key.name === "char" && (key.ch === "y" || key.ch === "Y")) {
      return {
        state: clearWizardSecrets({ ...state, askLeave: false }),
        effects: [],
        action: { kind: "leave", selected: state.backSelected },
      };
    }
    if ((key.name === "char" && (key.ch === "n" || key.ch === "N")) || key.name === "escape") {
      return { state: { ...state, askLeave: false }, effects: [] };
    }
    return { state, effects: [] };
  }
  if (key.name === "escape") {
    if (state.step === "preset") {
      if (state.entered) return { state: { ...state, askLeave: true }, effects: [] };
      return {
        state: clearWizardSecrets({ ...state, askLeave: false }),
        effects: [],
        action: { kind: "leave", selected: state.backSelected },
      };
    }
    return escapeStep(state, data);
  }
  switch (state.step) {
    case "preset":
      return reducePreset(state, key, data);
    case "address":
      return reduceAddress(state, key, data);
    case "key":
      return reduceKey(state, key, data);
    case "model":
      return reduceModel(state, key, data);
    case "limits":
      return reduceLimits(state, key, data);
    case "name":
      return reduceName(state, key, data);
    case "test":
      return reduceTest(state, key, data);
    case "roles":
      return reduceRoles(state, key, data);
    case "summary":
      return reduceSummary(state, key, data);
  }
}

// ---------------------------------------------------------------------------
// Async results, ticks and failure recovery
// ---------------------------------------------------------------------------

export function receiveWizard(
  state: WizardState,
  result: AsyncResult,
  _data: SettingsData,
): WizardState {
  if (result.type === "models") {
    if (state.step !== "model" || state.modelPhase !== "loading" || result.id !== state.modelListId) {
      return state;
    }
    if (result.result.ok) {
      return {
        ...state,
        modelPhase: "list",
        modelList: result.result.models,
        modelListError: undefined,
        modelPick: "",
        modelCursor: 0,
      };
    }
    return {
      ...state,
      modelPhase: "typing",
      modelList: undefined,
      modelListError: result.result.message,
      modelText: state.model !== "" ? state.model : state.modelPick,
      modelError: undefined,
    };
  }
  if (result.type === "test") {
    if (state.step !== "test" || state.testPhase !== "running" || result.id !== state.testId) {
      return state;
    }
    return { ...state, testPhase: "done", testResult: result.result };
  }
  return state;
}

export function tickWizard(state: WizardState): WizardState {
  if (state.step === "model" && state.modelPhase === "loading") {
    return { ...state, modelFrame: state.modelFrame + 1 };
  }
  if (state.step === "test" && state.testPhase === "running") {
    return { ...state, testFrame: state.testFrame + 1 };
  }
  return state;
}

/**
 * After a failed save effect: the model was not saved (the tab checked that), the key value is
 * gone, and the wizard returns to the summary with everything else. When data.keys shows the key
 * was saved, the key choice becomes the saved key; otherwise the key step says to enter it again.
 */
export function restoreWizardAfterFailure(state: WizardState, data: SettingsData): WizardState {
  let next: WizardState = {
    ...clearWizardSecrets(state),
    step: "summary",
    keyInput: "",
    keyEntering: false,
    keyError: undefined,
    limitEditStart: "",
    limitEditTouched: false,
    limitsEditing: null,
    askLeave: false,
    error: undefined,
  };
  if (state.keyChoice === "typed") {
    const destination = currentDestination(state);
    const name =
      state.backend === "custom"
        ? fixedCredName(state) ?? (state.name.trim() !== ""
          ? suggestKeyName(state.name.trim(), takenCredentialNames(data))
          : undefined)
        : fixedCredName(state);
    const saved =
      destination !== undefined && name !== undefined ? savedRow(data, name, destination) : undefined;
    if (saved !== undefined) {
      next = {
        ...next,
        keyChoice: "saved",
        keySavedName: saved.name,
        keyEnvName: undefined,
        keyNotice: undefined,
        keyEpoch: next.keyEpoch + 1,
      };
    } else {
      next = { ...next, keyChoice: "typed", keyNotice: "The key was not saved: enter it again." };
    }
  } else if (state.keyChoice === "saved") {
    const found = savedKeyFor(state, data);
    if (found !== undefined) {
      next = { ...next, keyChoice: "saved", keySavedName: found.name, keyNotice: undefined };
    } else {
      const destination = currentDestination(state);
      const name = state.keySavedName;
      const saved =
        destination !== undefined && name !== undefined ? savedRow(data, name, destination) : undefined;
      if (saved !== undefined) next = { ...next, keySavedName: saved.name, keyNotice: undefined };
      else next = { ...next, keyChoice: "typed", keyNotice: "The key was not saved: enter it again." };
    }
  } else if (state.keyChoice === "env") {
    const destination = currentDestination(state);
    const name = state.keyEnvName ?? envRowsFor(state, data)[0]?.name;
    if (destination !== undefined && name !== undefined && envRow(data, name, destination) !== undefined) {
      next = { ...next, keyChoice: "env", keyEnvName: name, keyNotice: undefined };
    } else {
      next = { ...next, keyChoice: "env", keyNotice: "The key was not found: enter it again." };
    }
  }
  return next;
}

// ---------------------------------------------------------------------------
// View
// ---------------------------------------------------------------------------

const SPINNER = ["-", "\\", "|", "/"];

function span(text: string, style?: Style): Span {
  return style === undefined ? { text } : { text, style };
}

function pushWrapped(
  lines: Line[],
  text: string,
  width: number,
  style?: Style,
  prefix = "",
  maxLines = 3,
): void {
  const prefixWidth = displayWidth(prefix);
  const room = Math.max(1, width - prefixWidth);
  for (const part of wrap(safeText(text), room).slice(0, maxLines)) {
    lines.push([span(truncate(`${prefix}${part}`, width), style)]);
  }
}

function headingLines(state: WizardState, data: SettingsData, width: number): Line[] {
  const steps = stepsFor(presetOf(state), data);
  const at = Math.max(0, steps.indexOf(state.step));
  const label = `step ${at + 1} of ${steps.length}`;
  const full = `Add a model  ${label}`;
  if (displayWidth(full) <= width) {
    return [[span("Add a model", "bold"), span(`  ${label}`, "dim")]];
  }
  return [[span(truncate(full, width), "bold")]];
}

function presetView(state: WizardState, data: SettingsData, width: number, height: number): Line[] {
  const lines = headingLines(state, data, width);
  lines.push([span(truncate("Choose a model provider:", width), "dim")]);
  const presets = modelPresets();
  const cursor = clamp(state.presetCursor, 0, presets.length - 1);
  presets.forEach((preset, i) => {
    const focused = i === cursor;
    lines.push([
      span(focused ? "▸ " : "  ", focused ? "accent" : undefined),
      span(truncate(safeText(preset.title), Math.max(1, width - 2)), focused ? "bold" : undefined),
    ]);
  });
  if (state.askLeave) {
    lines.push([span(truncate("Leave without saving?", width), "warn")]);
  }
  return lines.slice(0, height);
}

function addressView(state: WizardState, data: SettingsData, width: number, height: number): Line[] {
  const lines = headingLines(state, data, width);
  lines.push([span(truncate("Server address", width), "dim")]);
  lines.push(textLine("address  ", state.address.text, width));
  if (state.address.error !== undefined) {
    pushWrapped(lines, state.address.error, width, "err", "  ", 2);
  } else {
    const result = normalizeAddress(state.address.text);
    if (!("error" in result) && result.baseUrl !== state.address.text.trim()) {
      pushWrapped(lines, `Will use ${result.baseUrl}`, width, "dim", "", 2);
    }
  }
  return lines.slice(0, height);
}

function keyView(state: WizardState, data: SettingsData, width: number, height: number): Line[] {
  const lines = headingLines(state, data, width);
  if (state.keyNotice !== undefined) pushWrapped(lines, state.keyNotice, width, "warn", "", 2);
  if (state.keyEntering) {
    lines.push([span(truncate("Enter the key (never shown):", width), "dim")]);
    lines.push(maskedLine("key  ", state.keyInput, width));
    if (state.keyError !== undefined) pushWrapped(lines, state.keyError, width, "err", "  ", 2);
    return lines.slice(0, height);
  }
  lines.push([span(truncate("How should this model authenticate?", width), "dim")]);
  const options = keyOptions(state, data);
  const cursor = clamp(state.keyCursor, 0, Math.max(0, options.length - 1));
  options.forEach((option, i) => {
    const focused = i === cursor;
    lines.push([
      span(focused ? "▸ " : "  ", focused ? "accent" : undefined),
      span(truncate(safeText(option.label), Math.max(1, width - 2)), focused ? "bold" : undefined),
    ]);
  });
  return lines.slice(0, height);
}

function modelView(state: WizardState, data: SettingsData, width: number, height: number): Line[] {
  const lines = headingLines(state, data, width);
  if (state.modelPhase === "loading") {
    lines.push([span(truncate("Loading models from the server…", width), "dim")]);
    const elapsed = Math.max(0, Math.floor((Date.now() - state.modelStartedAt) / 1000));
    lines.push([span(`${SPINNER[state.modelFrame % SPINNER.length]} ${elapsed}s`, "dim")]);
    return lines.slice(0, height);
  }
  if (state.modelPhase === "typing") {
    if (state.modelListError !== undefined) {
      pushWrapped(lines, `Could not list models: ${state.modelListError}`, width, "err", "", 3);
    } else if (state.backend === "anthropic") {
      pushWrapped(lines, "Claude does not list models; type a model name.", width, "dim", "", 2);
    }
    lines.push(textLine("model  ", state.modelText, width));
    if (state.modelError !== undefined) pushWrapped(lines, state.modelError, width, "err", "  ", 2);
    return lines.slice(0, height);
  }
  if (state.modelPhase !== "list") {
    lines.push([span(truncate("Type a model name.", width), "dim")]);
    return lines.slice(0, height);
  }
  const models = state.modelList ?? [];
  const filtered = pickItems({ filter: state.modelPick, cursor: 0 }, models.map((m) => m.id));
  const total = filtered.length + 1;
  const cursor = clamp(state.modelCursor, 0, total - 1);
  lines.push([span(truncate("Choose a model (type to filter):", width), "dim")]);
  const filterText = state.modelPick === "" ? "(type to filter)" : safeText(state.modelPick);
  lines.push([
    span("› ", "accent"),
    span(truncate(filterText, Math.max(1, width - 2)), state.modelPick === "" ? "dim" : undefined),
  ]);
  const typeFocused = cursor === filtered.length;
  const typeLine: Line = [
    span(typeFocused ? "▸ " : "  ", typeFocused ? "accent" : undefined),
    span(truncate("type a name", Math.max(1, width - 2)), typeFocused ? "bold" : undefined),
  ];
  const remaining = height - lines.length;
  if (remaining <= 0) return lines.slice(0, height);
  const budget = remaining - 1; // reserve the always-visible "type a name" line
  const rowLines: Line[] = [];
  if (filtered.length === 0) {
    rowLines.push([span(truncate("  (no matches)", width), "dim")]);
  } else {
    const needMore = filtered.length > budget;
    const rows = needMore ? Math.max(0, budget - 1) : budget;
    if (rows > 0) {
      const anchor = Math.min(cursor, filtered.length - 1);
      let start = Math.max(0, anchor - Math.floor(rows / 2));
      start = Math.min(start, Math.max(0, filtered.length - rows));
      const shown = filtered.slice(start, start + rows);
      shown.forEach((id, i) => {
        const index = start + i;
        const focused = index === cursor;
        rowLines.push([
          span(focused ? "▸ " : "  ", focused ? "accent" : undefined),
          span(truncate(safeText(id), Math.max(1, width - 2)), focused ? "bold" : undefined),
        ]);
      });
      if (needMore) rowLines.push([span(truncate(`  ${filtered.length - rows} more`, width), "dim")]);
    } else if (needMore) {
      rowLines.push([span(truncate(`  ${filtered.length} more`, width), "dim")]);
    }
  }
  lines.push(...rowLines.slice(0, Math.max(0, budget)));
  lines.push(typeLine);
  return lines.slice(0, height);
}

function limitsView(state: WizardState, data: SettingsData, width: number, height: number): Line[] {
  const lines = headingLines(state, data, width);
  lines.push([span(truncate("Limits (leave blank for the default):", width), "dim")]);
  const cursor = clamp(state.limitsCursor, 0, 2);
  const fields: ("contextWindow" | "maxOutputTokens")[] = ["contextWindow", "maxOutputTokens"];
  for (let i = 0; i < 3; i++) {
    const focused = i === cursor;
    const marker = focused ? "▸ " : "  ";
    if (i === 2) {
      lines.push([span(truncate(`${marker}Continue`, width), focused ? "accent" : "bold")]);
      continue;
    }
    const field = fields[i]!;
    const label = padRight(field === "contextWindow" ? "context limit" : "output limit", 13);
    if (state.limitsEditing === field) {
      lines.push([
        span(marker, focused ? "accent" : undefined),
        ...textLine(`${label}  `, state.limitText[field], Math.max(1, width - 2)),
      ]);
    } else if (state.limitText[field].trim() === "") {
      const prefix = `${marker}${label}  `;
      if (displayWidth(prefix) >= width) {
        lines.push([span(truncate(prefix, width), focused ? "bold" : undefined)]);
      } else {
        const room = Math.max(1, width - displayWidth(prefix));
        lines.push([
          span(prefix, focused ? "bold" : undefined),
          span(truncate("Empty = default", room), "dim"),
        ]);
      }
    } else {
      const text = `${marker}${label}  ${safeText(state.limitText[field])}`;
      lines.push([span(truncate(text, width), focused ? "bold" : undefined)]);
    }
    const error = state.limitErrors[field];
    if (error !== undefined) pushWrapped(lines, error, width, "err", "  ", 2);
  }
  return lines.slice(0, height);
}

function nameView(state: WizardState, data: SettingsData, width: number, height: number): Line[] {
  const lines = headingLines(state, data, width);
  lines.push([span(truncate("Name this model:", width), "dim")]);
  lines.push(textLine("name  ", state.name, width));
  if (state.nameError !== undefined) pushWrapped(lines, state.nameError, width, "err", "  ", 2);
  return lines.slice(0, height);
}

function testView(state: WizardState, data: SettingsData, width: number, height: number): Line[] {
  const lines = headingLines(state, data, width);
  const name = safeText(state.name.trim() !== "" ? state.name.trim() : state.model);
  if (state.testPhase === "ask") {
    lines.push([span(truncate(`Test '${name}'?`, width), "bold")]);
    const sentence =
      state.backend === "anthropic"
        ? "Claude: this only checks your login and sends nothing."
        : "This sends one small request and may cost a fraction of a cent.";
    pushWrapped(lines, sentence, width, undefined, "", 3);
    return lines.slice(0, height);
  }
  if (state.testPhase === "running") {
    lines.push([span(truncate(`Testing '${name}'`, width), "bold")]);
    const elapsed = Math.max(0, Math.floor((Date.now() - state.testStartedAt) / 1000));
    lines.push([span(`${SPINNER[state.testFrame % SPINNER.length]} ${elapsed}s`, "dim")]);
    return lines.slice(0, height);
  }
  lines.push([span(truncate(`Test result for '${name}'`, width), "bold")]);
  const result = state.testResult;
  if (result === undefined) {
    lines.push([span(truncate("The test ended without a result.", width), "dim")]);
    return lines.slice(0, height);
  }
  for (const step of result.steps) {
    const status = step.ok ? "ok" : "failed";
    lines.push([span(truncate(`  ${safeText(step.step)}  ${status}`, width), step.ok ? "ok" : "err")]);
    if (step.detail !== undefined) {
      for (const part of wrap(safeText(step.detail), Math.max(1, width - 4)).slice(0, 2)) {
        lines.push([span(truncate(`    ${part}`, width), "dim")]);
      }
    }
  }
  if (result.firstOutputMs !== undefined) {
    lines.push([span(truncate(`first output after ${result.firstOutputMs} ms`, width), "dim")]);
  }
  return lines.slice(0, height);
}

function rolesView(state: WizardState, data: SettingsData, width: number, height: number): Line[] {
  const lines = headingLines(state, data, width);
  lines.push([span(truncate("Roles that should use this model (none is fine):", width), "dim")]);
  const roles = data.roles;
  if (roles.length === 0) {
    lines.push([span(truncate("  (no roles in this repo)", width), "dim")]);
    return lines.slice(0, height);
  }
  const budget = Math.max(0, height - lines.length);
  if (budget > 0) {
    const needMore = roles.length > budget;
    const rows = needMore ? Math.max(0, budget - 1) : budget;
    const cursor = clamp(state.rolesCursor, 0, roles.length - 1);
    if (rows > 0) {
      let start = Math.max(0, cursor - Math.floor(rows / 2));
      start = Math.min(start, Math.max(0, roles.length - rows));
      const shown = roles.slice(start, start + rows);
      shown.forEach((role, i) => {
        const index = start + i;
        const focused = index === cursor;
        const on = state.rolesTicked.includes(role.name);
        const label = `${safeText(role.name)}  (${safeText(role.role.profile)})`;
        lines.push([
          span(focused ? "▸ " : "  ", focused ? "accent" : undefined),
          span(on ? "[x] " : "[ ] ", on ? "ok" : "dim"),
          span(truncate(label, Math.max(1, width - 6)), focused ? "bold" : undefined),
        ]);
      });
      if (needMore) lines.push([span(truncate(`  ${roles.length - rows} more`, width), "dim")]);
    } else {
      lines.push([span(truncate(`  ${roles.length} more`, width), "dim")]);
    }
  }
  return lines.slice(0, height);
}

function summaryView(state: WizardState, data: SettingsData, width: number, height: number): Line[] {
  const lines = headingLines(state, data, width);
  // The error goes above the rows, so it is never cut off below a full screen of rows.
  if (state.error !== undefined) pushWrapped(lines, state.error, width, "err", "", 3);
  lines.push([span(truncate("Saved for all repos", width), "dim")]);
  const rows: { label: string; value: string }[] = [];
  rows.push({ label: "name", value: safeText(state.name.trim()) });
  rows.push({ label: "backend", value: safeText(state.backend) });
  if (state.backend === "custom" && state.baseUrl !== undefined) {
    rows.push({ label: "address", value: safeText(state.baseUrl) });
  }
  rows.push({ label: "model", value: safeText(state.model) });
  const plan = keyPlan(state, data);
  let keyText: string;
  if (plan.kind === "not-needed") keyText = "not needed";
  else if (plan.kind === "already-saved") keyText = "already saved";
  else if (plan.kind === "from-env") keyText = `from the environment (${safeText(plan.name)})`;
  else if (plan.kind === "entered") keyText = `entered (saved as ${safeText(plan.name)})`;
  else keyText = "enter it again";
  rows.push({ label: "key", value: keyText });
  const ctxText = state.limitText.contextWindow.trim();
  const outText = state.limitText.maxOutputTokens.trim();
  if (ctxText !== "" || outText !== "") {
    const parts: string[] = [];
    if (ctxText !== "") parts.push(`context ${safeText(ctxText)}`);
    if (outText !== "") parts.push(`output ${safeText(outText)}`);
    rows.push({ label: "limits", value: parts.join(", ") });
  }
  const ticked = data.roles.map((r) => r.name).filter((r) => state.rolesTicked.includes(r));
  if (ticked.length > 0) rows.push({ label: "roles", value: safeText(ticked.join(", ")) });
  const rowLines: Line[] = [];
  for (const row of rows) {
    const label = truncate(padRight(row.label, 8), width);
    const room = Math.max(0, width - displayWidth(label));
    if (room <= 0) {
      rowLines.push([span(label, "dim")]);
    } else {
      rowLines.push([span(label, "dim"), span(truncate(row.value, room))]);
    }
  }
  const budget = Math.max(0, height - lines.length);
  if (rowLines.length <= budget) {
    lines.push(...rowLines);
  } else if (budget > 0) {
    // The last visible line says how many rows did not fit, dimmed.
    if (budget > 1) lines.push(...rowLines.slice(0, budget - 1));
    lines.push([span(truncate(`… ${rowLines.length - Math.max(0, budget - 1)} more`, width), "dim")]);
  }
  return lines.slice(0, height);
}

function clipLine(line: Line, width: number): Line {
  if (width <= 0) return [];
  let remaining = width;
  const out: Span[] = [];
  for (const part of line) {
    if (remaining <= 0) break;
    const w = displayWidth(part.text);
    if (w <= remaining) {
      if (part.text !== "") out.push(part.style === undefined ? { text: part.text } : { text: part.text, style: part.style });
      remaining -= w;
    } else {
      const cut = truncate(part.text, remaining);
      if (cut !== "") out.push(part.style === undefined ? { text: cut } : { text: cut, style: part.style });
      break;
    }
  }
  return out;
}

export function wizardView(
  state: WizardState,
  data: SettingsData,
  size: { width: number; height: number },
): Line[] {
  const width = Math.max(1, Math.floor(size.width));
  const height = Math.max(0, Math.floor(size.height));
  if (height <= 0) return [];
  let lines: Line[] = [];
  switch (state.step) {
    case "preset":
      lines = presetView(state, data, width, height);
      break;
    case "address":
      lines = addressView(state, data, width, height);
      break;
    case "key":
      lines = keyView(state, data, width, height);
      break;
    case "model":
      lines = modelView(state, data, width, height);
      break;
    case "limits":
      lines = limitsView(state, data, width, height);
      break;
    case "name":
      lines = nameView(state, data, width, height);
      break;
    case "test":
      lines = testView(state, data, width, height);
      break;
    case "roles":
      lines = rolesView(state, data, width, height);
      break;
    case "summary":
      lines = summaryView(state, data, width, height);
      break;
  }
  return lines.slice(0, height).map((line) => clipLine(line, width));
}

// ---------------------------------------------------------------------------
// Hints
// ---------------------------------------------------------------------------

function sortHints(hints: string[]): string[] {
  return [...new Set(hints)].sort((a, b) => displayWidth(b) - displayWidth(a));
}

export function wizardHints(state: WizardState, _data: SettingsData): string[] {
  if (state.askLeave) return sortHints(["y leave  n stay", "n stay"]);
  switch (state.step) {
    case "preset":
      return sortHints([
        "up/down choose  enter choose  esc leave",
        "enter choose  esc leave",
        "esc leave",
      ]);
    case "address":
      return sortHints(["enter next  esc back", "esc back"]);
    case "key":
      if (state.keyEntering) return sortHints(["enter done  esc back", "esc back"]);
      return sortHints([
        "up/down choose  enter choose  esc back",
        "up/down choose  enter choose",
        "enter choose  esc back",
        "esc back",
      ]);
    case "model":
      if (state.modelPhase === "loading") return ["esc cancel"];
      if (state.modelPhase === "list") {
        return sortHints([
          "type to filter  up/down move  enter choose  esc back",
          "up/down move  enter choose  esc back",
          "enter choose  esc back",
          "esc back",
        ]);
      }
      return sortHints(["enter next  esc back", "esc back"]);
    case "limits":
      if (state.limitsEditing !== null) return sortHints(["enter done  esc back", "esc back"]);
      if (clamp(state.limitsCursor, 0, 2) === 2) return sortHints(["enter continue  esc back", "esc back"]);
      return sortHints(["up/down move  enter edit  esc back", "enter edit  esc back", "esc back"]);
    case "name":
      return sortHints(["enter next  esc back", "esc back"]);
    case "test":
      if (state.testPhase === "ask") {
        return sortHints(["y test  s or n skip  esc back", "s or n skip  esc back", "esc back"]);
      }
      if (state.testPhase === "running") return ["esc cancel"];
      if (testFailed(state.testResult)) {
        return sortHints([
          "enter continue anyway  t again  esc back",
          "enter continue anyway  esc back",
          "t again  esc back",
          "esc back",
        ]);
      }
      return sortHints(["enter continue  esc back", "esc back"]);
    case "roles":
      return sortHints([
        "up/down move  space tick  enter next  esc back",
        "space tick  enter next  esc back",
        "enter next  esc back",
        "esc back",
      ]);
    case "summary":
      return sortHints(["enter save  esc back", "esc back"]);
  }
}
