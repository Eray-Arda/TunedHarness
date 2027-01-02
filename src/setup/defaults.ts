import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { writeAtomic } from "../config-editor.js";
import { harnessHome } from "../paths.js";
import type { Mode } from "../state.js";

/** What the last saved setup chose; the next new repo starts from it. Holds no key. */
export interface SetupDefaults {
  /** Role to shared model name. */
  roles: Record<string, string>;
  /** Absent until the user has saved a choice of mode in the setup. */
  mode?: Mode;
}

export function setupDefaultsFile(env: NodeJS.ProcessEnv = process.env): string {
  return join(harnessHome(env), "setup.json");
}

/** Missing or damaged: undefined. */
export function readSetupDefaults(env: NodeJS.ProcessEnv = process.env): SetupDefaults | undefined {
  let raw: { roles?: unknown; mode?: unknown } | null;
  try {
    raw = JSON.parse(readFileSync(setupDefaultsFile(env), "utf8"));
  } catch {
    return undefined;
  }
  const roles = raw?.roles;
  if (typeof roles !== "object" || roles === null || Array.isArray(roles)) return undefined;
  const mode = raw?.mode;
  return {
    roles: Object.fromEntries(Object.entries(roles).filter((e): e is [string, string] => typeof e[1] === "string")),
    ...(mode === "autonomous" || mode === "supervised" ? { mode } : {}),
  };
}

export function writeSetupDefaults(d: SetupDefaults, env: NodeJS.ProcessEnv = process.env): void {
  const file = setupDefaultsFile(env);
  mkdirSync(dirname(file), { recursive: true });
  writeAtomic(file, JSON.stringify(d, null, 2) + "\n");
}
