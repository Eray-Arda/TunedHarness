import { DEFAULT_CACHE_TTL_HOURS, isReservedMcpEnvName, type McpCacheConfig } from "./config.js";
import { parseCommandLine } from "./helper-mcp/command-line.js";
import { validServerName, type ServerEntry } from "./helper-mcp/config-edit.js";
import { PRESETS, findPreset } from "./helper-mcp/presets.js";
import type { ProbeResult } from "./helper-mcp/probe.js";
import type { Key } from "./watch-state.js";

export interface KeyStatusRow {
  name: string;
  set: boolean;
  source: "store" | "env" | null;
}

export interface ConsoleServer {
  name: string;
  entry: ServerEntry;
  keys: KeyStatusRow[];
}

export type WizardStep = "preset" | "name" | "command" | "env" | "roles" | "cache" | "confirm";

export interface WizardState {
  kind: "wizard";
  flow: "add" | "edit";
  step: WizardStep;
  /** Chosen preset when adding from a preset; absent for "Custom". */
  presetId?: string;
  /** Cursor on the preset step; `PRESETS.length` is the Custom option. */
  presetIndex: number;
  /** Name being edited (edit flow). */
  originalName?: string;
  name: string;
  command: string;
  args: string[];
  commandText: string;
  env: string[];
  envText: string;
  /** Ticked roles (all ticked means every role: `roles` is removed on save). */
  ticked: string[];
  rolesCursor: number;
  cacheOn: boolean;
  /** Existing `cache` value preserved when editing with cache still on. */
  originalCache?: ServerEntry["cache"];
  /** Cache lifetime in hours being typed; editable whenever caching is on. */
  cacheHoursText: string;
  /** False until the cache step is entered or a digit is typed; the first digit then replaces the prefilled number. */
  cacheHoursTouched: boolean;
  /** True when the cache was already a detailed config; the only case that writes {...detailed, ttlHours}. */
  hadDetailedCache: boolean;
  error?: string;
}

export interface ListScreen {
  kind: "list";
}

export interface KeyScreen {
  kind: "key";
  serverName: string;
  phase: "pick" | "input";
  names: string[];
  pickIndex: number;
  keyName?: string;
  /** Typed key value. Masked by the view and never stored after submit. */
  input: string;
  origin: "list" | "post-save";
  /** Missing keys remaining after saving a server (post-save flow). */
  queue?: string[];
  savedServerName?: string;
  error?: string;
}

export interface TestScreen {
  kind: "test";
  serverName: string;
  phase: "running" | "result";
  frame: number;
  result?: ProbeResult;
}

export interface DeleteScreen {
  kind: "delete";
  serverName: string;
}

export interface RolesScreen {
  kind: "roles";
  serverName: string;
  ticked: string[];
  cursor: number;
  error?: string;
}

export interface OfferScreen {
  kind: "offer";
  serverName: string;
}

export type ScreenState =
  | ListScreen
  | WizardState
  | KeyScreen
  | TestScreen
  | DeleteScreen
  | RolesScreen
  | OfferScreen;

export interface StatusLine {
  kind: "info" | "error";
  text: string;
}

export interface ConsoleState {
  servers: ConsoleServer[];
  roles: string[];
  selected?: string;
  screen: ScreenState;
  status?: StatusLine;
  /** Keys entered during this session (name -> true), used to pick the next missing key. */
  sessionKeys: Record<string, true>;
}

export type Effect =
  | { type: "save"; name: string; entry: ServerEntry; replace: boolean }
  | { type: "remove"; name: string }
  | { type: "setRoles"; name: string; roles: string[] | undefined }
  | { type: "setKey"; name: string; value: string }
  | { type: "probe"; name: string }
  | { type: "reload" }
  | { type: "quit" };

export interface ConsoleContext {
  /** True when `name` already has a value (key store or environment). */
  keySet: (name: string) => boolean;
}

export function initialConsoleState(
  servers: ConsoleServer[] = [],
  roles: string[] = [],
): ConsoleState {
  return {
    servers,
    roles,
    selected: servers.length > 0 ? servers[0]!.name : undefined,
    screen: { kind: "list" },
    sessionKeys: {},
  };
}

