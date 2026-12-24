import { StringDecoder } from "node:string_decoder";
import { loadConfig } from "./config.js";
import {
  listServers,
  removeServer,
  setServerRoles,
  upsertServer,
} from "./helper-mcp/config-edit.js";
import { keyStatus, launchEnv, setKey } from "./helper-mcp/keys.js";
import { probeServer, redactProbeResult, type ProbeResult } from "./helper-mcp/probe.js";
import {
  initialConsoleState,
  reduce,
  tickTest,
  withProbeResult,
  withServers,
  withStatus,
  type ConsoleServer,
  type ConsoleState,
  type Effect,
} from "./mcp-console-state.js";
import { renderConsoleView } from "./mcp-console-view.js";
import { createKeyParser } from "./watch-state.js";

const ENTER_ALT = "\x1b[?1049h";
const LEAVE_ALT = "\x1b[?1049l";
const PASTE_ON = "\x1b[?2004h";
const PASTE_OFF = "\x1b[?2004l";
const HIDE_CURSOR = "\x1b[?25l";
const SHOW_CURSOR = "\x1b[?25h";
const CURSOR_HOME = "\x1b[H";
const CLEAR_LINE = "\x1b[K";
const CLEAR_BELOW = "\x1b[J";

interface ConsoleInput {
  isTTY?: boolean;
  setRawMode?: (mode: boolean) => unknown;
  on(event: "data", listener: (chunk: Buffer | string) => void): unknown;
  off(event: "data", listener: (chunk: Buffer | string) => void): unknown;
  resume(): unknown;
  pause(): unknown;
}

interface ConsoleOutput {
  isTTY?: boolean;
  columns?: number;
  rows?: number;
  write(s: string): unknown;
  on?(event: "resize", listener: () => void): unknown;
  off?(event: "resize", listener: () => void): unknown;
}

function errorText(e: unknown): string {
  if (e instanceof Error && e.message) return e.message;
  if (typeof e === "string" && e.length > 0) return e;
  return String(e);
}

function renderPlain(output: ConsoleOutput, state: ConsoleState): void {
  const columns = typeof output.columns === "number" && Number.isFinite(output.columns) && output.columns > 0
    ? Math.floor(output.columns)
    : 80;
  const height = Math.max(8, state.servers.length + 6);
  const lines = renderConsoleView({ state, width: columns, height, color: false });
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  try {
    output.write(lines.join("\n") + "\n");
  } catch {
    /* ignore closed output */
  }
}

