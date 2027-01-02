import type { Profile } from "../config.js";
import type { ListedModel } from "../model-check.js";
import { normalizeAddress } from "../model-presets.js";
import {
  CLAUDE_ALIASES, offeredModels, pickDefaultModel, profileFor, providerById, providerForProfile, type Provider,
} from "../providers.js";
import { editSecret, editText, initialPick, pickReduce, type PickList } from "../settings/fields.js";
import type { Mode } from "../state.js";
import type { Key } from "../watch-state.js";
import type {
  ProviderChoice, RoleChoice, SaveReport, SetupAnswers, SetupData, SetupEffect, SetupEvent, SetupScreen,
} from "./types.js";

/**
 * The setup's state and rules, without any IO: keys and results go in, a new state and effects come
 * out. Nothing is written before the `save` effect, and a typed key lives only in this state.
 */

/** One provider and its model list. */
export interface Catalog {
  provider: ProviderChoice;
  /** The saved model whose server was asked; absent when the provider was chosen in this run. */
  saved?: string;
  /** Id of the newest list request. */
  id: number;
  state: "loading" | "ok" | "failed";
  models: ListedModel[];
  message?: string;
  test?: { id: number; state: "running" | "ok" | "failed"; message?: string };
}

export interface SetupState {
  screen: SetupScreen;
  /** Screens Esc goes back to. Empty: Esc leaves. */
  back: SetupScreen[];
  nextId: number;
  picker: number;
  address: { text: string; error?: string; found: string[]; cursor: number; id?: number };
  keyForm: { text: string; error?: string; cursor: number };
  loadingCursor: number;
  page: number;
  forAll: number;
  /** The provider being entered; it replaces nothing until its list has arrived. */
  draft?: Catalog;
  /** The first one is where new models come from; the others only tell whether saved models still exist. */
  catalogs: Catalog[];
  pick: PickList;
  /** The role the model list is open for; absent: every role. */
  target?: string;
  roles: Record<string, RoleChoice | undefined>;
  search: boolean;
  mode: Mode;
  notice?: string;
  saving: boolean;
  report?: SaveReport;
}

export interface SetupStep { state: SetupState; effects: SetupEffect[] }
const step = (state: SetupState, ...effects: SetupEffect[]): SetupStep => ({ state, effects });

// ---------------------------------------------------------------------------
// What the screens offer
// ---------------------------------------------------------------------------

export type PageRow = { kind: "provider" | "search" | "mode" | "save" } | { kind: "role"; role: string };

export function pageRows(data: SetupData): PageRow[] {
  return [
    { kind: "provider" }, ...Object.keys(data.roles).map((role) => ({ kind: "role" as const, role })),
    { kind: "search" }, { kind: "mode" }, { kind: "save" },
  ];
}

const usableNames = (data: SetupData): string[] => Object.keys(data.saved).filter((n) => data.saved[n]!.usable);

export type LoadingChoice = { id: "retry" | "key" | "type" | "saved"; label: string };

/** What to do after a list could not be fetched; empty while it is still loading. */
export function loadingChoices(s: SetupState, data: SetupData): LoadingChoice[] {
  if (s.draft?.state !== "failed") return [];
  const custom = s.draft.provider.id === "custom";
  return [
    { id: "retry", label: "Try again" },
    { id: "key", label: custom && s.draft.provider.key.from === "none" ? "Enter a key" : "Enter another key" },
    ...(custom ? [{ id: "type" as const, label: "Type the model's name" }] : []),
    ...(usableNames(data).length > 0 ? [{ id: "saved" as const, label: "Use a saved model" }] : []),
  ];
}

export type ModelItem = { label: string } & ({ choice: RoleChoice } | { retry: true });

/** The model list: fresh models first, then saved ones. */
export function modelItems(s: SetupState, data: SetupData): ModelItem[] {
  const cat = s.catalogs[0];
  const provider = cat && providerById(cat.provider.id);
  const fresh = cat && provider ? offeredModels(provider, cat.models) : [];
  return [
    ...(cat?.state === "failed" ? [{ label: "Try getting the list again", retry: true as const }] : []),
    ...fresh.map((model) => ({
      label: model.name !== undefined && model.name !== model.id ? `${model.name}  ${model.id}` : model.id,
      choice: { kind: "new" as const, model },
    })),
    ...usableNames(data).map((name) => ({
      label: `saved: ${name}  ${data.saved[name]!.profile.model}`, choice: { kind: "saved" as const, name },
    })),
  ];
}