/** Replace the loaded server rows (and optionally roles), keeping a valid selection. */
export function withServers(
  s: ConsoleState,
  servers: ConsoleServer[],
  roles: string[] = s.roles,
): ConsoleState {
  const selected = s.selected !== undefined && servers.some((sv) => sv.name === s.selected)
    ? s.selected
    : servers[0]?.name;
  const next: ConsoleState = { ...s, servers, roles };
  if (selected === undefined) delete next.selected;
  else next.selected = selected;
  return next;
}

export function withStatus(
  s: ConsoleState,
  kind: StatusLine["kind"],
  text: string,
): ConsoleState {
  return { ...s, status: { kind, text } };
}

/** Apply a probe result only when the test screen is still waiting for this server. */
export function withProbeResult(s: ConsoleState, name: string, result: ProbeResult): ConsoleState {
  if (s.screen.kind !== "test") return s;
  if (s.screen.serverName !== name || s.screen.phase !== "running") return s;
  const screen: TestScreen = { ...s.screen, phase: "result", result, frame: 0 };
  return { ...s, screen };
}

/** Advance the test spinner while a probe is running. */
export function tickTest(s: ConsoleState): ConsoleState {
  if (s.screen.kind !== "test" || s.screen.phase !== "running") return s;
  const screen: TestScreen = { ...s.screen, frame: s.screen.frame + 1 };
  return { ...s, screen };
}

const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

function errorText(e: unknown): string {
  if (e instanceof Error && e.message) return e.message;
  if (typeof e === "string" && e.length > 0) return e;
  return String(e);
}

function charKey(k: Key): string | undefined {
  return k.name === "char" ? k.ch : undefined;
}

function isEnter(k: Key): boolean {
  return k.name === "enter";
}

function isEscape(k: Key): boolean {
  return k.name === "escape";
}

function backspaceText(text: string): string {
  const chars = Array.from(text);
  if (chars.length === 0) return text;
  return chars.slice(0, -1).join("");
}

function appendText(text: string, k: Key, oneLine: boolean): string | undefined {
  if (k.name === "char") return text + k.ch;
  if (k.name === "paste") {
    const pasted = oneLine ? k.text.replace(/[\r\n]+/g, " ") : k.text.replace(/[\r\n]+/g, "");
    return text + pasted;
  }
  if (k.name === "backspace") return backspaceText(text);
  return undefined;
}

function quoteArg(arg: string): string {
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(arg)) return arg;
  return `'${arg.replace(/'/g, "'\\''")}'`;
}

/** Render a command and args back into a shell-style line that `parseCommandLine` accepts. */
export function formatCommandLine(command: string, args: string[]): string {
  return [command, ...args].map(quoteArg).join(" ");
}

function selectedRoles(ticked: string[], allRoles: string[]): string[] | undefined {
  if (allRoles.length === 0) return undefined;
  const set = new Set(ticked);
  if (allRoles.every((role) => set.has(role))) return undefined;
  return allRoles.filter((role) => set.has(role));
}

function parseEnvList(text: string): { names: string[] } | { error: string } {
  const names: string[] = [];
  for (const part of text.split(",")) {
    const name = part.trim();
    if (name === "") continue;
    if (!ENV_NAME_RE.test(name)) {
      return { error: `Invalid environment variable name '${name}'.` };
    }
    if (isReservedMcpEnvName(name)) {
      return { error: `Environment variable '${name}' is reserved by the harness.` };
    }
    if (!names.includes(name)) names.push(name);
  }
  return { names };
}

function cacheOffered(w: WizardState): boolean {
  return w.env.length > 0 || (w.originalCache !== undefined && w.originalCache !== false);
}

/** The detailed `cache` config being edited, or undefined when cache is off or absent. */
function detailedCacheOf(w: WizardState): McpCacheConfig | undefined {
  const c = w.originalCache;
  return c !== undefined && c !== false && typeof c === "object" ? c : undefined;
}

/**
 * The typed cache lifetime in hours, validated against `mcpCacheSchema` (non-negative, finite).
 * Empty text or an out-of-range value is an error, not a silent fallback to the old value.
 */
