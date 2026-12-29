import { applyEdits } from "../config-editor.js";
import { modeCmd } from "../cli.js";
import type { HarnessConfig } from "../config.js";
import { HarnessError } from "../errors.js";
import { removeServer, setServerRoles, upsertServer } from "../helper-mcp/config-edit.js";
import { launchEnv, setKey, unsetKey } from "../helper-mcp/keys.js";
import { listModels, testModel } from "../model-check.js";
import { deleteModelKey, saveModelKey } from "../model-keys.js";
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
  /** Injected fetch for model list/test (tests inject one); defaults to the global fetch. */
  fetch?: typeof fetch;
  /** Hand an asynchronous result back to the shell, which routes it to the active tab. */
  deliver(result: AsyncResult): void;
  /** Abort the asynchronous operation registered under `id`. */
  cancel(id: number): void;
  /** Remember an operation's abort controller so `cancel(id)` can abort it. */
  trackAbort(id: number, ctrl: AbortController): void;
  requestQuit(): void;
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
      void modeCmd(ctx.repoRoot ?? ctx.cwd, effect.mode, out)
        .then(() => {
          ctx.setStatus("info", lines.join(" "));
          ctx.reload();
        })
        .catch((e: unknown) => {
          ctx.setStatus("error", errorText(e));
        });
      return undefined;
    }

    case "listModels": {
      const ctrl = new AbortController();
      ctx.trackAbort(effect.id, ctrl);
      // The launch environment, so an MCP-store key counts here as it does for a real helper.
      void listModels(effect.draft, { env: launchEnvOf(ctx), fetch: ctx.fetch, signal: ctrl.signal })
        .then((result) => {
          if (!ctrl.signal.aborted) ctx.deliver({ type: "models", id: effect.id, result });
        })
        .catch(() => undefined)
        .finally(() => ctx.cancel(effect.id));
      return undefined;
    }

    case "testModel": {
      const ctrl = new AbortController();
      ctx.trackAbort(effect.id, ctrl);
      void testModel(effect.draft, { env: launchEnvOf(ctx), fetch: ctx.fetch, signal: ctrl.signal })
        .then((result) => {
          if (!ctrl.signal.aborted) ctx.deliver({ type: "test", id: effect.id, result });
        })
        .catch(() => undefined)
        .finally(() => ctx.cancel(effect.id));
      return undefined;
    }

    case "cancel":
      ctx.cancel(effect.id);
      return undefined;

    case "planMove":
      // Task 13 replaces this with the real move planner.
      ctx.setStatus("info", "Moving this repo's models to shared is not available yet.");
      return undefined;

    case "applyMove":
      // Task 13 replaces this with the real move applier.
      ctx.setStatus("info", "Moving this repo's models to shared is not available yet.");
      return undefined;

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
      upsertServer(repoRoot, effect.name, effect.entry, { replace: effect.replace });
      return `Saved MCP server '${effect.name}'`;
    }
    case "remove": {
      const repoRoot = requireRepo(ctx.repoRoot);
      removeServer(repoRoot, effect.name);
      return `Removed MCP server '${effect.name}'`;
    }
    case "setRoles": {
      const repoRoot = requireRepo(ctx.repoRoot);
      setServerRoles(repoRoot, effect.name, effect.roles);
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
