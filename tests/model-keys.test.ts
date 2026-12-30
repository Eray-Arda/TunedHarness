import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NO_KEY_TOKEN, type HarnessConfig, type Profile } from "../src/config.js";
import { HarnessError } from "../src/errors.js";
import { buildHelperLaunch, missingLaunchEnv, removeHelperLaunchConfig } from "../src/profiles.js";
import {
  deleteModelKey,
  destinationOf,
  listModelKeys,
  modelKeySource,
  modelKeysFile,
  resolveModelKey,
  saveModelKey,
} from "../src/model-keys.js";
import { buildNotifyEnv } from "../src/notify.js";
import { NATIVE_VERSION } from "../src/runtime/native-launch.js";
import { runConfiguredVerification, runVerification } from "../src/verify.js";
import { removeTree } from "./remove-tree.js";
import { sandboxed } from "./sandboxed.js";

// Every test gets its own temp harness home; the store file lives beside the other harness state.
const dirs: string[] = [];
let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "harness-model-keys-"));
  dirs.push(home);
});
afterEach(() => {
  while (dirs.length) removeTree(dirs.pop()!);
});
function tempDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}
const envAt = (dir = home): NodeJS.ProcessEnv => ({ HARNESS_HOME: dir });

const HELPER: HarnessConfig["helper"] = {
  timeoutMinutes: 30, stallMinutes: 15, allowedDomains: [], web: false, allowLocalBinding: false, mcpServers: {},
};

function codeOf(fn: () => unknown): HarnessError {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(HarnessError);
    return e as HarnessError;
  }
  throw new Error("expected throw");
}

const custom = (baseUrl: string, tokenEnv = "LOCAL_TOKEN"): Profile => ({
  backend: "custom", model: "m", baseUrl, tokenEnv,
});
const statMode = (path: string): number => statSync(path).mode & 0o777;