function parseCacheHours(text: string): { hours?: number; error?: string } {
  const trimmed = text.trim();
  if (trimmed === "") return { error: "Cache lifetime cannot be empty; enter hours, for example 168." };
  if (!/^\d+$/.test(trimmed)) return { error: "Cache lifetime must be a whole number of hours." };
  const n = Number(trimmed);
  if (!Number.isFinite(n) || n < 0) return { error: "Cache lifetime must be zero or more." };
  return { hours: n };
}

function freshWizard(flow: "add" | "edit", allRoles: string[]): WizardState {
  return {
    kind: "wizard",
    flow,
    step: "preset",
    presetIndex: 0,
    name: "",
    command: "",
    args: [],
    commandText: "",
    env: [],
    envText: "",
    ticked: [...allRoles],
    rolesCursor: 0,
    cacheOn: false,
    cacheHoursText: String(DEFAULT_CACHE_TTL_HOURS),
    cacheHoursTouched: false,
    hadDetailedCache: false,
  };
}

function startAdd(s: ConsoleState): ConsoleState {
  const screen = freshWizard("add", s.roles);
  return { ...s, screen };
}

function startEdit(s: ConsoleState, sv: ConsoleServer): ConsoleState {
  const entry = sv.entry;
  const args = [...(entry.args ?? [])];
  const env = [...(entry.env ?? [])];
  const ticked = entry.roles !== undefined
    ? entry.roles.filter((role) => s.roles.includes(role))
    : [...s.roles];
  const screen: WizardState = {
    kind: "wizard",
    flow: "edit",
    step: "name",
    presetIndex: 0,
    originalName: sv.name,
    name: sv.name,
    command: entry.command,
    args,
    commandText: formatCommandLine(entry.command, args),
    env,
    envText: env.join(", "),
    ticked,
    rolesCursor: 0,
    originalCache: entry.cache,
    cacheOn: entry.cache !== undefined && entry.cache !== false,
    cacheHoursText: entry.cache === undefined || entry.cache === false
      ? String(DEFAULT_CACHE_TTL_HOURS)
      : String(typeof entry.cache === "object" ? entry.cache.ttlHours ?? DEFAULT_CACHE_TTL_HOURS : DEFAULT_CACHE_TTL_HOURS),
    cacheHoursTouched: false,
    hadDetailedCache: entry.cache !== undefined && entry.cache !== false && typeof entry.cache === "object",
  };
  return { ...s, screen };
}

function applyPreset(s: ConsoleState, w: WizardState, presetId: string): ConsoleState {
  const preset = findPreset(presetId);
  if (!preset) return s;
  const entry = preset.entry;
  const args = [...(entry.args ?? [])];
  const env = [...(entry.env ?? [])];
  const screen: WizardState = {
    kind: "wizard",
    flow: "add",
    step: "name",
    presetId: preset.id,
    presetIndex: w.presetIndex,
    name: preset.id,
    command: entry.command,
    args,
    commandText: formatCommandLine(entry.command, args),
    env,
    envText: env.join(", "),
    ticked: [...s.roles],
    rolesCursor: 0,
    originalCache: entry.cache,
    cacheOn: entry.cache !== undefined && entry.cache !== false,
    cacheHoursText: entry.cache === undefined || entry.cache === false
      ? String(DEFAULT_CACHE_TTL_HOURS)
      : String(typeof entry.cache === "object" ? entry.cache.ttlHours ?? DEFAULT_CACHE_TTL_HOURS : DEFAULT_CACHE_TTL_HOURS),
    cacheHoursTouched: false,
    hadDetailedCache: entry.cache !== undefined && entry.cache !== false && typeof entry.cache === "object",
  };
  return { ...s, screen };
}

function applyCustom(s: ConsoleState, w: WizardState): ConsoleState {
  const screen = freshWizard("add", s.roles);
  screen.step = "name";
  screen.presetIndex = w.presetIndex;
  return { ...s, screen };
}

function nextAfterName(w: WizardState): WizardStep {
  if (w.flow === "edit") return "command";
  return w.presetId !== undefined ? "roles" : "command";
}

function backStep(w: WizardState): WizardStep | "list" {
  switch (w.step) {
    case "preset":
      return "list";
    case "name":
      return w.flow === "edit" ? "list" : "preset";
    case "command":
      return "name";
    case "env":
      return "command";
    case "roles":
      if (w.flow === "edit" || w.presetId === undefined) return "env";
      return "name";
    case "cache":
      return "roles";
    case "confirm":
      return cacheOffered(w) ? "cache" : "roles";
    default:
      return "list";
  }
}

