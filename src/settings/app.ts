import { StringDecoder } from "node:string_decoder";
import { HarnessError } from "../errors.js";
import { assertServersUnchanged } from "../helper-mcp/config-edit.js";
import { launchEnv } from "../helper-mcp/keys.js";
import { probeServer, redactProbeResult, type ProbeResult } from "../helper-mcp/probe.js";
import type { HarnessConfig, ProfileSource } from "../config.js";
import type { ModelKeySource } from "../model-keys.js";
import { truncate } from "../text.js";
import { renderLine, safeText } from "../watch-format.js";
import { createKeyParser } from "../watch-state.js";
import { runEffectSync, type EffectContext } from "./actions.js";
import { loadSettingsData } from "./data.js";
import {
  activeTabBlocked,
  clearAllSecrets,
  clearShellStatus,
  deliverToShell,
  failActiveTab,
  initialShell,
  reduceShell,
  refreshShell,
  routeResult,
  tickShell,
  viewShell,
  withShellStatus,
  type ShellState,
} from "./shell.js";
import type { McpTabState } from "./tab-mcp.js";
import type { AsyncResult, Effect, KeyRow, SettingsData, TabId } from "./types.js";

/**
 * Terminal IO for `harness settings`: raw mode, the alternate screen, bracketed paste, resize,
 * signals and uncaught errors, with the terminal restored exactly once on every way out — the same
 * protections the `harness mcp` console had. The interactive loop lives here; `mcp-console-app.ts`
 * keeps only the plain print. Drawing never throws the user out: a render error shows one line.
 */

export interface RunSettingsOptions {
  cwd: string;
  /** The tab to open; `harness mcp` opens `"mcp"`, `harness settings` opens the first. */
  tab?: TabId;
  input?: NodeJS.ReadStream;
  output?: NodeJS.WriteStream;
  /** Injected fetch for model list/test; tests inject one. */
  fetch?: typeof fetch;
}

interface SettingsInput {
  isTTY?: boolean;
  setRawMode?: (mode: boolean) => unknown;
  on(event: "data", listener: (chunk: Buffer | string) => void): unknown;
  off(event: "data", listener: (chunk: Buffer | string) => void): unknown;
  resume(): unknown;
  pause(): unknown;
}

interface SettingsOutput {
  isTTY?: boolean;
  columns?: number;
  rows?: number;
  write(s: string): unknown;
  on?(event: "resize", listener: () => void): unknown;
  off?(event: "resize", listener: () => void): unknown;
}

const ENTER_ALT = "\x1b[?1049h";
const LEAVE_ALT = "\x1b[?1049l";
const PASTE_ON = "\x1b[?2004h";
const PASTE_OFF = "\x1b[?2004l";
const HIDE_CURSOR = "\x1b[?25l";
const SHOW_CURSOR = "\x1b[?25h";
const CURSOR_HOME = "\x1b[H";
const CLEAR_LINE = "\x1b[K";
const CLEAR_BELOW = "\x1b[J";
const TICK_MS = 120;
/** While a repo tab is blocked, the data reloads about every 2 s, so a fixed file shows itself. */
const BLOCKED_RELOAD_MS = 2000;

function errorText(e: unknown): string {
  if (e instanceof Error && e.message) return e.message;
  if (typeof e === "string" && e.length > 0) return e;
  return String(e);
}

/**
 * The text of the one line drawn when rendering itself failed: control characters removed (a raw
 * escape sequence must never reach the terminal) and cut to the width.
 */
export function renderErrorText(message: string, width: number): string {
  return truncate(safeText(message), Math.max(1, width));
}

function sourceText(source: ProfileSource): string {
  if (source === "repo-override") return "this repo, overrides shared";
  if (source === "repo") return "this repo";
  return "shared";
}

function modelKeyStateText(source: ModelKeySource): string {
  switch (source) {
    case "saved": return "key saved";
    case "env": return "key from environment";
    case "env-refused": return "key in environment, not used for this address";
    case "not-needed": return "key not needed";
    case "login": return "uses your Claude login";
    case "missing": return "key missing";
  }
}

function keyRowStateText(state: KeyRow["state"]): string {
  if (state === "saved") return "saved";
  if (state === "env") return "environment";
  if (state === "env-refused") return "in environment, not used for this address";
  return "missing";
}