/** A model name may be typed only when a custom server offers no list. */
export function canTypeModel(s: SetupState): boolean {
  const cat = s.catalogs[0];
  return cat?.provider.id === "custom" && cat.state === "failed";
}

const addressOf = (p: Profile): string => `${p.backend} ${p.baseUrl ?? ""}`;

/** The list that covers a saved model, when its server was asked. */
export function catalogOf(s: SetupState, data: SetupData, name: string): Catalog | undefined {
  const profile = data.saved[name]?.profile;
  if (!profile) return undefined;
  return s.catalogs.find((c) => c.saved !== undefined && addressOf(data.saved[c.saved]!.profile) === addressOf(profile));
}

/** Roles whose saved model is not in its provider's fresh list. */
export function goneRoles(s: SetupState, data: SetupData): string[] {
  return Object.keys(data.roles).filter((role) => {
    const choice = s.roles[role];
    if (choice?.kind !== "saved") return false;
    const list = catalogOf(s, data, choice.name);
    const model = data.saved[choice.name]?.profile.model;
    return list?.state === "ok" && !list.models.some((m) => m.id === model || m.canonicalId === model);
  });
}

// ---------------------------------------------------------------------------
// Answers
// ---------------------------------------------------------------------------

/** True when a new model is the same as the saved one the role already uses. */
function sameAsSaved(provider: ProviderChoice, model: ListedModel, saved: Profile | undefined): boolean {
  const made = profileOf(provider, model);
  return saved !== undefined && made.backend === saved.backend && made.model === saved.model
    && made.baseUrl === saved.baseUrl?.replace(/\/+$/, "") && made.tokenEnv === saved.tokenEnv;
}

/** The saved form of a model of this provider. */
export function profileOf(provider: ProviderChoice, model: ListedModel): Profile {
  const profile = profileFor(providerById(provider.id)!, model, provider.baseUrl);
  return provider.tokenEnv !== undefined ? { ...profile, tokenEnv: provider.tokenEnv } : profile;
}

export function answersOf(s: SetupState, data: SetupData): SetupAnswers {
  const provider = s.catalogs[0]?.provider;
  const roles: Record<string, RoleChoice> = {};
  for (const role of Object.keys(data.roles)) {
    const choice = s.roles[role];
    if (!choice) continue;
    const current = data.roles[role];
    const unchanged = current !== undefined && (choice.kind === "saved"
      ? choice.name === current
      : provider !== undefined && sameAsSaved(provider, choice.model, data.saved[current]?.profile));
    if (data.newRepo || !unchanged) roles[role] = choice;
  }
  const newKey = provider !== undefined && ["typed", "env", "other"].includes(provider.key.from);
  const needed = newKey || Object.values(roles).some((c) => c.kind === "new");
  return {
    ...(provider && needed ? { provider } : {}),
    roles,
    ...(data.newRepo || s.search !== data.search ? { search: s.search } : {}),
    ...(data.newRepo || s.mode !== data.mode ? { mode: s.mode } : {}),
  };
}

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------

/** How a saved model's provider can be asked for its list; undefined when it offers none. */
function savedProvider(profile: Profile): ProviderChoice | undefined {
  if (profile.backend === "anthropic") return undefined;
  const known = providerForProfile(profile);
  if (known && known.id !== "custom") return { id: known.id, key: { from: "saved" } };
  if (profile.backend !== "custom" || profile.baseUrl === undefined) return undefined;
  return {
    id: "custom", baseUrl: profile.baseUrl,
    ...(profile.tokenEnv !== undefined ? { tokenEnv: profile.tokenEnv } : {}),
    key: { from: profile.tokenEnv !== undefined ? "saved" : "none" },
  };
}

/** The saved model each role starts with. */
const startRoles = (data: SetupData): SetupState["roles"] =>
  Object.fromEntries(Object.entries(data.roles).map(([role, name]) =>
    [role, name !== undefined ? { kind: "saved" as const, name } : undefined]));

