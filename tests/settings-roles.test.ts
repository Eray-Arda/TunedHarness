import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { runEffectSync, type EffectContext } from "../src/settings/actions.js";
import { runSettings } from "../src/settings/app.js";
import { loadSettingsData } from "../src/settings/data.js";
import { rolesTab, type RolesState } from "../src/settings/tab-roles.js";
import type { Effect, ModelRow, SettingsData } from "../src/settings/types.js";
import type { HarnessConfig, Profile } from "../src/config.js";
import { displayWidth } from "../src/text.js";
import { renderLine } from "../src/watch-format.js";
import type { Key } from "../src/watch-state.js";

const ch = (c: string): Key => ({ name: "char", ch: c });
const enter: Key = { name: "enter" };
const escape: Key = { name: "escape" };
const up: Key = { name: "up" };
const down: Key = { name: "down" };
const space: Key = { name: "char", ch: " " };
const backspace: Key = { name: "backspace" };

// ---------------------------------------------------------------------------
// Hand-built data for the pure reducer and view tests.
// ---------------------------------------------------------------------------

const PROFILES: Record<string, Profile> = {
  alpha: { backend: "anthropic", model: "m" },
  beta: { backend: "anthropic", model: "n", effort: "high" },
};

const ROLES: HarnessConfig["roles"] = {
  coder: { profile: "alpha" },
  explorer: { profile: "beta", readOnly: true },
};

function baseConfig(
  roles: HarnessConfig["roles"],
  mcpServers: HarnessConfig["helper"]["mcpServers"],
  profiles: Record<string, Profile>,
): HarnessConfig {
  return {
    maxParallel: 3,
    roles,
    profiles,
    helper: {
      timeoutMinutes: 30,
      stallMinutes: 15,
      allowedDomains: [],
      web: true,
      allowLocalBinding: false,
      mcpServers,
    },
    worktree: { link: [] },
  };
}

function makeData(
  roles: HarnessConfig["roles"],
  rawRoles?: Record<string, unknown>,
  mcpServers: HarnessConfig["helper"]["mcpServers"] = {},
  profiles: Record<string, Profile> = PROFILES,
): SettingsData {
  const models: ModelRow[] = Object.entries(profiles).map(([name, profile]) => ({
    name,
    profile,
    source: "repo",
    key: "login",
    roles: [],
  }));
  return {
    repoRoot: "/repo",
    repoName: "repo",
    config: baseConfig(roles, mcpServers, profiles),
    models,
    roles: Object.entries(roles).map(([name, role]) => ({ name, role })),
    servers: [],
    keys: [],
    rawRepo: { roles: rawRoles ?? roles },
    rawShared: {},
  };
}

function render(state: RolesState, data: SettingsData, width: number, height: number): string {
  return rolesTab
    .view(state, data, { width, height })
    .map((line) => renderLine(line, width, false))
    .join("\n");
}

/** Open the selected role's row form and move to `row`. */
function openRoleAt(state: RolesState, data: SettingsData, row: number): RolesState {
  let s = rolesTab.reduce(state, enter, data).state;
  for (let i = 0; i < row; i++) s = rolesTab.reduce(s, down, data).state;
  return s;
}

// ---------------------------------------------------------------------------
// Temporary repo and HARNESS_HOME for the file-level and app tests.
// ---------------------------------------------------------------------------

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
} {
  const chunks: string[] = [];
  const stream = {
    isTTY: true,
    columns,
    rows,
    write(s: string) {
      chunks.push(s);
      return true;
    },
    on(): void {},
    off(): void {},
  };
  return { chunks, stream: stream as unknown as NodeJS.WriteStream };
}

const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const visible = (s: string): string => s.replace(ANSI_RE, "");

let dirs: string[] = [];
let home: string;
let repo: string;
const savedEnv: Record<string, string | undefined> = {};
const active: { input: FakeInput; promise: Promise<void> }[] = [];