/** A server key's state from its status row: the store, the environment, or missing. */
function serverKeyStateText(key: { set: boolean; source: "store" | "env" | null }): string {
  if (!key.set) return "missing";
  return key.source === "store" ? "saved" : "environment";
}

/** The plain summary printed without a TTY: models, roles, servers and key states, never a value. */
function renderPlainSummary(output: SettingsOutput, data: SettingsData): void {
  const lines: string[] = [];
  lines.push("Models:");
  if (data.models.length === 0) lines.push("  (none)");
  for (const m of data.models) {
    lines.push(`  ${safeText(m.name)}  ${sourceText(m.source)}  ${modelKeyStateText(m.key)}`);
  }
  lines.push("Roles:");
  if (data.roles.length === 0) lines.push("  (none)");
  for (const r of data.roles) lines.push(`  ${safeText(r.name)}: ${safeText(r.role.profile)}`);
  lines.push("MCP servers:");
  if (data.servers.length === 0) lines.push("  (none)");
  for (const s of data.servers) {
    const keys = s.keys.length > 0
      ? s.keys.map((k) => `${safeText(k.name)}: ${serverKeyStateText(k)}`).join(", ")
      : "no keys";
    lines.push(`  ${safeText(s.name)}  ${keys}`);
  }
  lines.push("Keys:");
  if (data.keys.length === 0) lines.push("  (none)");
  for (const k of data.keys) {
    const where = k.destination !== undefined ? ` @ ${safeText(k.destination)}` : "";
    const used = k.usedBy.length > 0 ? `  used by: ${safeText(k.usedBy.join(", "))}` : "";
    lines.push(`  ${k.kind === "model" ? "model" : "MCP"}  ${safeText(k.name)}${where}  ${keyRowStateText(k.state)}${used}`);
  }
  if (data.error !== undefined) lines.push(`Error: ${safeText(data.error)}`);
  try {
    output.write(lines.join("\n") + "\n");
  } catch {
    /* ignore closed output */
  }
}