export function initSetup(data: SetupData): SetupStep {
  const names = Object.values(data.roles).filter((n): n is string => n !== undefined && data.saved[n]?.usable === true);
  const state: SetupState = {
    screen: names.length > 0 ? "page" : "picker", back: [], nextId: 1,
    picker: 0, address: { text: "", found: [], cursor: 0 }, keyForm: { text: "", cursor: 0 }, loadingCursor: 0,
    page: pageRows(data).length - 1, forAll: 0, catalogs: [], pick: initialPick(),
    roles: startRoles(data), search: data.search, mode: data.unfinishedMode ?? data.mode, saving: false,
  };
  const effects: SetupEffect[] = [];
  const asked = new Set<string>();
  for (const name of names) {
    const profile = data.saved[name]!.profile;
    const provider = savedProvider(profile);
    if (!provider || asked.has(addressOf(profile))) continue;
    asked.add(addressOf(profile));
    const id = state.nextId++;
    state.catalogs.push({ provider, saved: name, id, state: "loading", models: [] });
    effects.push({ type: "listSaved", id, name });
  }
  return { state, effects };
}

// ---------------------------------------------------------------------------
// Moving between screens
// ---------------------------------------------------------------------------

const go = (s: SetupState, screen: SetupScreen): SetupState => ({ ...s, screen, back: [...s.back, s.screen], notice: undefined });
const toPage = (s: SetupState): SetupState => ({ ...s, screen: "page", back: [], notice: undefined });
/** The page after a choice for every role: nothing is left to do but Save. */
const toSave = (s: SetupState): SetupState => ({ ...toPage(s), page: Object.keys(s.roles).length + 3 });
const openModels = (s: SetupState, target?: string): SetupState => ({ ...go(s, "models"), target, pick: initialPick() });

function goBack(s: SetupState): SetupStep {
  const cancel: SetupEffect[] = s.screen === "loading" && s.draft?.state === "loading" ? [{ type: "cancel", id: s.draft.id }] : [];
  const screen = s.back.at(-1);
  if (screen === undefined) return step(s, ...cancel, { type: "quit" });
  // The key screen needs to know whose key it asks for; the address and the picker start over.
  const draft = s.screen !== "loading" || !s.draft ? s.draft
    : screen === "key" ? { ...s.draft, id: 0, state: "failed" as const } : undefined;
  return step({ ...s, screen, back: s.back.slice(0, -1), draft, keyForm: { text: "", cursor: 0 }, notice: undefined }, ...cancel);
}

/** Fetch the list of the provider being entered. */
function load(s: SetupState, provider: ProviderChoice): SetupStep {
  const id = s.nextId;
  const next = s.screen === "loading" ? s : go(s, "loading");
  return step({
    ...next, nextId: id + 1, loadingCursor: 0, keyForm: { text: "", cursor: 0 },
    draft: { provider, id, state: "loading", models: [] },
  }, { type: "list", id, provider });
}

function openKey(s: SetupState, provider: ProviderChoice, error?: string): SetupState {
  return {
    ...go(s, "key"), keyForm: { text: "", cursor: 0, error },
    draft: { provider, id: 0, state: "failed", models: [] },
  };
}

function chooseProvider(s: SetupState, p: Provider, data: SetupData): SetupStep {
  if (p.id === "claude") {
    return commit(s, data, {
      provider: { id: "claude", key: { from: "login" } }, id: 0, state: "ok", models: CLAUDE_ALIASES.map((id) => ({ id })),
    });
  }
  if (p.id === "custom") {
    const id = s.nextId;
    return step({ ...go(s, "address"), nextId: id + 1, address: { text: "", found: [], cursor: 0, id } }, { type: "findLocal", id });
  }
  if (data.keys[p.id] === "saved") return load(s, { id: p.id, key: { from: "saved" } });
  return step(openKey(s, { id: p.id, key: { from: "none" } }));
}

