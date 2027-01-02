import { applyEdits } from "../config-editor.js";
import { modeCmd } from "../cli.js";
import type { HarnessConfig } from "../config.js";
import { HarnessError } from "../errors.js";
import { removeServer, setServerRoles, upsertServer } from "../helper-mcp/config-edit.js";
import { launchEnv, setKey, unsetKey } from "../helper-mcp/keys.js";
import { listModels, testModel } from "../model-check.js";
import { deleteModelKey, saveModelKey } from "../model-keys.js";
import { applyMove, planMove } from "../model-move.js";
import { offeredModels, providerForProfile } from "../providers.js";
import { truncate } from "../text.js";
import { safeText } from "../watch-format.js";
import type { AsyncResult, Effect } from "./types.js";

/**
 * Run one settings effect against the core. Synchronous effects (edits, key stores, MCP server
 * writes) complete here and return the text the status line should show; asynchronous effects
 * (model list/test, probes, mode) are started and report back through the context. The list of
 * effects stops at the first failure, so a thrown effect leaves everything before it saved.
 */

export interface EffectContext {
  cwd: string;
  repoRoot: string | undefined;
  env: NodeJS.ProcessEnv;
  /** The repo config, when one loaded; model list/test resolve keys against its launch environment. */
  config?: HarnessConfig;
  /** The repo config's raw plain data, as the UI loaded it; MCP server writes check `expect` against it. */
  rawRepo?: unknown;
  /**
   * The raw repo data the UI loaded when the current effect list started. A server effect's
   * `expect` comes from it, so a change on disk meanwhile is caught even after this list's own
   * writes reload the data. The app sets it per list; when absent, `rawRepo` is used.
   */
  serverSnapshot?: unknown;
  /**
   * Server names the current effect list has already written. Their `expect` comes from the live
   * `rawRepo` instead of the snapshot, so a later effect of the same list does not fail on the
   * list's own write (roles after a save).
   */
  serversWritten?: ReadonlySet<string>;
  /** Injected fetch for model list/test (tests inject one); defaults to the global fetch. */
  fetch?: typeof fetch;
  /** Hand an asynchronous result back to the shell, which routes it to the tab that started the work. */
  deliver(result: AsyncResult): void;
  /**
   * Abort the asynchronous operation registered under `id`. With `ctrl`, only the operation
   * registered under that id is aborted and removed when it is still `ctrl` itself — a newer
   * request that reused the id keeps running. Without `ctrl` (the cancel effect), whatever is
   * registered under the id is aborted.
   */
  cancel(id: number, ctrl?: AbortController): void;
  /** Remember an operation's abort controller so `cancel(id)` can abort it. */
  trackAbort(id: number, ctrl: AbortController): void;
  requestQuit(): void;
  /** True once the user quit; asynchronous completions must not act after it. */
  isQuitting?(): boolean;
  setStatus(kind: "info" | "error", text: string): void;
  /** Reload the data and refresh every tab (after a save or a mode change). */
  reload(): void;
  /** Start an MCP server probe; the redacted result arrives through `deliver`. */
  startProbe(name: string): void;
}

function errorText(e: unknown): string {
  if (e instanceof Error && e.message) return e.message;
  if (typeof e === "string" && e.length > 0) return e;
  return String(e);
}

/** Replace every occurrence of a secret value in an error text, so no message can carry it. */
function redactValue(text: string, value: string): string {
  if (value === "") return text;
  return text.split(value).join("***");
}

/** Re-throw an error with its message scrubbed of `value`. */
function redactedThrow(e: unknown, value: string): never {
  const message = redactValue(errorText(e), value);
  if (e instanceof HarnessError) throw new HarnessError(e.code, message);
  throw new Error(message);
}

/** The cap model-check puts on every message it shows. */
const CHECK_MESSAGE_CHARS = 200;

/** Replace the draft's key wherever it appears, the way model-check's own error paths do. */
function scrubKeyValue(text: string, key: string | undefined): string {
  if (key === undefined || key === "") return text;
  let out = text;
  for (const variant of [key, encodeURIComponent(key), JSON.stringify(key).slice(1, -1)]) {
    if (variant !== "" && out.includes(variant)) out = out.split(variant).join("***");
  }
  return out;
}

/** One line, at most 200 characters, with the draft's key scrubbed: the shape of a model-check message. */
function checkErrorMessage(e: unknown, key: string | undefined): string {
  const text = safeText(errorText(e)).replace(/\s+/g, " ").trim();
  return truncate(scrubKeyValue(text, key), CHECK_MESSAGE_CHARS);
}