function wizardEditField(w: WizardState, k: Key): WizardState | undefined {
  const step = w.step;
  if (step !== "name" && step !== "command" && step !== "env") return undefined;
  const field = step === "name" ? w.name : step === "command" ? w.commandText : w.envText;
  const next = appendText(field, k, true);
  if (next === undefined) return undefined;
  if (step === "name") return { ...w, name: next, error: undefined };
  if (step === "command") return { ...w, commandText: next, error: undefined };
  return { ...w, envText: next, error: undefined };
}

function buildEntry(s: ConsoleState, w: WizardState): ServerEntry {
  const entry: ServerEntry = { command: w.command };
  if (w.args.length > 0) entry.args = [...w.args];
  if (w.env.length > 0) entry.env = [...w.env];
  const roles = selectedRoles(w.ticked, s.roles);
  if (roles !== undefined) entry.roles = roles;
  if (w.cacheOn) {
    // The cache step already blocks an empty or out-of-range lifetime; this is the last line of
    // defence so a damaged state never writes an invalid cache.
    const parsed = parseCacheHours(w.cacheHoursText);
    const hours = parsed.error !== undefined ? DEFAULT_CACHE_TTL_HOURS : parsed.hours!;
    const detailed = detailedCacheOf(w);
    if (w.hadDetailedCache && detailed !== undefined) {
      // Editing an existing detailed cache: keep per-tool lifetimes and ignored-case arguments;
      // only the lifetime in hours is edited.
      entry.cache = { ...detailed, ttlHours: hours };
    } else if (hours === DEFAULT_CACHE_TTL_HOURS) {
      // No detailed cache and the default lifetime: keep writing `cache: true`.
      entry.cache = true;
    } else {
      // A non-default lifetime with no detailed cache; cleanEntry writes only the non-empty fields.
      entry.cache = { ttlHours: hours, tools: {}, ignoreCaseArgs: [] };
    }
  }
  return entry;
}

function listSelection(s: ConsoleState, delta: number): ConsoleState {
  if (s.servers.length === 0) return s;
  const names = s.servers.map((sv) => sv.name);
  const current = s.selected === undefined ? -1 : names.indexOf(s.selected);
  const nextIdx = current < 0
    ? (delta < 0 ? names.length - 1 : 0)
    : Math.min(Math.max(current + delta, 0), names.length - 1);
  const selected = names[nextIdx];
  if (selected === s.selected) return s;
  return { ...s, selected };
}

function selectedServer(s: ConsoleState): ConsoleServer | undefined {
  if (s.selected === undefined) return undefined;
  return s.servers.find((sv) => sv.name === s.selected);
}

function moveCursor(cursor: number, count: number, delta: number): number {
  if (count <= 0) return 0;
  return Math.min(Math.max(cursor + delta, 0), count - 1);
}

function toggleTicked(ticked: string[], role: string): string[] {
  return ticked.includes(role) ? ticked.filter((r) => r !== role) : [...ticked, role];
}

function keyScreenForPick(server: ConsoleServer): KeyScreen {
  return {
    kind: "key",
    serverName: server.name,
    phase: "pick",
    names: [...(server.entry.env ?? [])],
    pickIndex: 0,
    input: "",
    origin: "list",
  };
}

function startTest(s: ConsoleState, name: string): { state: ConsoleState; effects: Effect[] } {
  const screen: TestScreen = { kind: "test", serverName: name, phase: "running", frame: 0 };
  return { state: { ...s, screen }, effects: [{ type: "probe", name }] };
}

/** Back to the list screen, keeping the selection (or `preferred` when it still exists). */
export function backToList(s: ConsoleState, preferred?: string): ConsoleState {
  const selected = preferred !== undefined && s.servers.some((sv) => sv.name === preferred)
    ? preferred
    : s.selected;
  const next: ConsoleState = { ...s, screen: { kind: "list" } };
  if (selected === undefined) delete next.selected;
  else next.selected = selected;
  return next;
}

