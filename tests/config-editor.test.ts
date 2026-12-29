import { describe, it, expect, afterEach } from "vitest";
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config.js";
import { HarnessError } from "../src/errors.js";
import { modelsFile, readSharedProfiles } from "../src/shared-models.js";
import { applyEdits, readRaw } from "../src/config-editor.js";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeRepo(yaml: string): string {
  const dir = mkdtempSync(join(tmpdir(), "harness-editor-repo-"));
  dirs.push(dir);
  mkdirSync(join(dir, ".harness"), { recursive: true });
  writeFileSync(join(dir, ".harness", "config.yaml"), yaml);
  return dir;
}

/** A private HARNESS_HOME for one test; `models` optionally writes models.yaml into it. */
function makeHome(models?: string): { home: string; env: NodeJS.ProcessEnv } {
  const home = mkdtempSync(join(tmpdir(), "harness-editor-home-"));
  dirs.push(home);
  if (models !== undefined) writeFileSync(modelsFile({ HARNESS_HOME: home }), models);
  return { home, env: { HARNESS_HOME: home } };
}

function configPath(repo: string): string {
  return join(repo, ".harness", "config.yaml");
}

function lockPath(repo: string): string {
  return join(repo, ".harness", "config.yaml.lock");
}

function readText(file: string): string {
  return readFileSync(file, "utf8");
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

const BASE = `# top comment stays
maxParallel: 2
roles:
  coder: { profile: go }
profiles:
  go: { backend: opencode-go, model: m1 }
helper:
  timeoutMinutes: 30
`;

const HAND_FORMATTED = `# TunedHarness config — hand formatting must survive every edit
maxParallel: 5                      # at most five helpers at once

roles:                              # column-aligned trailing comments
  coder:    { profile: go-deepseek }
  explorer: { profile: go-deepseek, readOnly: true }

profiles:
  go-deepseek:                      # DeepSeek V4.1 Flash
    backend: opencode-go            # opencode-go | anthropic | custom
    model: deepseek-v4.1-flash
    # effort: high                  # --effort high|max; default high

helper:
  timeoutMinutes: 9                 # kill a helper that runs longer
  mcpServers: {}

verify:
  command: "npm test -- --reporter=verbose --quiet"
`;

describe("config editor", () => {
  it("changes one key and keeps every other byte", () => {
    const repo = makeRepo(HAND_FORMATTED);
    const { env } = makeHome();
    const before = readText(configPath(repo)).split("\n");

    // A scalar with a trailing comment: only the value changes, the comment keeps its column.
    applyEdits("repo", repo, [{ path: ["helper", "timeoutMinutes"], value: 45 }], env);
    let current = readText(configPath(repo)).split("\n");
    expect(current).toHaveLength(before.length);
    const expected = [...before];
    const timeoutLine = before.findIndex((line) => line.includes("timeoutMinutes"));
    expected[timeoutLine] = before[timeoutLine]!.replace("timeoutMinutes: 9", "timeoutMinutes: 45");
    expect(current).toEqual(expected);

    // A value inside an aligned inline flow map: flow style and spacing survive.
    applyEdits("repo", repo, [{ path: ["roles", "explorer", "readOnly"], value: false }], env);
    const afterFlow = readText(configPath(repo)).split("\n");
    const expected2 = [...current];
    const explorerLine = current.findIndex((line) => line.includes("explorer:"));
    expected2[explorerLine] = current[explorerLine]!.replace("readOnly: true", "readOnly: false");
    expect(afterFlow).toEqual(expected2);

    // A quoted scalar is replaced by the library's own quoting of the new value.
    applyEdits("repo", repo, [{ path: ["verify", "command"], value: "npm test --quiet" }], env);
    const afterQuoted = readText(configPath(repo)).split("\n");
    const expected3 = [...afterFlow];
    expected3[afterFlow.findIndex((line) => line.includes("command:"))] = "  command: npm test --quiet";
    expect(afterQuoted).toEqual(expected3);

    const cfg = loadConfig(repo, env);
    expect(cfg.helper.timeoutMinutes).toBe(45);
    expect(cfg.helper.mcpServers).toEqual({});
    expect(cfg.roles.explorer!.readOnly).toBe(false);
    expect(cfg.verify!.command).toBe("npm test --quiet");
  });

  it("applies several edits as one write, or none when the result is invalid", () => {
    const repo = makeRepo(BASE);
    const { env } = makeHome();

    applyEdits("repo", repo, [
      { path: ["maxParallel"], value: 4 },
      { path: ["helper", "timeoutMinutes"], value: 45 },
    ], env);
    const cfg = loadConfig(repo, env);
    expect(cfg.maxParallel).toBe(4);
    expect(cfg.helper.timeoutMinutes).toBe(45);
    expect(readText(configPath(repo))).toContain("# top comment stays");

    // One invalid edit poisons the whole result: nothing is written.
    const before = readText(configPath(repo));
    const e = codeOf(() =>
      applyEdits("repo", repo, [
        { path: ["maxParallel"], value: 7 },
        { path: ["roles", "coder", "profile"], value: "missing" },
      ], env),
    );
    expect(e.code).toBe("BAD_CONFIG");
    expect(readText(configPath(repo))).toBe(before);
    expect(readdirSync(join(repo, ".harness")).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });

  it("refuses with CHANGED when the key differs from what was shown", () => {
    const repo = makeRepo(`maxParallel: 2
roles:
  coder: { profile: disk-value-77 }
profiles:
  disk-value-77: { backend: opencode-go, model: m1 }
  shown: { backend: opencode-go, model: m2 }
`);
    const { env } = makeHome();
    const before = readText(configPath(repo));

    // The edited key itself changed on disk: refuse, and name the key but not any value.
    const e = codeOf(() =>
      applyEdits("repo", repo, [
        { path: ["maxParallel"], value: 9 },
        { path: ["roles", "coder", "profile"], value: "shown", expect: { value: "stale-value-88" } },
      ], env),
    );
    expect(e.code).toBe("CHANGED");
    expect(e.message).toContain("roles.coder.profile");
    expect(e.message).not.toContain("disk-value-77");
    expect(e.message).not.toContain("stale-value-88");
    expect(readText(configPath(repo))).toBe(before);

    // undefined expect means "the key must be absent": a present key is CHANGED.
    const e2 = codeOf(() =>
      applyEdits("repo", repo, [
        { path: ["roles", "coder", "profile"], value: "shown", expect: { value: undefined } },
      ], env),
    );
    expect(e2.code).toBe("CHANGED");
    expect(readText(configPath(repo))).toBe(before);

    // A matching expect applies normally.
    applyEdits("repo", repo, [
      { path: ["roles", "coder", "profile"], value: "shown", expect: { value: "disk-value-77" } },
    ], env);
    expect(loadConfig(repo, env).roles.coder!.profile).toBe("shown");
  });

  it("keeps an unrelated change made in between", () => {
    const repo = makeRepo(`maxParallel: 2
roles:
  coder: { profile: go }
  explorer: { profile: go }
profiles:
  go: { backend: opencode-go, model: m1 }
  backup: { backend: opencode-go, model: m2 }
helper:
  timeoutMinutes: 30
`);
    const { env } = makeHome();

    // Meanwhile another writer changes an unrelated key on disk.
    writeFileSync(
      configPath(repo),
      readText(configPath(repo)).replace("timeoutMinutes: 30", "timeoutMinutes: 99"),
    );

    applyEdits("repo", repo, [
      { path: ["roles", "coder", "profile"], value: "backup", expect: { value: "go" } },
    ], env);

    const text = readText(configPath(repo));
    expect(text).toContain("timeoutMinutes: 99");
    expect(loadConfig(repo, env).roles.coder!.profile).toBe("backup");
    expect(loadConfig(repo, env).roles.explorer!.profile).toBe("go");
  });

  it("creates models.yaml with mode 0600 and its directory with 0700", () => {
    const parent = mkdtempSync(join(tmpdir(), "harness-editor-home-"));
    dirs.push(parent);
    const home = join(parent, "nested-home");
    const env: NodeJS.ProcessEnv = { HARNESS_HOME: home };
    expect(existsSync(home)).toBe(false);

    applyEdits("shared", undefined, [
      { path: ["profiles", "m1"], value: { backend: "opencode-go", model: "x" } },
    ], env);

    expect(existsSync(home)).toBe(true);
    expect(statSync(home).mode & 0o777).toBe(0o700);
    const file = modelsFile(env);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(existsSync(`${file}.lock`)).toBe(false);
    expect(readSharedProfiles(env).m1!.model).toBe("x");

    // An existing file is kept at most 0600, never loosened.
    chmodSync(file, 0o644);
    applyEdits("shared", undefined, [
      { path: ["profiles", "m2"], value: { backend: "opencode-go", model: "y" } },
    ], env);
    expect(statSync(file).mode & 0o777).toBe(0o600);

    // A more restrictive mode is kept as is.
    chmodSync(file, 0o400);
    applyEdits("shared", undefined, [
      { path: ["profiles", "m3"], value: { backend: "opencode-go", model: "z" } },
    ], env);
    expect(statSync(file).mode & 0o777).toBe(0o400);
  });

  it("removes a section that became empty, but not one holding comments", () => {
    const { env } = makeHome();

    // A section without comments is removed once its last key is gone.
    const plain = makeRepo(`roles:
  coder: { profile: p }
profiles:
  p: { backend: opencode-go, model: m1 }
helper:
  maxTurns: 60
`);
    applyEdits("repo", plain, [{ path: ["helper", "maxTurns"], value: undefined }], env);
    const plainText = readText(configPath(plain));
    expect(plainText).not.toContain("helper:");
    expect(plainText).toContain("coder: { profile: p }");
    expect(loadConfig(plain, env).helper.maxTurns).toBeUndefined();

    // A section holding a comment keeps itself (and the comment) even when empty.
    const commented = makeRepo(`roles:
  coder: { profile: p }
profiles:
  p: { backend: opencode-go, model: m1 }
helper: # helper settings
  maxTurns: 60
`);
    applyEdits("repo", commented, [{ path: ["helper", "maxTurns"], value: undefined }], env);
    const commentedText = readText(configPath(commented));
    expect(commentedText).toContain("helper:");
    expect(commentedText).toContain("helper settings");
    expect(loadConfig(commented, env).helper.maxTurns).toBeUndefined();
  });

  it("validates a repo edit against the shared models", () => {
    const { env } = makeHome(
      "profiles:\n  shared-go:\n    backend: opencode-go\n    model: shared-m\n",
    );
    const repo = makeRepo(`roles:
  coder: { profile: local }
profiles:
  local: { backend: opencode-go, model: m1 }
`);

    // A role may point at a shared-only model.
    applyEdits("repo", repo, [{ path: ["roles", "coder", "profile"], value: "shared-go" }], env);
    expect(loadConfig(repo, env).roles.coder!.profile).toBe("shared-go");

    // A model that exists nowhere is refused, and nothing is written.
    const before = readText(configPath(repo));
    const e = codeOf(() =>
      applyEdits("repo", repo, [{ path: ["roles", "coder", "profile"], value: "nowhere" }], env),
    );
    expect(e.code).toBe("BAD_CONFIG");
    expect(readText(configPath(repo))).toBe(before);
  });

  it("refuses a shared edit that would break a role in the repo", () => {
    const { env } = makeHome(
      "profiles:\n  used:\n    backend: opencode-go\n    model: um\n  unused:\n    backend: opencode-go\n    model: nm\n",
    );
    const repo = makeRepo(`roles:
  coder: { profile: used }
profiles: {}
`);
    const file = modelsFile(env);

    // An unused shared model can be removed.
    applyEdits("shared", repo, [{ path: ["profiles", "unused"], value: undefined }], env);
    expect(Object.keys(readSharedProfiles(env))).toEqual(["used"]);

    // A model a role in this repo uses cannot be removed.
    const before = readText(file);
    const e = codeOf(() =>
      applyEdits("shared", repo, [{ path: ["profiles", "used"], value: undefined }], env),
    );
    expect(e.code).toBe("BAD_CONFIG");
    expect(e.message).toContain("used");
    expect(readText(file)).toBe(before);

    // Without a repoRoot there is no repo to protect, so the same edit is allowed.
    applyEdits("shared", undefined, [{ path: ["profiles", "used"], value: undefined }], env);
    expect(readSharedProfiles(env)).toEqual({});

    // A repo config that is already invalid does not block shared edits.
    const brokenRepo = makeRepo(`roles:
  coder: { profile: gone }
profiles: {}
`);
    applyEdits("shared", brokenRepo, [
      { path: ["profiles", "fresh"], value: { backend: "opencode-go", model: "f" } },
    ], env);
    expect(readSharedProfiles(env).fresh!.model).toBe("f");
  });

  it("rejects keys __proto__, constructor and prototype", () => {
    const repo = makeRepo(BASE);
    const { env } = makeHome();
    const before = readText(configPath(repo));

    for (const path of [
      ["__proto__"],
      ["helper", "__proto__", "x"],
      ["constructor"],
      ["profiles", "prototype"],
      [],
    ]) {
      const e = codeOf(() => applyEdits("repo", repo, [{ path, value: 1 }], env));
      expect(e.code).toBe("BAD_ARGS");
    }
    // The shared target rejects them too, and a repo target needs a repoRoot.
    expect(codeOf(() => applyEdits("shared", undefined, [{ path: ["__proto__"], value: 1 }], env)).code).toBe("BAD_ARGS");
    expect(codeOf(() => applyEdits("repo", undefined, [{ path: ["maxParallel"], value: 1 }], env)).code).toBe("BAD_ARGS");
    expect(readText(configPath(repo))).toBe(before);
    expect(existsSync(modelsFile(env))).toBe(false);
  });

  it("refuses to edit a file that is already invalid", () => {
    const { env } = makeHome();

    const badRole = makeRepo(`roles:
  coder:
    profile: missing
profiles: {}
`);
    const before1 = readText(configPath(badRole));
    const e1 = codeOf(() => applyEdits("repo", badRole, [{ path: ["maxParallel"], value: 5 }], env));
    expect(e1.code).toBe("BAD_CONFIG");
    expect(readText(configPath(badRole))).toBe(before1);

    const badYaml = makeRepo("helper: [\n");
    const before2 = readText(configPath(badYaml));
    const e2 = codeOf(() => applyEdits("repo", badYaml, [{ path: ["maxParallel"], value: 5 }], env));
    expect(e2.code).toBe("BAD_CONFIG");
    expect(readText(configPath(badYaml))).toBe(before2);

    // An invalid models.yaml is refused the same way, untouched.
    const { home } = makeHome("keys:\n  a: 1\n");
    const file = modelsFile({ HARNESS_HOME: home });
    const before3 = readText(file);
    const e3 = codeOf(() =>
      applyEdits("shared", undefined, [
        { path: ["profiles", "x"], value: { backend: "opencode-go", model: "x" } },
      ], { HARNESS_HOME: home }),
    );
    expect(e3.code).toBe("BAD_CONFIG");
    expect(readText(file)).toBe(before3);
  });

  it("readRaw returns plain data, and {} for a missing or empty models.yaml", () => {
    const { env } = makeHome();
    expect(readRaw("shared", undefined, env)).toEqual({});

    writeFileSync(modelsFile(env), "# only a comment\n");
    expect(readRaw("shared", undefined, env)).toEqual({});

    writeFileSync(modelsFile(env), "profiles:\n  p:\n    backend: opencode-go\n    model: m\n");
    expect(readRaw("shared", undefined, env)).toEqual({
      profiles: { p: { backend: "opencode-go", model: "m" } },
    });

    const repo = makeRepo(BASE);
    expect(readRaw("repo", repo, env)).toEqual({
      maxParallel: 2,
      roles: { coder: { profile: "go" } },
      profiles: { go: { backend: "opencode-go", model: "m1" } },
      helper: { timeoutMinutes: 30 },
    });

    const missing = mkdtempSync(join(tmpdir(), "harness-editor-repo-"));
    dirs.push(missing);
    expect(codeOf(() => readRaw("repo", missing, env)).code).toBe("NO_CONFIG");
  });

  it("deleting an absent key is a no-op, and all no-op edits write nothing", () => {
    const repo = makeRepo(BASE);
    const { env } = makeHome();
    const before = readText(configPath(repo));

    applyEdits("repo", repo, [
      { path: ["notify", "command"], value: undefined }, // absent: nothing to delete
      { path: ["maxParallel"], value: 2 },               // already 2: nothing to change
    ], env);

    expect(readText(configPath(repo))).toBe(before);
    expect(readdirSync(join(repo, ".harness")).filter((f) => f.endsWith(".tmp"))).toEqual([]);
    expect(existsSync(lockPath(repo))).toBe(false);
  });

  it("checks expect deeply for collection values", () => {
    const repo = makeRepo(`maxParallel: 2
roles:
  coder: { profile: go }
profiles:
  go: { backend: opencode-go, model: m1 }
`);
    const { env } = makeHome();

    applyEdits("repo", repo, [
      {
        path: ["profiles"],
        value: { go: { backend: "opencode-go", model: "m2" } },
        expect: { value: { go: { backend: "opencode-go", model: "m1" } } },
      },
    ], env);
    expect(loadConfig(repo, env).profiles.go!.model).toBe("m2");

    const before = readText(configPath(repo));
    const e = codeOf(() =>
      applyEdits("repo", repo, [
        {
          path: ["profiles"],
          value: { go: { backend: "opencode-go", model: "m3" } },
          expect: { value: { go: { backend: "opencode-go", model: "m4" } } },
        },
      ], env),
    );
    expect(e.code).toBe("CHANGED");
    expect(readText(configPath(repo))).toBe(before);
  });
});