import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { harnessHome } from "./paths.js";

export type Mode = "supervised" | "autonomous";

export const HARNESS_TOOLS = [
  "dispatch", "followUp", "status", "wait", "result", "diff", "merge", "revert", "cancel", "peek", "message", "get_mode",
  "mcpList", "mcpAdd", "mcpRemove", "mcpRoles", "mcpTest",
] as const;
export const ALWAYS_ALLOWED = ["status", "wait", "result", "diff", "peek", "get_mode"] as const;

/** First 16 hex chars of sha256 of the repo's realpath. */
export function repoKey(repoRoot: string): string {
  return createHash("sha256").update(realpathSync(repoRoot)).digest("hex").slice(0, 16);
}

function stateFile(repoRoot: string): string {
  return join(harnessHome(), "state", `${repoKey(repoRoot)}.json`);
}

/** Missing, unreadable or corrupt state fails safe to supervised. */
export function getMode(repoRoot: string): Mode {
  try {
    const data = JSON.parse(readFileSync(stateFile(repoRoot), "utf8"));
    return data?.mode === "autonomous" ? "autonomous" : "supervised";
  } catch {
    return "supervised";
  }
}

export function setMode(repoRoot: string, mode: Mode): void {
  writeState(repoRoot, { mode });
}

/** Remember the mode a setup is about to set, until `setMode` is reached. The mode itself does not change. */
export function setUnfinishedMode(repoRoot: string, mode: Mode): void {
  writeState(repoRoot, { mode: getMode(repoRoot), unfinished: mode });
}

/** The mode of a setup that stopped before it was set. */
export function unfinishedMode(repoRoot: string): Mode | undefined {
  try {
    const mode = JSON.parse(readFileSync(stateFile(repoRoot), "utf8"))?.unfinished;
    return mode === "autonomous" || mode === "supervised" ? mode : undefined;
  } catch {
    return undefined;
  }
}

function writeState(repoRoot: string, state: { mode: Mode; unfinished?: Mode }): void {
  const file = stateFile(repoRoot);
  mkdirSync(join(harnessHome(), "state"), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(state) + "\n");
    renameSync(tmp, file);
  } catch (e) {
    try { unlinkSync(tmp); } catch { /* best effort cleanup */ }
    throw e;
  }
}
