import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { isReservedMcpEnvName, mcpEnvNames, type HarnessConfig } from "../config.js";
import { HarnessError } from "../errors.js";
import { withLockSync } from "../lock.js";
import { harnessHome } from "../paths.js";

const KEY_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Path of the harness-owned key store: `$HARNESS_HOME/secrets.env`. */
export function secretsFile(env: NodeJS.ProcessEnv = process.env): string {
  return join(harnessHome(env), "secrets.env");
}

/** Path of the lock file serializing key-store read-modify-write operations. */
export function secretsLockFile(env: NodeJS.ProcessEnv = process.env): string {
  return `${secretsFile(env)}.lock`;
}

function parseStore(text: string): Record<string, string> {
  const keys: Record<string, string> = {};
  for (const rawLine of text.split("\n")) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line === "" || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const name = line.slice(0, eq);
    if (!KEY_NAME.test(name) || isReservedMcpEnvName(name)) continue;
    keys[name] = line.slice(eq + 1);
  }
  return keys;
}

/** Stored `NAME=value` pairs; missing/unreadable file yields `{}`. Reserved names are ignored. */
export function readKeys(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  let text: string;
  try {
    text = readFileSync(secretsFile(env), "utf8");
  } catch {
    return {};
  }
  return parseStore(text);
}

function checkKeyName(name: string): void {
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

function ensureStoreDir(env: NodeJS.ProcessEnv): string {
  const dir = dirname(secretsFile(env));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  return dir;
}

function writeStore(keys: Record<string, string>, env: NodeJS.ProcessEnv): void {
  const file = secretsFile(env);
  ensureStoreDir(env);
  const text = Object.entries(keys)
    .map(([name, value]) => `${name}=${value}\n`)
    .join("");
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, text, { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, file);
  } catch (e) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      /* ignore cleanup failure */
    }
    throw e;
  }
}

/** Store a key value in `$HARNESS_HOME/secrets.env` (0600, atomic write). Never logs the value. */
export function setKey(name: string, value: string, env: NodeJS.ProcessEnv = process.env): void {
  checkKeyName(name);
  if (value === "" || /[\r\n]/.test(value)) {
    throw new HarnessError("BAD_ARGS", `Key '${name}' must have a non-empty value without newlines.`);
  }
  ensureStoreDir(env);
  withLockSync(secretsLockFile(env), () => {
    const keys = readKeys(env);
    keys[name] = value;
    writeStore(keys, env);
  });
}

/** Remove a key from the store (no-op when absent). */
export function unsetKey(name: string, env: NodeJS.ProcessEnv = process.env): void {
  checkKeyName(name);
  ensureStoreDir(env);
  withLockSync(secretsLockFile(env), () => {
    const keys = readKeys(env);
    if (!Object.hasOwn(keys, name)) return;
    delete keys[name];
    writeStore(keys, env);
  });
}

/** Presence and source of each key name: stored key, process environment, or neither. Never returns values. */
export function keyStatus(
  names: string[],
  env: NodeJS.ProcessEnv = process.env,
): { name: string; set: boolean; source: "store" | "env" | null }[] {
  const store = readKeys(env);
  return names.map((name) => {
    if (!isReservedMcpEnvName(name) && Object.hasOwn(store, name) && store[name] !== "") {
      return { name, set: true, source: "store" as const };
    }
    if (env[name]) return { name, set: true, source: "env" as const };
    return { name, set: false, source: null };
  });
}

/** `base` with non-empty stored values overlaid for names listed by any configured server (store wins over env). */
export function launchEnv(
  helper: HarnessConfig["helper"] | undefined,
  base: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...base };
  const listed = new Set(mcpEnvNames(helper));
  if (listed.size === 0) return out;
  const storeEnv = base.HARNESS_HOME ? base : process.env;
  for (const [name, value] of Object.entries(readKeys(storeEnv))) {
    if (value !== "" && listed.has(name) && !isReservedMcpEnvName(name)) out[name] = value;
  }
  return out;
}
