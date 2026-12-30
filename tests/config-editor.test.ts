import { describe, it, expect, afterEach } from "vitest";
import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync,
  statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config.js";
import { HarnessError } from "../src/errors.js";
import { modelsFile, readSharedProfiles } from "../src/shared-models.js";
import { applyEdits, readRaw } from "../src/config-editor.js";
import { removeServer, upsertServer } from "../src/helper-mcp/config-edit.js";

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

/** Lines of `before` without `marker` must equal lines of `after` without `marker`, exactly and in order. */
function expectUnchangedLinesExact(before: string[], after: string[], marker: string): void {
  expect(after.filter((line) => !line.includes(marker))).toEqual(
    before.filter((line) => !line.includes(marker)),
  );
}

/** Every line of `before` must appear in `after`, in the same order (pure insertions allowed). */
function expectOriginalLinesSurvive(before: string[], after: string[]): void {
  let i = 0;
  for (const line of after) {
    if (i < before.length && line === before[i]) i++;
  }
  expect(i).toBe(before.length);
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
  command: "npm test -- --reporter=verbose --quiet --regression-flag-that-goes-past-eighty-columns"
`;

const BLOCK_SCALAR_CONFIG = `roles:
  coder:
    profile: go
    instructions: keep
profiles:
  go: { backend: opencode-go, model: m1 }
`;

const FLOW_SCALAR_CONFIG = `roles:
  coder: { profile: go, instructions: keep }
profiles:
  go: { backend: opencode-go, model: m1 }
`;

/** Values that a plain (unquoted) scalar would misread, especially inside a flow collection. */
const SCALAR_VALUES: [string, unknown][] = [
  ["comma", "do this, then that"],
  ["braces", "{oops}"],
  ["colon-space", "a: b"],
  ["hash", "x # not a comment"],
  ["star", "*alias"],
  ["ampersand", "&anchor"],
  ["bang", "!tag"],
  ["yes", "yes"],
  ["number-string", "123"],
  ["empty", ""],
  ["multiline", "line one\nline two"],
];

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

  it.each(SCALAR_VALUES)("writes a %s value back exactly in a block map", (_name, value) => {
    const repo = makeRepo(BLOCK_SCALAR_CONFIG);
    const { env } = makeHome();
    applyEdits("repo", repo, [{ path: ["roles", "coder", "instructions"], value }], env);
    const raw = readRaw("repo", repo, env) as { roles: { coder: Record<string, unknown> } };
    expect(raw.roles.coder).toEqual({ profile: "go", instructions: value });
    expect(typeof raw.roles.coder.instructions).toBe(typeof value);
  });

  it.each(SCALAR_VALUES)("writes a %s value back exactly in a flow map", (_name, value) => {
    const repo = makeRepo(FLOW_SCALAR_CONFIG);
    const { env } = makeHome();
    applyEdits("repo", repo, [{ path: ["roles", "coder", "instructions"], value }], env);
    const raw = readRaw("repo", repo, env) as { roles: { coder: Record<string, unknown> } };
    expect(raw.roles.coder).toEqual({ profile: "go", instructions: value });
    expect(typeof raw.roles.coder.instructions).toBe(typeof value);
  });

  it("keeps untouched lines byte-identical for structural edits", () => {
    const repo = makeRepo(HAND_FORMATTED);
    const { env } = makeHome();
    const commandLine = HAND_FORMATTED.split("\n").find((line) => line.includes("command:"))!;

    // Add a key inside the aligned flow map (roles.coder.effort): the coder line changes, the rest is exact.
    let before = readText(configPath(repo)).split("\n");
    applyEdits("repo", repo, [{ path: ["roles", "coder", "effort"], value: "high" }], env);
    let after = readText(configPath(repo)).split("\n");
    expectUnchangedLinesExact(before, after, "coder:");
    expect(loadConfig(repo, env).roles.coder!.effort).toBe("high");

    // Add a key in a block map with trailing comments (profiles.go-deepseek.contextWindow).
    before = readText(configPath(repo)).split("\n");
    applyEdits("repo", repo, [{ path: ["profiles", "go-deepseek", "contextWindow"], value: 200000 }], env);
    after = readText(configPath(repo)).split("\n");
    expectUnchangedLinesExact(before, after, "contextWindow");
    expect(loadConfig(repo, env).profiles["go-deepseek"]!.contextWindow).toBe(200000);

    // Add a whole new role and a whole new profile.
    before = readText(configPath(repo)).split("\n");
    applyEdits("repo", repo, [
      { path: ["roles", "reviewer"], value: { profile: "go-deepseek", readOnly: true } },
      { path: ["profiles", "go-fast"], value: { backend: "opencode-go", model: "deepseek-v4.1-flash" } },
    ], env);
    after = readText(configPath(repo)).split("\n");
    expectOriginalLinesSurvive(before, after);
    expect(loadConfig(repo, env).roles.reviewer!.profile).toBe("go-deepseek");
    expect(loadConfig(repo, env).profiles["go-fast"]!.model).toBe("deepseek-v4.1-flash");

    // Delete a key inside a flow map (roles.explorer.readOnly).
    before = readText(configPath(repo)).split("\n");
    applyEdits("repo", repo, [{ path: ["roles", "explorer", "readOnly"], value: undefined }], env);
    after = readText(configPath(repo)).split("\n");
    expectUnchangedLinesExact(before, after, "explorer:");
    expect(loadConfig(repo, env).roles.explorer!.readOnly).toBeUndefined();

    // Delete a key in a block map (helper.timeoutMinutes).
    before = readText(configPath(repo)).split("\n");
    applyEdits("repo", repo, [{ path: ["helper", "timeoutMinutes"], value: undefined }], env);
    after = readText(configPath(repo)).split("\n");
    expectUnchangedLinesExact(before, after, "timeoutMinutes");
    expect(loadConfig(repo, env).helper.timeoutMinutes).toBe(30);

    // The long verify command is never folded.
    expect(readText(configPath(repo))).toContain(commandLine);
  });

  it("adds profiles to a null, comment-only or empty-flow models.yaml in block style", () => {
    // A null `profiles:` value accepts new profiles and keeps the file's comments.
    const { env: e1 } = makeHome("# shared models\nprofiles:\n");
    applyEdits("shared", undefined, [
      { path: ["profiles", "x"], value: { backend: "opencode-go", model: "x" } },
    ], e1);
    const t1 = readText(modelsFile(e1));
    expect(t1).toContain("# shared models");
    expect(t1).toContain("profiles:");
    expect(t1).toContain("  x:");
    expect(t1).not.toContain("profiles: {");
    expect(readSharedProfiles(e1).x!.model).toBe("x");

    // A comment-only models.yaml keeps its comment and writes the new entry in block style.
    const { env: e2 } = makeHome("# only a comment\n");
    applyEdits("shared", undefined, [
      { path: ["profiles", "x"], value: { backend: "opencode-go", model: "x" } },
    ], e2);
    const t2 = readText(modelsFile(e2));
    expect(t2).toContain("# only a comment");
    expect(t2).toContain("  x:");
    expect(readSharedProfiles(e2).x!.model).toBe("x");

    // An empty flow `profiles: {}` is turned into a block map when adding to it.
    const { env: e3 } = makeHome("profiles: {}\n");
    applyEdits("shared", undefined, [
      { path: ["profiles", "x"], value: { backend: "opencode-go", model: "x" } },
    ], e3);
    const t3 = readText(modelsFile(e3));
    expect(t3).toContain("profiles:");
    expect(t3).toContain("  x:");
    expect(t3).not.toContain("{}");
    expect(readSharedProfiles(e3).x!.model).toBe("x");
  });

  it("MCP server edits keep untouched lines byte-identical", () => {
    const repo = makeRepo(HAND_FORMATTED);
    const before = readText(configPath(repo)).split("\n");
    upsertServer(repo, "brave", { command: "npx", args: ["-y", "@brave/brave-search-mcp-server@2.2.0"] });
    const after = readText(configPath(repo)).split("\n");
    // The mcpServers line changes (a server is added); every other line keeps its bytes.
    expectUnchangedLinesExact(before, after, "mcpServers");
    expect(loadConfig(repo).helper.mcpServers.brave!.command).toBe("npx");
    removeServer(repo, "brave");
    expect(readText(configPath(repo))).toBe(HAND_FORMATTED);
  });

  it("keeps a section key's trailing comment on its line for add, delete and collection-value edits", () => {
    const headerLine = "roles:    # role definitions";
    const config = `maxParallel: 3
${headerLine}
  coder:
    profile: go
profiles:
  go: { backend: opencode-go, model: m1 }
`;
    const { env } = makeHome();
    const repo = makeRepo(config);

    // Add a key inside the section: the commented header keeps its line and bytes.
    applyEdits("repo", repo, [{ path: ["roles", "coder", "instructions"], value: "x" }], env);
    expect(readText(configPath(repo))).toContain(headerLine);
    expect(loadConfig(repo, env).roles.coder!.instructions).toBe("x");

    // Delete that key again: the header still keeps its line.
    applyEdits("repo", repo, [{ path: ["roles", "coder", "instructions"], value: undefined }], env);
    expect(readText(configPath(repo))).toContain(headerLine);

    // A collection-value edit in another section leaves the header line untouched.
    applyEdits("repo", repo, [
      { path: ["profiles", "go"], value: { backend: "opencode-go", model: "m2" } },
    ], env);
    expect(readText(configPath(repo))).toContain(headerLine);
    expect(loadConfig(repo, env).profiles.go!.model).toBe("m2");
  });

  it("keeps every other line byte-identical for an edit inside a commented section", () => {
    const headerLine = "roles:    # role definitions";
    const config = `maxParallel: 3
${headerLine}
  coder:
    profile: go
profiles:
  go: { backend: opencode-go, model: m1 }
`;
    const repo = makeRepo(config);
    const { env } = makeHome();
    const before = readText(configPath(repo)).split("\n");

    applyEdits("repo", repo, [{ path: ["roles", "coder", "effort"], value: "high" }], env);
    const after = readText(configPath(repo)).split("\n");
    expectUnchangedLinesExact(before, after, "effort");
    expect(loadConfig(repo, env).roles.coder!.effort).toBe("high");
    expect(readText(configPath(repo))).toContain(headerLine);
  });

  it("keeps two consecutive blank lines between untouched sections", () => {
    const config = `maxParallel: 2


roles:
  coder: { profile: go }
profiles:
  go: { backend: opencode-go, model: m1 }
`;
    const repo = makeRepo(config);
    const { env } = makeHome();

    // A structural edit far from the blank lines must not collapse them.
    applyEdits("repo", repo, [{ path: ["profiles", "go", "contextWindow"], value: 200000 }], env);
    const text = readText(configPath(repo));
    expect(text).toContain("maxParallel: 2\n\n\nroles:");
    expect(loadConfig(repo, env).profiles.go!.contextWindow).toBe(200000);
  });

  it("keeps CRLF line endings and gives added lines the same ending", () => {
    const crlf =
      "maxParallel: 2\r\nroles:\r\n  coder: { profile: go }\r\nprofiles:\r\n  go: { backend: opencode-go, model: m1 }\r\n";
    const repo = makeRepo(crlf);
    const { env } = makeHome();

    applyEdits("repo", repo, [{ path: ["profiles", "go", "contextWindow"], value: 200000 }], env);
    const text = readText(configPath(repo));
    expect(text).toContain("\r\n");
    expect(text.replace(/\r\n/g, "")).not.toContain("\n"); // no lone LF remains
    expect(text).toContain("contextWindow: 200000");
    expect(loadConfig(repo, env).profiles.go!.contextWindow).toBe(200000);
  });

  it("keeps a file without a final newline newline-free", () => {
    const config =
      "maxParallel: 2\nroles:\n  coder: { profile: go }\nprofiles:\n  go: { backend: opencode-go, model: m1 }";
    const repo = makeRepo(config);
    const { env } = makeHome();

    applyEdits("repo", repo, [{ path: ["profiles", "go", "contextWindow"], value: 200000 }], env);
    const text = readText(configPath(repo));
    expect(text.endsWith("\n")).toBe(false);
    expect(text).toContain("contextWindow: 200000");
    expect(loadConfig(repo, env).profiles.go!.contextWindow).toBe(200000);
  });

  it("replaces and deletes a numeric key without adding a second key", () => {
    const { env } = makeHome(
      "profiles:\n  123:\n    backend: opencode-go\n    model: m1\n  other:\n    backend: opencode-go\n    model: m2\n",
    );
    const file = modelsFile(env);

    // Replace a value inside the numeric-keyed profile: the one key stays, its value changes.
    applyEdits("shared", undefined, [{ path: ["profiles", "123", "model"], value: "m9" }], env);
    expect(readSharedProfiles(env)["123"]!.model).toBe("m9");
    expect(readText(file).match(/^\s*123:/gm)).toHaveLength(1);

    // Delete the numeric-keyed profile: it is gone and no stray key is left behind.
    applyEdits("shared", undefined, [{ path: ["profiles", "123"], value: undefined }], env);
    expect(readSharedProfiles(env)["123"]).toBeUndefined();
    expect(readSharedProfiles(env).other!.model).toBe("m2");
    expect(readText(file)).not.toMatch(/^\s*123:/gm);
  });

  it("replaces a scalar parent with a map when adding a nested key", () => {
    const config = `maxParallel: 2
roles:
  coder: { profile: go }
profiles:
  go: { backend: opencode-go, model: m1 }
helper:
  mcpServers:
    brave:
      command: npx
      cache: true
`;
    const repo = makeRepo(config);
    const { env } = makeHome();

    applyEdits("repo", repo, [
      { path: ["helper", "mcpServers", "brave", "cache", "ttlHours"], value: 24 },
    ], env);

    // The scalar `cache: true` becomes a map holding the new key; every other byte is kept.
    expect(readText(configPath(repo))).toBe(
      config.replace("      cache: true\n", "      cache:\n        ttlHours: 24\n"),
    );
    const raw = readRaw("repo", repo, env) as {
      helper: { mcpServers: { brave: Record<string, unknown> } };
    };
    expect(raw.helper.mcpServers.brave).toEqual({ command: "npx", cache: { ttlHours: 24 } });
    expect(loadConfig(repo, env).helper.mcpServers.brave!.cache).toEqual({
      ttlHours: 24,
      tools: {},
      ignoreCaseArgs: [],
    });
  });

  it("refuses to add under a list parent with BAD_ARGS naming the dotted key", () => {
    const config = `maxParallel: 2
roles:
  coder: { profile: go }
profiles:
  go: { backend: opencode-go, model: m1 }
helper:
  mcpServers:
    brave:
      command: npx
      tags:
        - one
        - two
`;
    const repo = makeRepo(config);
    const { env } = makeHome();
    const before = readText(configPath(repo));

    const e = codeOf(() =>
      applyEdits("repo", repo, [
        { path: ["helper", "mcpServers", "brave", "tags", "0", "command"], value: "x" },
      ], env),
    );
    expect(e.code).toBe("BAD_ARGS");
    expect(e.message).toContain("helper.mcpServers.brave.tags");
    expect(readText(configPath(repo))).toBe(before);
  });

  it("keeps a commented section when its last key is deleted, and it still loads", () => {
    const config = `maxParallel: 2
roles:
  coder: { profile: go }
profiles:
  go: { backend: opencode-go, model: m1 }
helper:
  # helper comment
  mcpServers: # user's servers
    brave:
      command: npx
`;
    const repo = makeRepo(config);
    const { env } = makeHome();

    applyEdits("repo", repo, [{ path: ["helper", "mcpServers", "brave"], value: undefined }], env);

    const text = readText(configPath(repo));
    // Both comments and the section keys stay; the emptied mcpServers is not null but {}.
    expect(text).toContain("# helper comment");
    expect(text).toContain("mcpServers:");
    expect(text).not.toContain("brave");
    const cfg = loadConfig(repo, env);
    expect(cfg.helper.mcpServers).toEqual({});
    expect(cfg.helper.timeoutMinutes).toBe(30);
  });

  it("checks expect on a delete: mismatch refuses, match writes the exact result", () => {
    const repo = makeRepo(BASE);
    const { env } = makeHome();
    const before = readText(configPath(repo));

    // The shown value is not what is on disk: refuse and change nothing.
    const e = codeOf(() =>
      applyEdits("repo", repo, [
        { path: ["helper", "timeoutMinutes"], value: undefined, expect: { value: 45 } },
      ], env),
    );
    expect(e.code).toBe("CHANGED");
    expect(e.message).toContain("helper.timeoutMinutes");
    expect(readText(configPath(repo))).toBe(before);

    // The shown value matches: the delete applies and the emptied section is pruned.
    applyEdits("repo", repo, [
      { path: ["helper", "timeoutMinutes"], value: undefined, expect: { value: 30 } },
    ], env);
    expect(readText(configPath(repo))).toBe(
      `# top comment stays
maxParallel: 2
roles:
  coder: { profile: go }
profiles:
  go: { backend: opencode-go, model: m1 }
`,
    );
    expect(loadConfig(repo, env).helper.timeoutMinutes).toBe(30); // the default, once the key is gone
  });

  it("writes the exact result when expect matches a scalar edit", () => {
    const repo = makeRepo(BASE);
    const { env } = makeHome();

    applyEdits("repo", repo, [
      { path: ["helper", "timeoutMinutes"], value: 45, expect: { value: 30 } },
    ], env);

    expect(readText(configPath(repo))).toBe(BASE.replace("timeoutMinutes: 30", "timeoutMinutes: 45"));
  });

  it("applies two edits of one path with the last one winning", () => {
    const repo = makeRepo(BASE);
    const { env } = makeHome();

    applyEdits("repo", repo, [
      { path: ["maxParallel"], value: 9 },
      { path: ["maxParallel"], value: 11 },
    ], env);

    expect(readText(configPath(repo))).toBe(BASE.replace("maxParallel: 2", "maxParallel: 11"));
    expect(loadConfig(repo, env).maxParallel).toBe(11);
  });

  it("applies a parent edit and a child edit of it in order", () => {
    const repo = makeRepo(BASE);
    const { env } = makeHome();

    applyEdits("repo", repo, [
      { path: ["helper"], value: { timeoutMinutes: 30, stallMinutes: 10 } },
      { path: ["helper", "stallMinutes"], value: 15 },
    ], env);

    expect(readText(configPath(repo))).toBe(
      `# top comment stays
maxParallel: 2
roles:
  coder: { profile: go }
profiles:
  go: { backend: opencode-go, model: m1 }
helper:
  timeoutMinutes: 30
  stallMinutes: 15
`,
    );
    expect(loadConfig(repo, env).helper.stallMinutes).toBe(15);
  });

  it("does not create directories when the repo config is missing", () => {
    const parent = mkdtempSync(join(tmpdir(), "harness-editor-missing-"));
    dirs.push(parent);
    const repo = join(parent, "no-such-repo");
    const { env } = makeHome();

    const e = codeOf(() => applyEdits("repo", repo, [{ path: ["maxParallel"], value: 5 }], env));
    expect(e.code).toBe("NO_CONFIG");
    expect(existsSync(repo)).toBe(false); // not even the repo directory was created
    expect(existsSync(join(repo, ".harness"))).toBe(false);
  });

  it("refuses list index edits that would pad a list or use a non-integer index", () => {
    const config = `maxParallel: 2
roles:
  coder: { profile: go }
profiles:
  go: { backend: opencode-go, model: m1 }
helper:
  mcpServers:
    brave:
      command: npx
      tags:
        - one
        - two
`;
    const repo = makeRepo(config);
    const { env } = makeHome();
    const before = readText(configPath(repo));

    // An index beyond the end would pad the list: refused, and the file is untouched.
    const beyond = codeOf(() =>
      applyEdits("repo", repo, [
        { path: ["helper", "mcpServers", "brave", "tags", "5"], value: "x" },
      ], env),
    );
    expect(beyond.code).toBe("BAD_ARGS");
    expect(readText(configPath(repo))).toBe(before);

    // A non-integer segment on a list is refused too.
    const nonInteger = codeOf(() =>
      applyEdits("repo", repo, [
        { path: ["helper", "mcpServers", "brave", "tags", "first"], value: "x" },
      ], env),
    );
    expect(nonInteger.code).toBe("BAD_ARGS");
    expect(nonInteger.message).toContain("first");
    expect(readText(configPath(repo))).toBe(before);
  });

  it("writes through a symlinked config, keeping the link and the real file's mode", () => {
    const parent = mkdtempSync(join(tmpdir(), "harness-editor-link-"));
    dirs.push(parent);
    const realDir = join(parent, "real");
    mkdirSync(realDir);
    const realFile = join(realDir, "config.yaml");
    writeFileSync(realFile, BASE);
    chmodSync(realFile, 0o640);
    const repo = join(parent, "repo");
    mkdirSync(join(repo, ".harness"), { recursive: true });
    const link = join(repo, ".harness", "config.yaml");
    symlinkSync(realFile, link);
    const { env } = makeHome();

    applyEdits("repo", repo, [{ path: ["maxParallel"], value: 5 }], env);

    // The link is still a link, the real file holds the edit with its mode, and nothing else
    // (lock, guard or temp file) appeared beside the real file.
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readText(link)).toBe(readText(realFile));
    expect(readText(realFile)).toBe(BASE.replace("maxParallel: 2", "maxParallel: 5"));
    expect(statSync(realFile).mode & 0o777).toBe(0o640);
    expect(readdirSync(realDir)).toEqual(["config.yaml"]);
    expect(existsSync(lockPath(repo))).toBe(false); // the lock was taken and released at the link
  });

  it("refuses a dangling symlinked models.yaml with BAD_CONFIG and writes nothing", () => {
    const parent = mkdtempSync(join(tmpdir(), "harness-editor-dangling-"));
    dirs.push(parent);
    const home = join(parent, "home");
    mkdirSync(home);
    const missingTarget = join(parent, "missing-models.yaml");
    const link = join(home, "models.yaml");
    symlinkSync(missingTarget, link);
    const env: NodeJS.ProcessEnv = { HARNESS_HOME: home };

    const e = codeOf(() =>
      applyEdits("shared", undefined, [
        { path: ["profiles", "x"], value: { backend: "opencode-go", model: "m" } },
      ], env),
    );
    expect(e.code).toBe("BAD_CONFIG");
    expect(e.message).toContain("symlink");
    expect(lstatSync(link).isSymbolicLink()).toBe(true); // the link itself is untouched
    expect(existsSync(missingTarget)).toBe(false); // nothing was written at the target
    expect(readdirSync(home)).toEqual(["models.yaml"]); // no lock or temp file left behind
  });

  it("keeps leading, trailing and section-adjacent blank lines", () => {
    const config = `
maxParallel: 2

roles:
  coder: { profile: go }
profiles:
  go: { backend: opencode-go, model: m1 }

helper:
  timeoutMinutes: 30

`;
    const repo = makeRepo(config);
    const { env } = makeHome();

    // A structural edit inside helper: the blank lines around the sections must stay.
    applyEdits("repo", repo, [{ path: ["helper", "maxTurns"], value: 60 }], env);

    const text = readText(configPath(repo));
    expect(text.startsWith("\nmaxParallel: 2\n\nroles:")).toBe(true);
    expect(text.endsWith("  timeoutMinutes: 30\n  maxTurns: 60\n\n")).toBe(true);
    expect(loadConfig(repo, env).helper.maxTurns).toBe(60);
  });

  it("keeps two trailing blank lines when a new last section is added", () => {
    const config = `maxParallel: 2
roles:
  coder: { profile: go }
profiles:
  go: { backend: opencode-go, model: m1 }


`;
    const repo = makeRepo(config);
    const { env } = makeHome();

    applyEdits("repo", repo, [{ path: ["notify"], value: { command: "echo done" } }], env);

    // The new section is appended after the last content line; the file's two trailing blank
    // lines stay exactly once, not doubled by the edited printing's own blank lines.
    expect(readText(configPath(repo))).toBe(
      `maxParallel: 2
roles:
  coder: { profile: go }
profiles:
  go: { backend: opencode-go, model: m1 }
notify:
  command: echo done


`,
    );
    expect(loadConfig(repo, env).notify!.command).toBe("echo done");
  });

  it("keeps two trailing blank lines when the last section is deleted", () => {
    const config = `maxParallel: 2
roles:
  coder: { profile: go }
profiles:
  go: { backend: opencode-go, model: m1 }
notify:
  command: echo done


`;
    const repo = makeRepo(config);
    const { env } = makeHome();

    applyEdits("repo", repo, [{ path: ["notify"], value: undefined }], env);

    // The deleted section is gone and pruned; the two trailing blank lines stay exactly once.
    expect(readText(configPath(repo))).toBe(
      `maxParallel: 2
roles:
  coder: { profile: go }
profiles:
  go: { backend: opencode-go, model: m1 }


`,
    );
    expect(loadConfig(repo, env).notify).toBeUndefined();
  });

  it("keeps anchors, aliases and a merge key exactly when an unrelated scalar is edited", () => {
    const config = `maxParallel: 2
defaults: &defaults
  timeoutMinutes: 30
helper:
  <<: *defaults
  mcpServers: {}
`;
    const repo = makeRepo(config);
    const { env } = makeHome();

    applyEdits("repo", repo, [{ path: ["maxParallel"], value: 4 }], env);

    expect(readText(configPath(repo))).toBe(config.replace("maxParallel: 2", "maxParallel: 4"));
    expect(loadConfig(repo, env).maxParallel).toBe(4);
    expect(loadConfig(repo, env).helper.timeoutMinutes).toBe(30); // the merge key still resolves
  });

  it("changes only that place when editing a value written as an alias", () => {
    const config = `maxParallel: 2
roles:
  coder: { profile: go }
profiles:
  go: { backend: opencode-go, model: m1 }
helper:
  maxBudgetUsd: &budget 2
  stallMinutes: *budget
`;
    const repo = makeRepo(config);
    const { env } = makeHome();

    applyEdits("repo", repo, [{ path: ["helper", "stallMinutes"], value: 5 }], env);

    // Only the aliased value changes; the anchored value and its anchor keep their bytes.
    expect(readText(configPath(repo))).toBe(config.replace("  stallMinutes: *budget", "  stallMinutes: 5"));
    expect(loadConfig(repo, env).helper.stallMinutes).toBe(5);
    expect(loadConfig(repo, env).helper.maxBudgetUsd).toBe(2);
  });

  it("edits a generated 2000-line config in under two seconds", () => {
    const pad = (i: number): string => String(i).padStart(4, "0");
    const lines = ["maxParallel: 2", "roles:"];
    for (let i = 0; i < 999; i++) lines.push(`  role${pad(i)}: { profile: p${pad(i)} }`);
    lines.push("profiles:");
    for (let i = 0; i < 999; i++) lines.push(`  p${pad(i)}: { backend: opencode-go, model: m${pad(i)} }`);
    const config = `${lines.join("\n")}\n`;
    expect(config.split("\n").length).toBeGreaterThanOrEqual(2000);

    const repo = makeRepo(config);
    const { env } = makeHome();

    // Processor time: the clock would mostly measure what else the computer is doing.
    const start = process.cpuUsage();
    applyEdits("repo", repo, [{ path: ["maxParallel"], value: 4 }], env);
    const used = process.cpuUsage(start);

    expect((used.user + used.system) / 1000).toBeLessThan(2000);
    expect(readText(configPath(repo))).toBe(config.replace("maxParallel: 2", "maxParallel: 4"));
    expect(loadConfig(repo, env).maxParallel).toBe(4);
  });

  it.each(["null\n", "~\n", "# my models\nnull\n", "null # my models\n"])("adds to a file that holds only %j", (text) => {
    const { home, env } = makeHome(text);
    const model = { backend: "anthropic", model: "m" };
    applyEdits("shared", undefined, [{ path: ["profiles", "p"], value: model }], env);
    const written = readText(modelsFile({ HARNESS_HOME: home }));
    expect(readSharedProfiles(env)).toMatchObject({ p: model });
    expect(written).not.toMatch(/null|~/);
    expect(written.includes("# my models")).toBe(text.includes("# my models"));
  });

  it("adds to a repo config that holds only null", () => {
    const repo = makeRepo("null\n");
    const { env } = makeHome();
    applyEdits("repo", repo, [{ path: ["maxParallel"], value: 4 }], env);
    expect(readText(configPath(repo))).toBe("maxParallel: 4\n");
  });
});
