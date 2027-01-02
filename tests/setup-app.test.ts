import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildProgram, initCmd } from "../src/cli.js";
import { loadConfig } from "../src/config.js";
import { resolveModelKey } from "../src/model-keys.js";
import { findLocalServers, runSetup } from "../src/setup/app.js";
import { getMode } from "../src/state.js";
import { DOWN, ENTER, LIST } from "./setup-fixtures.js";
import { setupRepo } from "./setup-repo.js";

const KEY = "sk-or-SECRET-123";
const ESC = "\x1b", CTRL_C = "\x03";

class FakeInput extends EventEmitter {
  raw: boolean[] = [];
  constructor(readonly isTTY = true) { super(); }
  setRawMode(mode: boolean): this { this.raw.push(mode); return this; }
  resume(): this { return this; }
  pause(): this { return this; }
}
class FakeOutput extends EventEmitter {
  columns = 90;
  rows = 30;
  text = "";
  constructor(readonly isTTY = true) { super(); }
  write(s: string): boolean { this.text += s; return true; }
}

let t: ReturnType<typeof setupRepo>;
let requests: { url: string; auth: string | null; signal?: AbortSignal | null }[];
let answer: (url: string) => Response | Promise<Response>;
const fakeFetch = (async (url: string | URL | Request, init?: RequestInit) => {
  requests.push({ url: String(url), auth: new Headers(init?.headers).get("authorization"), signal: init?.signal });
  return answer(String(url));
}) as typeof fetch;

beforeEach(() => {
  t = setupRepo();
  process.env.HARNESS_ALL_PROVIDERS = "1";
  process.env.HARNESS_CLAUDE_BIN = process.execPath;
  requests = [];
  answer = (url) => (url.endsWith("/models")
    ? new Response(JSON.stringify({ data: LIST.map((m) => ({ id: m.id, name: m.name })) }), { status: 200 })
    : new Response("busy", { status: 500 }));
});
afterEach(() => t.restore());

function open() {
  const input = new FakeInput();
  const output = new FakeOutput();
  let shown = 0;
  const done = runSetup({
    root: t.repo, fetch: fakeFetch,
    input: input as unknown as NodeJS.ReadStream, output: output as unknown as NodeJS.WriteStream,
  });
  done.catch(() => {});
  return {
    input, output, done,
    /** Wait until the newest frame holds this text. */
    async sees(text: string): Promise<void> {
      await expect.poll(() => output.text.slice(shown).split("\x1b[H").at(-1), { timeout: 5000 }).toContain(text);
    },
    send(...chunks: string[]): void { for (const c of chunks) { shown = output.text.length; input.emit("data", c); } },
  };
}
type Opened = ReturnType<typeof open>;
const restored = (s: Opened): void => {
  expect(s.input.raw).toEqual([true, false]);
  expect(s.output.text.split("\x1b[?1049l").length).toBe(2);
};

/** Choose OpenRouter, paste a key and arrive at the page. */
async function toPage(s: Opened): Promise<void> {
  await s.sees("OpenRouter");
  s.send(DOWN, DOWN, ENTER);
  await s.sees("key");
  s.send(`\x1b[200~${KEY}\n\x1b[201~`);
  s.send(ENTER);
  await s.sees("Save");
}

describe("a first run", () => {
  it("leaves a repo whose roles work, a saved key and the next steps", async () => {
    const s = open();
    await toPage(s);
    s.send(ENTER);
    await s.sees("Enter");
    await expect.poll(() => existsSync(join(t.home, "setup.json"))).toBe(true);
    s.send(ENTER);
    expect(await s.done).toBe("saved");
    restored(s);
    const cfg = loadConfig(t.repo);
    for (const role of ["coder", "explorer", "reviewer"]) {
      expect(resolveModelKey(cfg.profiles[cfg.roles[role]!.profile]!)).toBe(KEY);
    }
    expect(getMode(t.repo)).toBe("autonomous");
    const after = s.output.text.split("\x1b[?1049l")[1]!;
    expect(after).toContain("Initialised TunedHarness");
    expect(after).toMatch(/commit \.gitignore/);
    expect(after).toMatch(/claude.*codex/);
    expect(after).toContain("The test failed: ");
    expect(s.output.text).not.toContain(KEY);
    for (const r of requests) expect(new URL(r.url).origin).toBe("https://openrouter.ai");

    // The next repo on this computer: the page is filled in, and Enter saves it.
    rmSync(join(t.repo, ".harness"), { recursive: true });
    const second = open();
    await second.sees("Save");
    second.send(ENTER);
    await expect.poll(() => existsSync(t.config)).toBe(true);
    await second.sees("Enter");
    second.send(ENTER);
    expect(await second.done).toBe("saved");
    expect(loadConfig(t.repo).roles).toEqual(cfg.roles);
  });

  it("a save that fails says so after the terminal is restored, and exits with an error", async () => {
    const s = open();
    await toPage(s);
    writeFileSync(join(t.repo, ".harness"), "in the way");
    s.send(ENTER);
    await s.sees("repo config");
    s.send(ENTER);
    await expect(s.done).rejects.toMatchObject({ code: "SETUP_FAILED" });
    restored(s);
    expect(s.output.text).not.toContain(KEY);
  });

  it("a signal during saving lets the save finish", async () => {
    const s = open();
    await toPage(s);
    s.send(ENTER);
    process.emit("SIGTERM", "SIGTERM");
    expect(await s.done).toBe("saved");
    restored(s);
    expect(loadConfig(t.repo).roles.coder).toBeDefined();
    expect(getMode(t.repo)).toBe("autonomous");
  });
});

