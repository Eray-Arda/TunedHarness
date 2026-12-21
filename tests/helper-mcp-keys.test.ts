import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { HarnessError } from "../src/errors.js";
import {
  keyStatus,
  launchEnv,
  readKeys,
  secretsFile,
  secretsLockFile,
  setKey,
  unsetKey,
} from "../src/helper-mcp/keys.js";
import { withLockSync } from "../src/lock.js";

const ROOT = resolve(import.meta.dirname, "..");
const KEYS_MODULE = pathToFileURL(join(ROOT, "dist", "helper-mcp", "keys.js")).href;
const children: ChildProcess[] = [];

let home: string;
let savedHome: string | undefined;
let savedListedKey: string | undefined;

beforeEach(() => {
  savedHome = process.env.HARNESS_HOME;
  savedListedKey = process.env.LISTED_KEY;
  home = mkdtempSync(join(tmpdir(), "harness-keys-"));
  process.env.HARNESS_HOME = home;
  delete process.env.LISTED_KEY;
});
afterEach(() => {
  for (const child of children.splice(0)) {
    try {
      child.kill("SIGKILL");
    } catch {
      /* already gone */
    }
  }
  if (savedHome === undefined) delete process.env.HARNESS_HOME;
  else process.env.HARNESS_HOME = savedHome;
  if (savedListedKey === undefined) delete process.env.LISTED_KEY;
  else process.env.LISTED_KEY = savedListedKey;
  rmSync(home, { recursive: true, force: true });
});

async function waitFor(cond: () => boolean, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const envAt = (dir = home): NodeJS.ProcessEnv => ({ HARNESS_HOME: dir });

function helperWith(envNames: string[]) {
  return {
    timeoutMinutes: 30,
    stallMinutes: 15,
    allowedDomains: [],
    web: true,
    allowLocalBinding: false,
    mcpServers: { srv: { command: "npx", env: envNames } },
  };
}

function codeOf(fn: () => unknown): HarnessError {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(HarnessError);
    return e as HarnessError;
  }
  throw new Error("expected throw");
}