/**
 * The `expect` for a server effect: the raw entry the UI loaded when the effect list started (the
 * snapshot), or — for a server an earlier effect of the same list wrote — its reloaded value, so
 * the list's own write does not make a later effect fail as changed.
 */
function serverExpect(ctx: EffectContext, name: string): { value: unknown } {
  const raw = ctx.serversWritten?.has(name) === true ? ctx.rawRepo : ctx.serverSnapshot ?? ctx.rawRepo;
  return { value: rawServerEntry(raw, name) };
}

/**
 * The raw `helper.mcpServers.<name>` entry of the repo config the UI loaded, or undefined when
 * absent. This is what the MCP server write effects pass as `expect`, so a save, removal or roles
 * change refuses (CHANGED, nothing written) when the entry changed on disk meanwhile.
 */
function rawServerEntry(raw: unknown, name: string): unknown {
  if (raw === null || typeof raw !== "object") return undefined;
  const helper = (raw as { helper?: unknown }).helper;
  if (helper === null || typeof helper !== "object") return undefined;
  const servers = (helper as { mcpServers?: unknown }).mcpServers;
  if (servers === null || typeof servers !== "object") return undefined;
  const desc = Object.getOwnPropertyDescriptor(servers, name);
  return desc !== undefined && "value" in desc ? desc.value : undefined;
}

function requireRepo(repoRoot: string | undefined): string {
  if (repoRoot === undefined) {
    throw new HarnessError("BAD_ARGS", "This repo has no harness config to edit; run `harness init`.");
  }
  return repoRoot;
}

/**
 * The environment a launch uses: a stored MCP key of the same name must count for a model list or
 * test exactly as it does for a real helper. Falls back to the process environment.
 */
function launchEnvOf(ctx: EffectContext): NodeJS.ProcessEnv {
  const config = ctx.config;
  if (config === undefined) return ctx.env;
  try {
    return launchEnv(config.helper, ctx.env);
  } catch {
    return ctx.env;
  }
}

/** Save a key value for a model or MCP key, scrubbing the value from any error. */
function storeKeyValue(
  effect: { kind: "model" | "mcp"; name: string; destination?: string },
  value: string,
  ctx: EffectContext,
): void {
  try {
    if (effect.kind === "model") {
      saveModelKey({ name: effect.name, destination: effect.destination ?? "" }, value, ctx.env);
    } else {
      setKey(effect.name, value, ctx.env);
    }
  } catch (e) {
    redactedThrow(e, value);
  }
}

/**
 * Run one effect synchronously: it returns the done text for a write effect, starts asynchronous
 * work (delivering through the context), and throws when the core rejects it.
 */
