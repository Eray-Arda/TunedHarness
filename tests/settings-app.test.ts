import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import { runEffectSync, type EffectContext } from "../src/settings/actions.js";
import { runSettings } from "../src/settings/app.js";
import { loadSettingsData } from "../src/settings/data.js";
import { secretsFile } from "../src/helper-mcp/keys.js";
import { getMode } from "../src/state.js";
import type { ConfigEdit } from "../src/settings/types.js";

const ROOT = resolve(import.meta.dirname, "..");
const FAKE = join(ROOT, "tests", "fixtures", "fake-mcp-server.mjs");
const ENV_KEYS = ["HARNESS_HOME", "FAKE_PROBE_LEAK_SECRET", "FAKE_MCP_FAIL_LIST_ONCE", "BRAVE_API_KEY"];

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function waitFor(check: () => boolean, ms = 5000): Promise<void> {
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

  it("loads with a damaged models.yaml: error names the file and the repo tabs are blocked", () => {
    writeConfig(BASE_CONFIG);
    // A valid shared file first, then damage it: a missing file would mean "no shared models".
    writeFileSync(join(home, "models.yaml"), "profiles:\n  shared-p:\n    backend: anthropic\n    model: m\n");
    writeFileSync(join(home, "models.yaml"), "profiles: [unclosed");
    const data = loadSettingsData({ cwd: repo, env: process.env });
    expect(data.error).toContain("models.yaml");
    expect(data.config).toBeUndefined(); // the repo tabs are blocked
    expect(data.models.length).toBe(0);
  });

  it("loads with an invalid repo config: error names the file and Models and Keys keep working", () => {
    writeConfig("maxParallel: 3\nroles: [unclosed\n");
    const data = loadSettingsData({ cwd: repo, env: process.env });
    expect(data.error).toContain("config.yaml");
    expect(data.config).toBeUndefined();
    // The shared models still load for the Models and Keys tabs.
    expect(Array.isArray(data.models)).toBe(true);
    expect(Array.isArray(data.keys)).toBe(true);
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

describe("runSettings probe redaction", { timeout: 30_000 }, () => {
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