describe("harness key store", () => {
  it("secretsFile lives in HARNESS_HOME", () => {
    expect(secretsFile(envAt())).toBe(join(home, "secrets.env"));
    expect(secretsFile({ HARNESS_HOME: "/x" } as NodeJS.ProcessEnv)).toBe(join("/x", "secrets.env"));
  });

  it("setKey then readKeys round-trips", () => {
    setKey("BRAVE_API_KEY", "abc123", envAt());
    expect(readKeys(envAt())).toEqual({ BRAVE_API_KEY: "abc123" });
    expect(readFileSync(secretsFile(envAt()), "utf8")).toBe("BRAVE_API_KEY=abc123\n");
  });

  it("creates the directory 0700 and the file 0600 with no temp leftovers", () => {
    const dir = join(home, "nested", "harness-home");
    setKey("A", "1", envAt(dir));
    expect(secretsFile(envAt(dir))).toBe(join(dir, "secrets.env"));
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(secretsFile(envAt(dir))).mode & 0o777).toBe(0o600);
    expect(readdirSync(dir)).toEqual(["secrets.env"]);
  });

  it("setKey rejects reserved names, invalid names, empty values and newlines", () => {
    for (const name of ["OPENCODE_API_KEY", "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "CLAUDE_CONFIG_DIR"]) {
      const e = codeOf(() => setKey(name, "x", envAt()));
      expect(e.code).toBe("BAD_ARGS");
      expect(e.message).toMatch(/reserved/i);
      expect(readKeys(envAt())).toEqual({});
    }
    for (const name of ["bad-name", "1BAD", "has space", ""]) {
      expect(codeOf(() => setKey(name, "x", envAt())).code).toBe("BAD_ARGS");
    }
    const empty = codeOf(() => setKey("FOO", "", envAt()));
    expect(empty.code).toBe("BAD_ARGS");
    const newline = codeOf(() => setKey("FOO", "line1\nline2", envAt()));
    expect(newline.code).toBe("BAD_ARGS");
    expect(newline.message).not.toContain("line1");
    expect(readKeys(envAt())).toEqual({});
  });

  it("unsetKey rejects invalid or reserved names", () => {
    expect(codeOf(() => unsetKey("OPENCODE_API_KEY", envAt())).code).toBe("BAD_ARGS");
    expect(codeOf(() => unsetKey("bad-name", envAt())).code).toBe("BAD_ARGS");
  });

  it("unsetKey removes only that line", () => {
    setKey("A", "one", envAt());
    setKey("B", "two", envAt());
    unsetKey("A", envAt());
    expect(readKeys(envAt())).toEqual({ B: "two" });
    expect(readFileSync(secretsFile(envAt()), "utf8")).toBe("B=two\n");
    unsetKey("MISSING", envAt());
    expect(readKeys(envAt())).toEqual({ B: "two" });
  });

  it("keyStatus reports store and env sources without exposing values", () => {
    setKey("A", "store-secret", envAt());
    const statuses = keyStatus(["A", "B", "C"], { ...envAt(), B: "env-secret" });
    expect(statuses).toEqual([
      { name: "A", set: true, source: "store" },
      { name: "B", set: true, source: "env" },
      { name: "C", set: false, source: null },
    ]);
    const text = JSON.stringify(statuses);
    expect(text).not.toContain("store-secret");
    expect(text).not.toContain("env-secret");
  });

  it("store wins over env in keyStatus", () => {
    setKey("A", "store-secret", envAt());
    expect(keyStatus(["A"], { ...envAt(), A: "env-value" })).toEqual([
      { name: "A", set: true, source: "store" },
    ]);
  });

  it("reserved names are never read from the store", () => {
    writeFileSync(secretsFile(envAt()), "OPENCODE_API_KEY=leak\nFOO=bar\n", { mode: 0o600 });
    expect(readKeys(envAt())).toEqual({ FOO: "bar" });
    expect(keyStatus(["OPENCODE_API_KEY"], envAt())).toEqual([
      { name: "OPENCODE_API_KEY", set: false, source: null },
    ]);
    expect(keyStatus(["OPENCODE_API_KEY"], { ...envAt(), OPENCODE_API_KEY: "envval" })).toEqual([
      { name: "OPENCODE_API_KEY", set: true, source: "env" },
    ]);
    const out = launchEnv(helperWith(["OPENCODE_API_KEY", "FOO"]), { ...envAt(), OPENCODE_API_KEY: "envval" });
    expect(out.OPENCODE_API_KEY).toBe("envval");
    expect(out.FOO).toBe("bar");
  });

  it("launchEnv overrides a stale process.env value for a listed name and ignores stored names no server lists", () => {
    setKey("LISTED_KEY", "fresh", envAt());
    setKey("UNLISTED_KEY", "other", envAt());
    const helper = helperWith(["LISTED_KEY"]);

    const fromBase = launchEnv(helper, { HARNESS_HOME: home, LISTED_KEY: "stale", KEEP_ME: "1" });
    expect(fromBase.LISTED_KEY).toBe("fresh");
    expect(fromBase.UNLISTED_KEY).toBeUndefined();
    expect(fromBase.KEEP_ME).toBe("1");

    process.env.LISTED_KEY = "stale-process";
    const fromProcess = launchEnv(helper);
    expect(fromProcess.LISTED_KEY).toBe("fresh");
    expect(fromProcess.UNLISTED_KEY).toBeUndefined();
    expect(fromProcess.HARNESS_HOME).toBe(home);

    // Store location falls back to process.env when the base env has no HARNESS_HOME.
    expect(launchEnv(helper, {}).LISTED_KEY).toBe("fresh");

    // No configured servers: nothing from the store is added or overridden.
    expect(launchEnv(undefined, { HARNESS_HOME: home, LISTED_KEY: "stale" }).LISTED_KEY).toBe("stale");
  });
});

