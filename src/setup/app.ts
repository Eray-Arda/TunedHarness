import { spawnSync } from "node:child_process";
import { HarnessError } from "../errors.js";
import { listModels, testModel } from "../model-check.js";
import { providerById, providerForProfile } from "../providers.js";
import { runScreen, type ScreenInput, type ScreenOutput } from "../terminal-screen.js";
import { safeText } from "../watch-format.js";
import { verifySandboxAvailable } from "../verify.js";
import { draftFor, loadSetupData } from "./data.js";
import { saveSetup } from "./save.js";
import { clearSetupSecrets, initSetup, receiveSetup, reduceKeys } from "./state.js";
import type { SaveReport, SetupEffect, SetupEvent } from "./types.js";
import { viewSetup } from "./view.js";

/** The setup `harness init` opens: runs the requests the screens ask for, and saves once. */

const LOCAL_SERVERS = ["http://127.0.0.1:11434", "http://127.0.0.1:1234"];
const LOCAL_LIMIT_MS = 1000;

/** Model servers running on this computer (Ollama and LM Studio by default); no key is sent. */
export async function findLocalServers(fetchFn: typeof fetch, signal?: AbortSignal): Promise<string[]> {
  const found = await Promise.all(LOCAL_SERVERS.map(async (address) => {
    const limit = new AbortController();
    const stop = (): void => limit.abort();
    const timer = setTimeout(stop, LOCAL_LIMIT_MS);
    signal?.addEventListener("abort", stop);
    try {
      // Raced, so that a fetch which ignores the signal cannot hold the screen.
      const ended = new Promise<undefined>((resolve) => limit.signal.addEventListener("abort", () => resolve(undefined)));
      const res = await Promise.race([fetchFn(`${address}/v1/models`, { redirect: "error", signal: limit.signal }), ended]);
      return res?.ok ? address : undefined;
    } catch {
      return undefined;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", stop);
      limit.abort();
    }
  }));
  return found.filter((address) => address !== undefined);
}

/** What would stop every helper here, as `harness doctor` checks it. */
function setupWarnings(env: NodeJS.ProcessEnv): string[] {
  const bin = env.HARNESS_CLAUDE_BIN ?? "claude";
  const claude = spawnSync(bin, ["--version"], { timeout: 4000, env, stdio: "ignore" });
  return [
    ...(claude.status === 0 ? [] : ["The claude command was not found or does not start. Helpers need it: install Claude Code."]),
    ...(process.platform !== "linux" || verifySandboxAvailable()
      ? [] : ["No sandbox was found. Helpers need bubblewrap: install the bwrap command."]),
  ];
}

/**
 * Ask, save and report. "left" means nothing was written. A save that stopped part-way throws
 * SETUP_FAILED after the terminal is restored.
 */
export async function runSetup(o: {
  root: string; input?: NodeJS.ReadStream; output?: NodeJS.WriteStream; fetch?: typeof fetch; env?: NodeJS.ProcessEnv;
}): Promise<"saved" | "left"> {
  const env = o.env ?? process.env;
  const fetchFn = o.fetch ?? globalThis.fetch;
  const input = (o.input ?? process.stdin) as unknown as ScreenInput;
  const output = (o.output ?? process.stdout) as unknown as ScreenOutput;
  const data = { ...loadSetupData(o.root, env), warnings: setupWarnings(env) };

  const first = initSetup(data);
  let state = first.state;
  const requests = new Map<number, AbortController>();
  const lines: string[] = [];
  let saving: Promise<SaveReport> | undefined;

  const { interrupted } = await runScreen({ input, output }, (screen) => {
    const receive = (event: SetupEvent): void => {
      if (screen.quitting) return;
      const r = receiveSetup(state, event, data);
      state = r.state;
      run(r.effects);
      screen.redraw();
    };
    /** Start a request; its result arrives under the id it was asked with. */
    const ask = (id: number, work: (signal: AbortSignal) => Promise<SetupEvent>): void => {
      const abort = new AbortController();
      requests.set(id, abort);
      void work(abort.signal).then(receive).catch(screen.fail).finally(() => requests.delete(id));
    };
    const run = (effects: SetupEffect[]): void => {
      for (const e of effects) {
        switch (e.type) {
          case "list":
            ask(e.id, async (signal) => ({
              type: "models", id: e.id,
              result: await listModels(draftFor(e.provider, "-", env), { env, fetch: fetchFn, signal, listUrl: providerById(e.provider.id)?.listUrl }),
            }));
            break;
          case "listSaved": {
            const { profile } = data.saved[e.name]!;
            ask(e.id, async (signal) => ({
              type: "models", id: e.id,
              result: await listModels({ profile }, { env, fetch: fetchFn, signal, listUrl: providerForProfile(profile)?.listUrl }),
            }));
            break;
          }
          case "test":
            ask(e.id, async (signal) => ({
              type: "tested", id: e.id, result: await testModel(draftFor(e.provider, e.model.id, env), { env, fetch: fetchFn, signal }),
            }));
            break;
          case "findLocal":
            ask(e.id, async (signal) => ({ type: "local", id: e.id, addresses: await findLocalServers(fetchFn, signal) }));
            break;
          case "cancel":
            requests.get(e.id)?.abort();
            break;
          case "save":
            saving = saveSetup(o.root, data, e.answers, { env, out: (line) => lines.push(line) });
            void saving.then((report) => receive({ type: "saved", report })).catch(screen.fail);
            break;
          case "quit":
            screen.quit();
            break;
        }
      }
    };
    run(first.effects);
    return {
      onKeys: (keys) => {
        const r = reduceKeys(state, keys, data);
        state = r.state;
        run(r.effects);
      },
      draw: (size) => viewSetup(state, data, size),
      onClose: () => {
        for (const abort of requests.values()) abort.abort();
        state = clearSetupSecrets(state);
      },
    };
  });

  if (interrupted) process.exitCode = 130;
  // A save that has begun is finished even when the user leaves: half a setup is worse than a late one.
  const report = await saving;
  const say = (line: string): void => { output.write(`${safeText(line)}\n`); };
  if (!report) {
    say("Setup was closed; nothing was saved. Run `harness init` to open it again, or `harness init --no-input` to skip it.");
    return "left";
  }
  lines.forEach(say);
  if (report.failed) {
    const done = report.saved.length > 0 ? `Saved: ${report.saved.join(", ")}.` : "Nothing was saved.";
    throw new HarnessError("SETUP_FAILED", `Could not save ${report.failed.what}: ${report.failed.message} ${done} Run \`harness init\` again to finish.`);
  }
  const test = state.catalogs[0]?.test;
  if (test?.state === "failed") say(`The test failed: ${test.message ?? "no reason given"}. To change the key, run \`harness init\` again and choose the provider.`);
  say("Then start `claude` or `codex` in this repo and ask for work to be split between helpers.");
  return "saved";
}
