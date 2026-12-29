import { existsSync, readFileSync } from "node:fs";
import { basename } from "node:path";
import { parse } from "yaml";
import {
  credentialName, loadConfigWithSources, type HarnessConfig, type Profile, type ProfileSource,
} from "../config.js";
import { configFile } from "../config-editor.js";
import { repoRootOf } from "../git.js";
import { listServers } from "../helper-mcp/config-edit.js";
import { keyStatus, launchEnv, readKeys, secretsFile } from "../helper-mcp/keys.js";
import type { KeyStatusRow } from "../mcp-console-state.js";
import { destinationOf, listModelKeys, modelKeySource, type ModelKeySource } from "../model-keys.js";
import { modelsFile, readSharedProfiles } from "../shared-models.js";
import { getMode } from "../state.js";
import type { ConsoleServer } from "../mcp-console-state.js";
import type { KeyRow, ModelRow, SettingsData } from "./types.js";

/**
 * Load everything the settings tabs show, in one pass, and never throw: a missing repo, a repo
 * without a config, an invalid config, an invalid `models.yaml` or a damaged model-key store all
 * produce data plus an error line, so the tabs that can still work keep working.
 *
 * A broken repo config does not stop Models and Keys from working with the shared data; only a
 * broken `models.yaml` (or no data at all) leaves them without models. Key values are never read
 * into `SettingsData` — only names, destinations and states.
 */

export interface LoadSettingsOptions {
  cwd: string;
  env?: NodeJS.ProcessEnv;
}

function errorText(e: unknown): string {
  if (e instanceof Error && e.message) return e.message;
  if (typeof e === "string" && e.length > 0) return e;
  return String(e);
}

/** Map a model key source to the Keys tab's three states; "not-needed"/"login" need no credential row. */
function keyStateOf(source: ModelKeySource): KeyRow["state"] {
  if (source === "saved") return "saved";
  if (source === "env") return "env";
  return "missing";
}

/** Plain JS data of a YAML file, or `{}` when it is missing or unreadable. Never throws. */
function rawDoc(file: string | undefined): unknown {
  if (file === undefined) return {};
  try {
    return parse(readFileSync(file, "utf8")) ?? {};
  } catch {
    return {};
  }
}

export function loadSettingsData(o: LoadSettingsOptions): SettingsData {
  const env = o.env ?? process.env;
  const errors: string[] = [];
  // One error line for the key store, however many reads of it fail; loading never throws.
  let secretsErrorShown = false;
  const noteSecretsError = (e: unknown): void => {
    if (secretsErrorShown) return;
    secretsErrorShown = true;
    const detail = errorText(e);
    errors.push(detail === "" ? `${secretsFile(env)}: cannot be read` : `${secretsFile(env)}: ${detail}`);
  };

  // Where we are: a git repository, and whether it is a harness repo (has a config file).
  let repoRoot: string | undefined;
  try {
    repoRoot = repoRootOf(o.cwd);
  } catch {
    repoRoot = undefined;
  }
  const repoConfigFile = repoRoot !== undefined ? configFile(repoRoot) : undefined;
  const hasConfigFile = repoConfigFile !== undefined && existsSync(repoConfigFile);
  const repoName = hasConfigFile && repoRoot !== undefined ? basename(repoRoot) : undefined;

  // Shared models ($HARNESS_HOME/models.yaml). An invalid file is an error, not a crash.
  let shared: Record<string, Profile> = {};
  let sharedOk = true;
  try {
    shared = readSharedProfiles(env);
  } catch (e) {
    sharedOk = false;
    errors.push(errorText(e));
  }

  // The repo config, merged with the shared models. Skipped when the shared file is broken, so a
  // broken repo config still leaves the shared models available to the Models and Keys tabs.
  let config: HarnessConfig | undefined;
  let sources: Record<string, ProfileSource> = {};
  if (repoRoot !== undefined && hasConfigFile && sharedOk) {
    try {
      const loaded = loadConfigWithSources(repoRoot, env);
      config = loaded.config;
      sources = loaded.sources;
    } catch (e) {
      errors.push(errorText(e));
    }
  }

  // MCP servers, with their key states, only when the repo config loaded. A damaged key store
  // leaves the states "missing" and adds one error line; loading never throws.
  let servers: ConsoleServer[] = [];
  if (repoRoot !== undefined && config !== undefined) {
    try {
      servers = listServers(repoRoot).map(({ name, entry }) => {
        let keys: KeyStatusRow[];
        try {
          keys = keyStatus(entry.env ?? [], env);
        } catch (e) {
          keys = (entry.env ?? []).map((n) => ({ name: n, set: false, source: null }));
          noteSecretsError(e);
        }
        return { name, entry, keys };
      });
    } catch (e) {
      errors.push(errorText(e));
    }
  }

  // Resolve keys against the same environment a launch uses, so a stored MCP key of the same name
  // counts for a model exactly as it does in `doctor` (src/doctor.ts keyState).
  let launch: NodeJS.ProcessEnv = env;
  if (config !== undefined) {
    try {
      launch = launchEnv(config.helper, env);
    } catch (e) {
      launch = env;
      noteSecretsError(e);
    }
  }

  // Model rows, from the merged profiles (the repo config's, else the shared ones alone).
  const profiles: Record<string, Profile> = config !== undefined ? config.profiles : shared;
  const modelRows: ModelRow[] = [];
  let keysBroken = false;
  for (const [name, profile] of Object.entries(profiles)) {
    const source: ProfileSource = config !== undefined ? (sources[name] ?? "repo") : "shared";
    const roles = config !== undefined
      ? Object.entries(config.roles).filter(([, role]) => role.profile === name).map(([role]) => role)
      : [];
    let key: ModelKeySource = "missing";
    try {
      key = modelKeySource(profile, launch);
    } catch (e) {
      // A damaged model-key store leaves the state "missing" and adds one error line; never crashes.
      key = "missing";
      if (!keysBroken) {
        keysBroken = true;
        errors.push(errorText(e));
      }
    }
    modelRows.push({ name, profile, source, key, roles });
  }

  // Saved model keys, for the "not used here" rows. A damaged store adds one error line, never crashes.
  let savedModelKeys: { name: string; destination: string }[] = [];
  try {
    savedModelKeys = listModelKeys(env);
  } catch (e) {
    if (!keysBroken) {
      keysBroken = true;
      errors.push(errorText(e));
    }
  }

  const keyRows = buildKeyRows(modelRows, servers, env, savedModelKeys, noteSecretsError);

  return {
    repoRoot,
    repoName,
    error: errors.length > 0 ? errors.join("; ") : undefined,
    models: modelRows,
    roles: config !== undefined
      ? Object.entries(config.roles).map(([name, role]) => ({ name, role }))
      : [],
    servers,
    keys: keyRows,
    config,
    rawRepo: rawDoc(repoConfigFile),
    rawShared: rawDoc(modelsFile(env)),
    mode: repoRoot !== undefined ? getMode(repoRoot) : undefined,
  };
}