describe("harness key store locking", { timeout: 30_000 }, () => {
  const WORKER_SOURCE = `
import { existsSync, writeFileSync } from "node:fs";
const [keysModule, home, id, iterationsRaw, readyPath, startPath] = process.argv.slice(1);
const { setKey, unsetKey } = await import(keysModule);
const env = { HARNESS_HOME: home };
const cell = new Int32Array(new SharedArrayBuffer(4));
writeFileSync(readyPath, "");
while (!existsSync(startPath)) Atomics.wait(cell, 0, 0, 2);
for (let i = 0; i < Number(iterationsRaw); i++) {
  setKey("K_" + id + "_" + i, "v_" + id + "_" + i, env);
  if (i === 0) unsetKey("OLD_" + id, env);
}
`;

  it("concurrent processes do not lose setKey/unsetKey updates and keep 0600/0700", async () => {
    setKey("KEEP", "keep", envAt());
    const workers = 6;
    const iterations = 8;
    for (let i = 0; i < workers; i++) setKey(`OLD_${i}`, `old_${i}`, envAt());
    const ready = Array.from({ length: workers }, (_, i) => join(home, `ready-${i}`));
    const start = join(home, "start");
    const exits: Promise<number | null>[] = [];
    const errors: string[] = [];
    for (let i = 0; i < workers; i++) {
      const child = spawn(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          WORKER_SOURCE,
          KEYS_MODULE,
          home,
          String(i),
          String(iterations),
          ready[i]!,
          start,
        ],
        { stdio: ["ignore", "ignore", "pipe"], env: { ...process.env, HARNESS_HOME: home } },
      );
      children.push(child);
      child.stderr.on("data", (chunk) => errors.push(String(chunk)));
      exits.push(new Promise<number | null>((resolve) => child.once("close", (code) => resolve(code))));
    }
    await Promise.all(ready.map((file) => waitFor(() => {
      try {
        statSync(file);
        return true;
      } catch {
        return false;
      }
    })));
    writeFileSync(start, "");
    expect(await Promise.all(exits)).toEqual(Array(workers).fill(0));
    expect(errors.join("")).toBe("");

    const expected: Record<string, string> = { KEEP: "keep" };
    for (let i = 0; i < workers; i++) {
      for (let j = 0; j < iterations; j++) expected[`K_${i}_${j}`] = `v_${i}_${j}`;
    }
    expect(readKeys(envAt())).toEqual(expected);
    expect(statSync(secretsFile(envAt())).mode & 0o777).toBe(0o600);
    expect(statSync(home).mode & 0o777).toBe(0o700);
    expect(readdirSync(home).sort()).toEqual(
      ["secrets.env", ...ready.map((f) => f.slice(home.length + 1)), "start"].sort(),
    );
  });

  it("setKey waits for another process holding the key-store lock", async () => {
    setKey("SEED", "1", envAt());
    const lock = secretsLockFile(envAt());
    const started = join(home, "child-started");
    const done = join(home, "child-done");
    const childSource = `
import { writeFileSync } from "node:fs";
const [keysModule, home, startedPath, donePath] = process.argv.slice(1);
const { setKey } = await import(keysModule);
writeFileSync(startedPath, "");
setKey("WAITED", "yes", { HARNESS_HOME: home });
writeFileSync(donePath, "");
`;
    const cell = new Int32Array(new SharedArrayBuffer(4));
    let exitPromise!: Promise<number | null>;
    withLockSync(lock, () => {
      const child = spawn(
        process.execPath,
        ["--input-type=module", "-e", childSource, KEYS_MODULE, home, started, done],
        { stdio: "ignore" },
      );
      children.push(child);
      exitPromise = new Promise<number | null>((resolve) => child.once("close", (code) => resolve(code)));
      const deadline = Date.now() + 5000;
      while (!(() => {
        try {
          statSync(started);
          return true;
        } catch {
          return false;
        }
      })()) {
        if (Date.now() > deadline) throw new Error("child did not start");
        Atomics.wait(cell, 0, 0, 5);
      }
      Atomics.wait(cell, 0, 0, 200);
      expect((() => {
        try {
          statSync(done);
          return true;
        } catch {
          return false;
        }
      })()).toBe(false);
    });
    expect(await exitPromise).toBe(0);
    expect(readKeys(envAt())).toEqual({ SEED: "1", WAITED: "yes" });
    expect(readFileSync(secretsFile(envAt()), "utf8")).toBe("SEED=1\nWAITED=yes\n");
  });
});
