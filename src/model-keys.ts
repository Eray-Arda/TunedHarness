import { chmodSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { credentialName, NO_KEY_TOKEN, type Profile } from "./config.js";
import { writeAtomic } from "./config-editor.js";
import { HarnessError } from "./errors.js";
import { withLockSync } from "./lock.js";
import { harnessHome } from "./paths.js";
import { readSharedProfiles } from "./shared-models.js";

/** A saved model key without its value: the credential variable name and the server it belongs to. */
export interface SavedModelKey { name: string; destination: string }

/**
 * Where a profile's key comes from: the saved store, the environment, no key needed, or the Claude
 * login. "env-refused" means the variable is set but may not be sent to this address (see
 * `envKeyAllowed`), so the model has no usable key.
 */
export type ModelKeySource = "saved" | "env" | "env-refused" | "not-needed" | "login" | "missing";

interface StoreEntry { name: string; destination: string; value: string }

/** Path of the model key store: `$HARNESS_HOME/model-keys.json`. */
export function modelKeysFile(env: NodeJS.ProcessEnv = process.env): string {
  return join(harnessHome(env), "model-keys.json");
}

/** Lock file serializing model-key store read-modify-write operations. */
function modelKeysLockFile(env: NodeJS.ProcessEnv): string {
  return `${modelKeysFile(env)}.lock`;
}

/**
 * The server a saved key belongs to: the backend name for the fixed-address backends, the origin
 * (scheme, host, port) of `baseUrl` for `custom` and http(s) addresses only, and undefined for
 * `anthropic` or an unusable address. An undefined destination never matches a saved key.
 */
export function destinationOf(profile: Pick<Profile, "backend" | "baseUrl">): string | undefined {
  if (profile.backend === "opencode-go" || profile.backend === "deepseek") return profile.backend;
  if (profile.backend !== "custom" || !profile.baseUrl) return undefined;
  let url: URL;
  try {
    url = new URL(profile.baseUrl);
  } catch {
    return undefined;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
  return url.origin;
}

function badKeys(file: string, reason: string): HarnessError {
  // The message names the file only: store contents and parse errors quoting them never appear.
  return new HarnessError("BAD_KEYS", `${file}: ${reason}`);
}

/** Read and validate the store. Only a missing file means "no keys"; anything else is BAD_KEYS. */
function readStore(env: NodeJS.ProcessEnv): StoreEntry[] {
  const file = modelKeysFile(env);
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw badKeys(file, "cannot be read");
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw badKeys(file, "invalid model key store");
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw badKeys(file, "invalid model key store");
  }
  const { version, keys } = raw as { version?: unknown; keys?: unknown };
  if (version !== 1 || !Array.isArray(keys)) {
    throw badKeys(file, "invalid model key store");
  }
  const entries: StoreEntry[] = [];
  for (const entry of keys) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      throw badKeys(file, "invalid model key store");
    }
    const { name, destination, value } = entry as { name?: unknown; destination?: unknown; value?: unknown };
    if (typeof name !== "string" || typeof destination !== "string" || typeof value !== "string") {
      throw badKeys(file, "invalid model key store");
    }
    entries.push({ name, destination, value });
  }
  return entries;
}

/** Saved model keys with their names and destinations only; values are never returned. */
export function listModelKeys(env: NodeJS.ProcessEnv = process.env): SavedModelKey[] {
  return readStore(env).map(({ name, destination }) => ({ name, destination }));
}

function ensureStoreDir(env: NodeJS.ProcessEnv): void {
  const dir = dirname(modelKeysFile(env));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
}

function writeStore(entries: StoreEntry[], env: NodeJS.ProcessEnv): void {
  const file = modelKeysFile(env);
  ensureStoreDir(env);
  const text = JSON.stringify({ version: 1, keys: entries }, null, 2) + "\n";
  // Write beside the real file (following a symlink) at 0600; writeAtomic removes its temp file on failure.
  writeAtomic(file, text, 0o600);
}

/**
 * Save a model key value bound to its name and destination, replacing any earlier value for the
 * same pair. The file is 0600 in a 0700 directory and is replaced atomically under a lock.
 * The value is never logged or returned.
 */
export function saveModelKey(key: SavedModelKey, value: string, env: NodeJS.ProcessEnv = process.env): void {
  if (key.name === "" || key.destination === "") {
    throw new HarnessError("BAD_ARGS", "A model key needs a non-empty name and destination.");
  }
  if (value === "" || /[\r\n]/.test(value)) {
    throw new HarnessError("BAD_ARGS", `Model key '${key.name}' must have a non-empty value without newlines.`);
  }
  ensureStoreDir(env);
  withLockSync(modelKeysLockFile(env), () => {
    const entries = readStore(env);
    const at = entries.findIndex((e) => e.name === key.name && e.destination === key.destination);
    const next = at >= 0
      ? entries.map((e, i) => (i === at ? { ...e, value } : e))
      : [...entries, { name: key.name, destination: key.destination, value }];
    writeStore(next, env);
  });
}