function chooseAddress(s: SetupState, baseUrl: string, data: SetupData): SetupStep {
  const known = usableNames(data).map((n) => data.saved[n]!.profile)
    .find((p) => p.backend === "custom" && p.tokenEnv !== undefined && p.baseUrl?.replace(/\/+$/, "") === baseUrl);
  return load(s, known
    ? { id: "custom", baseUrl, tokenEnv: known.tokenEnv, key: { from: "saved" } }
    : { id: "custom", baseUrl, key: { from: "none" } });
}

/** Use the entered provider: its default model fills every role, or the list opens once. */
function commit(s: SetupState, data: SetupData, entered: Catalog): SetupStep {
  const before = s.catalogs[0];
  const old = before?.test;
  const cancel: SetupEffect[] = old?.state === "running" ? [{ type: "cancel", id: old.id }] : [];
  const same = before?.provider.id === entered.provider.id && before.provider.baseUrl === entered.provider.baseUrl;
  // A new model is saved as the chosen provider's, so none of another provider's may stay.
  const start = startRoles(data);
  const roles = same ? s.roles
    : Object.fromEntries(Object.entries(s.roles).map(([role, c]) => [role, c?.kind === "new" ? start[role] : c]));
  const next: SetupState = {
    ...toSave(s), roles, draft: undefined, catalogs: [entered, ...s.catalogs.filter((c) => c.saved !== undefined)],
  };
  const model = pickDefaultModel(offeredModels(providerById(entered.provider.id)!, entered.models));
  if (!model) return step(openModels(next), ...cancel);
  const filled = setRoles(next, { kind: "new", model });
  return step(filled.state, ...cancel, ...filled.effects);
}

/** Put a model in one role or in all of them, and test a new provider's key with its first model. */
function setRoles(s: SetupState, choice: RoleChoice, role?: string): SetupStep {
  const roles = role !== undefined
    ? { ...s.roles, [role]: choice }
    : Object.fromEntries(Object.keys(s.roles).map((r) => [r, choice]));
  const [first, ...rest] = s.catalogs;
  if (choice.kind !== "new" || !first || first.saved !== undefined || first.test) return step({ ...s, roles });
  const id = s.nextId;
  return step(
    { ...s, roles, nextId: id + 1, catalogs: [{ ...first, test: { id, state: "running" } }, ...rest] },
    { type: "test", id, provider: first.provider, model: choice.model },
  );
}

const sameChoice = (a: RoleChoice | undefined, b: RoleChoice): boolean =>
  a?.kind === "new" ? b.kind === "new" && a.model.id === b.model.id : b.kind === "saved" && a?.name === b.name;

function chooseModel(s: SetupState, choice: RoleChoice): SetupStep {
  const set = setRoles(s.target === undefined ? toSave(s) : toPage(s), choice, s.target);
  const others = Object.entries(set.state.roles).some(([role, c]) => role !== s.target && !sameChoice(c, choice));
  if (s.target === undefined || !others) return set;
  return step({ ...go(set.state, "forAll"), forAll: 0 }, ...set.effects);
}

// ---------------------------------------------------------------------------
// Keys
// ---------------------------------------------------------------------------

/** One chunk of input. Keys after a screen change are dropped, so a paste cannot answer the next screen. */
export function reduceKeys(s: SetupState, keys: Key[], data: SetupData): SetupStep {
  let state = s;
  const effects: SetupEffect[] = [];
  for (const key of keys) {
    const r = reduceSetup(state, key, data);
    const changed = r.state.screen !== state.screen;
    state = r.state;
    effects.push(...r.effects);
    if (changed || r.effects.some((e) => e.type === "quit" || e.type === "save")) break;
  }
  return { state, effects };
}

const move = (cursor: number, key: Key, count: number): number =>
  Math.min(Math.max(cursor + (key.name === "up" ? -1 : key.name === "down" ? 1 : 0), 0), Math.max(0, count - 1));