export function runEffectSync(effect: Effect, ctx: EffectContext): string | undefined {
  switch (effect.type) {
    case "quit":
      ctx.requestQuit();
      return undefined;

    case "edit":
      applyEdits(effect.target, ctx.repoRoot, effect.edits, ctx.env);
      return effect.done;

    case "saveKey":
      storeKeyValue(effect, effect.value, ctx);
      return effect.done;

    case "deleteKey":
      if (effect.kind === "model") {
        deleteModelKey({ name: effect.name, destination: effect.destination ?? "" }, ctx.env);
      } else {
        unsetKey(effect.name, ctx.env);
      }
      return effect.done;

    case "importKey": {
      // The value is read from the environment here; the effect never carries it.
      const value = ctx.env[effect.name];
      if (value === undefined || value === "") {
        throw new HarnessError("BAD_ARGS", `Key '${effect.name}' is not set in the environment.`);
      }
      storeKeyValue(effect, value, ctx);
      return effect.done;
    }

    case "setMode": {
      const lines: string[] = [];
      const out = (line: string): void => { lines.push(line); };
      // The completion must not act after the user quit (it would draw over the restored terminal),
      // and it acts at most once, whether the mode change succeeds or rejects.
      let settled = false;
      const claim = (): boolean => {
        if (settled || ctx.isQuitting?.() === true) return false;
        settled = true;
        return true;
      };
      void modeCmd(ctx.repoRoot ?? ctx.cwd, effect.mode, out)
        .then(() => {
          if (!claim()) return;
          ctx.setStatus("info", lines.join(" "));
          ctx.reload();
        })
        .catch((e: unknown) => {
          if (!claim()) return;
          ctx.setStatus("error", errorText(e));
        });
      return undefined;
    }

    case "listModels": {
      const ctrl = new AbortController();
      ctx.trackAbort(effect.id, ctrl);
      // The launch environment, so an MCP-store key counts here as it does for a real helper.
      const provider = providerForProfile(effect.draft.profile);
      void listModels(effect.draft, {
        env: launchEnvOf(ctx), fetch: ctx.fetch, signal: ctrl.signal, ...(provider?.listUrl ? { listUrl: provider.listUrl } : {}),
      })
        .then((result) => {
          const shown = result.ok && provider ? { ...result, models: offeredModels(provider, result.models) } : result;
          if (!ctrl.signal.aborted) ctx.deliver({ type: "models", id: effect.id, result: shown });
        })
        .catch((e: unknown) => {
          // An unexpected rejection is still a result: the tab must not wait forever.
          if (!ctrl.signal.aborted) {
            ctx.deliver({
              type: "models",
              id: effect.id,
              result: { ok: false, message: checkErrorMessage(e, effect.draft.key) },
            });
          }
        })
        .finally(() => ctx.cancel(effect.id, ctrl));
      return undefined;
    }

    case "testModel": {
      const ctrl = new AbortController();
      ctx.trackAbort(effect.id, ctrl);
      void testModel(effect.draft, { env: launchEnvOf(ctx), fetch: ctx.fetch, signal: ctrl.signal })
        .then((result) => {
          if (!ctrl.signal.aborted) ctx.deliver({ type: "test", id: effect.id, result });
        })
        .catch((e: unknown) => {
          // An unexpected rejection is still a result: the tab must not wait forever. The first
          // step failed with the message, the shape every failed test result uses.
          if (!ctrl.signal.aborted) {
            ctx.deliver({
              type: "test",
              id: effect.id,
              result: {
                steps: [{ step: "reachable", ok: false, detail: checkErrorMessage(e, effect.draft.key) }],
              },
            });
          }
        })
        .finally(() => ctx.cancel(effect.id, ctrl));
      return undefined;
    }

    case "cancel":
      ctx.cancel(effect.id);
      return undefined;

    case "planMove": {
      const repoRoot = requireRepo(ctx.repoRoot);
      // The process environment only (ctx.env), never launchEnvOf: the launch environment overlays
      // MCP-store values, and a stored MCP key must not count as an environment key to import.
      // importKey reads the same environment, and the inherited limits come from it too.
      const plan = planMove(repoRoot, ctx.env);
      ctx.deliver({ type: "movePlan", plan });
      // It writes nothing, so it returns no done text: no "applies from the next helper" status.
      return undefined;
    }

    case "applyMove": {
      const repoRoot = requireRepo(ctx.repoRoot);
      // Same process environment as planMove and importKey: never an MCP store value as a key.
      const report = applyMove(
        repoRoot,
        { importKeys: effect.importKeys, storeLimits: effect.storeLimits, expect: effect.expect },
        ctx.env,
      );
      ctx.deliver({ type: "moved", report });
      return "Moved this repo's models to shared";
    }

    case "mcp":
      return runMcpEffect(effect.effect, ctx);
  }
}

/** The general entry from the plan: one effect, asynchronous results delivered through the context. */
export async function runEffect(effect: Effect, ctx: EffectContext): Promise<string | undefined> {
  return runEffectSync(effect, ctx);
}

function runMcpEffect(
  effect: Extract<Effect, { type: "mcp" }>["effect"],
  ctx: EffectContext,
): string | undefined {
  switch (effect.type) {
    case "quit":
      ctx.requestQuit();
      return undefined;
    case "save": {
      const repoRoot = requireRepo(ctx.repoRoot);
      // The raw entry the UI loaded (undefined value = it must be absent); adding a server expects
      // absence. A difference from disk throws CHANGED inside the lock: nothing is written.
      const expect = effect.replace ? serverExpect(ctx, effect.name) : { value: undefined };
      upsertServer(repoRoot, effect.name, effect.entry, { replace: effect.replace, expect });
      return `Saved MCP server '${effect.name}'`;
    }
    case "remove": {
      const repoRoot = requireRepo(ctx.repoRoot);
      removeServer(repoRoot, effect.name, serverExpect(ctx, effect.name));
      return `Removed MCP server '${effect.name}'`;
    }
    case "setRoles": {
      const repoRoot = requireRepo(ctx.repoRoot);
      setServerRoles(repoRoot, effect.name, effect.roles, serverExpect(ctx, effect.name));
      return `Updated roles for ${effect.name}`;
    }
    case "setKey":
      storeKeyValue({ kind: "mcp", name: effect.name }, effect.value, ctx);
      return `Stored key ${effect.name}`;
    case "probe":
      ctx.startProbe(effect.name);
      return undefined;
    case "reload":
      // The shell reloads after every save, so a console reload needs no extra work.
      return undefined;
  }
}