/**
 * One row per model credential name + destination and one per MCP variable; `usedBy` lists the
 * model or server names. Saved keys nothing here uses are listed with an empty `usedBy`. Key
 * values are never read.
 */
function buildKeyRows(
  modelRows: ModelRow[],
  servers: ConsoleServer[],
  env: NodeJS.ProcessEnv,
  savedModelKeys: { name: string; destination: string }[],
  noteSecretsError: (e: unknown) => void,
): KeyRow[] {
  const rows: KeyRow[] = [];
  const modelByKey = new Map<string, KeyRow>();
  const mcpByName = new Map<string, KeyRow>();

  for (const row of modelRows) {
    const cred = credentialName(row.profile);
    if (cred === undefined) continue;
    const destination = destinationOf(row.profile);
    const mapKey = `${cred}\u0000${destination ?? ""}`;
    let existing = modelByKey.get(mapKey);
    if (existing === undefined) {
      existing = {
        kind: "model",
        name: cred,
        ...(destination !== undefined ? { destination } : {}),
        usedBy: [],
        state: keyStateOf(row.key),
      };
      modelByKey.set(mapKey, existing);
      rows.push(existing);
    }
    if (!existing.usedBy.includes(row.name)) existing.usedBy.push(row.name);
  }

  for (const sv of servers) {
    const statusByName = new Map(sv.keys.map((k) => [k.name, k]));
    for (const name of sv.entry.env ?? []) {
      let existing = mcpByName.get(name);
      if (existing === undefined) {
        const status = statusByName.get(name);
        const state: KeyRow["state"] = status?.set
          ? (status.source === "store" ? "saved" : "env")
          : "missing";
        existing = { kind: "mcp", name, usedBy: [], state };
        mcpByName.set(name, existing);
        rows.push(existing);
      }
      if (!existing.usedBy.includes(sv.name)) existing.usedBy.push(sv.name);
    }
  }

  // Saved model keys nothing here uses; names and destinations only.
  for (const saved of savedModelKeys) {
    const used = rows.some(
      (r) => r.kind === "model" && r.name === saved.name && r.destination === saved.destination,
    );
    if (!used) {
      rows.push({ kind: "model", name: saved.name, destination: saved.destination, usedBy: [], state: "saved" });
    }
  }

  // Saved MCP keys no server lists (names only; values are never read into the data). A damaged
  // key store leaves the section out and adds one error line; loading never throws.
  let savedMcpNames: string[] = [];
  try {
    savedMcpNames = Object.keys(readKeys(env));
  } catch (e) {
    noteSecretsError(e);
  }
  for (const name of savedMcpNames) {
    if (!mcpByName.has(name)) {
      rows.push({ kind: "mcp", name, usedBy: [], state: "saved" });
    }
  }

  return rows;
}
