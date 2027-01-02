import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import { runEffectSync, type EffectContext } from "../src/settings/actions.js";
import { renderErrorText, runSettings } from "../src/settings/app.js";
import { loadSettingsData } from "../src/settings/data.js";
import { listServers, removeServer, setServerRoles, upsertServer } from "../src/helper-mcp/config-edit.js";
import { secretsFile } from "../src/helper-mcp/keys.js";
import { probeServer } from "../src/helper-mcp/probe.js";
import { HarnessError } from "../src/errors.js";
import { getMode } from "../src/state.js";
import { modelsFile } from "../src/shared-models.js";
import type { ConfigEdit } from "../src/settings/types.js";

const ROOT = resolve(import.meta.dirname, "..");
const FAKE = join(ROOT, "tests", "fixtures", "fake-mcp-server.mjs");
const ENV_KEYS = [
  "HARNESS_HOME",
  "FAKE_PROBE_LEAK_SECRET",
  "FAKE_MCP_FAIL_LIST_ONCE",
  "BRAVE_API_KEY",
  "MOVE_KEY",
  "CLAUDE_CODE_MAX_CONTEXT_TOKENS",
  "CLAUDE_CODE_MAX_OUTPUT_TOKENS",
];

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** The wait ends as soon as `check` holds; the limit stays below the 60 s after which a probe ends by itself. */
async function waitFor(check: () => boolean, ms = 20_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (check()) return;
    await sleep(10);
  }
  if (!check()) throw new Error("waitFor timed out");
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

class FakeInput {
  isTTY = true;
  private listeners = new Set<(d: Buffer | string) => void>();
  setRawMode(): void {}
  on(_e: "data", cb: (d: Buffer | string) => void): void {
    this.listeners.add(cb);
  }
  off(_e: "data", cb: (d: Buffer | string) => void): void {
    this.listeners.delete(cb);
  }
  resume(): void {}
  pause(): void {}
  emitData(d: Buffer | string): void {
    for (const cb of [...this.listeners]) cb(d);
  }
}

function makeOutput(columns = 100, rows = 30): {
  chunks: string[];
  stream: NodeJS.WriteStream;
  resize: () => void;
  set: (columns: number, rows: number) => void;
} {
  const chunks: string[] = [];
  const resizeListeners = new Set<() => void>();
  const stream = {
    isTTY: true,
    columns,
    rows,
    write(s: string) {
      chunks.push(s);
      return true;
    },
    on(e: string, cb: () => void) {
      if (e === "resize") resizeListeners.add(cb);
    },
    off(e: string, cb: () => void) {
      if (e === "resize") resizeListeners.delete(cb);
    },
  };
  return {
    chunks,
    stream: stream as unknown as NodeJS.WriteStream,
    resize: () => {
      for (const cb of [...resizeListeners]) cb();
    },
    set: (columns: number, rows: number) => {
      stream.columns = columns;
      stream.rows = rows;
    },
  };
}

let dirs: string[] = [];
const saved: Record<string, string | undefined> = {};
let home: string;
let repo: string;
const active: { input: FakeInput; promise: Promise<void> }[] = [];

beforeEach(() => {
  for (const k of ENV_KEYS) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
  home = mkdtempSync(join(tmpdir(), "th-settings-home-"));
  dirs.push(home);
  process.env.HARNESS_HOME = home;
  const d = mkdtempSync(join(tmpdir(), "th-settings-"));
  dirs.push(d);
  repo = join(d, "repo");
  mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.name", "T");
  git(repo, "config", "user.email", "t@example.com");
  git(repo, "config", "commit.gpgsign", "false");
  mkdirSync(join(repo, ".harness"), { recursive: true });
  writeFileSync(join(repo, ".gitignore"), ".harness/\n");
  git(repo, "add", ".gitignore");
  git(repo, "commit", "-q", "-m", "init");
});

