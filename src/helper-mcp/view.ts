import { listServers, type ServerEntry } from "./config-edit.js";
import { keyStatus } from "./keys.js";

export type KeyStatusRow = { name: string; set: boolean; source: "store" | "env" | null };

export type ServerRow = {
  name: string;
  commandText: string;
  rolesText: string;
  keys: KeyStatusRow[];
  cache: boolean;
};

export function commandText(entry: Pick<ServerEntry, "command" | "args">): string {
  return [entry.command, ...(entry.args ?? [])].join(" ");
}

export function rolesText(roles: string[] | undefined): string {
  return roles && roles.length > 0 ? roles.join(", ") : "all roles";
}

export function cacheEnabled(cache: ServerEntry["cache"]): boolean {
  return cache !== undefined && cache !== false;
}

/** Shared list rows for the CLI, the console and the orchestrator tools. Never includes key values. */
export function serverRows(repoRoot: string, env: NodeJS.ProcessEnv = process.env): ServerRow[] {
  return listServers(repoRoot).map(({ name, entry }) => ({
    name,
    commandText: commandText(entry),
    rolesText: rolesText(entry.roles),
    keys: keyStatus(entry.env ?? [], env),
    cache: cacheEnabled(entry.cache),
  }));
}