describe("model key store", () => {
  it("uses a saved key when name and destination match, over the environment", () => {
    const profile = custom("https://h.test");
    const E = { HARNESS_HOME: home, LOCAL_TOKEN: "env-value" };
    expect(listModelKeys(envAt())).toEqual([]); // a missing store means no keys
    saveModelKey({ name: "LOCAL_TOKEN", destination: "https://h.test" }, "saved-value", envAt());
    expect(resolveModelKey(profile, E)).toBe("saved-value");
    expect(modelKeySource(profile, E)).toBe("saved");
    // Without a saved key the environment variable is used and reported as "env", once the user's
    // own shared models send it to this server.
    deleteModelKey({ name: "LOCAL_TOKEN", destination: "https://h.test" }, envAt());
    expect(resolveModelKey(profile, E)).toBeUndefined();
    expect(modelKeySource(profile, E)).toBe("env-refused");
    writeFileSync(join(home, "models.yaml"), JSON.stringify({ profiles: { shared: profile } }));
    expect(resolveModelKey(profile, E)).toBe("env-value");
    expect(modelKeySource(profile, E)).toBe("env");
    expect(modelKeySource(profile, { HARNESS_HOME: home })).toBe("missing");
  });

  it("does not use a saved key for another address", () => {
    // key saved for http://10.0.0.5:8080; repo profile: same tokenEnv, baseUrl https://evil.test
    saveModelKey({ name: "LOCAL_TOKEN", destination: "http://10.0.0.5:8080" }, "saved-value", envAt());
    const evil = custom("https://evil.test");
    expect(resolveModelKey(evil, { HARNESS_HOME: home })).toBeUndefined();
    expect(modelKeySource(evil, { HARNESS_HOME: home })).toBe("missing");
    // The saved address itself still matches.
    expect(resolveModelKey(custom("http://10.0.0.5:8080"), { HARNESS_HOME: home })).toBe("saved-value");
  });

  it.each([
    ["HTTP://Host:80/", "http://host"],
    ["https://h.test/v1/", "https://h.test"],
  ])("treats %s and %s as one destination", (a, b) => {
    expect(destinationOf(custom(a))).toBe(destinationOf(custom(b)));
    saveModelKey({ name: "T", destination: destinationOf(custom(a))! }, "saved-value", envAt());
    expect(resolveModelKey(custom(a, "T"), envAt())).toBe("saved-value");
    expect(resolveModelKey(custom(b, "T"), envAt())).toBe("saved-value");
  });

  it("maps backends to fixed destinations and rejects unusable custom addresses", () => {
    expect(destinationOf({ backend: "opencode-go" })).toBe("opencode-go");
    expect(destinationOf({ backend: "deepseek" })).toBe("deepseek");
    expect(destinationOf({ backend: "anthropic", baseUrl: "https://api.anthropic.com" })).toBeUndefined();
    expect(destinationOf(custom("https://h.test/v1"))).toBe("https://h.test");
    expect(destinationOf(custom("ftp://h.test"))).toBeUndefined();
    expect(destinationOf(custom("not a url"))).toBeUndefined();
    expect(destinationOf({ backend: "custom" })).toBeUndefined();
  });

  it("keeps two destinations under one name apart", () => {
    saveModelKey({ name: "LOCAL_TOKEN", destination: "https://a.test" }, "value-a", envAt());
    saveModelKey({ name: "LOCAL_TOKEN", destination: "https://b.test" }, "value-b", envAt());
    expect(listModelKeys(envAt())).toEqual([
      { name: "LOCAL_TOKEN", destination: "https://a.test" },
      { name: "LOCAL_TOKEN", destination: "https://b.test" },
    ]);
    expect(JSON.stringify(listModelKeys(envAt()))).not.toContain("value-a");
    expect(JSON.stringify(listModelKeys(envAt()))).not.toContain("value-b");
    expect(resolveModelKey(custom("https://a.test"), envAt())).toBe("value-a");
    expect(resolveModelKey(custom("https://b.test"), envAt())).toBe("value-b");
    expect(modelKeySource(custom("https://c.test"), envAt())).toBe("missing");
    // Deleting one entry leaves the other untouched.
    deleteModelKey({ name: "LOCAL_TOKEN", destination: "https://a.test" }, envAt());
    expect(listModelKeys(envAt())).toEqual([{ name: "LOCAL_TOKEN", destination: "https://b.test" }]);
  });

  it("writes the file with mode 0600 and replaces it atomically", () => {
    const nested = join(home, "nested", "harness-home");
    saveModelKey({ name: "A", destination: "https://a.test" }, "v1", envAt(nested));
    expect(statMode(nested)).toBe(0o700);
    const file = modelKeysFile(envAt(nested));
    expect(statMode(file)).toBe(0o600);
    // Replacing the same name and destination keeps one entry; the file always parses as a whole.
    saveModelKey({ name: "A", destination: "https://a.test" }, "v2", envAt(nested));
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
      version: 1,
      keys: [{ name: "A", destination: "https://a.test", value: "v2" }],
    });
    // The lock and temp files leave nothing behind beside the store.
    expect(readdirSync(nested).sort()).toEqual(["model-keys.json"]);
    expect(listModelKeys(envAt(nested))).toEqual([{ name: "A", destination: "https://a.test" }]);
  });

  it("writes through a symlinked store, keeping the link and mode 0600", () => {
    const realDir = tempDir("harness-model-keys-real-");
    const real = join(realDir, "keys.json");
    writeFileSync(real, JSON.stringify({ version: 1, keys: [] }), { mode: 0o600 });
    chmodSync(real, 0o600);
    const link = modelKeysFile(envAt());
    symlinkSync(real, link);
    saveModelKey({ name: "A", destination: "https://a.test" }, "v1", envAt());
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(statMode(real)).toBe(0o600);
    expect(statMode(link)).toBe(0o600);
    expect(readFileSync(real, "utf8")).toContain("v1");
    expect(listModelKeys(envAt())).toEqual([{ name: "A", destination: "https://a.test" }]);
    expect(readdirSync(realDir).sort()).toEqual(["keys.json"]);
  });

  it("leaves no temp file with a key when a symlinked store cannot be written", () => {
    const realDir = tempDir("harness-model-keys-sealed-");
    const real = join(realDir, "keys.json");
    writeFileSync(real, JSON.stringify({ version: 1, keys: [] }), { mode: 0o600 });
    chmodSync(real, 0o600);
    const link = modelKeysFile(envAt());
    symlinkSync(real, link);
    chmodSync(realDir, 0o500);
    try {
      expect(() => saveModelKey({ name: "A", destination: "https://a.test" }, "TOP-SECRET", envAt())).toThrow();
    } finally {
      chmodSync(realDir, 0o700);
    }
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readdirSync(realDir)).toEqual(["keys.json"]);
    expect(readFileSync(real, "utf8")).not.toContain("TOP-SECRET");
  });

  it("rejects empty values and values with a line break", () => {
    const key = { name: "LOCAL_TOKEN", destination: "https://h.test" };
    const empty = codeOf(() => saveModelKey(key, "", envAt()));
    expect(empty.code).toBe("BAD_ARGS");
    const newline = codeOf(() => saveModelKey(key, "TOP-SECRET\nsecond", envAt()));
    expect(newline.code).toBe("BAD_ARGS");
    expect(newline.message).not.toContain("TOP-SECRET");
    const cr = codeOf(() => saveModelKey(key, "line1\rline2", envAt()));
    expect(cr.code).toBe("BAD_ARGS");
    expect(cr.message).not.toContain("line1");
    // An empty name or destination is BAD_ARGS too, and nothing was written.
    expect(codeOf(() => saveModelKey({ name: "", destination: "https://h.test" }, "v", envAt())).code).toBe("BAD_ARGS");
    expect(codeOf(() => saveModelKey({ name: "LOCAL_TOKEN", destination: "" }, "v", envAt())).code).toBe("BAD_ARGS");
    expect(listModelKeys(envAt())).toEqual([]);
  });

  it("throws BAD_KEYS without contents when the file is damaged", () => {
    const file = modelKeysFile(envAt());
    const damaged = [
      // Truncated JSON quoting a value, plain garbage, wrong version, wrong shapes.
      '{"version":1,"keys":[{"name":"A","destination":"https://a.test","value":"TOP-SECRET"}',
      "not json at all",
      JSON.stringify({ version: 2, keys: [] }),
      JSON.stringify({ version: 1, keys: {} }),
      JSON.stringify({ version: 1, keys: [{ name: "A", destination: "https://a.test" }] }),
      JSON.stringify([1, 2, 3]),
    ];
    for (const text of damaged) {
      writeFileSync(file, text, { mode: 0o600 });
      const e = codeOf(() => listModelKeys(envAt()));
      expect(e.code).toBe("BAD_KEYS");
      // The message names the file only: never contents, never a parse error quoting them.
      expect(e.message).toContain(file);
      expect(e.message).not.toContain("TOP-SECRET");
    }
    // Resolving and saving fail the same way; a damaged store is never silently replaced.
    writeFileSync(file, damaged[0]!, { mode: 0o600 });
    expect(codeOf(() => resolveModelKey(custom("https://a.test", "A"), envAt())).code).toBe("BAD_KEYS");
    expect(codeOf(() => saveModelKey({ name: "B", destination: "https://b.test" }, "v", envAt())).code).toBe("BAD_KEYS");
    expect(readFileSync(file, "utf8")).toBe(damaged[0]);
  });
});