function clearSecretInput(s: ConsoleState): ConsoleState {
  if (s.screen.kind === "key" && s.screen.input !== "") {
    return { ...s, screen: { ...s.screen, input: "" } };
  }
  return s;
}

function reduceWizard(s: ConsoleState, w: WizardState, k: Key, ctx: ConsoleContext): { state: ConsoleState; effects: Effect[] } {
  const effects: Effect[] = [];
  const ch = charKey(k);

  if (isEscape(k)) {
    const back = backStep(w);
    if (back === "list") return { state: backToList(s), effects };
    // Re-arming on entry: the first digit typed on the cache step replaces the shown number.
    return { state: { ...s, screen: { ...w, step: back, cacheHoursTouched: false, error: undefined } }, effects };
  }

  if (w.step === "preset") {
    const count = PRESETS.length + 1;
    if (k.name === "up" || ch === "k") {
      return { state: { ...s, screen: { ...w, presetIndex: moveCursor(w.presetIndex, count, -1) } }, effects };
    }
    if (k.name === "down" || ch === "j") {
      return { state: { ...s, screen: { ...w, presetIndex: moveCursor(w.presetIndex, count, 1) } }, effects };
    }
    if (isEnter(k)) {
      if (w.presetIndex < PRESETS.length) {
        return { state: applyPreset(s, w, PRESETS[w.presetIndex]!.id), effects };
      }
      return { state: applyCustom(s, w), effects };
    }
    return { state: s, effects };
  }

  if (w.step === "name") {
    if (isEnter(k)) {
      const keepingOriginal =
        w.flow === "edit" && w.originalName !== undefined && w.name === w.originalName;
      // Keep an existing name byte-for-byte (including surrounding whitespace); trim only edits/new names.
      const name = keepingOriginal ? w.originalName! : w.name.trim();
      if (!keepingOriginal && !validServerName(name)) {
        const error = `Invalid server name '${name}'. Use lowercase letters, digits, '-' and '_'; 'harness' is reserved.`;
        return { state: { ...s, screen: { ...w, error } }, effects };
      }
      const clash = s.servers.some((sv) => sv.name === name) && !keepingOriginal;
      if (clash) {
        const error = `MCP server '${name}' already exists.`;
        return { state: { ...s, screen: { ...w, error } }, effects };
      }
      const next: WizardState = {
        ...w,
        name,
        step: nextAfterName(w),
        error: undefined,
        rolesCursor: 0,
      };
      return { state: { ...s, screen: next }, effects };
    }
    const edited = wizardEditField(w, k);
    return { state: edited ? { ...s, screen: edited } : s, effects };
  }

  if (w.step === "command") {
    if (isEnter(k)) {
      try {
        const parsed = parseCommandLine(w.commandText);
        const next: WizardState = {
          ...w,
          command: parsed.command,
          args: parsed.args,
          step: "env",
          error: undefined,
        };
        return { state: { ...s, screen: next }, effects };
      } catch (e) {
        return { state: { ...s, screen: { ...w, error: errorText(e) } }, effects };
      }
    }
    const edited = wizardEditField(w, k);
    return { state: edited ? { ...s, screen: edited } : s, effects };
  }

  if (w.step === "env") {
    if (isEnter(k)) {
      const parsed = parseEnvList(w.envText);
      if ("error" in parsed) {
        return { state: { ...s, screen: { ...w, error: parsed.error } }, effects };
      }
      const next: WizardState = {
        ...w,
        env: parsed.names,
        step: "roles",
        error: undefined,
        rolesCursor: 0,
      };
      return { state: { ...s, screen: next }, effects };
    }
    const edited = wizardEditField(w, k);
    return { state: edited ? { ...s, screen: edited } : s, effects };
  }

  if (w.step === "roles") {
    if (k.name === "up" || ch === "k") {
      const cursor = moveCursor(w.rolesCursor, s.roles.length, -1);
      return { state: { ...s, screen: { ...w, rolesCursor: cursor, error: undefined } }, effects };
    }
    if (k.name === "down" || ch === "j") {
      const cursor = moveCursor(w.rolesCursor, s.roles.length, 1);
      return { state: { ...s, screen: { ...w, rolesCursor: cursor, error: undefined } }, effects };
    }
    if ((k.name === "char" && k.ch === " ") || k.name === "enter") {
      const role = s.roles[w.rolesCursor];
      if (k.name === "char" && k.ch === " " && role !== undefined) {
        return { state: { ...s, screen: { ...w, ticked: toggleTicked(w.ticked, role), error: undefined } }, effects };
      }
      if (isEnter(k)) {
        if (s.roles.length > 0 && w.ticked.length === 0) {
          return { state: { ...s, screen: { ...w, error: "Select at least one role." } }, effects };
        }
        const step: WizardStep = cacheOffered(w) ? "cache" : "confirm";
        return { state: { ...s, screen: { ...w, step, cacheHoursTouched: false, error: undefined } }, effects };
      }
    }
    return { state: s, effects };
  }

  if (w.step === "cache") {
    // The lifetime in hours is editable whenever caching is on; digits and backspace only work
    // then, so the hint line only mentions digits while they do.
    if (w.cacheOn) {
      if (k.name === "char" && /[0-9]/.test(k.ch)) {
        // The first digit typed after entering the step replaces the prefilled number.
        const next = w.cacheHoursTouched ? w.cacheHoursText + k.ch : k.ch;
        return { state: { ...s, screen: { ...w, cacheHoursText: next, cacheHoursTouched: true, error: undefined } }, effects };
      }
      if (k.name === "backspace") {
        return { state: { ...s, screen: { ...w, cacheHoursText: backspaceText(w.cacheHoursText), error: undefined } }, effects };
      }
    }
    if (k.name === "char" && k.ch === "y") {
      return { state: { ...s, screen: { ...w, cacheOn: true, error: undefined } }, effects };
    }
    if (k.name === "char" && k.ch === "n") {
      return { state: { ...s, screen: { ...w, cacheOn: false, error: undefined } }, effects };
    }
    if ((k.name === "char" && k.ch === " ") || k.name === "up" || k.name === "down") {
      return { state: { ...s, screen: { ...w, cacheOn: !w.cacheOn, error: undefined } }, effects };
    }
    if (isEnter(k)) {
      // An empty or out-of-range lifetime is an error on the step, never a silent fallback;
      // the hours only matter while caching is on.
      if (w.cacheOn) {
        const parsed = parseCacheHours(w.cacheHoursText);
        if (parsed.error !== undefined) {
          return { state: { ...s, screen: { ...w, error: parsed.error } }, effects };
        }
      }
      return { state: { ...s, screen: { ...w, step: "confirm", error: undefined } }, effects };
    }
    return { state: s, effects };
  }

  // confirm
  if (isEnter(k)) {
    const entry = buildEntry(s, w);
    const name = w.name;
    effects.push({ type: "save", name, entry, replace: w.flow === "edit" });
    if (w.flow === "edit" && w.originalName !== undefined && w.originalName !== name) {
      effects.push({ type: "remove", name: w.originalName });
    }
    effects.push({ type: "reload" });
    const missing = (entry.env ?? []).filter(
      (n) => !ctx.keySet(n) && s.sessionKeys[n] !== true,
    );
    if (missing.length > 0) {
      const screen: KeyScreen = {
        kind: "key",
        serverName: name,
        phase: "input",
        names: [...(entry.env ?? [])],
        pickIndex: 0,
        keyName: missing[0],
        input: "",
        origin: "post-save",
        queue: missing,
        savedServerName: name,
      };
      return { state: { ...s, screen }, effects };
    }
    return { state: { ...s, screen: { kind: "offer", serverName: name } }, effects };
  }
  return { state: s, effects };
}

