import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { isReservedMcpEnvName, loadConfig } from "../config.js";
import { HarnessError } from "../errors.js";
import { repoRootOf } from "../git.js";
import { listServers, removeServer, setServerRoles, upsertServer, type ServerEntry } from "./config-edit.js";
import { keyStatus, launchEnv, setKey, unsetKey } from "./keys.js";
import { PRESETS, findPreset } from "./presets.js";
import { probeServer, type ProbeResult } from "./probe.js";
import { serverRows, type ServerRow } from "./view.js";

export type McpOut = (line: string) => void;

export interface McpListOptions {
  json?: boolean;
}

export interface McpAddOptions {
  preset?: string;
  /** Tokens after `--`: the command followed by its arguments. */
  command?: string[];
  env?: string[];
  roles?: string[];
  cache?: boolean;
  force?: boolean;
}

export interface AddEntryInput {
  preset?: string;
  command?: string;
  args?: string[];
  env?: string[];
  roles?: string[];
  cache?: boolean;
}

export type KeyInput = Readable & {
  isTTY?: boolean;
  isRaw?: boolean;
  setRawMode?(mode: boolean): unknown;
};

export type KeyOutput = Writable & { isTTY?: boolean };

export interface McpKeySetOptions {
  input?: KeyInput;
  output?: KeyOutput;
  env?: NodeJS.ProcessEnv;
}

const KEY_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Build a validated server entry from a preset or a command, shared by the CLI and the MCP tool. */
export function buildAddEntry(input: AddEntryInput): { entry: ServerEntry; presetNote?: string } {
  const hasCommand = input.command !== undefined;
  if (input.preset !== undefined && hasCommand) {
    throw new HarnessError("BAD_ARGS", "Pass either a preset or a command, not both.");
  }
  if (input.preset !== undefined) {
    const preset = findPreset(input.preset);
    if (!preset) {
      throw new HarnessError(
        "BAD_ARGS",
        `Unknown preset '${input.preset}'. Available presets: ${PRESETS.map((p) => p.id).join(", ")}.`,
      );
    }
    if (input.args !== undefined && input.args.length > 0) {
      throw new HarnessError("BAD_ARGS", "args cannot be combined with a preset; pass a command instead.");
    }
    const entry: ServerEntry = { command: preset.entry.command };
    if (preset.entry.args !== undefined) entry.args = [...preset.entry.args];
    const env = input.env !== undefined ? input.env : preset.entry.env;
    if (env !== undefined) entry.env = [...env];
    const roles = input.roles !== undefined ? input.roles : preset.entry.roles;
    if (roles !== undefined) entry.roles = [...roles];
    const cache = input.cache !== undefined ? input.cache : preset.entry.cache;
    if (cache !== undefined) entry.cache = cache;
    return { entry, presetNote: preset.note };
  }
  if (!hasCommand) {
    throw new HarnessError("BAD_ARGS", `Pass a preset (${PRESETS.map((p) => p.id).join(", ")}) or a command.`);
  }
  const command = input.command!.trim();
  if (command === "") throw new HarnessError("BAD_ARGS", "Command must not be empty.");
  const entry: ServerEntry = { command };
  if (input.args !== undefined && input.args.length > 0) entry.args = [...input.args];
  if (input.env !== undefined) entry.env = [...input.env];
  if (input.roles !== undefined) entry.roles = [...input.roles];
  if (input.cache !== undefined) entry.cache = input.cache;
  return { entry };
}

function missingKeysFor(entry: Pick<ServerEntry, "env">, env: NodeJS.ProcessEnv): string[] {
  return keyStatus(entry.env ?? [], env)
    .filter((k) => !k.set)
    .map((k) => k.name);
}

/** Replace any listed key value that a server echoed into text, so output never carries it. */
export function redactEnvValues(
  text: string,
  entry: Pick<ServerEntry, "env">,
  env: NodeJS.ProcessEnv,
): string {
  let out = text;
  for (const name of entry.env ?? []) {
    const value = env[name];
    if (value) out = out.split(value).join("[redacted]");
  }
  return out;
}

function formatKey(row: { name: string; set: boolean; source: "store" | "env" | null }): string {
  return row.set ? `${row.name}: set (${row.source})` : `${row.name}: missing`;
}

export function formatServerRow(row: ServerRow): string {
  const keys = row.keys.length > 0 ? row.keys.map(formatKey).join(", ") : "none";
  return `${row.name} | ${row.commandText} | roles: ${row.rolesText} | keys: ${keys} | cache: ${row.cache ? "on" : "off"}`;
}

export async function mcpListCmd(
  cwd: string,
  opts: McpListOptions = {},
  out: McpOut = console.log,
  env: NodeJS.ProcessEnv = process.env,
): Promise<ServerRow[]> {
  const root = repoRootOf(cwd);
  const rows = serverRows(root, env);
  if (opts.json === true) {
    out(JSON.stringify(rows, null, 2));
    return rows;
  }
  if (rows.length === 0) {
    out("No helper MCP servers configured. Add one with `harness mcp add <name> ...` or run `harness mcp`.");
    return rows;
  }
  for (const row of rows) out(formatServerRow(row));
  return rows;
}