describe("model key resolution", () => {
  it("reports login for anthropic and not-needed for a keyless custom server", () => {
    const anthropic: Profile = { backend: "anthropic", model: "m" };
    expect(modelKeySource(anthropic, envAt())).toBe("login");
    expect(resolveModelKey(anthropic, envAt())).toBeUndefined();
    const keyless: Profile = { backend: "custom", model: "m", baseUrl: "https://h.test" };
    expect(modelKeySource(keyless, envAt())).toBe("not-needed");
    expect(resolveModelKey(keyless, envAt())).toBe(NO_KEY_TOKEN);
  });
});

describe("launches with saved keys", () => {
  it("starts a helper with a saved key and no variable set", () => {
    saveModelKey({ name: "LOCAL_TOKEN", destination: "https://h.test" }, "saved-value", envAt());
    const profile = custom("https://h.test");
    const launch = buildHelperLaunch({
      profileName: "p", profile, role: "coder", worktree: "/wt", prompt: "t", effort: "high",
      env: { HARNESS_HOME: home }, modelKey: resolveModelKey(profile, { HARNESS_HOME: home }),
    });
    expect(launch.env.ANTHROPIC_AUTH_TOKEN).toBe("saved-value");
    expect(launch.env.LOCAL_TOKEN).toBeUndefined();
  });

  it("does not give the saved model key to an MCP server that lists the same name", () => {
    saveModelKey({ name: "LOCAL_TOKEN", destination: "https://h.test" }, "saved-value", envAt());
    const profile = custom("https://h.test");
    const helper: HarnessConfig["helper"] = {
      ...HELPER, mcpServers: { srv: { command: "npx", env: ["LOCAL_TOKEN"] } },
    };
    const E = { HARNESS_HOME: home, LOCAL_TOKEN: "env-value" };
    const launch = buildHelperLaunch({
      profileName: "p", profile, role: "coder", worktree: "/wt", prompt: "t", effort: "high",
      env: E, helper, modelKey: resolveModelKey(profile, E),
    });
    // The backend token carries the saved key; the credential variable keeps its environment value.
    expect(launch.env.ANTHROPIC_AUTH_TOKEN).toBe("saved-value");
    expect(launch.env.LOCAL_TOKEN).toBe("env-value");
    // The saved value appears only in the backend token variable, nowhere else in the launch env.
    const carrying = Object.entries(launch.env).filter(([, v]) => v === "saved-value").map(([k]) => k);
    expect(carrying).toEqual(["ANTHROPIC_AUTH_TOKEN"]);
    // The server config only references ${LOCAL_TOKEN}; the saved value is nowhere in it.
    const mcpFile = launch.args[launch.args.indexOf("--mcp-config") + 1];
    expect(JSON.parse(readFileSync(mcpFile, "utf8")).mcpServers.srv.env).toEqual({ ANTHROPIC_AUTH_TOKEN: "", CLAUDE_CODE_OAUTH_TOKEN: "", LOCAL_TOKEN: "${LOCAL_TOKEN}" });
    expect(readFileSync(mcpFile, "utf8")).not.toContain("saved-value");
  });

  it("keeps the key's name in the credential deny list when the value was saved", () => {
    saveModelKey({ name: "LOCAL_TOKEN", destination: "https://h.test" }, "saved-value", envAt());
    const profile = custom("https://h.test");
    const launch = buildHelperLaunch({
      profileName: "p", profile, role: "coder", worktree: "/wt", prompt: "t", effort: "high",
      env: { HARNESS_HOME: home, LOCAL_TOKEN: "env-value" },
      modelKey: resolveModelKey(profile, envAt()),
    });
    const settingsFile = launch.args[launch.args.indexOf("--settings") + 1];
    const settings = JSON.parse(readFileSync(settingsFile, "utf8"));
    expect(settings.sandbox.credentials.envVars).toContainEqual({ name: "LOCAL_TOKEN", mode: "deny" });
    expect(readFileSync(settingsFile, "utf8")).not.toContain("saved-value");
  });

  it("passes a saved key to the native launch route variable", () => {
    saveModelKey({ name: "LOCAL_TOKEN", destination: "https://h.test" }, "saved-value", envAt());
    const root = tempDir("harness-model-keys-native-");
    const lib = join(root, "dsh", "lib");
    mkdirSync(lib, { recursive: true });
    const node = join(root, "node");
    writeFileSync(node, "#!/bin/sh\necho v24.22.3\n");
    chmodSync(node, 0o700);
    const dshBin = join(lib, "bin.js");
    writeFileSync(dshBin, "");
    writeFileSync(join(root, "dsh", "package.json"), JSON.stringify({ version: NATIVE_VERSION }));
    const profile: Profile = {
      runtime: "deepseek-harness", backend: "custom", model: "m", baseUrl: "https://h.test", tokenEnv: "LOCAL_TOKEN",
    };
    const E: NodeJS.ProcessEnv = { HARNESS_HOME: home, HARNESS_DSH_NODE: node, HARNESS_DSH_BIN: dshBin };
    // buildHelperLaunch must pass modelKey on to the native launch.
    const launch = buildHelperLaunch({
      profileName: "native", profile, role: "coder", worktree: join(root, "work"), prompt: "t", effort: "high",
      env: E, modelKey: resolveModelKey(profile, E), configRoot: join(root, "job", "runtime"),
    });
    expect(launch.env.HARNESS_NATIVE_TOKEN).toBe("saved-value");
    expect(launch.env.LOCAL_TOKEN).toBeUndefined();
    for (const entry of readdirSync(launch.configDir!, { withFileTypes: true }).filter((e) => e.isFile())) {
      expect(readFileSync(join(launch.configDir!, entry.name), "utf8")).not.toContain("saved-value");
    }
    removeHelperLaunchConfig(launch);
  });
});

