import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HarnessError } from "../src/errors.js";
import { keyStatus, launchEnv, readKeys, secretsFile, setKey, unsetKey } from "../src/helper-mcp/keys.js";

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
  if (savedHome === undefined) delete process.env.HARNESS_HOME;
  else process.env.HARNESS_HOME = savedHome;
  if (savedListedKey === undefined) delete process.env.LISTED_KEY;
  else process.env.LISTED_KEY = savedListedKey;
  rmSync(home, { recursive: true, force: true });
});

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