export function reduceSetup(s: SetupState, key: Key, data: SetupData): SetupStep {
  if (key.name === "ctrl-c") return step(s, { type: "quit" });
  if (s.saving) return step(s);
  if (s.screen === "done") return step(s, ...(key.name === "enter" || key.name === "escape" ? [{ type: "quit" as const }] : []));
  if (key.name === "escape") return goBack(s);
  const arrow = key.name === "up" || key.name === "down";
  const enter = key.name === "enter";
  switch (s.screen) {
    case "picker": {
      if (arrow) return step({ ...s, picker: move(s.picker, key, data.providers.length) });
      const provider = data.providers[s.picker];
      return enter && provider ? chooseProvider(s, provider, data) : step(s);
    }
    case "address": return reduceAddress(s, key, data);
    case "key": return reduceKey(s, key, data);
    case "loading": {
      const choices = loadingChoices(s, data);
      if (arrow) return step({ ...s, loadingCursor: move(s.loadingCursor, key, choices.length) });
      const choice = enter ? choices[s.loadingCursor] : undefined;
      if (!choice || !s.draft) return step(s);
      if (choice.id === "retry") return load(s, s.draft.provider);
      if (choice.id === "key") return step(openKey(s, s.draft.provider));
      if (choice.id === "type") return commit(s, data, s.draft);
      return step(openModels(s));
    }
    case "page": return reducePage(s, key, data);
    case "models": return reduceModels(s, key, data);
    case "forAll": {
      if (arrow) return step({ ...s, forAll: move(s.forAll, key, 2) });
      if (!enter) return step(s);
      const choice = s.target !== undefined ? s.roles[s.target] : undefined;
      return s.forAll === 0 && choice ? setRoles(toPage(s), choice) : step(toPage(s));
    }
  }
}

function reduceAddress(s: SetupState, key: Key, data: SetupData): SetupStep {
  const a = s.address;
  const set = (address: Partial<SetupState["address"]>): SetupStep => step({ ...s, address: { ...a, ...address } });
  if (key.name === "up" || key.name === "down") return set({ cursor: move(a.cursor, key, a.found.length + 1) });
  if (key.name === "enter") {
    const found = a.found[a.cursor];
    if (found !== undefined) return chooseAddress(s, found, data);
    const typed = normalizeAddress(a.text);
    return "error" in typed ? set({ error: typed.error }) : chooseAddress(s, typed.baseUrl, data);
  }
  const edited = editText({ text: a.text }, key);
  return edited ? set({ text: edited.text, error: undefined, cursor: a.found.length }) : step(s);
}

/** The key found for the provider being entered, offered before pasting one. */
export function offeredKey(s: SetupState, data: SetupData): "saved" | "env" | "other" | undefined {
  return s.draft && s.draft.provider.id !== "custom" ? data.keys[s.draft.provider.id] : undefined;
}

function reduceKey(s: SetupState, key: Key, data: SetupData): SetupStep {
  const f = s.keyForm;
  const offered = offeredKey(s, data);
  const pasteRow = offered ? 1 : 0;
  if (key.name === "up" || key.name === "down") return step({ ...s, keyForm: { ...f, cursor: move(f.cursor, key, pasteRow + 1) } });
  if (key.name === "enter") {
    if (!s.draft) return step(s);
    if (offered && f.cursor === 0) return load(s, { ...s.draft.provider, key: { from: offered } });
    const value = f.text.trim();
    if (value === "") return step({ ...s, keyForm: { ...f, text: "", error: "Paste a key first." } });
    return load(s, { ...s.draft.provider, key: { from: "typed", value } });
  }
  const edited = editSecret({ text: f.text }, key);
  return step(edited ? { ...s, keyForm: { text: edited.text, cursor: pasteRow } } : s);
}

function reducePage(s: SetupState, key: Key, data: SetupData): SetupStep {
  const rows = pageRows(data);
  if (key.name === "up" || key.name === "down") return step({ ...s, page: move(s.page, key, rows.length), notice: undefined });
  const row = rows[s.page];
  if (!row || !(key.name === "enter" || (key.name === "char" && key.ch === " " && row.kind !== "save"))) return step(s);
  switch (row.kind) {
    case "provider": return step(go(s, "picker"));
    case "role": return step(s.catalogs.length > 0 || usableNames(data).length > 0 ? openModels(s, row.role) : go(s, "picker"));
    case "search": return step({ ...s, search: !s.search });
    case "mode": return step({ ...s, mode: s.mode === "autonomous" ? "supervised" : "autonomous" });
    case "save": {
      const missing = Object.keys(data.roles).find((role) => s.roles[role] === undefined);
      if (missing !== undefined) return step({ ...s, notice: `Choose a model for ${missing} first.` });
      return step({ ...s, saving: true, notice: undefined }, { type: "save", answers: answersOf(s, data) });
    }
  }
}