/** Remove the saved key for this name and destination (no-op when absent). */
export function deleteModelKey(key: SavedModelKey, env: NodeJS.ProcessEnv = process.env): void {
  ensureStoreDir(env);
  withLockSync(modelKeysLockFile(env), () => {
    const entries = readStore(env);
    const next = entries.filter((e) => !(e.name === key.name && e.destination === key.destination));
    if (next.length === entries.length) return;
    writeStore(next, env);
  });
}

/**
 * True when the user, not a repo's config, decided that this profile's variable goes to this
 * profile's server. A repo's `.harness/config.yaml` can name any variable and any address, so an
 * environment variable is a model key only for:
 * - `opencode-go`, whose address and variable (OPENCODE_API_KEY) are fixed;
 * - `deepseek`, whose address is fixed, with DEEPSEEK_API_KEY;
 * - a variable and destination that one shared model in the user's own `models.yaml` has together.
 * An unreadable or invalid `models.yaml` allows nothing. This is the only place that decides it.
 */
export function envKeyAllowed(profile: Profile, env: NodeJS.ProcessEnv = process.env): boolean {
  if (profile.backend === "opencode-go") return true;
  const name = credentialName(profile);
  const destination = destinationOf(profile);
  if (name === undefined || destination === undefined) return false;
  if (profile.backend === "deepseek" && name === "DEEPSEEK_API_KEY") return true;
  let shared: Record<string, Profile>;
  try {
    shared = readSharedProfiles(env);
  } catch {
    return false;
  }
  return Object.values(shared).some((p) => credentialName(p) === name && destinationOf(p) === destination);
}

/** The value of the profile's environment variable, only when it may be used for this profile's server. */
export function envModelKey(profile: Profile, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const name = credentialName(profile);
  if (name === undefined || !env[name]) return undefined;
  return envKeyAllowed(profile, env) ? env[name] : undefined;
}

/**
 * Why the profile's variable is set but not used, or undefined when it is unset or allowed. Names
 * the variable and the destination (never a value, nor the user info of an address).
 */
export function envKeyRefusal(profile: Profile, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const name = credentialName(profile);
  if (name === undefined || !env[name] || envKeyAllowed(profile, env)) return undefined;
  return `${name} is set in the environment but was not sent to ${destinationOf(profile) ?? "this model's address, which is not valid"}`;
}

/** The launch error for a profile whose key is needed but not available: refused, or simply missing. */
export function modelKeyError(profileName: string, profile: Profile, env: NodeJS.ProcessEnv): HarnessError {
  const refusal = envKeyRefusal(profile, env);
  if (refusal !== undefined) {
    return new HarnessError(
      "TOKEN_REFUSED",
      `Profile '${profileName}': ${refusal}, because a repo's config alone may not decide where a key goes. ` +
        "If you trust this address, save the key for it with `harness settings`, or add the model to your shared models.",
    );
  }
  return new HarnessError(
    "MISSING_TOKEN",
    `Profile '${profileName}' needs the environment variable ${credentialName(profile)} to be set, or save the key with \`harness settings\`.`,
  );
}

/**
 * Resolve the key value for a profile: the saved key when its name and destination both match,
 * else the environment variable when the user allows it for this server (`envKeyAllowed`), else
 * `NO_KEY_TOKEN` when the server needs no key. `anthropic` has no stored key: it resolves to
 * undefined and its source is "login".
 */
export function resolveModelKey(profile: Profile, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const name = credentialName(profile);
  if (name === undefined) return profile.backend === "anthropic" ? undefined : NO_KEY_TOKEN;
  const destination = destinationOf(profile);
  if (destination !== undefined) {
    for (const entry of readStore(env)) {
      if (entry.name === name && entry.destination === destination && entry.value !== "") return entry.value;
    }
  }
  return envModelKey(profile, env);
}

/** Where the profile's key comes from; never exposes a value. */
export function modelKeySource(profile: Profile, env: NodeJS.ProcessEnv = process.env): ModelKeySource {
  const name = credentialName(profile);
  if (name === undefined) return profile.backend === "anthropic" ? "login" : "not-needed";
  const destination = destinationOf(profile);
  if (destination !== undefined
    && readStore(env).some((e) => e.name === name && e.destination === destination && e.value !== "")) {
    return "saved";
  }
  if (!env[name]) return "missing";
  return envKeyAllowed(profile, env) ? "env" : "env-refused";
}