beforeEach(() => {
  for (const k of ["HARNESS_HOME"]) {
    savedEnv[k] = process.env[k];
    delete process.env[k];
  }
  home = mkdtempSync(join(tmpdir(), "th-roles-home-"));
  dirs.push(home);
  process.env.HARNESS_HOME = home;
  const d = mkdtempSync(join(tmpdir(), "th-roles-"));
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
  for (const k of ["HARNESS_HOME"]) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const configFile = (): string => join(repo, ".harness", "config.yaml");
const writeRepoConfig = (text: string): void => writeFileSync(configFile(), text);

function effectCtx(repoRoot: string): EffectContext {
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

const REPO_CONFIG = `# top comment
maxParallel: 3
roles:                      # what the orchestrator asks for
  coder: { profile: alpha }
  explorer: { profile: beta, readOnly: true }
profiles:
  alpha: { backend: anthropic, model: m }
  beta: { backend: anthropic, model: n }
`;

// ---------------------------------------------------------------------------
// The list screen and its inherited-value markers.
// ---------------------------------------------------------------------------

describe("the roles list", () => {
  it("lists role, model, effort, read-only and findings, marking inherited values", () => {
    const data = makeData({
      coder: { profile: "alpha" },
      explorer: { profile: "beta", readOnly: true },
      reviewer: { profile: "beta", effort: "max" },
    });
    const state = rolesTab.init(data);
    const text = render(state, data, 100, 20);
    // The five columns.
    expect(text).toContain("role");
    expect(text).toContain("model");
    expect(text).toContain("effort");
    expect(text).toContain("read-only");
    expect(text).toContain("findings");
    // Inherited and default values are marked; an explicit effort is shown as it is.
    expect(text).toContain("high (default)");     // coder: no role effort, no model effort
    expect(text).toContain("high (from model)");  // explorer: beta's effort
    expect(text).toContain("on (read-only)");     // explorer findings from read-only
    expect(text).toContain("off (default)");      // coder findings
    expect(text).toContain("max");                // reviewer: explicit effort
    expect(text).not.toContain("max (from model)");
    expect(text).not.toContain("max (default)");
    // The role and model columns.
    expect(text).toContain("coder");
    expect(text).toContain("alpha");
    expect(text).toContain("explorer");
    expect(text).toContain("beta");
    for (const line of rolesTab.view(state, data, { width: 100, height: 20 })) {
      expect(displayWidth(renderLine(line, 100, false))).toBeLessThanOrEqual(100);
    }
  });

  it("drops findings, then read-only, then effort on a narrow terminal", () => {
    const data = makeData(ROLES);
    const state = rolesTab.init(data);
    expect(render(state, data, 80, 20)).toContain("findings");
    const w60 = render(state, data, 60, 20);
    expect(w60).not.toContain("findings");
    expect(w60).not.toContain("(read-only)");
    expect(w60).toContain("effort");
    expect(w60).toContain("high (from model)");
    const w40 = render(state, data, 40, 20);
    expect(w40).not.toContain("read-only");
    expect(w40).toContain("effort");
    const w30 = render(state, data, 30, 20);
    expect(w30).not.toContain("effort");
    expect(w30).toContain("coder");
    expect(w30).toContain("alpha");
    for (const width of [80, 60, 40, 30]) {
      for (const line of rolesTab.view(state, data, { width, height: 20 })) {
        expect(displayWidth(renderLine(line, width, false))).toBeLessThanOrEqual(width);
      }
    }
  });

  it("computes column widths from the safeText version", () => {
    // A role name with a control character: safeText strips it, so the drawn cell is narrower
    // than the raw text. With safe widths the table is 59 columns and all five fit at width 59;
    // raw widths would be 60 and drop the findings column.
    const data = makeData({
      "rev\u0007iewer": { profile: "alpha" },
      writer: { profile: "alpha" },
    });
    const state = rolesTab.init(data);
    expect(render(state, data, 59, 20)).toContain("findings");
    expect(render(state, data, 59, 20)).toContain("reviewer"); // the control character is gone
  });

  it("scrolls a long list with the cursor visible", () => {
    const roles: HarnessConfig["roles"] = {};
    for (let i = 0; i < 40; i++) roles[`role-${i}`] = { profile: "alpha" };
    const data = makeData(roles);
    let state = rolesTab.init(data);
    for (let i = 0; i < 30; i++) state = rolesTab.reduce(state, down, data).state; // cursor on role-30
    expect(state.selected).toBe("role-30");
    const text = render(state, data, 100, 10);
    expect(text).toContain("role-30");
    for (const line of rolesTab.view(state, data, { width: 100, height: 10 })) {
      expect(displayWidth(renderLine(line, 100, false))).toBeLessThanOrEqual(100);
    }
  });
});

// ---------------------------------------------------------------------------
// Saving: the effect shape, and what actually lands in the file.
// ---------------------------------------------------------------------------

describe("saving a role's settings", () => {
  it("chooses exactly the model that is highlighted while filtering", () => {
    const profiles: Record<string, Profile> = {
      alpha: { backend: "anthropic", model: "m" },
      zebra: { backend: "anthropic", model: "n" },
    };
    const data = makeData({ coder: { profile: "alpha" } }, undefined, {}, profiles);
    let state = rolesTab.reduce(openRoleAt(rolesTab.init(data), data, 0), enter, data).state;
    // "r" is in "zebra" but not in "alpha"; no extra text on the current model may match it.
    state = rolesTab.reduce(state, ch("r"), data).state;
    expect(render(state, data, 80, 20)).toContain("▸ zebra");
    const chosen = rolesTab.reduce(state, enter, data).effects[0]!;
    if (chosen.type !== "edit") throw new Error("expected an edit effect");
    expect(chosen.edits[0]!.value).toBe("zebra");
  });

  it("picks a role's model from the merged list and saves only that key", () => {
    writeRepoConfig(REPO_CONFIG);
    // A shared model, so the picker's list is the merged one.
    writeFileSync(join(home, "models.yaml"), "profiles:\n  shared-one:\n    backend: anthropic\n    model: s\n");
    const data = loadSettingsData({ cwd: repo, env: process.env });
    const names = data.models.map((m) => m.name);
    expect(names).toContain("shared-one"); // shared
    expect(names).toContain("alpha");      // repo

    let state = rolesTab.init(data);
    state = rolesTab.reduce(state, enter, data).state;    // open coder
    state = rolesTab.reduce(state, enter, data).state;    // Model row -> picker
    for (const c of "shared") state = rolesTab.reduce(state, ch(c), data).state;
    const r = rolesTab.reduce(state, enter, data);        // choose shared-one
    expect(r.effects).toHaveLength(1);
    expect(r.effects[0]).toMatchObject({
      type: "edit",
      target: "repo",
      done: "Saved model for coder",
    });
    expect((r.effects[0] as Extract<Effect, { type: "edit" }>).edits).toEqual([
      { path: ["roles", "coder", "profile"], value: "shared-one", expect: { value: "alpha" } },
    ]);

    runEffectSync(r.effects[0]!, effectCtx(repo));
    const text = readFileSync(configFile(), "utf8");
    const parsed = parseYaml(text);
    expect(parsed.roles.coder.profile).toBe("shared-one");
    // Only that key changed: the comments, the other role and the profiles survive.
    expect(text).toContain("# top comment");
    expect(text).toContain("# what the orchestrator asks for");
    expect(parsed.roles.explorer.profile).toBe("beta");
    expect(parsed.profiles.alpha.model).toBe("m");
    expect(parsed.profiles.beta.model).toBe("n");
  });

  it("offers effort high, max, or from the model", () => {
    const data = makeData(ROLES);
    let state = rolesTab.init(data);
    state = openRoleAt(state, data, 1);                   // Effort row
    state = rolesTab.reduce(state, enter, data).state;    // effort picker
    const text = render(state, data, 80, 12);
    expect(text).toContain("high");
    expect(text).toContain("max");
    expect(text).toContain("from the model");

    // coder has no effort, so the picker opens on "from the model"; move up to "high" and choose it.
    state = rolesTab.reduce(state, up, data).state;       // cursor 1 (max)
    state = rolesTab.reduce(state, up, data).state;       // cursor 0 (high)
    const setHigh = rolesTab.reduce(state, enter, data);
    expect((setHigh.effects[0] as Extract<Effect, { type: "edit" }>).edits).toEqual([
      { path: ["roles", "coder", "effort"], value: "high", expect: { value: undefined } },
    ]);

    // "from the model" deletes a stored effort, expecting the stored value.
    const data2 = makeData({ coder: { profile: "alpha", effort: "max" } });
    let s2 = rolesTab.init(data2);
    s2 = openRoleAt(s2, data2, 1);
    s2 = rolesTab.reduce(s2, enter, data2).state;         // opens on "max" (cursor 1)
    s2 = rolesTab.reduce(s2, down, data2).state;          // cursor 2 = from the model
    const del = rolesTab.reduce(s2, enter, data2);
    expect((del.effects[0] as Extract<Effect, { type: "edit" }>).edits).toEqual([
      { path: ["roles", "coder", "effort"], value: undefined, expect: { value: "max" } },
    ]);
  });

  it("opens the effort picker on the value set in the file", () => {
    // effort max: the picker opens on "max", so enter keeps it instead of lowering it to "high".
    const data = makeData({ coder: { profile: "alpha", effort: "max" } });
    let state = rolesTab.init(data);
    state = openRoleAt(state, data, 1);
    state = rolesTab.reduce(state, enter, data).state;
    expect(render(state, data, 60, 12)).toContain("▸ max");
    expect(rolesTab.reduce(state, enter, data).effects).toEqual([]); // choosing "max" is a no-op

    // no effort: the picker opens on "from the model".
    const data2 = makeData(ROLES);
    let s2 = rolesTab.init(data2);
    s2 = openRoleAt(s2, data2, 1);
    s2 = rolesTab.reduce(s2, enter, data2).state;
    expect(render(s2, data2, 60, 12)).toContain("▸ from the model");
  });

  it("opens the model picker on the role's current model", () => {
    const data = makeData(ROLES);                         // coder -> alpha, models [alpha, beta]
    let state = rolesTab.init(data);
    state = rolesTab.reduce(state, enter, data).state;    // coder form, row 0 (Model)
    state = rolesTab.reduce(state, enter, data).state;    // model picker, filter empty
    const text = render(state, data, 60, 12);
    expect(text).toContain("(now alpha)");                // the current model is named
    expect(text).toContain("▸ alpha");                    // and the cursor sits on it
  });

  it("toggles read-only and findings, saving only the toggled key", () => {
    writeRepoConfig(REPO_CONFIG);
    const data = loadSettingsData({ cwd: repo, env: process.env });
    // Read-only on coder (absent in the file): the toggle writes true, expecting the absent value.
    let state = rolesTab.init(data);
    state = openRoleAt(state, data, 2);                   // Read-only row
    const ro = rolesTab.reduce(state, enter, data);
    expect((ro.effects[0] as Extract<Effect, { type: "edit" }>).edits).toEqual([
      { path: ["roles", "coder", "readOnly"], value: true, expect: { value: undefined } },
    ]);
    runEffectSync(ro.effects[0]!, effectCtx(repo));
    let text = readFileSync(configFile(), "utf8");
    expect(parseYaml(text).roles.coder.readOnly).toBe(true);
    expect(text).toContain("# what the orchestrator asks for");

    // Findings on explorer (unset, inherited from read-only): the toggle writes the explicit off.
    const data2 = loadSettingsData({ cwd: repo, env: process.env });
    let s2 = rolesTab.init(data2);
    s2 = rolesTab.reduce(s2, down, data2).state;          // select explorer
    s2 = openRoleAt(s2, data2, 3);                        // Findings row
    const f = rolesTab.reduce(s2, space, data2);          // space toggles too
    expect((f.effects[0] as Extract<Effect, { type: "edit" }>).edits).toEqual([
      { path: ["roles", "explorer", "findings"], value: false, expect: { value: undefined } },
    ]);
    runEffectSync(f.effects[0]!, effectCtx(repo));
    text = readFileSync(configFile(), "utf8");
    const parsed = parseYaml(text);
    expect(parsed.roles.explorer.findings).toBe(false);
    expect(parsed.roles.explorer.readOnly).toBe(true);    // untouched
    expect(text).toContain("# top comment");
  });

  it("edits instructions as text; emptied deletes the key", () => {
    writeRepoConfig(`roles:
  coder: { profile: alpha, instructions: "keep this" }
profiles:
  alpha: { backend: anthropic, model: m }
`);
    const data = loadSettingsData({ cwd: repo, env: process.env });
    let state = rolesTab.init(data);
    state = openRoleAt(state, data, 4);                   // Instructions row
    state = rolesTab.reduce(state, enter, data).state;    // field, prefilled "keep this"
    for (let i = 0; i < 9; i++) state = rolesTab.reduce(state, backspace, data).state;
    for (const c of "new words") state = rolesTab.reduce(state, ch(c), data).state;
    const saved = rolesTab.reduce(state, enter, data);
    expect((saved.effects[0] as Extract<Effect, { type: "edit" }>).edits).toEqual([
      { path: ["roles", "coder", "instructions"], value: "new words", expect: { value: "keep this" } },
    ]);
    runEffectSync(saved.effects[0]!, effectCtx(repo));
    let parsed = parseYaml(readFileSync(configFile(), "utf8"));
    expect(parsed.roles.coder.instructions).toBe("new words");

    // Emptied: the key is deleted, expecting the value that was there.
    const data2 = loadSettingsData({ cwd: repo, env: process.env });
    let s2 = rolesTab.init(data2);
    s2 = openRoleAt(s2, data2, 4);
    s2 = rolesTab.reduce(s2, enter, data2).state;         // field, prefilled "new words"
    for (let i = 0; i < 9; i++) s2 = rolesTab.reduce(s2, backspace, data2).state;
    const del = rolesTab.reduce(s2, enter, data2);
    expect((del.effects[0] as Extract<Effect, { type: "edit" }>).edits).toEqual([
      { path: ["roles", "coder", "instructions"], value: undefined, expect: { value: "new words" } },
    ]);
    runEffectSync(del.effects[0]!, effectCtx(repo));
    parsed = parseYaml(readFileSync(configFile(), "utf8"));
    expect(parsed.roles.coder.instructions).toBeUndefined();
  });

  it("x clears the Effort, Read-only and Findings key back to the inherited value", () => {
    // coder has effort "max" set; on the Effort row, x deletes the key and the hint shows it.
    const data = makeData({ coder: { profile: "alpha", effort: "max" } });
    let state = rolesTab.init(data);
    state = openRoleAt(state, data, 1);                   // Effort row
    expect(rolesTab.hints(state, data)[0]).toContain("x clear");
    const cleared = rolesTab.reduce(state, ch("x"), data);
    expect((cleared.effects[0] as Extract<Effect, { type: "edit" }>).edits).toEqual([
      { path: ["roles", "coder", "effort"], value: undefined, expect: { value: "max" } },
    ]);

    // A row whose key is not set: x does nothing, and the hint drops it.
    const data2 = makeData(ROLES);                       // coder sets no effort, read-only or findings
    let s2 = rolesTab.init(data2);
    s2 = openRoleAt(s2, data2, 1);                       // Effort row, nothing set
    expect(rolesTab.hints(s2, data2)[0]).not.toContain("x clear");
    expect(rolesTab.reduce(s2, ch("x"), data2).effects).toEqual([]);
    // The Model row is never clearable.
    s2 = rolesTab.init(data2);
    s2 = rolesTab.reduce(s2, enter, data2).state;        // row 0 (Model)
    expect(rolesTab.hints(s2, data2)[0]).not.toContain("x clear");
  });

  it("shows a multi-line instruction's first line and never flattens it", () => {
    const data = makeData({ coder: { profile: "alpha", instructions: "first line\nsecond line" } });
    let state = rolesTab.init(data);
    state = openRoleAt(state, data, 4);                   // Instructions row
    const text = render(state, data, 100, 20);
    expect(text).toContain("first line…");
    expect(text).toContain("edited in the file");
    // Enter on the row does not open the field, so a save cannot flatten the value.
    const r = rolesTab.reduce(state, enter, data);
    expect(r.effects).toEqual([]);
    expect(r.state.open?.kind).toBe("edit");
  });

  it("shows the end of a long field text, where typing happens, with the insertion mark", () => {
    const long = "START" + "x".repeat(50) + "END";
    // The instructions field: a long text shows its end with a leading "…".
    const data = makeData(ROLES);
    let state = rolesTab.init(data);
    state = openRoleAt(state, data, 4);
    const emptyText = render(rolesTab.reduce(state, enter, data).state, data, 20, 12);
    expect(emptyText).toContain("▏"); // the insertion mark is shown even in an empty field
    state = rolesTab.reduce(state, enter, data).state;   // instructions field
    for (const c of long) state = rolesTab.reduce(state, ch(c), data).state;
    const text = render(state, data, 20, 12);
    expect(text).toContain("END");
    expect(text).not.toContain("START");
    expect(text).toContain("…");
    expect(text.split("\n").find((line) => line.includes("END"))).toMatch(/END▏$/);
    for (const line of rolesTab.view(state, data, { width: 20, height: 12 })) {
      expect(displayWidth(renderLine(line, 20, false))).toBeLessThanOrEqual(20);
    }

    // The new role's name field behaves the same.
    let s = rolesTab.init(data);
    s = rolesTab.reduce(s, ch("a"), data).state;
    for (const c of long) s = rolesTab.reduce(s, ch(c), data).state;
    const nameText = render(s, data, 20, 12);
    expect(nameText).toContain("END");
    expect(nameText).not.toContain("START");
    expect(nameText.split("\n").find((line) => line.includes("END"))).toMatch(/END▏$/);
  });
});

// ---------------------------------------------------------------------------
// Adding and deleting.
// ---------------------------------------------------------------------------

describe("adding and deleting roles", () => {
  it("a asks for a name and a model; names match ^[a-z0-9][a-z0-9_-]*$ and are unique", () => {
    const data = makeData(ROLES);
    // `a` opens the name step with no effects.
    const opened = rolesTab.reduce(rolesTab.init(data), ch("a"), data);
    expect(opened.effects).toEqual([]);
    expect(opened.state.open?.kind).toBe("add-name");

    // Refused names stay on the step with an error: empty, wrong shape, reserved, duplicate.
    for (const bad of ["", "Coder", "_x", "has space", "constructor", "__proto__", "coder"]) {
      let s = rolesTab.init(data);
      s = rolesTab.reduce(s, ch("a"), data).state;
      for (const c of bad) s = rolesTab.reduce(s, ch(c), data).state;
      const r = rolesTab.reduce(s, enter, data);
      expect(r.effects).toEqual([]);
      expect(r.state.open?.kind).toBe("add-name");
      if (r.state.open?.kind === "add-name") {
        expect(r.state.open.field.error).toBeDefined();
      }
    }

    // A valid name moves to the model step, and the save writes the whole role.
    let s = rolesTab.init(data);
    s = rolesTab.reduce(s, ch("a"), data).state;
    for (const c of "writer") s = rolesTab.reduce(s, ch(c), data).state;
    const next = rolesTab.reduce(s, enter, data);
    expect(next.state.open?.kind).toBe("add-model");
    let s2 = next.state;
    for (const c of "alph") s2 = rolesTab.reduce(s2, ch(c), data).state;
    const saved = rolesTab.reduce(s2, enter, data);
    expect(saved.effects).toEqual([
      {
        type: "edit",
        target: "repo",
        edits: [{ path: ["roles", "writer"], value: { profile: "alpha" }, expect: { value: undefined } }],
        done: "Added role 'writer'",
      },
    ]);
  });

  it("esc in the new role's model step returns to the name with it kept", () => {
    const data = makeData(ROLES);
    let s = rolesTab.init(data);
    s = rolesTab.reduce(s, ch("a"), data).state;
    for (const c of "writer") s = rolesTab.reduce(s, ch(c), data).state;
    s = rolesTab.reduce(s, enter, data).state;            // add-model
    expect(s.open?.kind).toBe("add-model");
    const back = rolesTab.reduce(s, escape, data);
    expect(back.state.open?.kind).toBe("add-name");
    if (back.state.open?.kind === "add-name") {
      expect(back.state.open.field.text).toBe("writer");  // the name is kept
    }
    // And the kept name validates again, moving forward to the model step.
    const again = rolesTab.reduce(back.state, enter, data);
    expect(again.state.open?.kind).toBe("add-model");
  });

  it("says to add a model first when there are no models", () => {
    const noModels: SettingsData = { ...makeData({}, {}, {}), models: [] };
    const r = rolesTab.reduce(rolesTab.init(noModels), ch("a"), noModels);
    expect(r.effects).toEqual([]);
    expect(r.state.open).toBeUndefined();
    expect(r.state.notice).toContain("Models tab");
    expect(rolesTab.busy(r.state)).toBe(false); // the notice is not a form
  });

  it("d asks first, and is refused while an MCP server is limited to the role, naming the server", () => {
    const data = makeData(ROLES, ROLES, { brave: { command: "npx", roles: ["coder"] } });
    // coder is used by MCP server brave: refused before asking, naming the server.
    const r = rolesTab.reduce(rolesTab.init(data), ch("d"), data);
    expect(r.effects).toEqual([]);
    expect(r.state.open).toBeUndefined();
    const text = render(r.state, data, 100, 20);
    expect(text).toContain("brave");
    expect(text).toContain("coder");

    // A role no server is limited to asks first; confirming deletes the whole role.
    let s = rolesTab.init(data);
    s = rolesTab.reduce(s, down, data).state;             // select explorer
    const ask = rolesTab.reduce(s, ch("d"), data);
    expect(ask.effects).toEqual([]);
    expect(ask.state.open?.kind).toBe("confirm-delete");
    const del = rolesTab.reduce(ask.state, ch("y"), data);
    expect(del.effects).toEqual([
      {
        type: "edit",
        target: "repo",
        edits: [{ path: ["roles", "explorer"], value: undefined, expect: { value: { profile: "beta", readOnly: true } } }],
        done: "Removed role 'explorer'",
      },
    ]);
    // The question body does not repeat the footer's key hints; the hints match it.
    const qtext = render(ask.state, data, 100, 20);
    expect(qtext).not.toContain("y delete");
    expect(qtext).not.toContain("esc back");
    expect(rolesTab.hints(ask.state, data)).toEqual(["y delete  n or esc back", "y delete"]);
    // n (either case) and esc go back without an effect; enter does nothing at all.
    for (const key of [ch("n"), ch("N"), escape]) {
      const back = rolesTab.reduce(ask.state, key, data);
      expect(back.effects).toEqual([]);
      expect(back.state.open).toBeUndefined();
    }
    const stillAsked = rolesTab.reduce(ask.state, enter, data);
    expect(stillAsked.effects).toEqual([]);
    expect(stillAsked.state.open?.kind).toBe("confirm-delete");
  });

  it("d is refused for the last role", () => {
    const data = makeData({ coder: { profile: "alpha" } });
    const r = rolesTab.reduce(rolesTab.init(data), ch("d"), data);
    expect(r.effects).toEqual([]);
    expect(r.state.open).toBeUndefined();
    expect(render(r.state, data, 100, 20)).toContain("last role");
  });
});

// ---------------------------------------------------------------------------
// Contract behaviour: busy, hints, refresh, failed.
// ---------------------------------------------------------------------------

describe("the tab contract", () => {
  it("is busy only while a form or question is open", () => {
    const data = makeData(ROLES);
    let state = rolesTab.init(data);
    expect(rolesTab.busy(state)).toBe(false);
    state = rolesTab.reduce(state, enter, data).state;
    expect(rolesTab.busy(state)).toBe(true);
    state = rolesTab.reduce(state, escape, data).state;
    expect(rolesTab.busy(state)).toBe(false);
  });

  it("lists hints longest first, with tab switching and quit in the longest list hint", () => {
    const data = makeData(ROLES);
    const hints = rolesTab.hints(rolesTab.init(data), data);
    expect(hints[0]).toContain("tab next tab  esc quit");
    for (let i = 1; i < hints.length; i++) {
      expect(displayWidth(hints[i - 1]!)).toBeGreaterThanOrEqual(displayWidth(hints[i]!));
    }
  });

  it("lists every screen's hints longest first, and keeps key hints out of field bodies", () => {
    const data = makeData(ROLES);
    const edit = openRoleAt(rolesTab.init(data), data, 0);
    const instructions = rolesTab.reduce(openRoleAt(rolesTab.init(data), data, 4), enter, data).state;
    const pick = rolesTab.reduce(edit, enter, data).state;
    const addName = rolesTab.reduce(rolesTab.init(data), ch("a"), data).state;
    const deleteState = rolesTab.reduce(rolesTab.init(data), ch("d"), data).state; // coder has no server here
    const states = [rolesTab.init(data), edit, instructions, pick, addName, deleteState];
    for (const state of states) {
      const hints = rolesTab.hints(state, data);
      expect(hints.length).toBeGreaterThan(0);
      for (let i = 1; i < hints.length; i++) {
        expect(displayWidth(hints[i - 1]!)).toBeGreaterThanOrEqual(displayWidth(hints[i]!));
      }
    }
    // The instructions body keeps its explanation but not the footer's "enter save" hint.
    const instrText = render(instructions, data, 100, 20);
    expect(instrText).toContain("Empty removes the key");
    expect(instrText).not.toContain("enter saves");
    // A failed save's message is shown by the shell, not repeated in the body.
    const failed = rolesTab.failed!(instructions, "boom", data);
    expect(render(failed, data, 100, 20)).not.toContain("boom");
  });

  it("keeps the selection by name across a refresh, and follows it when the role is gone", () => {
    const data = makeData(ROLES);
    let state = rolesTab.init(data);
    state = rolesTab.reduce(state, down, data).state;     // select explorer
    expect(state.selected).toBe("explorer");
    expect(rolesTab.refresh(state, data).selected).toBe("explorer");
    // After a reload without explorer, the selection falls back to the first role.
    const gone = makeData({ coder: { profile: "alpha" } });
    expect(rolesTab.refresh(state, gone).selected).toBe("coder");
  });

  it("a failed save restores the submitted screen with everything typed", () => {
    const data = makeData(ROLES);
    // Submit the instructions: the field becomes a draft and the row form stays open.
    let state = rolesTab.init(data);
    state = openRoleAt(state, data, 4);                   // Instructions row
    state = rolesTab.reduce(state, enter, data).state;    // instructions field
    for (const c of "draft text") state = rolesTab.reduce(state, ch(c), data).state;
    const submitted = rolesTab.reduce(state, enter, data);
    expect(submitted.effects).toHaveLength(1);
    expect(submitted.state.open?.kind).toBe("edit");
    expect(submitted.state.draft?.kind).toBe("instructions");

    // The failure flow: refresh runs first and keeps the draft, then failed() restores it.
    const refreshed = rolesTab.refresh(submitted.state, data);
    expect(refreshed.draft?.kind).toBe("instructions");
    const failed = rolesTab.failed!(refreshed, "boom", data);
    expect(failed.open?.kind).toBe("instructions");
    if (failed.open?.kind === "instructions") {
      expect(failed.open.field.text).toBe("draft text");
    }
    // The shell shows the message; the tab does not repeat it.
    expect(render(failed, data, 100, 20)).not.toContain("boom");

    // A key handled on another screen drops the draft (the successful-save path).
    expect(rolesTab.reduce(submitted.state, escape, data).state.draft).toBeUndefined();
  });

  it("a failed save restores the new role's name and model picker", () => {
    const data = makeData(ROLES);
    let s = rolesTab.init(data);
    s = rolesTab.reduce(s, ch("a"), data).state;
    for (const c of "writer") s = rolesTab.reduce(s, ch(c), data).state;
    s = rolesTab.reduce(s, enter, data).state;            // add-model
    for (const c of "alph") s = rolesTab.reduce(s, ch(c), data).state;
    const chosen = rolesTab.reduce(s, enter, data);       // submit -> list + draft + effect
    expect(chosen.effects).toHaveLength(1);
    expect(chosen.state.open).toBeUndefined();
    expect(chosen.state.draft?.kind).toBe("add-model");

    const failed = rolesTab.failed!(rolesTab.refresh(chosen.state, data), "boom", data);
    expect(failed.open?.kind).toBe("add-model");
    if (failed.open?.kind === "add-model") {
      expect(failed.open.name).toBe("writer");
      expect(failed.open.pick.filter).toBe("alph");
    }
  });

  it("on CHANGED returns to the list with the selection kept instead of reopening the stale form", () => {
    const data = makeData(ROLES);
    // Submitted instructions: the stale form would reopen on failure, but not on CHANGED.
    let state = rolesTab.init(data);
    state = openRoleAt(state, data, 4);                   // Instructions row
    state = rolesTab.reduce(state, enter, data).state;    // instructions field
    for (const c of "draft text") state = rolesTab.reduce(state, ch(c), data).state;
    const submitted = rolesTab.reduce(state, enter, data);
    expect(submitted.state.draft?.kind).toBe("instructions");
    const reloaded = makeData({ coder: { profile: "alpha" }, explorer: { profile: "beta", readOnly: true, effort: "max" } });
    const refreshed = rolesTab.refresh(submitted.state, reloaded);
    const changed = rolesTab.failed!(refreshed, "The file was changed outside; nothing was written.", reloaded, "CHANGED");
    expect(changed.open).toBeUndefined();
    expect(changed.draft).toBeUndefined();
    expect(changed.selected).toBe("coder");
    expect(rolesTab.busy(changed)).toBe(false);
    expect(render(changed, reloaded, 100, 20)).toContain("max");

    // An open row form also returns to the list on CHANGED.
    const edit = openRoleAt(rolesTab.init(data), data, 0);
    const closed = rolesTab.failed!(edit, "changed", data, "CHANGED");
    expect(closed.open).toBeUndefined();
    expect(closed.selected).toBe("coder");

    // The add flow's draft also closes to the list.
    let add = rolesTab.init(data);
    add = rolesTab.reduce(add, ch("a"), data).state;
    for (const c of "writer") add = rolesTab.reduce(add, ch(c), data).state;
    add = rolesTab.reduce(add, enter, data).state;        // add-model
    for (const c of "alph") add = rolesTab.reduce(add, ch(c), data).state;
    const chosen = rolesTab.reduce(add, enter, data);
    expect(chosen.state.draft?.kind).toBe("add-model");
    const changedAdd = rolesTab.failed!(rolesTab.refresh(chosen.state, data), "changed", data, "CHANGED");
    expect(changedAdd.open).toBeUndefined();
    expect(changedAdd.draft).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// The real app, end to end.
// ---------------------------------------------------------------------------

const K = {
  enter: "\r",
  ctrlC: "\x03",
};

describe("the roles tab in the real app", () => {
  it("changes a role's model through runSettings and keeps the config comments", async () => {
    writeRepoConfig(REPO_CONFIG);
    writeFileSync(join(home, "models.yaml"), "profiles:\n  shared-one:\n    backend: anthropic\n    model: s\n");
    const input = new FakeInput();
    const output = makeOutput();
    const promise = runSettings({
      cwd: repo,
      tab: "roles",
      input: input as unknown as NodeJS.ReadStream,
      output: output.stream,
    });
    active.push({ input, promise });
    await sleep(20);
    input.emitData(K.enter);   // open coder
    input.emitData(K.enter);   // Model row -> picker
    input.emitData("shared");  // filter to the shared model
    input.emitData(K.enter);   // choose shared-one -> save
    await waitFor(() => {
      const parsed = parseYaml(readFileSync(configFile(), "utf8"));
      return parsed?.roles?.coder?.profile === "shared-one";
    });
    const text = readFileSync(configFile(), "utf8");
    expect(text).toContain("# top comment");
    expect(text).toContain("# what the orchestrator asks for");
    const parsed = parseYaml(text);
    expect(parsed.roles.coder.profile).toBe("shared-one");
    expect(parsed.roles.explorer.profile).toBe("beta"); // untouched
    // The status line confirms the save.
    await waitFor(() => visible(output.chunks.join("")).includes("Applies from the next helper"));
    expect(visible(output.chunks.join("")).toLowerCase()).toContain("applies from the next helper");
    input.emitData(K.ctrlC);
    await promise;
    active.pop();
  });
});