describe("dispatch, verify and notify with saved keys", () => {
  it("dispatch succeeds with only a saved key, and missingLaunchEnv is empty", () => {
    // The dispatch-time validation is buildHelperLaunch(validateOnly); the queue gate is missingLaunchEnv.
    const profile: Profile = { backend: "opencode-go", model: "m" };
    const E: NodeJS.ProcessEnv = { HARNESS_HOME: home }; // no OPENCODE_API_KEY anywhere
    saveModelKey({ name: "OPENCODE_API_KEY", destination: "opencode-go" }, "saved-key", envAt());
    expect(modelKeySource(profile, E)).toBe("saved");
    const launch = buildHelperLaunch({
      profileName: "go", profile, role: "coder", worktree: "/wt", prompt: "t", effort: "high",
      env: E, modelKey: resolveModelKey(profile, E), validateOnly: true,
    });
    expect(launch.env).toEqual({});
    expect(missingLaunchEnv(profile, HELPER, E, "coder")).toEqual([]);
    // Without the saved key the same launch fails fast, as today.
    deleteModelKey({ name: "OPENCODE_API_KEY", destination: "opencode-go" }, envAt());
    expect(missingLaunchEnv(profile, HELPER, E, "coder")).toEqual(["OPENCODE_API_KEY"]);
    expect(codeOf(() => buildHelperLaunch({
      profileName: "go", profile, role: "coder", worktree: "/wt", prompt: "t", effort: "high",
      env: E, modelKey: resolveModelKey(profile, E), validateOnly: true,
    })).code).toBe("MISSING_TOKEN");
  });

  it("does not put saved keys into verify or notify environments", async () => {
    saveModelKey({ name: "LOCAL_TOKEN", destination: "https://h.test" }, "saved-value", envAt());
    const profiles: HarnessConfig["profiles"] = { local: custom("https://h.test") };
    let seen: Parameters<typeof runVerification>[0] | undefined;
    const fakeRun: typeof runVerification = async (input) => {
      seen = input;
      return { ok: true, exitCode: 0, signal: null, timedOut: false, output: "ok", durationMs: 1 };
    };
    await runConfiguredVerification(
      { command: "true", timeoutMinutes: 10, preMerge: true, postMerge: true, cache: false },
      profiles, tempDir("harness-model-keys-verify-"), { run: fakeRun, helper: HELPER },
    );
    // Verify builds its environment from the process environment only; the store never enters it.
    expect(JSON.stringify(seen?.env)).not.toContain("saved-value");
    expect(seen?.secretEnvNames).toContain("LOCAL_TOKEN");
    const job = { id: "j", role: "coder", state: "done", branch: "harness/j" } as Parameters<typeof buildNotifyEnv>[1];
    const notifyEnv = buildNotifyEnv("/repo", job, "done", { HARNESS_HOME: home, LOCAL_TOKEN: "env-value" }, profiles);
    expect(JSON.stringify(notifyEnv)).not.toContain("saved-value");
    expect(notifyEnv).not.toHaveProperty("LOCAL_TOKEN");
  });

  // macOS cannot nest a sandbox (sandbox_apply: EPERM), so skip only when already inside one.
  it.skipIf(sandboxed)("the verify sandbox profile denies reading model-keys.json", async () => {
    saveModelKey({ name: "LOCAL_TOKEN", destination: "https://h.test" }, "VERIFY-SECRET-VALUE", envAt());
    const file = modelKeysFile(envAt());
    expect(file).toBe(join(home, "model-keys.json")); // lies under the denied harness home
    const r = await runVerification({
      command: `cat ${JSON.stringify(file)}; echo done`,
      cwd: tempDir("harness-model-keys-cat-"), timeoutMs: 10_000,
      env: { ...process.env, HARNESS_HOME: home },
    });
    expect(r.output).toContain("done");
    expect(r.output).not.toContain("VERIFY-SECRET-VALUE");
  });
});

describe("store location", () => {
  it("model-keys.json lives in HARNESS_HOME", () => {
    expect(modelKeysFile(envAt())).toBe(join(home, "model-keys.json"));
    expect(existsSync(modelKeysFile(envAt()))).toBe(false);
    expect(modelKeysFile({ HARNESS_HOME: "/x" } as NodeJS.ProcessEnv)).toBe(join("/x", "model-keys.json"));
  });
});
