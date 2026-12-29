import { keyStatus } from "../helper-mcp/keys.js";
import {
  backToList,
  initialConsoleState,
  reduce as reduceConsole,
  tickTest,
  withProbeResult,
  withServers,
  type ConsoleState,
} from "../mcp-console-state.js";
import { consoleBodyLines, consoleHints, consoleStatusLine, consoleTitleLine } from "../mcp-console-view.js";
import type { Line } from "../watch-format.js";
import type { Key } from "../watch-state.js";
import type { AsyncResult, Effect, SettingsData, Tab } from "./types.js";

/**
 * The MCP servers tab: the existing `harness mcp` console, unchanged in its keys, screens and
 * wizard (including `q` to quit), wrapped in the `Tab` contract. Its effects are returned as
 * `{ type: "mcp", effect }` for the shell to run against the core.
 */

export interface McpTabState {
  console: ConsoleState;
}

function rolesOf(data: SettingsData): string[] {
  return data.roles.map((r) => r.name);
}

export const mcpTab: Tab<McpTabState> = {
  id: "mcp",
  title: "MCP servers",
  needsRepo: true,

  init(data: SettingsData): McpTabState {
    return { console: initialConsoleState(data.servers, rolesOf(data)) };
  },

  refresh(state: McpTabState, data: SettingsData): McpTabState {
    return { console: withServers(state.console, data.servers, rolesOf(data)) };
  },

  reduce(state: McpTabState, key: Key, _data: SettingsData): { state: McpTabState; effects: Effect[] } {
    // `keySet` reads the key store and environment fresh, exactly as the console always did.
    const ctx = { keySet: (name: string): boolean => keyStatus([name])[0]?.set === true };
    const result = reduceConsole(state.console, key, ctx);
    return {
      state: { console: result.state },
      effects: result.effects.map((effect) => ({ type: "mcp", effect })),
    };
  },

  receive(state: McpTabState, result: AsyncResult, _data: SettingsData): McpTabState {
    if (result.type === "probe") {
      return { console: withProbeResult(state.console, result.name, result.result) };
    }
    return state;
  },

  tick(state: McpTabState): McpTabState {
    return { console: tickTest(state.console) };
  },

  /** Tab switching is off while a wizard, key entry, test, delete, roles or offer screen is open. */
  busy(state: McpTabState): boolean {
    return state.console.screen.kind !== "list";
  },

  view(state: McpTabState, _data: SettingsData, size: { width: number; height: number }): Line[] {
    const width = Math.max(1, Math.floor(size.width));
    const height = Math.max(0, Math.floor(size.height));
    if (height <= 0) return [];
    const s = state.console;
    const lines: Line[] = [consoleTitleLine(s, width)];
    const status = consoleStatusLine(s);
    const bodyBudget = Math.max(0, height - 1 - (status === undefined ? 0 : 1));
    lines.push(...consoleBodyLines(s, width, bodyBudget));
    if (status !== undefined) lines.push(status);
    return lines.slice(0, height);
  },

  hints(state: McpTabState, _data: SettingsData): string[] {
    const hints = consoleHints(state.console);
    // The settings shell adds tab switching to the longest list hint; the shorter variants follow
    // for narrow terminals. The plain `harness mcp` print uses the console hints directly.
    if (state.console.screen.kind !== "list" || hints.length === 0) return hints;
    return [`tab next tab  ${hints[0]}`, ...hints];
  },

  clearSecrets(state: McpTabState): McpTabState {
    const screen = state.console.screen;
    if (screen.kind === "key" && screen.input !== "") {
      return { console: { ...state.console, screen: { ...screen, input: "" } } };
    }
    return state;
  },

  /** A failed effect returns to the list screen, as the old console did in showCoreError. */
  failed(state: McpTabState, _message: string, _data: SettingsData): McpTabState {
    return { console: backToList(state.console) };
  },
};
