import { describe, it, expect, afterEach } from "vitest";
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, resolveRole } from "../src/config.js";
import { configFile } from "../src/config-editor.js";
import { HarnessError } from "../src/errors.js";
import { listModelKeys, modelKeysFile, saveModelKey } from "../src/model-keys.js";
import { applyMove, planMove } from "../src/model-move.js";
import { modelsFile, readSharedProfiles } from "../src/shared-models.js";

const dirs: string[] = [];
/** Directories sealed read-only for the failed-write test; restored before removal. */
const sealedDirs: string[] = [];

afterEach(() => {
  for (const dir of sealedDirs.splice(0)) chmodSync(dir, 0o700);
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeRepo(yaml: string): string {
  const dir = mkdtempSync(join(tmpdir(), "harness-move-repo-"));
  dirs.push(dir);
  mkdirSync(join(dir, ".harness"), { recursive: true });
  writeFileSync(join(dir, ".harness", "config.yaml"), yaml);
  return dir;
}

/** A private HARNESS_HOME for one test; `models` optionally writes models.yaml into it. */
function makeHome(models?: string): { home: string; env: NodeJS.ProcessEnv } {
  const home = mkdtempSync(join(tmpdir(), "harness-move-home-"));
  dirs.push(home);
  if (models !== undefined) writeFileSync(modelsFile({ HARNESS_HOME: home }), models);
  return { home, env: { HARNESS_HOME: home } };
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

/** Every line of `before` appears in `after`, in the same order (pure insertions allowed). */
function everyLineSurvives(before: string, after: string): void {
  const beforeLines = before.split("\n");
  let i = 0;
  for (const line of after.split("\n")) {
    if (i < beforeLines.length && line === beforeLines[i]) i++;
  }
  expect(i).toBe(beforeLines.length);
}

const ONE_MODEL = `roles:
  coder: { profile: go }
profiles:
  go: { backend: opencode-go, model: m1 }
`;

describe("model move", () => {
  it("plans a move without writing anything", () => {
    const { env } = makeHome();
    const repo = makeRepo(ONE_MODEL);
    const before = readText(configFile(repo));
    const plan = planMove(repo, env);
    expect(plan.models).toEqual([{ name: "go", action: "move" }]);
    expect(plan.envKeys).toEqual([]);
    expect(plan.limits).toBeUndefined();
    expect(readText(configFile(repo))).toBe(before);
    expect(existsSync(modelsFile(env))).toBe(false);
  });

  it("moves a model with its comments and leaves the repo config valid", () => {
    const { env } = makeHome();
    const repo = makeRepo(`# top comment stays
maxParallel: 2
roles:
  coder: { profile: go-deepseek }
profiles:
  # the local model
  go-deepseek:
    # why this model exists
    backend: opencode-go   # the server it runs on
    model: deepseek-v4.1-flash
helper:
  maxTurns: 60
`);
    const report = applyMove(repo, { importKeys: false, storeLimits: false }, env);
    // The model arrives in the shared file with its comments.
    const sharedText = readText(modelsFile(env));
    expect(sharedText).toContain("# the local model");
    expect(sharedText).toContain("# why this model exists");
    expect(sharedText).toContain("the server it runs on");
    expect(sharedText).toContain("backend: opencode-go");
    expect(sharedText).toContain("model: deepseek-v4.1-flash");
    expect(readText(configFile(repo))).not.toContain("# the local model");
    // The repo config stays valid, loses the model, and keeps everything else.
    const repoText = readText(configFile(repo));
    expect(repoText).not.toContain("go-deepseek:");
    expect(repoText).toContain("# top comment stays");
    expect(repoText).toContain("maxParallel: 2");
    expect(repoText).toContain("coder: { profile: go-deepseek }");
    expect(repoText).toContain("maxTurns: 60");
    const cfg = loadConfig(repo, env);
    expect(cfg.roles.coder!.profile).toBe("go-deepseek");
    expect(cfg.profiles["go-deepseek"]!.model).toBe("deepseek-v4.1-flash");
    expect(report.some((line) => line.includes("Moved model 'go-deepseek'"))).toBe(true);
  });

  it("removes an identical duplicate and keeps a different one as an override", () => {
    const { env } = makeHome(
      `profiles:
  go:
    backend: opencode-go
    model: shared-m
  other:
    backend: opencode-go
    model: other-m
`,
    );
    const repo = makeRepo(`roles:
  coder: { profile: go }
profiles:
  go: { backend: opencode-go, model: shared-m }
  other: { backend: opencode-go, model: repo-m }
  fresh: { backend: opencode-go, model: fresh-m }
`);
    const plan = planMove(repo, env);
    expect(plan.models).toEqual([
      { name: "go", action: "drop-duplicate" },
      { name: "other", action: "keep-override" },
      { name: "fresh", action: "move" },
    ]);
    const report = applyMove(repo, { importKeys: false, storeLimits: false }, env);
    const repoText = readText(configFile(repo));
    expect(repoText).not.toContain("fresh");
    expect(repoText).toContain("other: { backend: opencode-go, model: repo-m }");
    const shared = readSharedProfiles(env);
    expect(Object.keys(shared).sort()).toEqual(["fresh", "go", "other"]);
    expect(shared.fresh!.model).toBe("fresh-m");
    expect(shared.other!.model).toBe("other-m");
    // The override still wins in this repo; the shared copy of it is untouched.
    expect(loadConfig(repo, env).profiles.other!.model).toBe("repo-m");
    expect(report.some((line) => line.includes("Removed 'go' from the repo config; it is already shared."))).toBe(true);
    expect(report.some((line) => line.includes("override") && line.includes("'other'"))).toBe(true);
  });

  it("writes shared first, so a failed repo write loses nothing and a second run drops the duplicates", () => {
    const { env } = makeHome();
    const repo = mkdtempSync(join(tmpdir(), "harness-move-symlink-repo-"));
    dirs.push(repo);
    mkdirSync(join(repo, ".harness"));
    // The repo config is a link into a read-only directory: reading works, writing cannot.
    const sealed = mkdtempSync(join(tmpdir(), "harness-move-sealed-"));
    sealedDirs.push(sealed);
    writeFileSync(join(sealed, "config.yaml"), ONE_MODEL);
    chmodSync(sealed, 0o500);
    symlinkSync(join(sealed, "config.yaml"), join(repo, ".harness", "config.yaml"));

    const e = codeOf(() => applyMove(repo, { importKeys: false, storeLimits: false }, env));
    expect(e.code).toBe("IO_ERROR");
    expect(e.message).toMatch(/^The models are shared now, but are still in the repo config too, which is harmless\. Move again to finish\./);
    // The shared file got the model; the repo config still has it.
    expect(readSharedProfiles(env).go!.model).toBe("m1");
    expect(readText(join(sealed, "config.yaml"))).toContain("go:");

    // Once the directory is writable again, the second run drops the duplicates.
    chmodSync(sealed, 0o700);
    const report = applyMove(repo, { importKeys: false, storeLimits: false }, env);
    expect(report.some((line) => line.includes("Removed 'go' from the repo config; it is already shared."))).toBe(true);
    expect(readText(join(sealed, "config.yaml"))).not.toContain("go:");
    expect(loadConfig(repo, env).roles.coder!.profile).toBe("go");
  });

  it("offers a ticked key again after a failed repo write, and saves it on the second move", () => {
    const { env } = makeHome();
    const withKey = { ...env, LOCAL_TOKEN: "TOP-SECRET-842" };
    const repo = mkdtempSync(join(tmpdir(), "harness-move-key-symlink-"));
    dirs.push(repo);
    mkdirSync(join(repo, ".harness"));
    const sealed = mkdtempSync(join(tmpdir(), "harness-move-key-sealed-"));
    sealedDirs.push(sealed);
    writeFileSync(join(sealed, "config.yaml"), `roles:
  coder: { profile: local }
profiles:
  local: { backend: custom, baseUrl: "http://h:8080", model: m, tokenEnv: LOCAL_TOKEN }
`);
    chmodSync(sealed, 0o500);
    symlinkSync(join(sealed, "config.yaml"), join(repo, ".harness", "config.yaml"));

    const e = codeOf(() => applyMove(repo, { importKeys: true, storeLimits: false }, withKey));
    expect(e.code).toBe("IO_ERROR");
    expect(e.message).toContain("No key was saved; the next move offers it again.");
    expect(e.message).not.toContain("TOP-SECRET-842");
    expect(listModelKeys(withKey)).toEqual([]);
    // Without a ticked key the error does not talk about keys.
    expect(codeOf(() => applyMove(repo, { importKeys: false, storeLimits: false }, withKey)).message)
      .not.toContain("No key was saved");

    chmodSync(sealed, 0o700);
    const plan = planMove(repo, withKey);
    expect(plan).toEqual({
      models: [{ name: "local", action: "drop-duplicate" }],
      envKeys: [{ name: "LOCAL_TOKEN", destination: "http://h:8080" }],
    });
    const report = applyMove(repo, { importKeys: true, storeLimits: false, expect: plan }, withKey);
    expect(report).toContain("Saved key LOCAL_TOKEN for http://h:8080.");
    expect(report.join("\n")).not.toContain("TOP-SECRET-842");
    expect(listModelKeys(withKey)).toEqual([{ name: "LOCAL_TOKEN", destination: "http://h:8080" }]);
    expect(readText(join(sealed, "config.yaml"))).not.toContain("local:");
  });

  it("does not offer the key of a model that stays as an override", () => {
    const { env } = makeHome(`profiles:
  local: { backend: custom, baseUrl: "http://h:8080", model: other, tokenEnv: LOCAL_TOKEN }
`);
    const repo = makeRepo(`roles:
  coder: { profile: local }
profiles:
  local: { backend: custom, baseUrl: "http://h:8080", model: m, tokenEnv: LOCAL_TOKEN }
`);
    expect(planMove(repo, { ...env, LOCAL_TOKEN: "x-842" })).toEqual({
      models: [{ name: "local", action: "keep-override" }],
      envKeys: [],
    });
  });

  it("drops a duplicate after a failed repo write stored inherited limits on the shared copy", () => {
    const { env } = makeHome();
    const envLimits = {
      ...env,
      CLAUDE_CODE_MAX_CONTEXT_TOKENS: "200000",
      CLAUDE_CODE_MAX_OUTPUT_TOKENS: "8000",
    };
    const repo = mkdtempSync(join(tmpdir(), "harness-move-limits-symlink-"));
    dirs.push(repo);
    mkdirSync(join(repo, ".harness"));
    const sealed = mkdtempSync(join(tmpdir(), "harness-move-limits-sealed-"));
    sealedDirs.push(sealed);
    writeFileSync(join(sealed, "config.yaml"), ONE_MODEL);
    chmodSync(sealed, 0o500);
    symlinkSync(join(sealed, "config.yaml"), join(repo, ".harness", "config.yaml"));

    const e = codeOf(() => applyMove(repo, { importKeys: false, storeLimits: true }, envLimits));
    expect(e.code).toBe("IO_ERROR");
    expect(readSharedProfiles(envLimits).go).toMatchObject({ contextWindow: 200000, maxOutputTokens: 8000 });
    expect(readText(join(sealed, "config.yaml"))).toContain("go:");
    // The shared copy only adds the inherited limits, so the retry sees the repo model as duplicate.
    expect(planMove(repo, envLimits).models).toEqual([{ name: "go", action: "drop-duplicate" }]);

    chmodSync(sealed, 0o700);
    const report = applyMove(repo, { importKeys: false, storeLimits: true }, envLimits);
    expect(report.some((line) => line.includes("Removed 'go' from the repo config; it is already shared."))).toBe(true);
    expect(readText(join(sealed, "config.yaml"))).not.toContain("go:");
    expect(loadConfig(repo, envLimits).roles.coder!.profile).toBe("go");

    // A shared limit different from the inherited value is still a real override.
    const { env: envOther } = makeHome(`profiles:
  go:
    backend: opencode-go
    model: m1
    contextWindow: 300000
`);
    const repoOther = makeRepo(ONE_MODEL);
    expect(planMove(repoOther, { ...envOther, CLAUDE_CODE_MAX_CONTEXT_TOKENS: "200000" }).models).toEqual([
      { name: "go", action: "keep-override" },
    ]);
  });

  it("plans again under lock and applies nothing when either file changed since", () => {
    const { env } = makeHome();
    const repo = makeRepo(ONE_MODEL);
    const plan = planMove(repo, env);

    // The repo config gained a model since the plan.
    const modified = `${ONE_MODEL}  extra: { backend: opencode-go, model: m2 }\n`;
    writeFileSync(configFile(repo), modified);
    const e1 = codeOf(() => applyMove(repo, { importKeys: false, storeLimits: false, expect: plan }, env));
    expect(e1.code).toBe("CHANGED");
    expect(readText(configFile(repo))).toBe(modified);
    expect(existsSync(modelsFile(env))).toBe(false);

    // The shared file changed instead: also CHANGED, and it stays as it is.
    const plan2 = planMove(repo, env);
    writeFileSync(modelsFile(env), `profiles:\n  go:\n    backend: opencode-go\n    model: shared-m\n`);
    const e2 = codeOf(() => applyMove(repo, { importKeys: false, storeLimits: false, expect: plan2 }, env));
    expect(e2.code).toBe("CHANGED");
    expect(readSharedProfiles(env).go!.model).toBe("shared-m");
    expect(readText(configFile(repo))).toBe(modified);

    // An expect that still matches applies.
    const plan3 = planMove(repo, env);
    const report = applyMove(repo, { importKeys: false, storeLimits: false, expect: plan3 }, env);
    expect(report.some((line) => line.includes("Moved model 'extra'"))).toBe(true);
    expect(report.some((line) => line.includes("override") && line.includes("'go'"))).toBe(true);
    expect(readSharedProfiles(env).extra!.model).toBe("m2");
  });

  it("saves environment keys only when importKeys is true", () => {
    const { env } = makeHome();
    const envWithKey = { ...env, OPENCODE_API_KEY: "sk-import-test" };
    const repo = makeRepo(ONE_MODEL);
    applyMove(repo, { importKeys: false, storeLimits: false }, envWithKey);
    expect(listModelKeys(envWithKey)).toEqual([]);
    expect(existsSync(modelKeysFile(envWithKey))).toBe(false);

    // With importKeys the keys are saved, once per name and destination.
    const { env: env2 } = makeHome();
    const env2WithKey = { ...env2, OPENCODE_API_KEY: "sk-import-test", LOCAL_TOKEN: "tok-import-test" };
    const repo2 = makeRepo(`roles:
  coder: { profile: go }
  explorer: { profile: other, readOnly: true }
profiles:
  go: { backend: opencode-go, model: m1 }
  other: { backend: opencode-go, model: m2 }
  loc: { backend: custom, model: m3, baseUrl: http://localhost:9090, tokenEnv: LOCAL_TOKEN }
`);
    const report = applyMove(repo2, { importKeys: true, storeLimits: false }, env2WithKey);
    expect(listModelKeys(env2WithKey)).toEqual([
      { name: "OPENCODE_API_KEY", destination: "opencode-go" },
      { name: "LOCAL_TOKEN", destination: "http://localhost:9090" },
    ]);
    expect(report.some((line) => line.includes("Saved key OPENCODE_API_KEY for opencode-go."))).toBe(true);
    expect(report.some((line) => line.includes("Saved key LOCAL_TOKEN for http://localhost:9090."))).toBe(true);
    // Two models sharing one key name and destination report one save and one removal hint.
    expect(report.filter((line) => line.startsWith("Saved key OPENCODE_API_KEY")).length).toBe(1);
    expect(
      report.filter(
        (line) =>
          line ===
          "You can now remove OPENCODE_API_KEY from your shell profile or LaunchAgent if nothing else uses it.",
      ).length,
    ).toBe(1);
  });

  it("does not offer a key that is already saved", () => {
    const { env } = makeHome();
    saveModelKey({ name: "OPENCODE_API_KEY", destination: "opencode-go" }, "sk-already-saved", env);
    const repo = makeRepo(ONE_MODEL);
    const plan = planMove(repo, env);
    expect(plan.envKeys).toEqual([]);
  });

  it("stores inherited limits only on moved claude-code models that have none, only when asked", () => {
    const { env } = makeHome();
    const envLimits = {
      ...env,
      CLAUDE_CODE_MAX_CONTEXT_TOKENS: "200000",
      CLAUDE_CODE_MAX_OUTPUT_TOKENS: "8000",
    };
    const repo = makeRepo(`roles:
  coder: { profile: cc-bare }
profiles:
  cc-bare: { backend: opencode-go, model: m1 }
  cc-set: { backend: opencode-go, model: m2, contextWindow: 500000 }
  cc-invalid: { backend: opencode-go, model: m4, contextWindow: 1000 }
  dh: { backend: deepseek, runtime: deepseek-harness, model: m3, tokenEnv: DS_KEY }
`);
    const plan = planMove(repo, envLimits);
    expect(plan.limits).toEqual({ contextWindow: 200000, maxOutputTokens: 8000 });
    const report = applyMove(repo, { importKeys: false, storeLimits: true }, envLimits);
    const shared = readSharedProfiles(envLimits);
    expect(shared["cc-bare"]!.contextWindow).toBe(200000);
    expect(shared["cc-bare"]!.maxOutputTokens).toBe(8000);
    expect(shared["cc-set"]!.contextWindow).toBe(500000);
    expect(shared["cc-set"]!.maxOutputTokens).toBe(8000);
    // The invalid pair (output over this model's context) is skipped and said so.
    expect(shared["cc-invalid"]!.contextWindow).toBe(1000);
    expect(shared["cc-invalid"]!.maxOutputTokens).toBeUndefined();
    // The deepseek-harness model takes no inherited limits.
    expect(shared.dh!.runtime).toBe("deepseek-harness");
    expect(shared.dh!.contextWindow).toBeUndefined();
    expect(report.some((line) => line.includes("Stored limits on model 'cc-bare'"))).toBe(true);
    expect(report.some((line) => line.includes("Stored limits on model 'cc-set'"))).toBe(true);
    expect(report.some((line) => line.includes("Skipped the inherited limits on model 'cc-invalid'"))).toBe(true);
    // cc-invalid still lacks maxOutputTokens, so that variable stays; every claude-code model has
    // a contextWindow, so the context variable may now be removed.
    expect(
      report.includes(
        "You can now remove CLAUDE_CODE_MAX_CONTEXT_TOKENS from your shell profile or LaunchAgent if nothing else uses it.",
      ),
    ).toBe(true);
    expect(report.every((line) => !line.includes("You can now remove CLAUDE_CODE_MAX_OUTPUT_TOKENS"))).toBe(true);
  });

  it("offers removing each inherited limit variable only when every remaining claude-code model has it", () => {
    const { env } = makeHome(`profiles:
  existing:
    backend: opencode-go
    model: old
    contextWindow: 100000
`);
    const envLimits = {
      ...env,
      CLAUDE_CODE_MAX_CONTEXT_TOKENS: "200000",
      CLAUDE_CODE_MAX_OUTPUT_TOKENS: "8000",
    };
    const repo = makeRepo(ONE_MODEL);
    const report = applyMove(repo, { importKeys: false, storeLimits: true }, envLimits);
    // The existing shared model lacks maxOutputTokens, so that variable stays; every remaining
    // claude-code model has a contextWindow, so the context variable may go.
    expect(
      report.includes(
        "You can now remove CLAUDE_CODE_MAX_CONTEXT_TOKENS from your shell profile or LaunchAgent if nothing else uses it.",
      ),
    ).toBe(true);
    expect(report.every((line) => !line.includes("CLAUDE_CODE_MAX_OUTPUT_TOKENS"))).toBe(true);
  });

  it("keeps a limit variable when a kept override still lacks that limit", () => {
    const { env } = makeHome(`profiles:
  go:
    backend: opencode-go
    model: shared-m
    contextWindow: 50000
    maxOutputTokens: 4000
`);
    const envLimits = {
      ...env,
      CLAUDE_CODE_MAX_CONTEXT_TOKENS: "200000",
      CLAUDE_CODE_MAX_OUTPUT_TOKENS: "8000",
    };
    const repo = makeRepo(`roles:
  coder: { profile: fresh }
profiles:
  go: { backend: opencode-go, model: repo-m, contextWindow: 50000 }
  fresh: { backend: opencode-go, model: m2 }
`);
    const report = applyMove(repo, { importKeys: false, storeLimits: true }, envLimits);
    // The kept override `go` lacks maxOutputTokens in the repo config, so that variable stays even
    // though the shared go and fresh have it; every remaining claude-code model has a contextWindow.
    expect(report.some((line) => line.includes("Kept 'go' in the repo config as an override"))).toBe(true);
    expect(
      report.includes(
        "You can now remove CLAUDE_CODE_MAX_CONTEXT_TOKENS from your shell profile or LaunchAgent if nothing else uses it.",
      ),
    ).toBe(true);
    expect(report.every((line) => !line.includes("CLAUDE_CODE_MAX_OUTPUT_TOKENS"))).toBe(true);
  });

  it("stores no limits when storeLimits is false", () => {
    const { env } = makeHome();
    const envLimits = { ...env, CLAUDE_CODE_MAX_CONTEXT_TOKENS: "200000" };
    const repo = makeRepo(`roles:
  coder: { profile: cc-bare }
profiles:
  cc-bare: { backend: opencode-go, model: m1 }
`);
    const plan = planMove(repo, envLimits);
    expect(plan.limits).toEqual({ contextWindow: 200000 });
    const report = applyMove(repo, { importKeys: false, storeLimits: false }, envLimits);
    expect(readSharedProfiles(envLimits)["cc-bare"]!.contextWindow).toBeUndefined();
    expect(report.every((line) => !line.includes("Stored limits"))).toBe(true);
    expect(report.every((line) => !line.includes("You can now remove CLAUDE_CODE_MAX_CONTEXT_TOKENS"))).toBe(true);
  });

  it("offers inherited limits only when a moved claude-code model lacks one", () => {
    const { env } = makeHome(`profiles:
  override:
    backend: opencode-go
    model: shared-m
`);
    const envLimits = {
      ...env,
      CLAUDE_CODE_MAX_CONTEXT_TOKENS: "200000",
      CLAUDE_CODE_MAX_OUTPUT_TOKENS: "8000",
    };
    const repo = makeRepo(`roles:
  coder: { profile: full }
profiles:
  full: { backend: opencode-go, model: m1, contextWindow: 100000, maxOutputTokens: 4000 }
  override: { backend: opencode-go, model: repo-m }
  dh: { backend: deepseek, runtime: deepseek-harness, model: m3, tokenEnv: DS_KEY }
`);
    // The only moved claude-code model already has both limits, and the deepseek-harness model
    // takes none; the override is not moved either. So no inherited limits are offered.
    expect(planMove(repo, envLimits).limits).toBeUndefined();
    const report = applyMove(repo, { importKeys: false, storeLimits: true }, envLimits);
    const shared = readSharedProfiles(envLimits);
    expect(shared.full).toMatchObject({ contextWindow: 100000, maxOutputTokens: 4000 });
    expect(shared.override!.model).toBe("shared-m");
    expect(shared.dh!.contextWindow).toBeUndefined();
    expect(report.every((line) => !line.includes("Stored limits"))).toBe(true);
    expect(report.every((line) => !line.includes("Skipped the inherited limits"))).toBe(true);
    expect(report.every((line) => !line.includes("You can now remove CLAUDE_CODE_MAX"))).toBe(true);
  });

  it("takes inherited limits only as positive whole numbers", () => {
    const { env } = makeHome();
    const repo = makeRepo(ONE_MODEL);
    expect(planMove(repo, { ...env, CLAUDE_CODE_MAX_CONTEXT_TOKENS: "0" }).limits).toBeUndefined();
    expect(planMove(repo, { ...env, CLAUDE_CODE_MAX_CONTEXT_TOKENS: "-5" }).limits).toBeUndefined();
    expect(planMove(repo, { ...env, CLAUDE_CODE_MAX_CONTEXT_TOKENS: "abc" }).limits).toBeUndefined();
    expect(planMove(repo, { ...env, CLAUDE_CODE_MAX_CONTEXT_TOKENS: "1e6" }).limits).toBeUndefined();
    expect(planMove(repo, { ...env, CLAUDE_CODE_MAX_CONTEXT_TOKENS: "200000" }).limits).toEqual({
      contextWindow: 200000,
    });
  });

  it("lists by name what may now be removed by hand, never the values", () => {
    const { env } = makeHome();
    const secret = "sk-never-show-this-value";
    const envWith = {
      ...env,
      OPENCODE_API_KEY: secret,
      CLAUDE_CODE_MAX_CONTEXT_TOKENS: "200000",
      CLAUDE_CODE_MAX_OUTPUT_TOKENS: "8000",
    };
    const repo = makeRepo(ONE_MODEL);
    const report = applyMove(repo, { importKeys: true, storeLimits: true }, envWith);
    expect(
      report.includes("You can now remove OPENCODE_API_KEY from your shell profile or LaunchAgent if nothing else uses it."),
    ).toBe(true);
    expect(
      report.includes(
        "You can now remove CLAUDE_CODE_MAX_CONTEXT_TOKENS from your shell profile or LaunchAgent if nothing else uses it.",
      ),
    ).toBe(true);
    expect(
      report.includes(
        "You can now remove CLAUDE_CODE_MAX_OUTPUT_TOKENS from your shell profile or LaunchAgent if nothing else uses it.",
      ),
    ).toBe(true);
    for (const line of report) expect(line).not.toContain(secret);

    // Without importKeys and storeLimits nothing is saved, so nothing may be offered for removal.
    const { env: env2 } = makeHome();
    const repo2 = makeRepo(ONE_MODEL);
    const report2 = applyMove(repo2, { importKeys: false, storeLimits: false }, { ...env2, OPENCODE_API_KEY: secret });
    expect(report2.every((line) => !line.startsWith("You can now remove"))).toBe(true);
  });

  it("keeps the key value out of every report line, error and file but the key store", () => {
    const { env } = makeHome();
    const secret = "sk-secret-value-xyz";
    const envWith = { ...env, OPENCODE_API_KEY: secret };
    const repo = makeRepo(ONE_MODEL);
    expect(JSON.stringify(planMove(repo, envWith))).not.toContain(secret);
    const report = applyMove(repo, { importKeys: true, storeLimits: false }, envWith);
    for (const line of report) expect(line).not.toContain(secret);
    expect(readText(configFile(repo))).not.toContain(secret);
    expect(readText(modelsFile(env))).not.toContain(secret);
    expect(readText(modelKeysFile(env))).toContain(secret);

    // A value saveModelKey rejects (a line break) fails after the move is written: the report
    // names the variable only, never the value, and the move stands.
    const { env: env2 } = makeHome();
    const repo2 = makeRepo(ONE_MODEL);
    const badValue = "line-one\nline-two";
    const report2 = applyMove(repo2, { importKeys: true, storeLimits: false }, { ...env2, OPENCODE_API_KEY: badValue });
    expect(report2.some((line) => line.startsWith("Could not save key OPENCODE_API_KEY"))).toBe(true);
    expect(report2.some((line) => line.includes("The rest of the move was completed"))).toBe(true);
    expect(report2.every((line) => !line.includes("You can now remove OPENCODE_API_KEY"))).toBe(true);
    for (const line of report2) {
      expect(line).not.toContain("line-one");
      expect(line).not.toContain("line-two");
    }
    expect(readSharedProfiles(env2).go!.model).toBe("m1");
    expect(readText(configFile(repo2))).not.toContain("go:");
    expect(readText(configFile(repo2))).not.toContain("line-one");
    expect(readText(modelsFile(env2))).not.toContain("line-one");
    expect(existsSync(modelKeysFile(env2))).toBe(false);
  });

  it("refuses a broken key store without writing", () => {
    const { env } = makeHome();
    mkdirSync(modelKeysFile(env)); // the store path is a directory, so reading it fails
    const repo = makeRepo(ONE_MODEL);
    const before = readText(configFile(repo));
    expect(codeOf(() => planMove(repo, env)).code).toBe("BAD_KEYS");
    expect(codeOf(() => applyMove(repo, { importKeys: false, storeLimits: false }, env)).code).toBe("BAD_KEYS");
    expect(readText(configFile(repo))).toBe(before);
    expect(existsSync(modelsFile(env))).toBe(false);
  });

  it("refuses anchors and aliases with both files unchanged", () => {
    const sharedFixture = `profiles:
  existing:
    backend: opencode-go
    model: x
`;
    const { env } = makeHome(sharedFixture);
    // An alias inside a moved model would dangle in the shared file.
    const repo = makeRepo(`roles:
  coder: { profile: go }
models: &model-name deepseek-v4.1-flash
profiles:
  go:
    backend: opencode-go
    model: *model-name
`);
    const before = readText(configFile(repo));
    const e = codeOf(() => applyMove(repo, { importKeys: false, storeLimits: false }, env));
    expect(e.code).toBe("BAD_CONFIG");
    expect(e.message).toContain("alias");
    expect(readText(configFile(repo))).toBe(before);
    expect(readText(modelsFile(env))).toBe(sharedFixture);

    // An anchor defined in a moved model and used elsewhere would dangle in the repo.
    const repo2 = makeRepo(`roles:
  coder: { profile: go }
profiles:
  go: &anchor
    backend: opencode-go
    model: m1
elsewhere: *anchor
`);
    const before2 = readText(configFile(repo2));
    const e2 = codeOf(() => applyMove(repo2, { importKeys: false, storeLimits: false }, env));
    expect(e2.code).toBe("BAD_CONFIG");
    expect(e2.message).toContain("anchor");
    expect(readText(configFile(repo2))).toBe(before2);
    expect(readText(modelsFile(env))).toBe(sharedFixture);
  });

  it("removes the profiles key when it becomes empty", () => {
    const { env } = makeHome();
    const repo = makeRepo(`# repo comment stays
roles:
  coder: { profile: go }
profiles: # the repo's own models
  go: { backend: opencode-go, model: m1 }
`);
    applyMove(repo, { importKeys: false, storeLimits: false }, env);
    const repoText = readText(configFile(repo));
    expect(repoText).not.toContain("profiles");
    expect(repoText).toContain("# repo comment stays");
    expect(repoText).toContain("coder: { profile: go }");
    expect(loadConfig(repo, env).profiles.go!.model).toBe("m1");
  });

  it("roles in the repo still resolve after the move", () => {
    const { env } = makeHome();
    const repo = makeRepo(`roles:
  coder: { profile: go }
  explorer: { profile: go, readOnly: true }
profiles:
  go: { backend: opencode-go, model: m1 }
`);
    applyMove(repo, { importKeys: false, storeLimits: false }, env);
    const cfg = loadConfig(repo, env);
    expect(cfg.roles.coder!.profile).toBe("go");
    expect(resolveRole(cfg, "coder").profile.model).toBe("m1");
    expect(resolveRole(cfg, "explorer").profile.model).toBe("m1");
  });

  it("works with a missing, empty or comment-only models.yaml and keeps the file modes", () => {
    // Missing: created 0600 inside a fresh 0700 directory.
    const parent = mkdtempSync(join(tmpdir(), "harness-move-parent-"));
    dirs.push(parent);
    const envFresh = { HARNESS_HOME: join(parent, "fresh-home") };
    const repo = makeRepo(ONE_MODEL);
    applyMove(repo, { importKeys: false, storeLimits: false }, envFresh);
    expect(statSync(envFresh.HARNESS_HOME).mode & 0o777).toBe(0o700);
    expect(statSync(modelsFile(envFresh)).mode & 0o777).toBe(0o600);
    expect(readSharedProfiles(envFresh).go!.model).toBe("m1");

    // Empty: the models join it.
    const { env: envEmpty } = makeHome("");
    const repoEmpty = makeRepo(ONE_MODEL);
    applyMove(repoEmpty, { importKeys: false, storeLimits: false }, envEmpty);
    expect(readSharedProfiles(envEmpty).go!.model).toBe("m1");

    // Comment-only: the comment survives and the file tightens to 0600.
    const { env: envComment } = makeHome("# only a comment\n");
    const repoComment = makeRepo(ONE_MODEL);
    applyMove(repoComment, { importKeys: false, storeLimits: false }, envComment);
    expect(readText(modelsFile(envComment))).toContain("# only a comment");
    expect(readSharedProfiles(envComment).go!.model).toBe("m1");
    expect(statSync(modelsFile(envComment)).mode & 0o777).toBe(0o600);

    // `profiles:` with no value yet also accepts the moved model.
    const { env: envNull } = makeHome("profiles:\n");
    const repoNull = makeRepo(ONE_MODEL);
    applyMove(repoNull, { importKeys: false, storeLimits: false }, envNull);
    expect(readSharedProfiles(envNull).go!.model).toBe("m1");
  });

  it("moves a model whose name is not a plain mapping key", () => {
    const { env } = makeHome();
    const envWith = { ...env, LOCAL_TOKEN: "tok-1" };
    const repo = makeRepo(`roles:
  coder:
    profile: my model
profiles:
  "my model":
    backend: custom
    model: m1
    baseUrl: http://localhost:9090
    tokenEnv: LOCAL_TOKEN
`);
    const plan = planMove(repo, envWith);
    expect(plan.models).toEqual([{ name: "my model", action: "move" }]);
    expect(plan.envKeys).toEqual([{ name: "LOCAL_TOKEN", destination: "http://localhost:9090" }]);
    const report = applyMove(repo, { importKeys: true, storeLimits: false }, envWith);
    expect(readSharedProfiles(env)["my model"]!.model).toBe("m1");
    const repoText = readText(configFile(repo));
    expect(repoText).not.toContain('"my model"');
    expect(repoText).not.toContain("profiles");
    const cfg = loadConfig(repo, envWith);
    expect(cfg.profiles["my model"]!.model).toBe("m1");
    expect(resolveRole(cfg, "coder").profile.model).toBe("m1");
    expect(listModelKeys(envWith)).toEqual([{ name: "LOCAL_TOKEN", destination: "http://localhost:9090" }]);
    expect(report.some((line) => line.includes("Moved model 'my model'"))).toBe(true);
  });

  it("keeps the YAML file order for numeric model names in plans and moves", () => {
    const { env } = makeHome();
    const repo = makeRepo(`roles:
  coder: { profile: "20" }
profiles:
  # about 20
  "20": { backend: opencode-go, model: m20 }
  "10": { backend: opencode-go, model: m10 }
`);
    // Object.entries would put "10" before "20" even though the file says otherwise.
    expect(planMove(repo, env).models).toEqual([
      { name: "20", action: "move" },
      { name: "10", action: "move" },
    ]);
    applyMove(repo, { importKeys: false, storeLimits: false }, env);
    const lines = readText(modelsFile(env)).split("\n");
    const twenty = lines.findIndex((line) => line.includes("m20"));
    const ten = lines.findIndex((line) => line.includes("m10"));
    expect(twenty).toBeGreaterThan(0);
    expect(ten).toBeGreaterThan(twenty);
    // The first model's comment stayed above "20", not above "10".
    expect(lines[twenty - 1]).toContain("# about 20");
    expect(lines[ten - 1]).not.toContain("# about 20");
    const repoText = readText(configFile(repo));
    expect(repoText).not.toContain("m20");
    expect(repoText).not.toContain("m10");
    expect(loadConfig(repo, env).roles.coder!.profile).toBe("20");
  });

  it("does nothing when the repo has no models of its own to move", () => {
    const { env } = makeHome();
    const repo = makeRepo(`maxParallel: 1\nprofiles: {}\n`);
    const before = readText(configFile(repo));
    const report = applyMove(repo, { importKeys: false, storeLimits: false }, env);
    expect(report).toEqual([]);
    expect(readText(configFile(repo))).toBe(before);
    expect(existsSync(modelsFile(env))).toBe(false);
  });

  it("keeps the comments of both files and moves the model's own comments with it", () => {
    const sharedFixture = `# shared models live here
profiles: # shared models
  # a shared model
  shared-go:
    backend: opencode-go
    model: shared-m
`;
    const { env } = makeHome(sharedFixture);
    const repoFixture = `# repo top comment
roles:
  coder: { profile: go }
profiles:
  go:
    # why this model exists
    backend: opencode-go   # inline note
    model: m1
`;
    const repo = makeRepo(repoFixture);
    applyMove(repo, { importKeys: false, storeLimits: false }, env);

    // Every original shared line keeps its bytes; the moved model and its comments join it.
    const sharedText = readText(modelsFile(env));
    everyLineSurvives(sharedFixture, sharedText);
    expect(sharedText).toContain("# why this model exists");
    expect(sharedText).toContain("inline note");
    expect(sharedText).toContain("model: m1");

    // The repo keeps its own comments; the moved model's comments left with it.
    const repoText = readText(configFile(repo));
    expect(repoText).toContain("# repo top comment");
    expect(repoText).toContain("coder: { profile: go }");
    expect(repoText).not.toContain("# why this model exists");
    expect(repoText).not.toContain("inline note");
    expect(repoText).not.toContain("profiles");
  });

  const SECTIONED_REPO = `roles:
  coder: { profile: one }
profiles:
  # all our models

  # about one
  one:
    backend: opencode-go
    model: m1
  # about two
  two: { backend: opencode-go, model: m2 }
  # trailing note
# before helper
helper:
  maxTurns: 60
`;

  const SECTIONED_REPO_TWO_STAYS = `roles:
  coder: { profile: one }
profiles:
  # all our models

  # about two
  two: { backend: opencode-go, model: m2 }
  # trailing note
# before helper
helper:
  maxTurns: 60
`;

  it("keeps section, first-model and trailing comments when moving every model to an empty shared file", () => {
    const { env } = makeHome();
    const repo = makeRepo(SECTIONED_REPO);
    applyMove(repo, { importKeys: false, storeLimits: false }, env);
    expect(readText(modelsFile(env))).toBe(`profiles:
  # all our models

  # about one
  one:
    backend: opencode-go
    model: m1
  # about two
  two: { backend: opencode-go, model: m2 }
`);
    expect(readText(configFile(repo))).toBe(`roles:
  coder: { profile: one }
# trailing note
# before helper
helper:
  maxTurns: 60
`);
  });

  it("keeps comments when appending to an existing shared file with its own trailing comment", () => {
    const { env } = makeHome(`# shared models
profiles:
  existing:
    backend: opencode-go
    model: old
# shared tail
`);
    const repo = makeRepo(SECTIONED_REPO);
    applyMove(repo, { importKeys: false, storeLimits: false }, env);
    expect(readText(modelsFile(env))).toBe(`# shared models
profiles:
  existing:
    backend: opencode-go
    model: old
  # all our models

  # about one
  one:
    backend: opencode-go
    model: m1
  # about two
  two: { backend: opencode-go, model: m2 }

# shared tail
`);
    expect(readText(configFile(repo))).toBe(`roles:
  coder: { profile: one }
# trailing note
# before helper
helper:
  maxTurns: 60
`);
  });

  it("keeps comments when the first model moves and the second stays as an override", () => {
    const { env } = makeHome(`profiles:
  two:
    backend: opencode-go
    model: shared-m
`);
    const repo = makeRepo(SECTIONED_REPO);
    applyMove(repo, { importKeys: false, storeLimits: false }, env);
    expect(readText(modelsFile(env))).toBe(`profiles:
  two:
    backend: opencode-go
    model: shared-m
  # about one
  one:
    backend: opencode-go
    model: m1
`);
    expect(readText(configFile(repo))).toBe(SECTIONED_REPO_TWO_STAYS);
  });

  it("keeps comments when the first model is dropped as a duplicate and the second stays", () => {
    const shared = `profiles:
  one:
    backend: opencode-go
    model: m1
  two:
    backend: opencode-go
    model: shared-m
`;
    const { env } = makeHome(shared);
    const repo = makeRepo(SECTIONED_REPO);
    applyMove(repo, { importKeys: false, storeLimits: false }, env);
    expect(readText(modelsFile(env))).toBe(shared);
    expect(readText(configFile(repo))).toBe(SECTIONED_REPO_TWO_STAYS);
  });

  it("keeps trailing comments when profiles is the last section", () => {
    const { env } = makeHome();
    const repo = makeRepo(`roles:
  coder: { profile: one }
profiles:
  one:
    backend: opencode-go
    model: m1
  # trailing note
`);
    applyMove(repo, { importKeys: false, storeLimits: false }, env);
    expect(readText(modelsFile(env))).toBe(`profiles:
  one:
    backend: opencode-go
    model: m1
`);
    expect(readText(configFile(repo))).toBe(`roles:
  coder: { profile: one }

# trailing note
`);
  });

  it("keeps the profiles line comment separate from the first model when the section is removed", () => {
    const { env } = makeHome();
    const repo = makeRepo(`roles:
  coder: { profile: one }
profiles:   # how a helper is run
  # about one
  one:
    backend: opencode-go
    model: m1
  # about two
  two: { backend: opencode-go, model: m2 }
`);
    applyMove(repo, { importKeys: false, storeLimits: false }, env);
    expect(readText(modelsFile(env))).toBe(`profiles:
  # about one
  one:
    backend: opencode-go
    model: m1
  # about two
  two: { backend: opencode-go, model: m2 }
`);
    expect(readText(configFile(repo))).toBe(`roles:
  coder: { profile: one }
`);
  });

  it("keeps the profiles line comment while the section stays after its first model moves", () => {
    const { env } = makeHome(`profiles:
  two:
    backend: opencode-go
    model: shared-m
`);
    const repo = makeRepo(`roles:
  coder: { profile: one }
profiles:   # how a helper is run
  # about one
  one:
    backend: opencode-go
    model: m1
  # about two
  two: { backend: opencode-go, model: m2 }
`);
    applyMove(repo, { importKeys: false, storeLimits: false }, env);
    expect(readText(modelsFile(env))).toBe(`profiles:
  two:
    backend: opencode-go
    model: shared-m
  # about one
  one:
    backend: opencode-go
    model: m1
`);
    expect(readText(configFile(repo))).toBe(`roles:
  coder: { profile: one }
profiles:   # how a helper is run
  # about two
  two: { backend: opencode-go, model: m2 }
`);
  });

  it("refuses an invalid repo config or shared file without writing", () => {
    const { env } = makeHome();
    const badRepo = makeRepo("profiles: [\n");
    const beforeBad = readText(configFile(badRepo));
    expect(codeOf(() => planMove(badRepo, env)).code).toBe("BAD_CONFIG");
    expect(codeOf(() => applyMove(badRepo, { importKeys: false, storeLimits: false }, env)).code).toBe("BAD_CONFIG");
    expect(readText(configFile(badRepo))).toBe(beforeBad);
    expect(existsSync(modelsFile(env))).toBe(false);

    const { env: env2 } = makeHome("keys:\n  a: 1\n");
    const sharedBefore = readText(modelsFile(env2));
    const repo = makeRepo(ONE_MODEL);
    const repoBefore = readText(configFile(repo));
    expect(codeOf(() => planMove(repo, env2)).code).toBe("BAD_CONFIG");
    expect(codeOf(() => applyMove(repo, { importKeys: false, storeLimits: false }, env2)).code).toBe("BAD_CONFIG");
    expect(readText(modelsFile(env2))).toBe(sharedBefore);
    expect(readText(configFile(repo))).toBe(repoBefore);
  });

  it("refuses a repo without a config", () => {
    const { env } = makeHome();
    const repo = mkdtempSync(join(tmpdir(), "harness-move-noconfig-"));
    dirs.push(repo);
    expect(codeOf(() => planMove(repo, env)).code).toBe("NO_CONFIG");
    expect(codeOf(() => applyMove(repo, { importKeys: false, storeLimits: false }, env)).code).toBe("NO_CONFIG");
  });
});
