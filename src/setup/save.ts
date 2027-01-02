import { applyEdits, deepEqual, type ConfigEdit } from "../config-editor.js";
import { credentialName, defaultConfigYaml, loadConfig, type Profile } from "../config.js";
import { HarnessError } from "../errors.js";
import { removeServer, upsertServer } from "../helper-mcp/config-edit.js";
import { findPreset } from "../helper-mcp/presets.js";
import { applyMode, writeInitFiles, writeNewConfig, type Out } from "../init-files.js";
import { destinationOf, saveModelKey } from "../model-keys.js";
import { suggestKeyName, suggestName } from "../model-presets.js";
import { readSharedProfiles } from "../shared-models.js";
import { setUnfinishedMode } from "../state.js";
import { isOurSearch, keyValue } from "./data.js";
import { readSetupDefaults, writeSetupDefaults } from "./defaults.js";
import { profileOf } from "./state.js";
import type { ProviderChoice, SaveReport, SetupAnswers, SetupData } from "./types.js";

/** Roles that only read, in a config the setup adds them to. */
const READ_ONLY = new Set(["explorer", "reviewer"]);

const sameModel = (a: Profile, b: Profile): boolean =>
  a.backend === b.backend && a.model === b.model && a.baseUrl === b.baseUrl && a.tokenEnv === b.tokenEnv;

/** A custom server that got a key needs a name for it: the one already used for this server, or a new one. */
function nameKey(p: ProviderChoice, data: SetupData): ProviderChoice {
  const profile = profileOf(p, { id: "-" });
  if (p.key.from !== "typed" || credentialName(profile) !== undefined) return p;
  const saved = Object.values(data.saved).map((s) => s.profile);
  const known = saved.find((s) => s.tokenEnv !== undefined && destinationOf(s) === destinationOf(profile));
  const host = new URL(p.baseUrl!).hostname;
  return { ...p, tokenEnv: known?.tokenEnv ?? suggestKeyName(host, saved.flatMap((s) => credentialName(s) ?? [])) };
}

/**
 * Writes the answers: key, shared models, repo config, the files init writes, mode, remembered choices.
 * It stops at the first step that fails and says what was saved; running it again continues, because
 * a model that is already saved is reused.
 */
export async function saveSetup(
  root: string, data: SetupData, a: SetupAnswers, o: { env?: NodeJS.ProcessEnv; out: Out },
): Promise<SaveReport> {
  const env = o.env ?? process.env;
  const saved: string[] = [];
  const provider = a.provider && nameKey(a.provider, data);
  const secret = provider && keyValue(provider, env);
  const names: Record<string, string> = {};
  let step = "the key";
  try {
    if (provider && ["typed", "env", "other"].includes(provider.key.from)) {
      const profile = profileOf(provider, { id: "-" });
      const name = credentialName(profile);
      const destination = destinationOf(profile);
      if (!secret || name === undefined || destination === undefined) throw new HarnessError("BAD_ARGS", "The key is no longer there.");
      saveModelKey({ name, destination }, secret, env);
      saved.push(step);
    }

    step = "the models";
    for (const [role, choice] of Object.entries(a.roles)) {
      if (choice.kind === "saved") {
        names[role] = choice.name;
        continue;
      }
      if (!provider) throw new HarnessError("BAD_ARGS", "A new model needs a provider.");
      const profile = profileOf(provider, choice.model);
      const shared = readSharedProfiles(env);
      // A repo's own model of the same name hides the shared one, and may sit on any server.
      const hidden = (name: string, p: Profile): boolean => data.saved[name] !== undefined && !deepEqual(data.saved[name].profile, p);
      const found = Object.entries(shared).find(([name, p]) => sameModel(p, profile) && !hidden(name, p));
      if (found) {
        names[role] = found[0];
        continue;
      }
      const short = choice.model.id.split("/").at(-1) ?? "";
      const name = suggestName(provider.id === "custom" ? short : `${provider.id}-${short}`, [...Object.keys(data.saved), ...Object.keys(shared)]);
      applyEdits("shared", root, [{ path: ["profiles", name], value: profile, expect: { value: undefined } }], env);
      names[role] = name;
      saved.push(`the model ${name}`);
    }

    step = "the mode";
    if (a.mode !== undefined) setUnfinishedMode(root, a.mode);

    step = "the repo config";
    if (writeConfig(root, data, a, names, env, o.out)) saved.push(step);

    step = "the setup files";
    await writeInitFiles(root, o.out);
    saved.push(step);

    if (a.mode !== undefined) {
      step = "the mode";
      const { perTool } = await applyMode(root, a.mode);
      o.out(`Mode set to ${a.mode}.`);
      if (!perTool) o.out("This Codex version has no per-tool approval, so Codex asks for every harness tool in every mode.");
      saved.push(step);
    }

    step = "the defaults";
    const shared = readSharedProfiles(env);
    const before = readSetupDefaults(env);
    const roles = Object.entries({ ...data.roles, ...names })
      .filter((e): e is [string, string] => e[1] !== undefined && Object.hasOwn(shared, e[1]));
    const mode = a.mode ?? before?.mode;
    writeSetupDefaults({ roles: { ...before?.roles, ...Object.fromEntries(roles) }, ...(mode ? { mode } : {}) }, env);
    saved.push(step);
    return { saved };
  } catch (e) {
    const text = e instanceof Error ? e.message : String(e);
    return { saved, failed: { what: step, message: secret ? text.split(secret).join("***") : text } };
  }
}

/** True when the config was written or changed. */
function writeConfig(
  root: string, data: SetupData, a: SetupAnswers, names: Record<string, string>, env: NodeJS.ProcessEnv, out: Out,
): boolean {
  if (data.newRepo) {
    const { coder, explorer, reviewer } = names;
    if (coder === undefined || explorer === undefined || reviewer === undefined) throw new HarnessError("BAD_ARGS", "A role has no model.");
    writeNewConfig(root, defaultConfigYaml({ roles: { coder, explorer, reviewer }, exa: a.search !== false }));
    out("Wrote .harness/config.yaml");
    return true;
  }
  const edits = Object.entries(names).filter(([role, name]) => name !== data.roles[role]).map(([role, name]): ConfigEdit => {
    const current = data.roles[role];
    return current !== undefined
      ? { path: ["roles", role, "profile"], value: name, expect: { value: current } }
      : {
        path: ["roles", role], value: { profile: name, ...(READ_ONLY.has(role) ? { readOnly: true } : {}) },
        expect: { value: undefined },
      };
  });
  if (edits.length > 0) applyEdits("repo", root, edits, env);
  return writeSearch(root, a.search, env, out) || edits.length > 0;
}

function writeSearch(root: string, search: boolean | undefined, env: NodeJS.ProcessEnv, out: Out): boolean {
  if (search === undefined) return false;
  const preset = findPreset("exa")!.entry;
  const current = loadConfig(root, env).helper.mcpServers.exa;
  if (search) {
    if (current) return false;
    upsertServer(root, "exa", preset);
    return true;
  }
  if (!current) return false;
  if (!isOurSearch(current)) {
    out("Your own exa server was kept; change it with `harness settings`.");
    return false;
  }
  removeServer(root, "exa");
  return true;
}