export async function runSettings(o: RunSettingsOptions): Promise<void> {
  const input = (o.input ?? process.stdin) as unknown as SettingsInput;
  const output = (o.output ?? process.stdout) as unknown as SettingsOutput;

  let data = loadSettingsData({ cwd: o.cwd, env: process.env });

  const interactive = input.isTTY === true && typeof input.setRawMode === "function";
  if (!interactive) {
    renderPlainSummary(output, data);
    return;
  }

  let quitting = false;
  let interrupted = false;
  let rawSet = false;
  let restored = false;
  let hasFatal = false;
  let fatal: unknown;
  let quitResolve!: () => void;
  const quitPromise = new Promise<void>((resolve) => {
    quitResolve = resolve;
  });

  const requestQuit = (): void => {
    if (quitting) return;
    quitting = true;
    quitResolve();
  };

  const fail = (e: unknown): void => {
    if (!hasFatal) {
      hasFatal = true;
      fatal = e;
    }
    requestQuit();
  };

  const safeWrite = (s: string): void => {
    try {
      output.write(s);
    } catch {
      /* restoring the terminal must continue */
    }
  };

  const restoreTerminal = (): void => {
    if (restored) return;
    restored = true;
    safeWrite(PASTE_OFF);
    safeWrite(SHOW_CURSOR);
    safeWrite(LEAVE_ALT);
    if (rawSet) {
      try {
        input.setRawMode?.(false);
      } catch {
        /* ignore */
      }
    }
  };

  const sizeNow = (): { columns: number; rows: number } => {
    const rawColumns = output.columns;
    const rawRows = output.rows;
    const columns = typeof rawColumns === "number" && Number.isFinite(rawColumns) && rawColumns > 0
      ? Math.floor(rawColumns)
      : 80;
    const rows = typeof rawRows === "number" && Number.isFinite(rawRows) && rawRows > 0
      ? Math.floor(rawRows)
      : 24;
    return { columns, rows };
  };

  let shellState: ShellState = initialShell(data, o.tab ?? "models");

  /** Draw the frame; a render error shows one line instead of throwing the user out. */
  const renderCurrent = (): void => {
    try {
      const size = sizeNow();
      const lines = viewShell(shellState, data, { width: size.columns, height: size.rows });
      const rendered = lines.slice(0, size.rows).map((line) => renderLine(line, size.columns, true));
      safeWrite(CURSOR_HOME + rendered.map((l) => l + CLEAR_LINE).join("\r\n") + CLEAR_BELOW);
    } catch (e) {
      try {
        const size = sizeNow();
        safeWrite(CURSOR_HOME + renderErrorText(errorText(e), size.columns - 1) + CLEAR_LINE + CLEAR_BELOW);
      } catch {
        /* closed output */
      }
    }
  };

  const reloadData = (): void => {
    data = loadSettingsData({ cwd: o.cwd, env: process.env });
    shellState = refreshShell(shellState, data);
  };

  const aborts = new Map<number, AbortController>();
  /**
   * Which tab started which asynchronous work: request ids (model list/test) and probe names.
   * Results travel to the tab that started them, even when another tab is active.
   */
  const requestTabs = new Map<number, TabId>();
  const probeTabs = new Map<string, TabId>();

  /** Running MCP server probes: name -> abort controller. A probe ends on quit, when the user
   * leaves its test screen, and when another probe starts, so its child process never outlives it. */
  const probes = new Map<string, AbortController>();
  let probeSeq = 0;
  /** When the data last reloaded because a repo tab was blocked (key press or the 2 s tick). */
  let lastBlockedReload = 0;

  const startProbe = (name: string): void => {
    const sv = data.servers.find((s) => s.name === name);
    if (sv === undefined) {
      // The server is gone (removed on disk while the test screen was open): return the tab to
      // its list with the message instead of leaving it on the running test screen forever.
      const message = `MCP server '${name}' not found.`;
      shellState = withShellStatus(shellState, "error", message);
      shellState = failActiveTab(shellState, message, data);
      renderCurrent();
      return;
    }
    let env: NodeJS.ProcessEnv = process.env;
    try {
      if (data.config !== undefined) env = launchEnv(data.config.helper, process.env);
    } catch {
      /* fall back to the process environment */
    }
    // Starting a probe ends any still-running one: only the newest result is ever used.
    for (const ctrl of probes.values()) {
      try {
        ctrl.abort();
      } catch {
        /* ignore */
      }
    }
    probes.clear();
    const seq = ++probeSeq;
    const ctrl = new AbortController();
    probes.set(name, ctrl);
    const apply = (result: ProbeResult): void => {
      // Only remove the entry when it is still this probe's own controller.
      if (probes.get(name) === ctrl) probes.delete(name);
      if (quitting || seq !== probeSeq) return;
      const tab = probeTabs.get(name) ?? "mcp";
      shellState = deliverToShell(shellState, tab, { type: "probe", name, result }, data);
      // Draw only what is visible: a result for a tab that is not active changes no visible line.
      if (tab === shellState.active) renderCurrent();
    };
    void probeServer(sv.entry, env, { cwd: data.repoRoot ?? o.cwd, signal: ctrl.signal }).then(apply, (e: unknown) => {
      apply(redactProbeResult({ ok: false, stage: "spawn", message: errorText(e), stderrTail: "" }, sv.entry, env));
    });
  };

  /** Abort probes whose test screen is gone (the user left it), so the child process ends. */
  const abortStaleProbes = (): void => {
    if (probes.size === 0) return;
    const state = shellState.tabStates.mcp as McpTabState | undefined;
    const screen = state?.console?.screen;
    const running =
      screen !== undefined && screen.kind === "test" && screen.phase === "running"
        ? screen.serverName
        : undefined;
    for (const [name, ctrl] of [...probes]) {
      if (name !== running) {
        try {
          ctrl.abort();
        } catch {
          /* ignore */
        }
        probes.delete(name);
      }
    }
  };

  const ctx: EffectContext = {
    cwd: o.cwd,
    get repoRoot(): string | undefined {
      return data.repoRoot;
    },
    get rawRepo(): unknown {
      return data.rawRepo;
    },
    env: process.env,
    get config(): HarnessConfig | undefined {
      return data.config;
    },
    fetch: o.fetch,
    deliver: (result: AsyncResult): void => {
      if (quitting) return;
      const tab = routeResult(result, requestTabs, probeTabs);
      shellState = deliverToShell(shellState, tab, result, data);
      // Draw only what is visible: a result for a tab that is not active changes no visible line.
      if (tab === shellState.active) renderCurrent();
    },
    cancel: (id: number, ctrl?: AbortController): void => {
      const registered = aborts.get(id);
      if (registered === undefined) return;
      // Only remove the entry when the registered controller is the one being cancelled: a newer
      // request that reused the id keeps running.
      if (ctrl !== undefined && registered !== ctrl) return;
      registered.abort();
      aborts.delete(id);
    },
    trackAbort: (id: number, ctrl: AbortController): void => {
      aborts.set(id, ctrl);
    },
    requestQuit,
    isQuitting: (): boolean => quitting,
    setStatus: (kind, text): void => {
      if (quitting) return; // a completion after the quit must not draw over the restored terminal
      shellState = withShellStatus(shellState, kind, text);
      renderCurrent();
    },
    reload: (): void => {
      if (quitting) return;
      reloadData();
      renderCurrent();
    },
    startProbe,
  };

  const isQuit = (effect: Effect): boolean =>
    effect.type === "quit" || (effect.type === "mcp" && effect.effect.type === "quit");

  const handleFailure = (e: unknown, saved: string[]): void => {
    const code = e instanceof HarnessError ? e.code : undefined;
    if (code === "CHANGED") {
      // Show the new value; nothing was written for the changed key. What earlier effects of the
      // list saved comes first, so a wrapped status still shows it.
      reloadData();
      const text = saved.length > 0
        ? `Saved: ${saved.join("; ")}. Then failed: The file was changed outside; nothing was written.`
        : "The file was changed outside; nothing was written.";
      shellState = withShellStatus(shellState, "error", text);
      // The tab recovers after the reload: the code lets a form return to its list with the
      // reloaded value instead of reopening the stale typed text.
      shellState = failActiveTab(shellState, text, data, code);
      return;
    }
    const message = errorText(e);
    // What was saved comes first, so a wrapped status still shows it; the failure follows.
    const text = saved.length > 0 ? `Saved: ${saved.join("; ")}. Then failed: ${message}` : message;
    reloadData();
    shellState = withShellStatus(shellState, "error", text);
    // The tab recovers after the reload: the MCP tab returns to its list screen.
    shellState = failActiveTab(shellState, message, data, code);
  };

  /** The names of the servers an effect list writes (`helper.mcpServers`). */
  function serverNamesOf(effects: Effect[]): string[] {
    const names: string[] = [];
    for (const effect of effects) {
      if (effect.type === "mcp") {
        const inner = effect.effect;
        if (inner.type === "save" || inner.type === "remove" || inner.type === "setRoles") {
          names.push(inner.name);
        }
      }
    }
    return names;
  }

  /**
   * One effect list runs in order; it stops at the first failure and says what was saved.
   * Returns false when an effect failed, so the key loop stops with the rest of the chunk.
   */
  const runEffects = (effects: Effect[]): boolean => {
    const saved: string[] = [];
    // The raw repo data the UI loaded when this list started: every server effect's `expect` is
    // checked against it, so a change on disk meanwhile is caught even after this list's own
    // writes reload the data. Servers an earlier effect of the list wrote are expected at their
    // reloaded value instead (see `serversWritten` below).
    const snapshot = data.rawRepo;
    ctx.serverSnapshot = snapshot;
    const written = new Set<string>();
    ctx.serversWritten = written;
    // Before the first write, every server the list will touch must still hold what the UI
    // loaded: a rename whose old entry changed on disk writes nothing at all, not even the new
    // one. The in-lock checks stay authoritative for what this pre-check cannot see.
    const touched = serverNamesOf(effects);
    if (touched.length > 0 && ctx.repoRoot !== undefined) {
      try {
        assertServersUnchanged(ctx.repoRoot, snapshot, touched);
      } catch (e) {
        handleFailure(e, saved);
        return false;
      }
    }
    for (const effect of effects) {
      if (quitting) return false;
      if (isQuit(effect)) {
        requestQuit();
        return false;
      }
      try {
        const done = runEffectSync(effect, ctx);
        if (done !== undefined) {
          saved.push(done);
          if (effect.type === "mcp") {
            const inner = effect.effect;
            if (inner.type === "save" || inner.type === "remove" || inner.type === "setRoles") {
              written.add(inner.name);
            }
          }
          // A later effect's expect must see what this effect wrote: refresh the data between
          // effects, so for example roles after a save in the same list do not fail as changed.
          reloadData();
        }
      } catch (e) {
        handleFailure(e, saved);
        return false;
      }
    }
    if (saved.length > 0) {
      reloadData();
      shellState = withShellStatus(
        shellState,
        "info",
        `${saved[saved.length - 1]}. Applies from the next helper.`,
      );
    }
    return true;
  };

  /** Remember which tab started each asynchronous effect, so its result travels back to it. */
  const registerIssuing = (tab: TabId, effects: Effect[]): void => {
    for (const effect of effects) {
      if (effect.type === "listModels" || effect.type === "testModel") {
        requestTabs.set(effect.id, tab);
      } else if (effect.type === "mcp" && effect.effect.type === "probe") {
        probeTabs.set(effect.effect.name, tab);
      }
    }
  };

  const feed = createKeyParser();
  const handleChunk = (chunk: string): void => {
    if (!chunk) return;
    const keys = feed(chunk);
    for (const key of keys) {
      if (quitting) break;
      shellState = clearShellStatus(shellState);
      // A blocked repo tab reloads on every key press, so a file fixed in another terminal (or
      // `harness init` run elsewhere) shows at once, on this very key.
      if (activeTabBlocked(shellState, data)) {
        reloadData();
        lastBlockedReload = Date.now();
      }
      const issuing = shellState.active;
      const result = reduceShell(shellState, key, data);
      shellState = result.state;
      registerIssuing(issuing, result.effects);
      const ok = runEffects(result.effects);
      abortStaleProbes();
      if (quitting) break;
      if (!ok) break; // as the old console did: a failed effect ends the chunk
    }
    renderCurrent();
  };

  const decoder = new StringDecoder("utf8");
  const onData = (d: Buffer | string): void => {
    try {
      const chunk = typeof d === "string" ? d : decoder.write(d);
      handleChunk(chunk);
    } catch (e) {
      fail(e);
    }
  };

  const onResize = (): void => {
    if (quitting) return;
    renderCurrent();
  };

  const onTick = (): void => {
    if (quitting) return;
    // While a repo tab is blocked, reload about every 2 s: the tab shows as soon as the file
    // becomes valid. Nothing reloads while nothing is blocked.
    if (activeTabBlocked(shellState, data)) {
      const now = Date.now();
      if (now - lastBlockedReload >= BLOCKED_RELOAD_MS) {
        lastBlockedReload = now;
        reloadData();
        renderCurrent();
      }
    }
    const next = tickShell(shellState);
    if (next === shellState) return;
    shellState = next;
    renderCurrent();
  };

  const onSigint = (): void => {
    interrupted = true;
    requestQuit();
  };
  const onSigterm = (): void => {
    requestQuit();
  };
  const onUncaught = (e: unknown): void => {
    fail(e);
  };
  const onProcessExit = (): void => {
    restoreTerminal();
  };

  let timer: NodeJS.Timeout | undefined;
  let resizeAttached = false;
  try {
    process.on("SIGINT", onSigint);
    process.on("SIGTERM", onSigterm);
    process.on("uncaughtException", onUncaught);
    process.on("exit", onProcessExit);

    input.setRawMode?.(true);
    rawSet = true;
    safeWrite(ENTER_ALT);
    safeWrite(PASTE_ON);
    safeWrite(HIDE_CURSOR);
    if (typeof output.on === "function") {
      output.on?.("resize", onResize);
      resizeAttached = true;
    }
    input.on("data", onData);
    input.resume();

    renderCurrent();
    timer = setInterval(onTick, TICK_MS);
    await quitPromise;
    if (hasFatal) throw fatal;
  } finally {
    if (timer !== undefined) clearInterval(timer);
    // Every way out clears typed secrets from every tab.
    shellState = clearAllSecrets(shellState);
    restoreTerminal();
    process.removeListener("SIGINT", onSigint);
    process.removeListener("SIGTERM", onSigterm);
    process.removeListener("uncaughtException", onUncaught);
    process.removeListener("exit", onProcessExit);
    if (resizeAttached) {
      try {
        output.off?.("resize", onResize);
      } catch {
        /* ignore */
      }
    }
    try {
      input.off("data", onData);
    } catch {
      /* ignore */
    }
    try {
      input.pause();
    } catch {
      /* ignore */
    }
    // Leaving the app aborts running work. MCP server probes end with it: their child processes
    // are terminated instead of keeping the process alive until the probe timeout.
    for (const ctrl of aborts.values()) {
      try {
        ctrl.abort();
      } catch {
        /* ignore */
      }
    }
    aborts.clear();
    for (const ctrl of probes.values()) {
      try {
        ctrl.abort();
      } catch {
        /* ignore */
      }
    }
    probes.clear();
    if (interrupted) process.exitCode = 130;
  }
}