function reduceKey(s: ConsoleState, screen: KeyScreen, k: Key, ctx: ConsoleContext): { state: ConsoleState; effects: Effect[] } {
  const effects: Effect[] = [];
  const ch = charKey(k);

  if (screen.phase === "pick") {
    if (isEscape(k)) return { state: backToList(s, screen.serverName), effects };
    if (k.name === "up" || ch === "k") {
      return {
        state: { ...s, screen: { ...screen, pickIndex: moveCursor(screen.pickIndex, screen.names.length, -1), error: undefined } },
        effects,
      };
    }
    if (k.name === "down" || ch === "j") {
      return {
        state: { ...s, screen: { ...screen, pickIndex: moveCursor(screen.pickIndex, screen.names.length, 1), error: undefined } },
        effects,
      };
    }
    if (isEnter(k)) {
      const keyName = screen.names[screen.pickIndex];
      if (keyName === undefined) return { state: s, effects };
      const next: KeyScreen = {
        ...screen,
        phase: "input",
        keyName,
        input: "",
        error: undefined,
      };
      return { state: { ...s, screen: next }, effects };
    }
    return { state: s, effects };
  }

  // input phase
  if (isEscape(k)) {
    if (screen.origin === "post-save") {
      const target = screen.savedServerName ?? screen.serverName;
      return { state: { ...s, screen: { kind: "offer", serverName: target } }, effects };
    }
    const next: KeyScreen = {
      ...screen,
      phase: "pick",
      keyName: undefined,
      input: "",
      error: undefined,
    };
    return { state: { ...s, screen: next }, effects };
  }

  const appended = appendText(screen.input, k, false);
  if (appended !== undefined) {
    return { state: { ...s, screen: { ...screen, input: appended, error: undefined } }, effects };
  }

  if (isEnter(k)) {
    const keyName = screen.keyName;
    if (keyName === undefined) return { state: s, effects };
    if (screen.input === "") {
      return { state: { ...s, screen: { ...screen, error: "Key value cannot be empty." } }, effects };
    }
    const value = screen.input;
    effects.push({ type: "setKey", name: keyName, value });
    effects.push({ type: "reload" });
    const sessionKeys: Record<string, true> = { ...s.sessionKeys, [keyName]: true };
    if (screen.origin === "post-save") {
      const target = screen.savedServerName ?? screen.serverName;
      const queue = screen.queue ?? [];
      const nextMissing = queue.find(
        (n) => n !== keyName && sessionKeys[n] !== true && !ctx.keySet(n),
      );
      if (nextMissing !== undefined) {
        const next: KeyScreen = {
          ...screen,
          phase: "input",
          keyName: nextMissing,
          input: "",
          error: undefined,
        };
        return { state: { ...s, sessionKeys, screen: next }, effects };
      }
      return { state: { ...s, sessionKeys, screen: { kind: "offer", serverName: target } }, effects };
    }
    return {
      state: withStatus(
        backToList({ ...s, sessionKeys }, screen.serverName),
        "info",
        `Key ${keyName} stored.`,
      ),
      effects,
    };
  }
  return { state: s, effects };
}