function reduceModels(s: SetupState, key: Key, data: SetupData): SetupStep {
  const items = modelItems(s, data);
  const r = pickReduce(s.pick, key, items.map((i) => i.label));
  const item = r.chosen !== undefined ? items.find((i) => i.label === r.chosen) : undefined;
  const typed = s.pick.filter.trim();
  if (key.name === "enter" && !item && typed !== "" && canTypeModel(s)) {
    return chooseModel(s, { kind: "new", model: { id: typed } });
  }
  if (!item) return step({ ...s, pick: r.pick });
  if ("choice" in item) return chooseModel(s, item.choice);
  const [first, ...rest] = s.catalogs;
  const id = s.nextId;
  return step(
    { ...s, nextId: id + 1, catalogs: [{ ...first!, id, state: "loading", message: undefined }, ...rest] },
    first!.saved !== undefined ? { type: "listSaved", id, name: first!.saved } : { type: "list", id, provider: first!.provider },
  );
}

// ---------------------------------------------------------------------------
// Results
// ---------------------------------------------------------------------------

/** A result for anything but the newest matching request returns the very same state. */
export function receiveSetup(s: SetupState, e: SetupEvent, data: SetupData): SetupStep {
  switch (e.type) {
    case "saved": return step({ ...s, screen: "done", back: [], saving: false, report: e.report });
    case "local": {
      if (e.id !== s.address.id || s.screen !== "address") return step(s);
      const cursor = s.address.text === "" ? 0 : e.addresses.length;
      return step({ ...s, address: { ...s.address, found: e.addresses, cursor } });
    }
    case "models": {
      const list = e.result.ok
        ? { state: "ok" as const, models: e.result.models, message: undefined }
        : { state: "failed" as const, models: [], message: e.result.message };
      if (s.draft?.state === "loading" && s.draft.id === e.id) {
        const draft: Catalog = { ...s.draft, ...list };
        if (draft.state === "failed") return step({ ...s, draft });
        if (offeredModels(providerById(draft.provider.id)!, draft.models).length > 0) return commit(s, data, draft);
        return step({ ...s, draft: { ...draft, state: "failed", message: "The list has no usable models." } });
      }
      if (!s.catalogs.some((c) => c.id === e.id && c.state === "loading")) return step(s);
      const next = { ...s, catalogs: s.catalogs.map((c) => (c.id === e.id ? { ...c, ...list } : c)) };
      // Lead an untouched page to the first row that needs another model.
      const gone = goneRoles(next, data)[0];
      const untouched = s.screen === "page" && !s.saving && s.page === pageRows(data).length - 1;
      return step(gone !== undefined && untouched ? { ...next, page: 1 + Object.keys(data.roles).indexOf(gone) } : next);
    }
    case "tested": {
      const [first, ...rest] = s.catalogs;
      if (!first?.test || first.test.id !== e.id) return step(s);
      const failed = e.result.steps.find((x) => !x.ok);
      const message = failed ? failed.detail ?? `failed at: ${failed.step}` : undefined;
      const test = { id: e.id, state: failed ? "failed" as const : "ok" as const, message };
      const next = { ...s, catalogs: [{ ...first, test }, ...rest] };
      // Interrupting another screen would lose what the user is doing there; the page row still says it.
      if (failed?.step !== "key" || first.provider.id === "claude" || s.screen !== "page" || s.saving) return step(next);
      return step(openKey(next, first.provider, message));
    }
  }
}

/** Remove every typed key. Called on the way out. */
export function clearSetupSecrets(s: SetupState): SetupState {
  const clear = (c: Catalog): Catalog =>
    c.provider.key.from === "typed" ? { ...c, provider: { ...c.provider, key: { from: "none" } } } : c;
  return {
    ...s, keyForm: { text: "", cursor: 0 }, catalogs: s.catalogs.map(clear), draft: s.draft && clear(s.draft),
  };
}
