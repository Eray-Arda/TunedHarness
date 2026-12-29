import { loadConfig } from "./config.js";
import { listServers } from "./helper-mcp/config-edit.js";
import { keyStatus } from "./helper-mcp/keys.js";
import {
  initialConsoleState,
  withStatus,
  type ConsoleServer,
  type ConsoleState,
} from "./mcp-console-state.js";
import { renderConsoleView } from "./mcp-console-view.js";

/**
 * The plain (non-interactive) print of the MCP server list. The interactive console loop moved to
 * `src/settings/app.ts` (`harness mcp` on a TTY opens the settings screen on the MCP tab); this
 * file keeps only what `harness mcp` and friends print without a terminal.
 */

interface ConsoleOutput {
  isTTY?: boolean;
  columns?: number;
  rows?: number;
  write(s: string): unknown;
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
  const output = (opts.output ?? process.stdout) as unknown as ConsoleOutput;

  const loadServers = (): ConsoleServer[] =>
    listServers(repoRoot).map(({ name, entry }) => ({
      name,
      entry,
      keys: keyStatus(entry.env ?? []),
    }));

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
  let state: ConsoleState = initialConsoleState(servers, roles);
  if (loadError !== undefined) state = withStatus(state, "error", loadError);
  renderPlain(output, state);
}