function reduceList(s: ConsoleState, k: Key): { state: ConsoleState; effects: Effect[] } {
  const effects: Effect[] = [];
  const ch = charKey(k);
  const sv = selectedServer(s);

  if (k.name === "up") return { state: listSelection(s, -1), effects };
  if (k.name === "down" || ch === "j") return { state: listSelection(s, 1), effects };

  if (ch === "a") return { state: startAdd(s), effects };
  if (ch === "q") return { state: s, effects: [{ type: "quit" }] };
  if (isEscape(k)) return { state: s, effects: [{ type: "quit" }] };
  if (sv === undefined) return { state: s, effects };

  if (ch === "t") {
    return startTest(s, sv.name);
  }
  if (ch === "e") {
    return { state: startEdit(s, sv), effects };
  }
  if (ch === "r") {
    const ticked = sv.entry.roles !== undefined
      ? sv.entry.roles.filter((role) => s.roles.includes(role))
      : [...s.roles];
    return {
      state: {
        ...s,
        screen: { kind: "roles", serverName: sv.name, ticked, cursor: 0 },
      },
      effects,
    };
  }
  if (ch === "k") {
    const names = sv.entry.env ?? [];
    if (names.length === 0) {
      return {
        state: withStatus(s, "info", `MCP server '${sv.name}' lists no keys.`),
        effects,
      };
    }
    return { state: { ...s, screen: keyScreenForPick(sv) }, effects };
  }
  if (ch === "d") {
    return { state: { ...s, screen: { kind: "delete", serverName: sv.name } }, effects };
  }
  return { state: s, effects };
}

