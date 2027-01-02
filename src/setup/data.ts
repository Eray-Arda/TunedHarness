import { existsSync } from "node:fs";
import { basename, join } from "node:path";
import { credentialName, loadConfigWithSources, type Profile } from "../config.js";
import { destinationOf, listModelKeys, modelKeySource, resolveModelKey } from "../model-keys.js";
import { PROVIDERS, profileFor, providerById, providerForProfile, visibleProviders, type ProviderId } from "../providers.js";
import { readSharedProfiles } from "../shared-models.js";
import { getMode } from "../state.js";
import { readSetupDefaults } from "./defaults.js";
import { profileOf } from "./state.js";
import type { ProviderChoice, SavedModel, SetupData } from "./types.js";

/** Reads what the setup starts from. It sends nothing: whether a key works is only known later. */

/** Backends and providers of one company, whose key is the same. */
const SAME_COMPANY: Partial<Record<ProviderId, Profile>> = {
  "opencode-go": { ...profileFor(providerById("opencode-zen")!, { id: "-" }) },
  "opencode-zen": { backend: "opencode-go", model: "-" },
  deepseek: { backend: "deepseek", model: "-", tokenEnv: "DEEPSEEK_API_KEY" },
};

/** Where a key for each provider can come from; never a value. */
function foundKeys(env: NodeJS.ProcessEnv): SetupData["keys"] {
  const saved = listModelKeys(env);
  const holds = (p: Profile): boolean =>
    saved.some((k) => k.name === credentialName(p) && k.destination === destinationOf(p));
  const keys: SetupData["keys"] = {};
  for (const provider of PROVIDERS) {
    if (provider.tokenEnv === undefined) continue;
    const sibling = SAME_COMPANY[provider.id];
    if (holds(profileFor(provider, { id: "-" }))) keys[provider.id] = "saved";
    else if (env[provider.tokenEnv]) keys[provider.id] = "env";
    else if (sibling && holds(sibling)) keys[provider.id] = "other";
  }
  return keys;
}

/** The key value this choice brings; undefined when a saved key, a login or no key is used. */
export function keyValue(p: ProviderChoice, env: NodeJS.ProcessEnv): string | undefined {
  switch (p.key.from) {
    case "typed": return p.key.value;
    case "env": return env[providerById(p.id)?.tokenEnv ?? ""];
    case "other": {
      const sibling = SAME_COMPANY[p.id];
      return sibling && resolveModelKey(sibling, env);
    }
    default: return undefined;
  }
}

export function loadSetupData(root: string, env: NodeJS.ProcessEnv = process.env): SetupData {
  const shared = readSharedProfiles(env);
  const newRepo = !existsSync(join(root, ".harness", "config.yaml"));
  const loaded = newRepo ? undefined : loadConfigWithSources(root, env);
  const saved: Record<string, SavedModel> = {};
  for (const [name, profile] of Object.entries(loaded?.config.profiles ?? shared)) {
    const source = modelKeySource(profile, env);
    const works = ["saved", "env", "login", "not-needed"].includes(source);
    // A repo's config may name any server. One that this computer does not know from the provider table,
    // a shared model or a key the user saved for it is never contacted.
    const fromRepo = loaded !== undefined && loaded.sources[name] !== "shared";
    const known = !fromRepo || source === "saved" || profile.backend === "deepseek" || providerForProfile(profile) !== undefined
      || Object.values(shared).some((s) => s.backend === profile.backend && s.baseUrl === profile.baseUrl);
    saved[name] = { profile, usable: works && known, ...(known ? {} : { unchecked: true }) };
  }
  const defaults = readSetupDefaults(env);
  const first = Object.keys(shared)[0];
  const startingModel = (role: string): string | undefined => {
    const exists = (name: string | undefined): name is string => name !== undefined && Object.hasOwn(shared, name);
    return [defaults?.roles[role], defaults?.roles.coder].find(exists) ?? first;
  };
  const configured = Object.entries(loaded?.config.roles ?? {}).map(([role, r]) => [role, r.profile] as const);
  const roles = configured.length > 0
    ? Object.fromEntries(configured)
    : Object.fromEntries(["coder", "explorer", "reviewer"].map((r) => [r, newRepo ? startingModel(r) : undefined]));
  return {
    repoName: basename(root), newRepo, saved, roles,
    search: loaded ? Object.hasOwn(loaded.config.helper.mcpServers, "exa") : true,
    mode: newRepo ? defaults?.mode ?? "autonomous" : getMode(root),
    keys: foundKeys(env), providers: visibleProviders(env), warnings: [],
  };
}

/** The model a request for this provider is made with. */
export function draftFor(p: ProviderChoice, model: string, env: NodeJS.ProcessEnv): { profile: Profile; key?: string } {
  const key = keyValue(p, env);
  const profile = profileOf(p, { id: model });
  // A custom server's key has no name until it is saved; a request needs one to send it.
  const named = p.id === "custom" && key !== undefined && profile.tokenEnv === undefined ? { ...profile, tokenEnv: "SETUP_KEY" } : profile;
  return { profile: named, ...(key !== undefined ? { key } : {}) };
}