export async function runMcpConsole(opts: {
  repoRoot: string;
  input?: NodeJS.ReadStream;
  output?: NodeJS.WriteStream;
}): Promise<void> {
  const repoRoot = opts.repoRoot;
  const input = (opts.input ?? process.stdin) as unknown as ConsoleInput;
  const output = (opts.output ?? process.stdout) as unknown as ConsoleOutput;

  const keySet = (name: string): boolean => keyStatus([name])[0]?.set === true;

  const loadServers = (): ConsoleServer[] =>
    listServers(repoRoot).map(({ name, entry }) => ({
      name,
      entry,
      keys: keyStatus(entry.env ?? []),
    }));

  let state: ConsoleState;
  {
    let roles: string[] = [];
    let servers: ConsoleServer[] = [];
    let loadError: string | undefined;
    try {
      const cfg = loadConfig(repoRoot);
      roles = Object.keys(cfg.roles);
      servers = loadServers();
    } catch (e) {
      loadError = errorText(e);
    }
    state = initialConsoleState(servers, roles);
    if (loadError !== undefined) state = withStatus(state, "error", loadError);
  }

  const interactive = input.isTTY === true && typeof input.setRawMode === "function";
  if (!interactive) {
    renderPlain(output, state);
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

  const renderCurrent = (): void => {
    const size = sizeNow();
    const lines = renderConsoleView({
      state,
      width: size.columns,
      height: size.rows,
      color: true,
    });
    const shown = lines.slice(0, size.rows);
    safeWrite(CURSOR_HOME + shown.map((l) => l + CLEAR_LINE).join("\r\n") + CLEAR_BELOW);
  };

  const reloadData = (): string | undefined => {
    try {
      const cfg = loadConfig(repoRoot);
      const roles = Object.keys(cfg.roles);
      const servers = loadServers();
      state = withServers(state, servers, roles);
      return undefined;
    } catch (e) {
      return errorText(e);
    }
  };

  /** A core error shows in the status line, returns to the list and reloads it. */
  const showCoreError = (e: unknown): void => {
    const message = errorText(e);
    let servers: ConsoleServer[] | undefined;
    let roles: string[] | undefined;
    try {
      const cfg = loadConfig(repoRoot);
      roles = Object.keys(cfg.roles);
      servers = loadServers();
    } catch {
      /* keep the last-loaded rows */
    }
    let next: ConsoleState = { ...state, screen: { kind: "list" } };
    if (servers !== undefined) next = withServers(next, servers, roles);
    state = withStatus(next, "error", message);
  };

  let probeSeq = 0;
  const startProbe = (name: string): void => {
    const entry = state.servers.find((sv) => sv.name === name)?.entry;
    if (entry === undefined) {
      state = withStatus(
        { ...state, screen: { kind: "list" } },
        "error",
        `MCP server '${name}' not found.`,
      );
      return;
    }
    let env: NodeJS.ProcessEnv = process.env;
    try {
      const cfg = loadConfig(repoRoot);
      env = launchEnv(cfg.helper, process.env);
    } catch {
      /* fall back to the process environment */
    }
    const seq = ++probeSeq;
    const apply = (result: ProbeResult): void => {
      if (quitting || seq !== probeSeq) return;
      state = withProbeResult(state, name, result);
      try {
        renderCurrent();
      } catch (e) {
        fail(e);
      }
    };
    void probeServer(entry, env, { cwd: repoRoot }).then(apply, (e: unknown) => {
      apply(
        redactProbeResult(
          { ok: false, stage: "spawn", message: errorText(e), stderrTail: "" },
          entry,
          env,
        ),
      );
    });
  };

  const runEffects = (effects: Effect[]): boolean => {
    for (const effect of effects) {
      if (quitting) return true;
      try {
        switch (effect.type) {
          case "quit":
            requestQuit();
            break;
          case "save":
            upsertServer(repoRoot, effect.name, effect.entry, { replace: effect.replace });
            break;
          case "remove":
            removeServer(repoRoot, effect.name);
            break;
          case "setRoles":
            setServerRoles(repoRoot, effect.name, effect.roles);
            break;
          case "setKey":
            setKey(effect.name, effect.value);
            break;
          case "reload": {
            const err = reloadData();
            if (err !== undefined) {
              state = withStatus(
                { ...state, screen: { kind: "list" } },
                "error",
                err,
              );
            }
            break;
          }
          case "probe":
            startProbe(effect.name);
            break;
        }
      } catch (e) {
        showCoreError(e);
        return false;
      }
    }
    return true;
  };

  const feed = createKeyParser();
  const handleChunk = (chunk: string): void => {
    if (!chunk) return;
    const keys = feed(chunk);
    for (const key of keys) {
      if (quitting) break;
      const result = reduce(state, key, { keySet });
      state = result.state;
      const ok = runEffects(result.effects);
      if (quitting) break;
      if (!ok) break;
    }
    if (!quitting) renderCurrent();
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
    try {
      renderCurrent();
    } catch (e) {
      fail(e);
    }
  };

  let timer: NodeJS.Timeout | undefined;
  const onTick = (): void => {
    if (quitting) return;
    const next = tickTest(state);
    if (next === state) return;
    state = next;
    try {
      renderCurrent();
    } catch (e) {
      fail(e);
    }
  };

  const onSigint = (): void => {
    interrupted = true;
    requestQuit();
  };
  const onSigterm = (): void => {
    requestQuit();
  };
  const onProcessExit = (): void => {
    restoreTerminal();
  };

  let resizeAttached = false;
  try {
    process.on("SIGINT", onSigint);
    process.on("SIGTERM", onSigterm);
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
    timer = setInterval(onTick, 120);
    await quitPromise;
    if (hasFatal) throw fatal;
  } finally {
    if (timer !== undefined) clearInterval(timer);
    restoreTerminal();
    process.removeListener("SIGINT", onSigint);
    process.removeListener("SIGTERM", onSigterm);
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
    if (interrupted) process.exitCode = 130;
  }
}