function reduceRolesScreen(s: ConsoleState, screen: RolesScreen, k: Key): { state: ConsoleState; effects: Effect[] } {
  const effects: Effect[] = [];
  const ch = charKey(k);

  if (isEscape(k)) return { state: backToList(s, screen.serverName), effects };
  if (k.name === "up" || ch === "k") {
    return {
      state: { ...s, screen: { ...screen, cursor: moveCursor(screen.cursor, s.roles.length, -1), error: undefined } },
      effects,
    };
  }
  if (k.name === "down" || ch === "j") {
    return {
      state: { ...s, screen: { ...screen, cursor: moveCursor(screen.cursor, s.roles.length, 1), error: undefined } },
      effects,
    };
  }
  if (k.name === "char" && k.ch === " ") {
    const role = s.roles[screen.cursor];
    if (role === undefined) return { state: s, effects };
    return {
      state: { ...s, screen: { ...screen, ticked: toggleTicked(screen.ticked, role), error: undefined } },
      effects,
    };
  }
  if (isEnter(k)) {
    if (s.roles.length > 0 && screen.ticked.length === 0) {
      return { state: { ...s, screen: { ...screen, error: "Select at least one role." } }, effects };
    }
    const roles = selectedRoles(screen.ticked, s.roles);
    effects.push({ type: "setRoles", name: screen.serverName, roles });
    effects.push({ type: "reload" });
    return {
      state: withStatus(backToList(s, screen.serverName), "info", `Updated roles for ${screen.serverName}.`),
      effects,
    };
  }
  return { state: s, effects };
}

function reduceDelete(s: ConsoleState, screen: DeleteScreen, k: Key): { state: ConsoleState; effects: Effect[] } {
  if (isEscape(k)) return { state: backToList(s, screen.serverName), effects: [] };
  const ch = charKey(k);
  if (ch === "n" || ch === "N" || isEnter(k)) return { state: backToList(s, screen.serverName), effects: [] };
  if (ch === "y" || ch === "Y") {
    const idx = s.servers.findIndex((sv) => sv.name === screen.serverName);
    const neighbour = idx >= 0
      ? (s.servers[idx + 1]?.name ?? s.servers[idx - 1]?.name)
      : undefined;
    const next = backToList(s, neighbour);
    const state = withStatus(next, "info", `Removed ${screen.serverName}.`);
    return {
      state,
      effects: [{ type: "remove", name: screen.serverName }, { type: "reload" }],
    };
  }
  return { state: s, effects: [] };
}

function reduceTest(s: ConsoleState, screen: TestScreen, k: Key): { state: ConsoleState; effects: Effect[] } {
  const effects: Effect[] = [];
  const ch = charKey(k);
  if (screen.phase === "running") {
    if (isEscape(k)) return { state: backToList(s, screen.serverName), effects };
    return { state: s, effects };
  }
  if (isEscape(k) || isEnter(k) || ch === "q") {
    return { state: backToList(s, screen.serverName), effects };
  }
  if (ch === "r" || ch === "t") {
    return startTest(s, screen.serverName);
  }
  return { state: s, effects };
}

function reduceOffer(s: ConsoleState, screen: OfferScreen, k: Key): { state: ConsoleState; effects: Effect[] } {
  const effects: Effect[] = [];
  const ch = charKey(k);
  if (ch === "t" || ch === "T") {
    return startTest(s, screen.serverName);
  }
  if (isEscape(k) || isEnter(k) || ch === "q") {
    return { state: backToList(s, screen.serverName), effects };
  }
  return { state: s, effects };
}

export function reduce(
  input: ConsoleState,
  key: Key,
  ctx: ConsoleContext,
): { state: ConsoleState; effects: Effect[] } {
  if (key.name === "ctrl-c") {
    return { state: clearSecretInput(input), effects: [{ type: "quit" }] };
  }
  if (key.name === "mouse") return { state: input, effects: [] };
  const s: ConsoleState = input.status !== undefined
    ? { ...input, status: undefined }
    : input;

  switch (s.screen.kind) {
    case "list":
      return reduceList(s, key);
    case "wizard":
      return reduceWizard(s, s.screen, key, ctx);
    case "key":
      return reduceKey(s, s.screen, key, ctx);
    case "roles":
      return reduceRolesScreen(s, s.screen, key);
    case "delete":
      return reduceDelete(s, s.screen, key);
    case "test":
      return reduceTest(s, s.screen, key);
    case "offer":
      return reduceOffer(s, s.screen, key);
  }
}