export async function mcpAddCmd(
  cwd: string,
  name: string,
  opts: McpAddOptions = {},
  out: McpOut = console.log,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ entry: ServerEntry; missingKeys: string[] }> {
  const root = repoRootOf(cwd);
  const tokens = opts.command ?? [];
  const { entry, presetNote } = buildAddEntry({
    preset: opts.preset,
    command: tokens.length > 0 ? tokens[0] : undefined,
    args: tokens.length > 1 ? tokens.slice(1) : undefined,
    env: opts.env !== undefined && opts.env.length > 0 ? opts.env : undefined,
    roles: opts.roles !== undefined && opts.roles.length > 0 ? opts.roles : undefined,
    cache: opts.cache === true ? true : undefined,
  });
  upsertServer(root, name, entry, { replace: opts.force === true });
  const missingKeys = missingKeysFor(entry, env);

  out(`Added MCP server '${name}'.`);
  if (presetNote) out(presetNote);
  if (missingKeys.length > 0) {
    for (const key of missingKeys) out(`Missing key ${key}. Run: harness mcp key set ${key}`);
    out("Or run `harness mcp` to enter the keys interactively.");
  } else if ((entry.env ?? []).length > 0) {
    out("All required keys are set.");
  }
  out("Changes apply from the next helper launch.");
  return { entry, missingKeys };
}

export function mcpRemoveCmd(cwd: string, name: string, out: McpOut = console.log): void {
  const root = repoRootOf(cwd);
  removeServer(root, name);
  out(`Removed MCP server '${name}'. Keys stay in the harness key store.`);
  out("Changes apply from the next helper launch.");
}

export function mcpRolesCmd(
  cwd: string,
  name: string,
  roles: string[] | undefined,
  out: McpOut = console.log,
): void {
  const root = repoRootOf(cwd);
  const normalized = roles !== undefined && roles.length > 0 ? [...roles] : undefined;
  setServerRoles(root, name, normalized);
  out(
    normalized
      ? `MCP server '${name}' now applies to roles: ${normalized.join(", ")}.`
      : `MCP server '${name}' now applies to all roles.`,
  );
  out("Changes apply from the next helper launch.");
}

export async function mcpTestCmd(
  cwd: string,
  name: string,
  out: McpOut = console.log,
  env: NodeJS.ProcessEnv = process.env,
): Promise<ProbeResult> {
  const root = repoRootOf(cwd);
  const servers = listServers(root);
  const server = servers.find((s) => s.name === name);
  if (!server) throw new HarnessError("NOT_FOUND", `MCP server '${name}' not found.`);
  const cfg = loadConfig(root);
  const baseEnv = launchEnv(cfg.helper, env);
  const result = await probeServer(server.entry, baseEnv);
  if (!result.ok) {
    result.message = redactEnvValues(result.message, server.entry, baseEnv);
    result.stderrTail = redactEnvValues(result.stderrTail, server.entry, baseEnv);
  }
  if (result.ok) {
    const names = result.tools.map((t) => t.name);
    out(
      `OK ${name} (${result.ms} ms): ` +
        (names.length > 0
          ? `${names.length} tool${names.length === 1 ? "" : "s"}: ${names.join(", ")}`
          : "no tools"),
    );
  } else {
    out(`FAIL ${name} (${result.stage}): ${result.message}`);
    for (const key of result.missing ?? []) out(`Missing key ${key}. Run: harness mcp key set ${key}`);
    if (result.stderrTail.trim() !== "") {
      out("stderr:");
      for (const line of result.stderrTail.trimEnd().split(/\r?\n/)) out(line);
    }
  }
  return result;
}

function assertKeyName(name: string): void {
  if (!KEY_NAME.test(name)) {
    throw new HarnessError(
      "BAD_ARGS",
      `Invalid key name '${name}'. Use letters, digits and underscores, not starting with a digit.`,
    );
  }
  if (isReservedMcpEnvName(name)) {
    throw new HarnessError("BAD_ARGS", `Key name '${name}' is reserved by the harness and cannot be stored.`);
  }
}

function readLine(input: Readable): Promise<string> {
  return new Promise((resolve) => {
    const rl = createInterface({ input, crlfDelay: Infinity });
    let settled = false;
    const done = (line: string) => {
      if (settled) return;
      settled = true;
      rl.close();
      input.pause();
      resolve(line);
    };
    rl.once("line", (line) => done(line));
    rl.once("close", () => done(""));
  });
}

function promptHidden(name: string, input: KeyInput, output: KeyOutput): Promise<string> {
  output.write(`Value for ${name} (hidden): `);
  const wasRaw = input.isRaw === true;
  input.setRawMode?.(true);
  input.resume();
  return new Promise((resolve, reject) => {
    let value = "";
    let settled = false;
    const onData = (chunk: Buffer | string) => {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      for (const ch of text) {
        if (ch === "\r" || ch === "\n") {
          finish();
          return;
        }
        if (ch === "\u0003") {
          finish(new HarnessError("BAD_ARGS", "Cancelled."));
          return;
        }
        if (ch === "\u007f" || ch === "\b") {
          value = value.slice(0, -1);
          continue;
        }
        value += ch;
      }
    };
    const onError = (e: Error) => finish(e);
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      input.removeListener("data", onData);
      input.removeListener("error", onError);
      try {
        input.setRawMode?.(wasRaw);
      } catch {
        /* ignore */
      }
      input.pause();
      output.write("\n");
      if (err) reject(err);
      else resolve(value);
    };
    input.on("data", onData);
    input.once("error", onError);
  });
}

export async function mcpKeySetCmd(
  name: string,
  out: McpOut = console.log,
  opts: McpKeySetOptions = {},
): Promise<void> {
  assertKeyName(name);
  const env = opts.env ?? process.env;
  const input: KeyInput = opts.input ?? process.stdin;
  const output: KeyOutput = opts.output ?? process.stdout;
  const value = input.isTTY === true ? await promptHidden(name, input, output) : await readLine(input);
  setKey(name, value, env);
  out(`Key '${name}' saved to the harness key store.`);
  out("Changes apply from the next helper launch.");
}

export function mcpKeyUnsetCmd(
  name: string,
  out: McpOut = console.log,
  env: NodeJS.ProcessEnv = process.env,
): void {
  unsetKey(name, env);
  out(`Key '${name}' removed from the harness key store.`);
}