afterEach(async () => {
  while (active.length) {
    const app = active.pop()!;
    app.input.emitData("\x03");
    await app.promise.catch(() => undefined);
  }
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const visible = (s: string): string => s.replace(ANSI_RE, "");
const lastFrame = (output: { chunks: string[] }): string =>
  visible(output.chunks[output.chunks.length - 1] ?? "");
/** The last frame with wrapped lines joined: a long temp path may break inside a file name. */
const unwrapped = (output: { chunks: string[] }): string => lastFrame(output).replace(/\s*\n\s*/g, "");
const configFile = (): string => join(repo, ".harness", "config.yaml");
const writeConfig = (text: string): void => writeFileSync(configFile(), text);

const K = {
  enter: "\r",
  escape: "\x1b",
  tab: "\t",
  shiftTab: "\x1b[Z",
  ctrlC: "\x03",
  backspace: "\x7f",
  up: "\x1b[A",
  down: "\x1b[B",
};

function effectCtx(repoRoot: string | undefined): EffectContext {
  return {
    cwd: repo,
    repoRoot,
    env: process.env,
    deliver: () => undefined,
    cancel: () => undefined,
    trackAbort: () => undefined,
    requestQuit: () => undefined,
    setStatus: () => undefined,
    reload: () => undefined,
    startProbe: () => undefined,
  };
}

const BASE_CONFIG = `maxParallel: 3
roles:
  coder: { profile: p }
profiles:
  p: { backend: anthropic, model: m }
`;

describe("terminal restoration", () => {
  it("restores the terminal after quit, ctrl-c and a crash", async () => {
    writeConfig(BASE_CONFIG);

    // ctrl-c quits and restores.
    const input = new FakeInput();
    const output = makeOutput();
    const promise = runSettings({ cwd: repo, tab: "mcp", input: input as unknown as NodeJS.ReadStream, output: output.stream });
    active.push({ input, promise });
    input.emitData(K.ctrlC);
    await promise;
    active.pop();
    expect(output.chunks.join("")).toContain("\x1b[?1049l"); // LEAVE_ALT

    // q on the MCP list quits and restores.
    const input2 = new FakeInput();
    const output2 = makeOutput();
    const promise2 = runSettings({ cwd: repo, tab: "mcp", input: input2 as unknown as NodeJS.ReadStream, output: output2.stream });
    active.push({ input: input2, promise: promise2 });
    input2.emitData("q");
    await promise2;
    active.pop();
    expect(output2.chunks.join("")).toContain("\x1b[?1049l");

    // A crash while entering the terminal still restores it: setRawMode throwing makes the
    // setup fail, the finally block restores, and the promise rejects.
    const output3 = makeOutput();
    const crashInput = {
      isTTY: true,
      setRawMode(): void {
        throw new Error("simulated crash");
      },
      on(): void {},
      off(): void {},
      resume(): void {},
      pause(): void {},
    } as unknown as NodeJS.ReadStream;
    const promise3 = runSettings({ cwd: repo, tab: "mcp", input: crashInput, output: output3.stream });
    await promise3.catch(() => undefined);
    expect(output3.chunks.join("")).toContain("\x1b[?1049l");
  });
});

describe("resize keeps typed text", () => {
  it("keeps typed text across a resize", async () => {
    writeConfig(BASE_CONFIG);
    const input = new FakeInput();
    const output = makeOutput(100, 30);
    const promise = runSettings({ cwd: repo, tab: "mcp", input: input as unknown as NodeJS.ReadStream, output: output.stream });
    active.push({ input, promise });
    input.emitData("a"); // add wizard -> preset
    input.emitData(K.down);
    input.emitData(K.down);
    input.emitData(K.down); // Custom command
    input.emitData(K.enter); // -> name step
    input.emitData("keepme");
    output.set(60, 20);
    output.resize();
    await sleep(20);
    const text = visible(output.chunks.join(""));
    expect(text).toContain("keepme");
    input.emitData(K.ctrlC);
    await promise;
    active.pop();
  });
});

describe("saves and failures", () => {
  it("shows 'applies from the next helper' after a save, and reloads", async () => {
    writeConfig(BASE_CONFIG);
    const input = new FakeInput();
    const output = makeOutput();
    const promise = runSettings({ cwd: repo, tab: "mcp", input: input as unknown as NodeJS.ReadStream, output: output.stream });
    active.push({ input, promise });
    // Add a custom server with no env so there is no key-entry step.
    input.emitData("a"); // preset
    input.emitData(K.down);
    input.emitData(K.down);
    input.emitData(K.down); // Custom command
    input.emitData(K.enter); // -> name
    input.emitData("ok-server");
    input.emitData(K.enter); // -> command
    input.emitData("npx x");
    input.emitData(K.enter); // -> env
    input.emitData(K.enter); // empty env -> roles
    input.emitData(K.enter); // all ticked -> confirm
    input.emitData(K.enter); // confirm -> save
    await waitFor(() => visible(output.chunks.join("")).toLowerCase().includes("applies from the next helper"));
    const text = visible(output.chunks.join(""));
    expect(text.toLowerCase()).toContain("applies from the next helper");
    // The reload shows the new server in the list.
    expect(text).toContain("ok-server");
    expect(readFileSync(configFile(), "utf8")).toContain("ok-server");
    // The status line disappears on the next key press.
    const chunksBefore = output.chunks.length;
    input.emitData(K.escape); // the offer screen goes back to the list
    await sleep(20);
    expect(visible(output.chunks.slice(chunksBefore).join("")).toLowerCase()).not.toContain("applies from the next helper");
    input.emitData(K.ctrlC);
    await promise;
    active.pop();
  });

  it("stops at the first failing effect and says what was saved", async () => {
    writeConfig(`${BASE_CONFIG}helper:\n  mcpServers:\n    old:\n      command: npx\n`);
    const input = new FakeInput();
    const output = makeOutput();
    const promise = runSettings({ cwd: repo, tab: "mcp", input: input as unknown as NodeJS.ReadStream, output: output.stream });
    active.push({ input, promise });
    // Remove "old" from the file behind the app's back, so the rename's remove step fails.
    writeConfig(BASE_CONFIG);
    // Edit "old" and rename it to "new": [save new, remove old, reload].
    input.emitData("e"); // edit -> name step (prefilled "old")
    input.emitData(K.backspace);
    input.emitData(K.backspace);
    input.emitData(K.backspace);
    input.emitData("new");
    input.emitData(K.enter); // -> command
    input.emitData(K.enter); // -> env
    input.emitData(K.enter); // -> roles
    input.emitData(K.enter); // -> confirm
    input.emitData(K.enter); // confirm -> save + remove
    await waitFor(() => visible(output.chunks.join("")).includes("Then failed"));
    const text = visible(output.chunks.join(""));
    // What was saved comes first, so the wrapped status still shows it.
    expect(text).toContain("Saved:");
    expect(text).toContain("Saved MCP server 'new'");
    expect(text).toContain("Then failed:");
    expect(text).toContain("new");
    // The save (first effect) landed before the failing remove.
    expect(readFileSync(configFile(), "utf8")).toContain("new");
    // The failed effect returned the MCP tab to its list screen: only the LAST frame is checked
    // here, because earlier frames still drew the confirm screen.
    const lastFrame = visible(output.chunks[output.chunks.length - 1] ?? "");
    expect(lastFrame).not.toContain("Save server");
    input.emitData(K.ctrlC);
    await promise;
    active.pop();
  });

  it("shows the new value after CHANGED and writes nothing", () => {
    writeConfig(BASE_CONFIG); // maxParallel: 3
    // Change it on disk behind the app's back.
    writeConfig(BASE_CONFIG.replace("maxParallel: 3", "maxParallel: 7"));
    const edits: ConfigEdit[] = [{ path: ["maxParallel"], value: 5, expect: { value: 3 } }];
    expect(() =>
      runEffectSync({ type: "edit", target: "repo", edits, done: "set maxParallel" }, effectCtx(repo)),
    ).toThrow(/changed on disk|CHANGED/i);
    // Nothing was written: the file still holds the external value.
    expect(parseYaml(readFileSync(configFile(), "utf8")).maxParallel).toBe(7);
    // Reloading shows the new value.
    expect(loadSettingsData({ cwd: repo, env: process.env }).config?.maxParallel).toBe(7);
  });

  it("runs edits, key effects and mode through the core", async () => {
    writeConfig(BASE_CONFIG);
    // edit -> config.yaml on disk
    runEffectSync(
      { type: "edit", target: "repo", edits: [{ path: ["maxParallel"], value: 5 }], done: "set maxParallel" },
      effectCtx(repo),
    );
    expect(parseYaml(readFileSync(configFile(), "utf8")).maxParallel).toBe(5);

    // key effect -> the MCP key store on disk
    runEffectSync(
      { type: "saveKey", kind: "mcp", name: "TEST_KEY", value: "test-value", done: "stored TEST_KEY" },
      effectCtx(repo),
    );
    expect(readFileSync(join(home, "secrets.env"), "utf8")).toContain("TEST_KEY=test-value");

    // mode -> the mode state (modeCmd runs in the background)
    runEffectSync({ type: "setMode", mode: "autonomous" }, effectCtx(repo));
    await waitFor(() => getMode(repo) === "autonomous");
  });
});

describe("plain summary without a TTY", () => {
  it("without a TTY prints models, roles, servers and key states, never a value", async () => {
    // The key lives in the store, so its state is "saved"; the values are never printed.
    process.env.BRAVE_API_KEY = "topsecret-value";
    writeFileSync(secretsFile(process.env), "BRAVE_API_KEY=stored-secret\n");
    writeConfig(`${BASE_CONFIG}helper:\n  mcpServers:\n    brave:\n      command: npx\n      env: [BRAVE_API_KEY]\n`);
    const chunks: string[] = [];
    const output = {
      isTTY: false,
      write(s: string) {
        chunks.push(s);
        return true;
      },
    };
    await runSettings({
      cwd: repo,
      input: { isTTY: false } as unknown as NodeJS.ReadStream,
      output: output as unknown as NodeJS.WriteStream,
    });
    const text = chunks.join("");
    expect(text).toContain("Models:");
    expect(text).toContain("Roles:");
    expect(text).toContain("MCP servers:");
    expect(text).toContain("brave");
    expect(text).toContain("coder");
    // The servers line names the key's state, from the store here.
    expect(text).toContain("BRAVE_API_KEY: saved");
    expect(text).not.toContain("topsecret-value");
    expect(text).not.toContain("stored-secret");
  });

  it("prints the real state for keys that only come from the environment", async () => {
    process.env.BRAVE_API_KEY = "env-only-value";
    writeConfig(`${BASE_CONFIG}helper:\n  mcpServers:\n    brave:\n      command: npx\n      env: [BRAVE_API_KEY]\n`);
    const chunks: string[] = [];
    const output = {
      isTTY: false,
      write(s: string) {
        chunks.push(s);
        return true;
      },
    };
    await runSettings({
      cwd: repo,
      input: { isTTY: false } as unknown as NodeJS.ReadStream,
      output: output as unknown as NodeJS.WriteStream,
    });
    const text = chunks.join("");
    // The MCP key comes from the environment, not the store: the servers line says so.
    expect(text).toContain("BRAVE_API_KEY: environment");
    expect(text).not.toContain("env-only-value");
  });
});

describe("loadSettingsData never throws", () => {
  it("loads with a damaged model-keys.json: key state missing, one error line, no crash", () => {
    // A custom profile with a tokenEnv needs a key; the anthropic profile in BASE_CONFIG would
    // resolve to "login" and never touch the store.
    writeConfig(`maxParallel: 3
roles:
  coder: { profile: local-p }
profiles:
  local-p: { backend: custom, baseUrl: "http://h:8080", model: m, tokenEnv: LOCAL_API_KEY }
`);
    writeFileSync(join(home, "model-keys.json"), "{ not json");
    const data = loadSettingsData({ cwd: repo, env: process.env });
    expect(data.models.length).toBeGreaterThan(0);
    // The damaged store leaves the key state "missing" and adds one error line; never crashes.
    expect(data.models[0]!.key).toBe("missing");
    expect(data.error).toContain("model-keys.json");
  });

  it("loads with garbage in secrets.env: the data loads and the states are missing", () => {
    writeConfig(`${BASE_CONFIG}helper:\n  mcpServers:\n    brave:\n      command: npx\n      env: [BRAVE_API_KEY]\n`);
    // Garbage in the store: the reads never throw, so the data loads and the states are missing.
    writeFileSync(join(home, "secrets.env"), "not a key=value line\n\x00\x01garbage\n");
    const data = loadSettingsData({ cwd: repo, env: process.env });
    expect(data.servers.length).toBe(1);
    expect(data.servers[0]!.keys[0]!.set).toBe(false);
    const row = data.keys.find((k) => k.kind === "mcp" && k.name === "BRAVE_API_KEY");
    expect(row?.state).toBe("missing");
    // No crash: the models and roles came back too.
    expect(Array.isArray(data.models)).toBe(true);
    expect(Array.isArray(data.roles)).toBe(true);
  });

  it("loads with a damaged models.yaml: error names the file and every tab is blocked", () => {
    writeConfig(BASE_CONFIG);
    // A valid shared file first, then damage it: a missing file would mean "no shared models".
    writeFileSync(join(home, "models.yaml"), "profiles:\n  shared-p:\n    backend: anthropic\n    model: m\n");
    writeFileSync(join(home, "models.yaml"), "profiles: [unclosed");
    const data = loadSettingsData({ cwd: repo, env: process.env });
    expect(data.error).toContain("models.yaml");
    expect(data.config).toBeUndefined(); // every tab is blocked (shell shows the error screen)
    expect(data.configError).toBe(true);
    expect(data.models.length).toBe(0);
  });

  it("loads with an invalid repo config: error names the file, config is undefined and every tab is blocked", () => {
    writeConfig("maxParallel: 3\nroles: [unclosed\n");
    const data = loadSettingsData({ cwd: repo, env: process.env });
    expect(data.error).toContain("config.yaml");
    expect(data.config).toBeUndefined();
    // Models and Keys no longer stay usable: every tab opens the error screen until it is fixed.
    expect(data.configError).toBe(true);
    // The shared models still load in the data (the Models tab is not shown while blocked).
    expect(Array.isArray(data.models)).toBe(true);
    expect(Array.isArray(data.keys)).toBe(true);
  });

  it("is not an error outside a repo or in a repo without a harness config", () => {
    // Outside any git repository.
    const outside = mkdtempSync(join(tmpdir(), "th-outside-"));
    dirs.push(outside);
    const outsideData = loadSettingsData({ cwd: outside, env: process.env });
    expect(outsideData.error).toBeUndefined();
    expect(outsideData.configError).toBe(false);
    expect(outsideData.repoRoot).toBeUndefined();
    // A git repo without .harness/config.yaml.
    const bare = mkdtempSync(join(tmpdir(), "th-bare-"));
    dirs.push(bare);
    git(bare, "init", "-q", "-b", "main");
    git(bare, "config", "user.name", "T");
    git(bare, "config", "user.email", "t@example.com");
    git(bare, "config", "commit.gpgsign", "false");
    writeFileSync(join(bare, "README.md"), "x\n");
    git(bare, "add", "README.md");
    git(bare, "commit", "-q", "-m", "init");
    const bareData = loadSettingsData({ cwd: bare, env: process.env });
    expect(bareData.error).toBeUndefined();
    expect(bareData.configError).toBe(false);
    expect(bareData.repoRoot).toBeDefined();
    expect(bareData.repoName).toBeUndefined();
    expect(bareData.config).toBeUndefined();
  });
});

describe("the MCP servers tab", () => {
  it("harness mcp opens on the MCP servers tab, where q still quits", async () => {
    writeConfig(`${BASE_CONFIG}helper:\n  mcpServers:\n    brave:\n      command: npx\n`);
    const input = new FakeInput();
    const output = makeOutput();
    const promise = runSettings({ cwd: repo, tab: "mcp", input: input as unknown as NodeJS.ReadStream, output: output.stream });
    active.push({ input, promise });
    await sleep(20);
    const text = visible(output.chunks.join(""));
    expect(text).toContain("[MCP servers]"); // the active tab is marked
    expect(text).toContain("brave");
    // The list footer says how to change tabs (added by the settings shell, not the console).
    expect(text).toContain("tab next tab");
    input.emitData("q");
    await promise;
    active.pop();
    expect(output.chunks.join("")).toContain("\x1b[?1049l");
  });

  it("edits the cache lifetime in hours and keeps per-tool lifetimes", async () => {
    writeConfig(
      `${BASE_CONFIG}helper:\n  mcpServers:\n    brave:\n      command: npx\n      cache:\n        ttlHours: 168\n        tools:\n          search: 2\n        ignoreCaseArgs: [query]\n`,
    );
    const input = new FakeInput();
    const output = makeOutput();
    const promise = runSettings({ cwd: repo, tab: "mcp", input: input as unknown as NodeJS.ReadStream, output: output.stream });
    active.push({ input, promise });
    // Edit brave -> name -> command -> env -> roles -> cache, then set the hours to 24.
    input.emitData("e");
    input.emitData(K.enter); // name -> command
    input.emitData(K.enter); // command -> env
    input.emitData(K.enter); // env -> roles
    input.emitData(K.enter); // roles -> cache
    for (let i = 0; i < 3; i++) input.emitData(K.backspace); // clear "168"
    input.emitData("24");
    input.emitData(K.enter); // cache -> confirm
    input.emitData(K.enter); // confirm -> save
    await waitFor(() => {
      const parsed = parseYaml(readFileSync(configFile(), "utf8"));
      return parsed?.helper?.mcpServers?.brave?.cache?.ttlHours === 24;
    });
    const parsed = parseYaml(readFileSync(configFile(), "utf8"));
    expect(parsed.helper.mcpServers.brave.cache.ttlHours).toBe(24);
    expect(parsed.helper.mcpServers.brave.cache.tools).toEqual({ search: 2 });
    expect(parsed.helper.mcpServers.brave.cache.ignoreCaseArgs).toEqual(["query"]);
    input.emitData(K.ctrlC);
    await promise;
    active.pop();
  });

  it("edits the lifetime when caching is switched on for the first time, and keeps cache: true at the default", async () => {
    writeConfig(
      `${BASE_CONFIG}helper:\n  mcpServers:\n    plain:\n      command: npx\n      env: [PLAIN_KEY]\n`,
    );
    const input = new FakeInput();
    const output = makeOutput();
    const promise = runSettings({ cwd: repo, tab: "mcp", input: input as unknown as NodeJS.ReadStream, output: output.stream });
    active.push({ input, promise });
    // Edit plain -> name -> command -> env -> roles -> cache (cache is offered because env is set).
    input.emitData("e");
    input.emitData(K.enter); // name -> command
    input.emitData(K.enter); // command -> env
    input.emitData(K.enter); // env -> roles
    input.emitData(K.enter); // roles -> cache (off, default hours prefilled)
    input.emitData("y"); // cache on
    // Clearing the field and pressing enter is an error on the step, not a silent fallback.
    for (let i = 0; i < 3; i++) input.emitData(K.backspace);
    input.emitData(K.enter);
    await sleep(20);
    expect(visible(output.chunks.join("")).toLowerCase()).toContain("cannot be empty");
    // The first digit typed replaces the prefilled number: "24", not "16824".
    input.emitData("24");
    input.emitData(K.enter); // cache -> confirm
    input.emitData(K.enter); // confirm -> save
    await waitFor(() => {
      const parsed = parseYaml(readFileSync(configFile(), "utf8"));
      return parsed?.helper?.mcpServers?.plain?.cache?.ttlHours === 24;
    });
    const saved = parseYaml(readFileSync(configFile(), "utf8"));
    expect(saved.helper.mcpServers.plain.cache.ttlHours).toBe(24);
    // Only the non-empty fields are written.
    expect(saved.helper.mcpServers.plain.cache.tools).toBeUndefined();
    expect(saved.helper.mcpServers.plain.cache.ignoreCaseArgs).toBeUndefined();
    input.emitData(K.ctrlC);
    await promise;
    active.pop();

    // Back at the default hours with no detailed cache: `cache: true` is kept.
    writeConfig(
      `${BASE_CONFIG}helper:\n  mcpServers:\n    plain:\n      command: npx\n      env: [PLAIN_KEY]\n      cache: true\n`,
    );
    const input2 = new FakeInput();
    const output2 = makeOutput();
    const promise2 = runSettings({ cwd: repo, tab: "mcp", input: input2 as unknown as NodeJS.ReadStream, output: output2.stream });
    active.push({ input: input2, promise: promise2 });
    input2.emitData("e");
    input2.emitData(K.enter); // name -> command
    input2.emitData(K.enter); // command -> env
    input2.emitData(K.enter); // env -> roles
    input2.emitData(K.enter); // roles -> cache (on, default hours shown)
    await sleep(20);
    expect(visible(output2.chunks.join("")).toLowerCase()).toContain("168");
    input2.emitData(K.enter); // cache -> confirm (default hours valid)
    input2.emitData(K.enter); // confirm -> save
    await waitFor(() => readFileSync(configFile(), "utf8").includes("cache: true"));
    expect(readFileSync(configFile(), "utf8")).toContain("cache: true");
    input2.emitData(K.ctrlC);
    await promise2;
    active.pop();
  });

  it("shows per-tool lifetimes and ignored-case arguments as edited in the file", async () => {
    writeConfig(
      `${BASE_CONFIG}helper:\n  mcpServers:\n    brave:\n      command: npx\n      cache:\n        ttlHours: 168\n        tools:\n          search: 2\n        ignoreCaseArgs: [query]\n`,
    );
    const input = new FakeInput();
    const output = makeOutput();
    const promise = runSettings({ cwd: repo, tab: "mcp", input: input as unknown as NodeJS.ReadStream, output: output.stream });
    active.push({ input, promise });
    input.emitData("e");
    input.emitData(K.enter); // name -> command
    input.emitData(K.enter); // command -> env
    input.emitData(K.enter); // env -> roles
    input.emitData(K.enter); // roles -> cache
    await sleep(20);
    const text = visible(output.chunks.join(""));
    expect(text).toContain("edited in the file");
    input.emitData(K.ctrlC);
    await promise;
    active.pop();
  });
});

describe("runSettings probe redaction", () => {
  function writeLeakyConfig(env: string[]): void {
    const quotedArgs = JSON.stringify([FAKE]);
    writeConfig(
      `roles:
  coder: { profile: p }
profiles:
  p: { backend: anthropic, model: m }
helper:
  mcpServers:
    leaky:
      command: ${JSON.stringify(process.execPath)}
      args: ${quotedArgs}
      env: [${env.join(", ")}]
`,
    );
  }

  it("renders redacted tool names and descriptions from a successful probe", async () => {
    const secret = "console-s3cr3t-ok";
    process.env.FAKE_PROBE_LEAK_SECRET = secret;
    writeLeakyConfig(["FAKE_PROBE_LEAK_SECRET"]);

    const input = new FakeInput();
    const output = makeOutput(120, 30);
    const promise = runSettings({ cwd: repo, tab: "mcp", input: input as unknown as NodeJS.ReadStream, output: output.stream });
    active.push({ input, promise });
    input.emitData("t");
    const all = () => visible(output.chunks.join(""));
    await waitFor(() => all().includes("leaky ok in"));
    input.emitData("\x03");
    await promise;
    active.pop();

    const text = all();
    expect(text).toContain("leaky ok in");
    expect(text).toContain("leak-[redacted]");
    expect(text).toContain("Leaks [redacted]");
    expect(text).not.toContain(secret);
  });

  it("renders redacted failure messages and stderr from a failing probe", async () => {
    const secret = "console-s3cr3t-fail";
    process.env.FAKE_PROBE_LEAK_SECRET = secret;
    const markerDir = mkdtempSync(join(tmpdir(), "th-settings-marker-"));
    dirs.push(markerDir);
    process.env.FAKE_MCP_FAIL_LIST_ONCE = join(markerDir, "fail-once");
    writeLeakyConfig(["FAKE_PROBE_LEAK_SECRET", "FAKE_MCP_FAIL_LIST_ONCE"]);

    const input = new FakeInput();
    const output = makeOutput(120, 30);
    const promise = runSettings({ cwd: repo, tab: "mcp", input: input as unknown as NodeJS.ReadStream, output: output.stream });
    active.push({ input, promise });
    input.emitData("t");
    const all = () => visible(output.chunks.join(""));
    await waitFor(() => all().includes("failed at listTools"));
    input.emitData("\x03");
    await promise;
    active.pop();

    const text = all();
    expect(text).toContain("failed at listTools");
    expect(text).toContain("injected tools/list failure");
    expect(text).toContain("fake-mcp-server: secret=[redacted]");
    expect(text).not.toContain(secret);
  });
});

/** A script that never answers an MCP initialize and records its own death in `marker`. */
function writeHangScript(dir: string, marker: string): string {
  const script = join(dir, "hang.mjs");
  const started = join(dir, "started");
  writeFileSync(
    script,
    `import { writeFileSync } from "node:fs";\n` +
      // The handler comes first: the test may stop this process as soon as it sees "started".
      `process.on("SIGTERM", () => { writeFileSync(${JSON.stringify(marker)}, "gone"); process.exit(0); });\n` +
      `writeFileSync(${JSON.stringify(started)}, "started");\n` +
      `setInterval(() => {}, 1000);\n`,
  );
  return script;
}

function errorCodes(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(HarnessError);
    return (e as HarnessError).code;
  }
  throw new Error("expected throw");
}

describe("concurrent change of an MCP server", () => {
  it("refuses the save when the entry changed on disk, and shows the new value", async () => {
    writeConfig(`${BASE_CONFIG}helper:\n  mcpServers:\n    brave:\n      command: npx\n`);
    const input = new FakeInput();
    const output = makeOutput();
    const promise = runSettings({ cwd: repo, tab: "mcp", input: input as unknown as NodeJS.ReadStream, output: output.stream });
    active.push({ input, promise });
    await sleep(20);
    // Edit brave: name -> command -> env -> roles, which lands on confirm.
    input.emitData("e");
    input.emitData(K.enter);
    input.emitData(K.enter);
    input.emitData(K.enter);
    input.emitData(K.enter);
    // The entry changes on disk behind the app's back while the wizard is open.
    writeConfig(`${BASE_CONFIG}helper:\n  mcpServers:\n    brave:\n      command: EXTERNAL-CMD\n`);
    input.emitData(K.enter); // confirm -> save
    await waitFor(() => visible(output.chunks.join("")).includes("changed outside"));
    const text = visible(output.chunks.join(""));
    expect(text).toContain("The file was changed outside; nothing was written.");
    // Nothing was written: the external command is still on disk.
    expect(readFileSync(configFile(), "utf8")).toContain("EXTERNAL-CMD");
    // The tab returned to its list and shows the reloaded value.
    const lastFrame = visible(output.chunks[output.chunks.length - 1] ?? "");
    expect(lastFrame).toContain("brave");
    expect(lastFrame).toContain("EXTERNAL-CMD");
    expect(lastFrame).not.toContain("Save server");
    input.emitData(K.ctrlC);
    await promise;
    active.pop();
  });

  it("a rename whose old entry changed on disk writes nothing at all", async () => {
    writeConfig(`${BASE_CONFIG}helper:\n  mcpServers:\n    old:\n      command: npx\n`);
    const input = new FakeInput();
    const output = makeOutput();
    const promise = runSettings({ cwd: repo, tab: "mcp", input: input as unknown as NodeJS.ReadStream, output: output.stream });
    active.push({ input, promise });
    await sleep(20);
    // Edit old, rename it to new: name -> command -> env -> roles.
    input.emitData("e");
    input.emitData(K.backspace);
    input.emitData(K.backspace);
    input.emitData(K.backspace);
    input.emitData("new");
    input.emitData(K.enter); // name -> command
    input.emitData(K.enter); // command -> env
    input.emitData(K.enter); // env -> roles
    // The old entry changes on disk behind the app's back while the wizard is open.
    const external = `${BASE_CONFIG}helper:\n  mcpServers:\n    old:\n      command: EXTERNAL-CMD\n`;
    writeConfig(external);
    input.emitData(K.enter); // roles -> confirm
    input.emitData(K.enter); // confirm -> save + remove
    await waitFor(() => visible(output.chunks.join("")).includes("changed outside"));
    // The pre-check caught the changed entry before the first write: the file is untouched.
    expect(readFileSync(configFile(), "utf8")).toBe(external);
    const text = visible(output.chunks.join(""));
    expect(text).toContain("The file was changed outside; nothing was written.");
    expect(text).not.toContain("Saved:");
    // The tab is back on its list, showing the reloaded old entry.
    const lastFrame = visible(output.chunks[output.chunks.length - 1] ?? "");
    expect(lastFrame).not.toContain("Save server");
    expect(lastFrame).toContain("EXTERNAL-CMD");
    input.emitData(K.ctrlC);
    await promise;
    active.pop();
  });

  it("a normal rename saves the new name and removes the old one", async () => {
    writeConfig(`${BASE_CONFIG}helper:\n  mcpServers:\n    old:\n      command: npx\n`);
    const input = new FakeInput();
    const output = makeOutput();
    const promise = runSettings({ cwd: repo, tab: "mcp", input: input as unknown as NodeJS.ReadStream, output: output.stream });
    active.push({ input, promise });
    await sleep(20);
    input.emitData("e");
    input.emitData(K.backspace);
    input.emitData(K.backspace);
    input.emitData(K.backspace);
    input.emitData("new");
    input.emitData(K.enter); // name -> command
    input.emitData(K.enter); // command -> env
    input.emitData(K.enter); // env -> roles
    input.emitData(K.enter); // roles -> confirm
    input.emitData(K.enter); // confirm -> save + remove + reload
    await waitFor(() => {
      const parsed = parseYaml(readFileSync(configFile(), "utf8"));
      return parsed?.helper?.mcpServers?.new !== undefined && parsed?.helper?.mcpServers?.old === undefined;
    });
    const parsed = parseYaml(readFileSync(configFile(), "utf8"));
    expect(parsed.helper.mcpServers.new).toEqual({ command: "npx" });
    expect(parsed.helper.mcpServers.old).toBeUndefined();
    input.emitData(K.ctrlC);
    await promise;
    active.pop();
  });

  it("upsertServer/removeServer/setServerRoles check expect and throw CHANGED inside the lock", () => {
    writeConfig(`${BASE_CONFIG}helper:\n  mcpServers:\n    brave:\n      command: npx\n`);
    const loaded = { command: "npx" };
    // The expect matches what is on disk: the save lands.
    upsertServer(repo, "brave", { command: "npx", args: ["-y", "x"] }, { replace: true, expect: { value: loaded } });
    expect(listServers(repo).find((s) => s.name === "brave")!.entry).toEqual({ command: "npx", args: ["-y", "x"] });
    // The expect differs from disk: CHANGED, and nothing is written.
    expect(errorCodes(() => upsertServer(repo, "brave", { command: "other" }, { replace: true, expect: { value: loaded } }))).toBe("CHANGED");
    expect(errorCodes(() => removeServer(repo, "brave", { value: { command: "wrong" } }))).toBe("CHANGED");
    expect(errorCodes(() => setServerRoles(repo, "brave", ["coder"], { value: { command: "wrong" } }))).toBe("CHANGED");
    // Absent expected but present on disk: CHANGED.
    expect(errorCodes(() => upsertServer(repo, "brave", { command: "npx" }, { replace: true, expect: { value: undefined } }))).toBe("CHANGED");
    // Callers that pass no expect behave exactly as before.
    upsertServer(repo, "plain", { command: "npx" });
    expect(listServers(repo).map((s) => s.name)).toContain("plain");
    // The refusals left the entry untouched.
    expect(listServers(repo).find((s) => s.name === "brave")!.entry).toEqual({ command: "npx", args: ["-y", "x"] });
    // Absent expected and absent on disk: the add lands.
    upsertServer(repo, "fresh", { command: "npx" }, { expect: { value: undefined } });
    expect(listServers(repo).map((s) => s.name)).toContain("fresh");
  });

  it("the settings app passes the loaded raw entry as expect for MCP server effects", () => {
    writeConfig(`${BASE_CONFIG}helper:\n  mcpServers:\n    brave:\n      command: npx\n`);
    const data = loadSettingsData({ cwd: repo, env: process.env });
    const ctx: EffectContext = {
      ...effectCtx(repo),
      get rawRepo(): unknown {
        return data.rawRepo;
      },
    };
    // The entry changed on disk after the load: the save refuses, nothing is written.
    writeConfig(`${BASE_CONFIG}helper:\n  mcpServers:\n    brave:\n      command: EXTERNAL-CMD\n`);
    expect(
      errorCodes(() =>
        runEffectSync(
          { type: "mcp", effect: { type: "save", name: "brave", entry: { command: "npx", args: ["-y", "z"] }, replace: true } },
          ctx,
        ),
      ),
    ).toBe("CHANGED");
    expect(readFileSync(configFile(), "utf8")).toContain("EXTERNAL-CMD");
    // A load that matches the disk saves, and the next load removes the entry.
    const data2 = loadSettingsData({ cwd: repo, env: process.env });
    const ctx2: EffectContext = {
      ...effectCtx(repo),
      get rawRepo(): unknown {
        return data2.rawRepo;
      },
    };
    expect(runEffectSync({ type: "mcp", effect: { type: "save", name: "brave", entry: { command: "npx", args: ["-y", "z"] }, replace: true } }, ctx2)).toBe(
      "Saved MCP server 'brave'",
    );
    expect(listServers(repo).find((s) => s.name === "brave")!.entry.args).toEqual(["-y", "z"]);
    const data3 = loadSettingsData({ cwd: repo, env: process.env });
    const ctx3: EffectContext = {
      ...effectCtx(repo),
      get rawRepo(): unknown {
        return data3.rawRepo;
      },
    };
    runEffectSync({ type: "mcp", effect: { type: "remove", name: "brave" } }, ctx3);
    expect(listServers(repo)).toEqual([]);
  });

  it("save followed by roles for the same server in one list works", () => {
    writeConfig(`${BASE_CONFIG}helper:\n  mcpServers:\n    brave:\n      command: npx\n`);
    const loaded = loadSettingsData({ cwd: repo, env: process.env });
    const written = new Set<string>();
    // The app reloads the data between effects; this holder mirrors that.
    let raw = loaded.rawRepo;
    const ctx: EffectContext = {
      ...effectCtx(repo),
      get rawRepo(): unknown {
        return raw;
      },
      serverSnapshot: loaded.rawRepo,
      get serversWritten(): ReadonlySet<string> {
        return written;
      },
    };
    // The save expects the snapshot entry; it lands.
    expect(
      runEffectSync(
        { type: "mcp", effect: { type: "save", name: "brave", entry: { command: "npx", args: ["-y", "z"] }, replace: true } },
        ctx,
      ),
    ).toBe("Saved MCP server 'brave'");
    written.add("brave");
    raw = loadSettingsData({ cwd: repo, env: process.env }).rawRepo; // the reload between effects
    // The roles change expects the reloaded entry (the list's own write), not the stale snapshot.
    expect(runEffectSync({ type: "mcp", effect: { type: "setRoles", name: "brave", roles: ["coder"] } }, ctx)).toBe(
      "Updated roles for brave",
    );
    const entry = listServers(repo).find((s) => s.name === "brave")!.entry;
    expect(entry.args).toEqual(["-y", "z"]);
    expect(entry.roles).toEqual(["coder"]);
    // Without the list's own write tracked, the roles change would fail as changed on the
    // snapshot the save already replaced.
    const stale: EffectContext = {
      ...effectCtx(repo),
      get rawRepo(): unknown {
        return loaded.rawRepo;
      },
      serverSnapshot: loaded.rawRepo,
    };
    expect(errorCodes(() => runEffectSync({ type: "mcp", effect: { type: "setRoles", name: "brave", roles: ["coder"] } }, stale))).toBe("CHANGED");
  });
});

describe("concurrent change of a limits field", () => {
  it("on CHANGED the Limits form returns to the list with the reloaded value, not the stale form", async () => {
    writeConfig(BASE_CONFIG);
    const input = new FakeInput();
    const output = makeOutput();
    const promise = runSettings({ cwd: repo, tab: "limits", input: input as unknown as NodeJS.ReadStream, output: output.stream });
    active.push({ input, promise });
    await sleep(20);
    input.emitData(K.down); // maxParallel -> time limit
    input.emitData(K.enter); // open the field (unset, prefilled empty)
    input.emitData("12");
    // The file changes on disk while the field is open.
    writeConfig(`${BASE_CONFIG}helper:\n  timeoutMinutes: 40\n`);
    input.emitData(K.enter); // submit -> CHANGED
    await waitFor(() => visible(output.chunks.join("")).includes("changed outside"));
    const text = visible(output.chunks.join(""));
    expect(text).toContain("The file was changed outside; nothing was written.");
    const frameText = visible(output.chunks[output.chunks.length - 1] ?? "");
    expect(frameText).toContain("40 minutes");
    expect(frameText).not.toContain("Empty = default"); // the form closed; the list is shown
    expect(readFileSync(configFile(), "utf8")).toContain("timeoutMinutes: 40");
    input.emitData(K.ctrlC);
    await promise;
    active.pop();
  });
});

describe("a blocked repo tab recovers", () => {
  it("shows the tab as soon as the file is valid: the next key press reloads", async () => {
    writeConfig("maxParallel: 3\nroles: [unclosed\n");
    const input = new FakeInput();
    const output = makeOutput();
    const promise = runSettings({ cwd: repo, tab: "mcp", input: input as unknown as NodeJS.ReadStream, output: output.stream });
    active.push({ input, promise });
    await sleep(20);
    expect(lastFrame(output).includes("Invalid config")).toBe(true);
    // Fix the file in another terminal; the next key press reloads and the tab works.
    writeConfig(`${BASE_CONFIG}helper:\n  mcpServers:\n    brave:\n      command: npx\n`);
    input.emitData("a"); // the MCP tab is usable again: the add wizard opens
    await sleep(20);
    const text = lastFrame(output);
    expect(text.includes("Invalid config")).toBe(false);
    expect(text).toContain("Choose a preset");
    input.emitData(K.ctrlC);
    await promise;
    active.pop();
  });

  it("reloads about every 2 s while blocked, with no key press", async () => {
    writeConfig("maxParallel: 3\nroles: [unclosed\n");
    const input = new FakeInput();
    const output = makeOutput();
    const promise = runSettings({ cwd: repo, tab: "roles", input: input as unknown as NodeJS.ReadStream, output: output.stream });
    active.push({ input, promise });
    await sleep(20);
    expect(lastFrame(output).includes("Invalid config")).toBe(true);
    // Fix the file; without any key press the tick reload shows the tab within a couple of seconds.
    writeConfig(BASE_CONFIG);
    await waitFor(() => !lastFrame(output).includes("Invalid config"), 6000);
    input.emitData(K.ctrlC);
    await promise;
    active.pop();
  });

  it("blocks Models and Keys for an invalid config and for a bad models.yaml, and recovers with no key press", async () => {
    // Invalid repo config: the Models tab opens the error screen and ignores its own keys.
    writeConfig("maxParallel: 3\nroles: [unclosed\n");
    {
      const input = new FakeInput();
      const output = makeOutput();
      const promise = runSettings({ cwd: repo, tab: "models", input: input as unknown as NodeJS.ReadStream, output: output.stream });
      active.push({ input, promise });
      await sleep(20);
      expect(lastFrame(output)).toContain("Invalid config");
      expect(unwrapped(output)).toContain("config.yaml");
      input.emitData("a"); // the add wizard must not open on the error screen
      await sleep(20);
      expect(lastFrame(output)).toContain("Invalid config");
      expect(lastFrame(output)).not.toContain("Choose a model provider");
      // Fixed in another terminal: the tick reload brings the Models list back without a key press.
      writeConfig(BASE_CONFIG);
      await waitFor(() => !lastFrame(output).includes("Invalid config"), 6000);
      expect(lastFrame(output)).toContain("Claude login");
      input.emitData(K.ctrlC);
      await promise;
      active.pop();
    }
    // Invalid models.yaml: the Keys tab is blocked too, and recovers when models.yaml is fixed.
    writeFileSync(join(home, "models.yaml"), "profiles: [unclosed");
    {
      const input = new FakeInput();
      const output = makeOutput();
      const promise = runSettings({ cwd: repo, tab: "keys", input: input as unknown as NodeJS.ReadStream, output: output.stream });
      active.push({ input, promise });
      await sleep(20);
      expect(lastFrame(output)).toContain("Invalid config");
      expect(unwrapped(output)).toContain("models.yaml");
      input.emitData("k");
      await sleep(20);
      expect(lastFrame(output)).toContain("Invalid config");
      writeFileSync(join(home, "models.yaml"), "profiles:\n  shared-p:\n    backend: anthropic\n    model: m\n");
      await waitFor(() => !lastFrame(output).includes("Invalid config"), 6000);
      expect(lastFrame(output)).toContain("No keys yet");
      input.emitData(K.ctrlC);
      await promise;
      active.pop();
    }
  });

  it("shows the error screen on the Keys tab for an invalid repo config", async () => {
    writeConfig("maxParallel: 3\nroles: [unclosed\n");
    const input = new FakeInput();
    const output = makeOutput();
    const promise = runSettings({ cwd: repo, tab: "keys", input: input as unknown as NodeJS.ReadStream, output: output.stream });
    active.push({ input, promise });
    await sleep(20);
    expect(lastFrame(output)).toContain("Invalid config");
    expect(unwrapped(output)).toContain("config.yaml");
    input.emitData("k"); // no key input opens
    await sleep(20);
    expect(lastFrame(output)).toContain("Invalid config");
    input.emitData(K.ctrlC);
    await promise;
    active.pop();
  });

  it("does not poll while nothing is blocked", async () => {
    writeConfig(`${BASE_CONFIG}helper:\n  mcpServers:\n    brave:\n      command: npx\n`);
    const input = new FakeInput();
    const output = makeOutput();
    const promise = runSettings({ cwd: repo, tab: "mcp", input: input as unknown as NodeJS.ReadStream, output: output.stream });
    active.push({ input, promise });
    await sleep(20);
    expect(visible(output.chunks.join("")).includes("brave")).toBe(true);
    // Add a server on disk: nothing is blocked, so nothing reloads and the list stays.
    writeConfig(`${BASE_CONFIG}helper:\n  mcpServers:\n    brave:\n      command: npx\n    ghost:\n      command: npx\n`);
    await sleep(2300);
    expect(visible(output.chunks.join("")).includes("ghost")).toBe(false);
    input.emitData(K.ctrlC);
    await promise;
    active.pop();
  });

  it("picks up `harness init` outside a harness repo: the tick reload shows the tab", async () => {
    // The repo has no .harness/config.yaml: the repo tabs show the init screen, blocked.
    const input = new FakeInput();
    const output = makeOutput();
    const promise = runSettings({ cwd: repo, tab: "roles", input: input as unknown as NodeJS.ReadStream, output: output.stream });
    active.push({ input, promise });
    await sleep(20);
    expect(lastFrame(output).includes("harness init")).toBe(true);
    // Another terminal runs `harness init`: the config file appears.
    mkdirSync(join(repo, ".harness"), { recursive: true });
    writeConfig(BASE_CONFIG);
    await waitFor(() => !lastFrame(output).includes("harness init"), 6000);
    input.emitData(K.ctrlC);
    await promise;
    active.pop();
  });
});

describe("setMode completion after quit", () => {
  it("does nothing when the user quit before the completion ran", async () => {
    const statuses: [string, string][] = [];
    let reloads = 0;
    const ctx: EffectContext = {
      cwd: repo,
      repoRoot: repo,
      env: process.env,
      deliver: () => undefined,
      cancel: () => undefined,
      trackAbort: () => undefined,
      requestQuit: () => undefined,
      isQuitting: () => true, // the user quit while modeCmd was running
      setStatus: (kind, text) => { statuses.push([kind, text]); },
      reload: () => { reloads++; },
      startProbe: () => undefined,
    };
    runEffectSync({ type: "setMode", mode: "autonomous" }, ctx);
    await waitFor(() => getMode(repo) === "autonomous"); // modeCmd finished
    await sleep(50); // let the completion handler run
    expect(statuses).toEqual([]);
    expect(reloads).toBe(0);
  });
});

describe("probe abort", () => {
  it("probeServer ends the child process and settles when the signal aborts", async () => {
    const dir = mkdtempSync(join(tmpdir(), "th-probe-abort-"));
    dirs.push(dir);
    const marker = join(dir, "gone");
    const script = writeHangScript(dir, marker);
    const ctrl = new AbortController();
    const pending = probeServer({ command: process.execPath, args: [script] }, process.env, { signal: ctrl.signal });
    await waitFor(() => existsSync(join(dir, "started")));
    const aborted = Date.now();
    ctrl.abort();
    const result = await pending;
    const elapsed = Date.now() - aborted;
    expect(result.ok).toBe(false);
    // Without the signal support the probe would run to its 60 s timeout.
    expect(elapsed).toBeLessThan(5000);
    // The child process died (its SIGTERM handler wrote the marker), not just the probe returned.
    await waitFor(() => existsSync(marker));
  });

  it("quitting ends a running probe: the child process dies with the app", async () => {
    const dir = mkdtempSync(join(tmpdir(), "th-probe-quit-"));
    dirs.push(dir);
    const marker = join(dir, "gone");
    const script = writeHangScript(dir, marker);
    writeConfig(
      `roles:
  coder: { profile: p }
profiles:
  p: { backend: anthropic, model: m }
helper:
  mcpServers:
    hang:
      command: ${JSON.stringify(process.execPath)}
      args: ${JSON.stringify([script])}
`,
    );
    const input = new FakeInput();
    const output = makeOutput();
    const promise = runSettings({ cwd: repo, tab: "mcp", input: input as unknown as NodeJS.ReadStream, output: output.stream });
    active.push({ input, promise });
    await sleep(20);
    input.emitData("t"); // the probe starts and never completes
    await waitFor(() => existsSync(join(dir, "started")));
    input.emitData(K.ctrlC); // quit
    await promise;
    active.pop();
    // The child was terminated with the app, not left alive until the probe timeout.
    await waitFor(() => existsSync(marker));
  });

  it("leaving the test screen ends the running probe", async () => {
    const dir = mkdtempSync(join(tmpdir(), "th-probe-leave-"));
    dirs.push(dir);
    const marker = join(dir, "gone");
    const script = writeHangScript(dir, marker);
    writeConfig(
      `roles:
  coder: { profile: p }
profiles:
  p: { backend: anthropic, model: m }
helper:
  mcpServers:
    hang:
      command: ${JSON.stringify(process.execPath)}
      args: ${JSON.stringify([script])}
`,
    );
    const input = new FakeInput();
    const output = makeOutput();
    const promise = runSettings({ cwd: repo, tab: "mcp", input: input as unknown as NodeJS.ReadStream, output: output.stream });
    active.push({ input, promise });
    await sleep(20);
    input.emitData("t"); // the probe starts and never completes
    await waitFor(() => existsSync(join(dir, "started")));
    input.emitData(K.escape); // leave the running test screen
    await waitFor(() => existsSync(marker));
    const lastFrame = visible(output.chunks[output.chunks.length - 1] ?? "");
    expect(lastFrame).not.toContain("Testing hang");
    input.emitData(K.ctrlC);
    await promise;
    active.pop();
  });
});

describe("moving a repo's models to shared through the app", () => {
  it("moves the model into models.yaml, shows the report and never shows the key value", async () => {
    process.env.MOVE_KEY = "sk-move-secret-value";
    writeConfig(`maxParallel: 3
roles:
  coder: { profile: p }
profiles:
  p: { backend: custom, baseUrl: "http://h:8080", model: m, tokenEnv: MOVE_KEY }
`);
    const input = new FakeInput();
    const output = makeOutput(100, 30);
    const promise = runSettings({ cwd: repo, input: input as unknown as NodeJS.ReadStream, output: output.stream });
    active.push({ input, promise });
    await waitFor(() => visible(output.chunks.join("")).includes("m  move this repo's models to shared"));
    // The offer's key hint appears in the footer, and m opens the plan.
    expect(visible(output.chunks.join(""))).toContain("m move");
    input.emitData("m");
    await waitFor(() => visible(output.chunks.join("")).includes("Move these models?"));
    const planText = visible(output.chunks.join(""));
    expect(planText).toContain("p  moves to shared");
    expect(planText).toContain("save MOVE_KEY for http://h:8080 from the environment");
    // Move past the model to the environment key option, tick it, then confirm.
    input.emitData(K.down);
    await sleep(10);
    input.emitData(" ");
    await sleep(10);
    input.emitData("y");
    await waitFor(() => visible(output.chunks.join("")).includes("Moved model 'p'"));
    await waitFor(() => existsSync(modelsFile(process.env)));
    const config = parseYaml(readFileSync(configFile(), "utf8"));
    expect(config.profiles?.p).toBeUndefined();
    const shared = parseYaml(readFileSync(modelsFile(process.env), "utf8"));
    expect(shared.profiles?.p?.model).toBe("m");
    expect(shared.profiles?.p?.tokenEnv).toBe("MOVE_KEY");
    const text = visible(output.chunks.join(""));
    expect(text).toContain("Moved model 'p' to the shared models file");
    expect(text).toContain("Saved key MOVE_KEY");
    expect(text).toContain("Moved this repo's models to shared");
    // The key value appears nowhere on any screen.
    expect(text).not.toContain("sk-move-secret-value");
    input.emitData(K.ctrlC);
    await promise;
    active.pop();
  });

  it("moves nothing and shows the error when the config changes between plan and y", async () => {
    writeFileSync(
      modelsFile(process.env),
      "profiles:\n  shared-p:\n    backend: anthropic\n    model: s\n",
    );
    writeConfig(`maxParallel: 3
roles:
  coder: { profile: p }
profiles:
  p: { backend: anthropic, model: m }
`);
    const input = new FakeInput();
    const output = makeOutput(100, 30);
    const promise = runSettings({ cwd: repo, input: input as unknown as NodeJS.ReadStream, output: output.stream });
    active.push({ input, promise });
    await waitFor(() => visible(output.chunks.join("")).includes("m  move this repo's models to shared"));
    input.emitData("m");
    await waitFor(() => visible(output.chunks.join("")).includes("Move these models?"));
    // Change the repo config behind the app's back: the new model makes the shown plan stale.
    writeConfig(`maxParallel: 3
roles:
  coder: { profile: p }
profiles:
  p: { backend: anthropic, model: m }
  q: { backend: anthropic, model: other }
`);
    input.emitData("y");
    await waitFor(() => visible(output.chunks.join("")).includes("changed outside"));
    const last = visible(output.chunks[output.chunks.length - 1] ?? "");
    // Back on the list, with the error shown once by the shell (not repeated in the body).
    expect(last).not.toContain("Move these models?");
    expect(last).toContain("changed outside; nothing was written");
    expect((last.match(/changed outside/g) ?? []).length).toBe(1);
    const config = parseYaml(readFileSync(configFile(), "utf8"));
    expect(config.profiles.p).toBeDefined();
    expect(config.profiles.q).toBeDefined();
    const shared = parseYaml(readFileSync(modelsFile(process.env), "utf8"));
    expect(shared.profiles.p).toBeUndefined();
    expect(shared.profiles["shared-p"]).toBeDefined();
    input.emitData(K.ctrlC);
    await promise;
    active.pop();
  });
});

describe("the render-fallback line", () => {
  it("is cleaned of control characters and cut to the width", () => {
    expect(renderErrorText("boom\u0007\u001b[31mtext", 40)).toBe("boomtext");
    expect(renderErrorText("x".repeat(50), 10)).toBe(`${"x".repeat(9)}…`);
    expect(renderErrorText("anything", 1)).toBe("…");
  });
});