describe("leaving", () => {
  const steps: [string, (s: Opened) => Promise<void>][] = [
    ["the picker", async (s) => { await s.sees("OpenRouter"); }],
    ["the key screen", async (s) => { await s.sees("OpenRouter"); s.send(DOWN, DOWN, ENTER); await s.sees("key"); s.send(KEY); }],
    ["the loading screen", async (s) => {
      answer = () => new Promise(() => {});
      await s.sees("OpenRouter"); s.send(DOWN, DOWN, ENTER); await s.sees("key"); s.send(KEY); s.send(ENTER);
      await expect.poll(() => requests.length).toBe(1);
    }],
    ["the page", toPage],
  ];
  it.each(steps)("with Ctrl+C at %s writes nothing and stops every request", async (_name, reach) => {
    const before = t.files();
    const s = open();
    await reach(s);
    s.send(CTRL_C);
    expect(await s.done).toBe("left");
    restored(s);
    expect(t.files()).toEqual(before);
    expect(existsSync(t.home)).toBe(false);
    expect(s.output.text).not.toContain(KEY);
    if (_name === "the loading screen") expect(requests[0]!.signal!.aborted).toBe(true);
  });

  it("with Esc at the first screen writes nothing", async () => {
    const s = open();
    await s.sees("OpenRouter");
    s.send(ESC);
    expect(await s.done).toBe("left");
    expect(t.files()).toEqual({});
  });
});

describe("what is asked of whom", () => {
  it("looks for servers on this computer without a key, and gives up after a second", async () => {
    answer = (url) => (url.includes("11434") ? Response.json({ data: [] }) : new Promise<Response>(() => {}));
    const begin = Date.now();
    expect(await findLocalServers(fakeFetch)).toEqual(["http://127.0.0.1:11434"]);
    expect(Date.now() - begin).toBeLessThan(3000);
    expect(requests.map((r) => [r.url, r.auth])).toEqual([
      ["http://127.0.0.1:11434/v1/models", null], ["http://127.0.0.1:1234/v1/models", null],
    ]);
  });

  it("warns when helpers could not start", async () => {
    process.env.HARNESS_CLAUDE_BIN = join(t.dir, "missing");
    const s = open();
    await toPage(s);
    await s.sees("The claude command was not found");
    s.send(CTRL_C);
    await s.done;
  });
});

describe("harness init chooses", () => {
  const tty = (input: boolean, output: boolean) => ({
    input: new FakeInput(input) as unknown as NodeJS.ReadStream, output: new FakeOutput(output) as unknown as NodeJS.WriteStream,
  });
  const lines: string[] = [];
  const init = (o: object) => initCmd(t.repo, (l) => lines.push(l), { fetch: fakeFetch, ...o });

  it.each([
    ["stdin is a pipe", { ...tty(false, true) }],
    ["stdout is a pipe", { ...tty(true, false) }],
    ["--no-input is given", { ...tty(true, true), noInput: true }],
  ])("the scripted path when %s, and leaves the mode alone", async (_n, o) => {
    await init(o);
    expect(existsSync(t.config)).toBe(true);
    expect(getMode(t.repo)).toBe("supervised");
    expect((o.output as unknown as FakeOutput).text).toBe("");
  });

  it("the setup in a terminal", async () => {
    const io = tty(true, true);
    const done = init(io);
    await expect.poll(() => (io.output as unknown as FakeOutput).text).toContain("OpenRouter");
    (io.input as unknown as FakeInput).emit("data", CTRL_C);
    await done;
    expect(t.files()).toEqual({});
  });

  it("stops before the screen opens when a file it needs is unusable", async () => {
    const io = tty(true, true);
    t.models("profiles: 42\n");
    await expect(init(io)).rejects.toThrow(/models\.yaml/);
    rmSync(join(t.home, "models.yaml"));
    writeFileSync(join(t.repo, ".mcp.json"), "{ broken");
    await expect(init(io)).rejects.toThrow(/mcp\.json/);
    expect((io.output as unknown as FakeOutput).text).toBe("");
  });

  it("init has --no-input", () => {
    expect(buildProgram().commands.find((c) => c.name() === "init")!.options.map((o) => o.long)).toContain("--no-input");
  });
});
