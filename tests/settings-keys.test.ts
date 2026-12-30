import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { displayWidth } from "../src/text.js";
import { renderLine } from "../src/watch-format.js";
import type { Key } from "../src/watch-state.js";
import { runSettings } from "../src/settings/app.js";
import { keysTab, type KeysState } from "../src/settings/tab-keys.js";
import type { HarnessConfig } from "../src/config.js";
import type { KeyRow, SettingsData } from "../src/settings/types.js";

const ch = (c: string): Key => ({ name: "char", ch: c });
const enter: Key = { name: "enter" };
const escape: Key = { name: "escape" };
const up: Key = { name: "up" };
const down: Key = { name: "down" };
const paste = (text: string): Key => ({ name: "paste", text });

const CONFIG: HarnessConfig = {
  maxParallel: 3,
  roles: { coder: { profile: "local-qwen" } },
  profiles: { "local-qwen": { backend: "custom", baseUrl: "http://h:8080", model: "m" } },
  helper: {
    timeoutMinutes: 30,
    stallMinutes: 15,
    allowedDomains: [],
    web: true,
    allowLocalBinding: false,
    mcpServers: {},
  },
  worktree: { link: [] },
};

/** The rows every pure test starts from: in use first, then the saved keys nothing uses. */
const KEYS: KeyRow[] = [
  { kind: "model", name: "OPENCODE_API_KEY", destination: "opencode-go", usedBy: ["go-deepseek"], state: "saved" },
  { kind: "mcp", name: "BRAVE_API_KEY", usedBy: ["brave"], state: "env" },
  { kind: "model", name: "OLD_TOKEN", destination: "http://10.0.0.5:8080", usedBy: ["old-model"], state: "missing" },
  { kind: "model", name: "STALE_KEY", destination: "http://10.0.0.9:9090", usedBy: [], state: "saved" },
  { kind: "mcp", name: "OLD_MCP_KEY", usedBy: [], state: "saved" },
];

function makeData(overrides: Partial<SettingsData> = {}): SettingsData {
  return {
    repoRoot: "/repo",
    repoName: "repo",
    config: CONFIG,
    models: [],
    roles: [],
    servers: [],
    keys: KEYS.map((k) => ({ ...k })),
    rawRepo: {},
    rawShared: {},
    ...overrides,
  };
}

function tabText(state: KeysState, data: SettingsData, width: number, height: number): string {
  return keysTab.view(state, data, { width, height }).map((l) => renderLine(l, width, false)).join("\n");
}

describe("the key list", () => {
  it("lists model and MCP keys the config names, then saved keys nothing uses", () => {
    const data = makeData();
    const text = tabText(keysTab.init(data), data, 100, 24);
    expect(text).toContain("OPENCODE_API_KEY");
    expect(text).toContain("BRAVE_API_KEY");
    expect(text).toContain("model");
    expect(text).toContain("MCP");
    // The saved keys nothing uses are listed with "not used here".
    expect(text).toContain("not used here");
    expect(text).toContain("STALE_KEY");
    expect(text).toContain("OLD_MCP_KEY");
    // Keys in use come before the unused ones.
    const lines = text.split("\n");
    const inUse = lines.findIndex((l) => l.includes("BRAVE_API_KEY"));
    const unused = lines.findIndex((l) => l.includes("STALE_KEY"));
    expect(inUse).toBeGreaterThanOrEqual(0);
    expect(unused).toBeGreaterThanOrEqual(0);
    expect(inUse).toBeLessThan(unused);
  });

  it("shows saved, from environment, or missing", () => {
    const data = makeData();
    const text = tabText(keysTab.init(data), data, 100, 24);
    expect(text).toContain("saved");
    expect(text).toContain("from environment");
    expect(text).toContain("missing");
  });

  it("says so in one line when there are no keys at all", () => {
    const data = makeData({ keys: [] });
    const text = tabText(keysTab.init(data), data, 100, 20);
    expect(text).toContain("No keys");
    expect(text).toContain("Models and MCP servers name the keys they need");
  });

  it("scrolls a long list with the cursor visible", () => {
    const keys: KeyRow[] = Array.from({ length: 40 }, (_, i) => ({
      kind: "mcp" as const,
      name: `KEY_${i}`,
      usedBy: ["s"],
      state: "saved" as const,
    }));
    const data = makeData({ keys });
    let state = keysTab.init(data);
    for (let i = 0; i < 30; i++) state = keysTab.reduce(state, down, data).state;
    expect(state.cursor).toBe(30);
    expect(tabText(state, data, 60, 10)).toContain("KEY_30");
  });
});

describe("setting a key", () => {
  it("k asks for a masked value and emits saveKey with the trimmed value", () => {
    const data = makeData();
    const opened = keysTab.reduce(keysTab.init(data), ch("k"), data);
    expect(opened.effects).toEqual([]);
    expect(keysTab.busy(opened.state)).toBe(true);
    // A paste with spaces and a line break around it is trimmed before it is saved.
    const pasted = keysTab.reduce(opened.state, paste(" abc\n"), data);
    expect(pasted.state.input.text).toBe("abc");
    const saved = keysTab.reduce(pasted.state, enter, data);
    expect(saved.effects).toHaveLength(1);
    const effect = saved.effects[0]!;
    expect(effect.type).toBe("saveKey");
    if (effect.type === "saveKey") {
      expect(effect.value).toBe("abc");
      expect(effect.name).toBe("OPENCODE_API_KEY");
      expect(effect.destination).toBe("opencode-go");
      // The done text names the key and never the value.
      expect(effect.done).toContain("OPENCODE_API_KEY");
      expect(effect.done).not.toContain("abc");
    }
    // The typed text is dropped from the state after emitting.
    expect(saved.state.screen).toBe("list");
    expect(JSON.stringify(saved.state)).not.toContain("abc");
    // Typed characters work the same way.
    let typed = keysTab.init(data);
    typed = keysTab.reduce(typed, ch("k"), data).state;
    for (const c of "xyz") typed = keysTab.reduce(typed, ch(c), data).state;
    const typedSave = keysTab.reduce(typed, enter, data);
    expect(typedSave.effects).toHaveLength(1);
    expect(typedSave.effects[0]!.type).toBe("saveKey");
    // Enter with an empty value shows an error and stays in the form.
    let empty = keysTab.init(data);
    empty = keysTab.reduce(empty, ch("k"), data).state;
    const stayed = keysTab.reduce(empty, enter, data);
    expect(stayed.effects).toEqual([]);
    expect(keysTab.busy(stayed.state)).toBe(true);
    expect(tabText(stayed.state, data, 80, 20)).toContain("Enter a value");
  });

  it("never renders the typed value or its last characters", () => {
    const data = makeData();
    const secret = "sk-live-0123456789abcdefghijklmnopqrstuvwxyz";
    let state = keysTab.init(data);
    state = keysTab.reduce(state, ch("k"), data).state;
    for (const c of secret) state = keysTab.reduce(state, ch(c), data).state;
    const text = tabText(state, data, 80, 20);
    expect(text).not.toContain(secret);
    expect(text).not.toContain(secret.slice(-6));
    expect(text).toContain("•");
    // Only the masked bullets show, never more than MAX_MASKED_BULLETS of them.
    expect((text.match(/•/g) ?? []).length).toBeLessThanOrEqual(12);
  });

  it("drops the typed text after emitting, restores the form without the failure message, and clears on quit", () => {
    const data = makeData();
    let state = keysTab.init(data);
    state = keysTab.reduce(state, ch("k"), data).state;
    for (const c of "tok3n") state = keysTab.reduce(state, ch(c), data).state;
    const emitted = keysTab.reduce(state, enter, data);
    expect(emitted.effects).toHaveLength(1);
    expect(JSON.stringify(emitted.state)).not.toContain("tok3n");
    // A failed save reopens the form empty; the value may have to be typed again. The shell shows
    // the failure message in red, so the form does not repeat it as an error.
    const failed = keysTab.failed!(emitted.state, "the disk is full", data);
    expect(failed.screen).toBe("form");
    expect(failed.input.text).toBe("");
    expect(failed.error).toBeUndefined();
    expect(failed.notice).toBeUndefined();
    expect(tabText(failed, data, 80, 20)).not.toContain("the disk is full");
    // clearSecrets empties typed text.
    let typing = keysTab.init(data);
    typing = keysTab.reduce(typing, ch("k"), data).state;
    for (const c of "xyzzy") typing = keysTab.reduce(typing, ch(c), data).state;
    const cleared = keysTab.clearSecrets!(typing);
    expect(cleared.input.text).toBe("");
    expect(JSON.stringify(cleared)).not.toContain("xyzzy");
  });

  it("a failed delete or import stays on the list; only a save reopens the form, and no failure message is repeated", () => {
    const data = makeData();
    // Failed delete: the list stays, without a notice (the shell shows the message in red).
    let state = keysTab.init(data);
    state = keysTab.reduce(state, ch("d"), data).state;
    const delEmitted = keysTab.reduce(state, ch("y"), data);
    expect(delEmitted.effects).toHaveLength(1);
    expect(delEmitted.effects[0]!.type).toBe("deleteKey");
    const failedDelete = keysTab.failed!(delEmitted.state, "the disk is full", data);
    expect(failedDelete.screen).toBe("list");
    expect(failedDelete.notice).toBeUndefined();
    expect(failedDelete.error).toBeUndefined();
    expect(tabText(failedDelete, data, 100, 24)).not.toContain("the disk is full");
    // Failed import: the same.
    let importState = keysTab.reduce(keysTab.init(data), down, data).state; // BRAVE_API_KEY, env
    importState = keysTab.reduce(importState, ch("i"), data).state;
    const impEmitted = keysTab.reduce(importState, ch("y"), data);
    expect(impEmitted.effects).toHaveLength(1);
    expect(impEmitted.effects[0]!.type).toBe("importKey");
    const failedImport = keysTab.failed!(impEmitted.state, "the disk is full", data);
    expect(failedImport.screen).toBe("list");
    expect(failedImport.notice).toBeUndefined();
    expect(failedImport.error).toBeUndefined();
    expect(tabText(failedImport, data, 100, 24)).not.toContain("the disk is full");
    // A failed save is the only one that reopens the form, and it puts the message nowhere.
    let saveState = keysTab.init(data);
    saveState = keysTab.reduce(saveState, ch("k"), data).state;
    saveState = keysTab.reduce(saveState, ch("t"), data).state;
    const saveEmitted = keysTab.reduce(saveState, enter, data);
    expect(saveEmitted.effects[0]!.type).toBe("saveKey");
    const failedSave = keysTab.failed!(saveEmitted.state, "the disk is full", data);
    expect(failedSave.screen).toBe("form");
    expect(failedSave.input.text).toBe("");
    expect(failedSave.notice).toBeUndefined();
    expect(failedSave.error).toBeUndefined();
    expect(tabText(failedSave, data, 80, 20)).not.toContain("the disk is full");
    // Escaping the reopened form retires the failed action: a later failure then stays on the
    // list, not as a form.
    const left = keysTab.reduce(failedSave, escape, data);
    expect(left.state.screen).toBe("list");
    expect(left.state.sent).toBeUndefined();
    const failedAgain = keysTab.failed!(left.state, "another failure", data);
    expect(failedAgain.screen).toBe("list");
    expect(failedAgain.notice).toBeUndefined();
  });

  it("on CHANGED returns to the list with the selection kept and shows the reloaded value", () => {
    const data = makeData();
    // A submitted save: normally a failed save reopens the form, but not on CHANGED.
    let state = keysTab.init(data);
    state = keysTab.reduce(state, ch("k"), data).state;
    for (const c of "tok3n") state = keysTab.reduce(state, ch(c), data).state;
    const emitted = keysTab.reduce(state, enter, data);
    expect(emitted.state.sent).toBe("save");
    const reloaded = makeData({
      keys: [
        { kind: "model", name: "OPENCODE_API_KEY", destination: "opencode-go", usedBy: ["go-deepseek"], state: "env" },
        ...KEYS.slice(1),
      ],
    });
    const refreshed = keysTab.refresh(emitted.state, reloaded);
    const changed = keysTab.failed!(refreshed, "The file was changed outside; nothing was written.", reloaded, "CHANGED");
    expect(changed.screen).toBe("list");
    expect(changed.sent).toBeUndefined();
    expect(changed.selected?.name).toBe("OPENCODE_API_KEY");
    expect(changed.input.text).toBe("");
    expect(tabText(changed, reloaded, 100, 24)).toContain("from environment");
  });
});

describe("deleting and importing", () => {
  it("d asks first, only for saved keys, and emits deleteKey", () => {
    const data = makeData();
    // The saved row asks first, and the question names what uses the key.
    const asked = keysTab.reduce(keysTab.init(data), ch("d"), data);
    expect(asked.effects).toEqual([]);
    expect(keysTab.busy(asked.state)).toBe(true);
    const qtext = tabText(asked.state, data, 100, 24);
    expect(qtext).toContain("Delete saved model key OPENCODE_API_KEY");
    expect(qtext).toContain("go-deepseek");
    // y deletes.
    const deleted = keysTab.reduce(asked.state, ch("y"), data);
    expect(deleted.effects).toHaveLength(1);
    expect(deleted.effects[0]!.type).toBe("deleteKey");
    expect(deleted.state.screen).toBe("list");
    // n and esc go back without an effect; enter does nothing at all.
    for (const key of [ch("n"), ch("N"), escape]) {
      const back = keysTab.reduce(asked.state, key, data);
      expect(back.effects).toEqual([]);
      expect(back.state.screen).toBe("list");
    }
    const stillAsked = keysTab.reduce(asked.state, enter, data);
    expect(stillAsked.effects).toEqual([]);
    expect(stillAsked.state.screen).toBe("question");
    // A key from the environment shows a message instead of asking.
    let envState = keysTab.init(data);
    envState = keysTab.reduce(envState, down, data).state; // BRAVE_API_KEY, env
    const refused = keysTab.reduce(envState, ch("d"), data);
    expect(refused.effects).toEqual([]);
    expect(refused.state.screen).toBe("list");
    expect(tabText(refused.state, data, 100, 24)).toContain("Nothing to delete");
  });

  it("explains a key the environment has but this address may not get, and imports it after y", () => {
    const destination = "https://attacker.example";
    const data = makeData({
      keys: [
        { kind: "model", name: "GITHUB_TOKEN", destination, usedBy: ["x"], state: "env-refused" },
        { kind: "mcp", name: "BRAVE_API_KEY", usedBy: ["brave"], state: "env" },
      ],
    });
    const state = keysTab.init(data);
    const text = tabText(state, data, 100, 24);
    expect(text).toContain("environment key not used");
    expect(text.replace(/\s+/g, " ")).toContain("only this repo's config sends it to https://attacker.example");
    expect(keysTab.hints(state, data)[0]).toContain("i import");
    // The explanation belongs to the selected row, and is the first thing dropped on a short screen.
    expect(tabText(keysTab.reduce(state, down, data).state, data, 100, 24)).not.toContain("only this repo's config");
    const short = tabText(state, data, 100, 2);
    expect(short).toContain("GITHUB_TOKEN");
    expect(short).toContain("BRAVE_API_KEY");
    // The question names the address the key will go to.
    const asked = keysTab.reduce(state, ch("i"), data);
    expect(tabText(asked.state, data, 100, 24)).toContain(
      "Save the current value of GITHUB_TOKEN from the environment for https://attacker.example?",
    );
    expect(keysTab.reduce(asked.state, ch("y"), data).effects).toEqual([{
      type: "importKey", kind: "model", name: "GITHUB_TOKEN", destination,
      done: `Saved model key GITHUB_TOKEN for ${destination} from the environment`,
    }]);
  });

  it("i offers import only for a key found in the environment, after y", () => {
    const data = makeData();
    let state = keysTab.init(data);
    state = keysTab.reduce(state, down, data).state; // BRAVE_API_KEY, env
    const asked = keysTab.reduce(state, ch("i"), data);
    expect(asked.effects).toEqual([]);
    expect(keysTab.busy(asked.state)).toBe(true);
    expect(tabText(asked.state, data, 100, 24)).toContain(
      "Save the current value of BRAVE_API_KEY from the environment?",
    );
    const imported = keysTab.reduce(asked.state, ch("y"), data);
    expect(imported.effects).toHaveLength(1);
    const effect = imported.effects[0]!;
    expect(effect.type).toBe("importKey");
    if (effect.type === "importKey") {
      expect(effect.name).toBe("BRAVE_API_KEY");
      expect(effect.done).toContain("BRAVE_API_KEY");
    }
    // The effect carries no value: the action reads it from the environment.
    expect(effect).not.toHaveProperty("value");
    expect(imported.state.screen).toBe("list");
    // n and esc go back without an effect; enter does nothing at all.
    for (const key of [ch("n"), ch("N"), escape]) {
      const refused = keysTab.reduce(asked.state, key, data);
      expect(refused.effects).toEqual([]);
      expect(refused.state.screen).toBe("list");
    }
    const stillAsked = keysTab.reduce(asked.state, enter, data);
    expect(stillAsked.effects).toEqual([]);
    expect(stillAsked.state.screen).toBe("question");
    // A saved key is not offered: a message instead.
    const msg = keysTab.reduce(keysTab.init(data), ch("i"), data);
    expect(msg.effects).toEqual([]);
    expect(msg.state.screen).toBe("list");
    expect(tabText(msg.state, data, 100, 24)).toContain("environment");
  });

  it("a model key row without a destination cannot be set or imported until the address is fixed", () => {
    const missing: KeyRow = { kind: "model", name: "LOCAL_API_KEY", usedBy: ["broken"], state: "missing" };
    const data = makeData({ keys: [missing] });
    for (const key of [ch("k"), ch("i")]) {
      const r = keysTab.reduce(keysTab.init(data), key, data);
      expect(r.effects).toEqual([]);
      expect(r.state.screen).toBe("list");
      expect(keysTab.busy(r.state)).toBe(false);
      expect(r.state.notice).toBe("Fix this model's address first.");
      expect(tabText(r.state, data, 100, 24)).toContain("Fix this model's address first.");
    }
    // An environment row without a destination is refused the same way, not offered for import.
    const envData = makeData({ keys: [{ ...missing, state: "env" }] });
    const importAsk = keysTab.reduce(keysTab.init(envData), ch("i"), envData);
    expect(importAsk.effects).toEqual([]);
    expect(importAsk.state.screen).toBe("list");
    expect(importAsk.state.notice).toBe("Fix this model's address first.");
    expect(keysTab.busy(importAsk.state)).toBe(false);
  });

  it("says that reserved names cannot be saved as MCP keys", () => {
    const data = makeData({
      keys: [{ kind: "mcp", name: "DEEPSEEK_API_KEY", usedBy: ["leaky"], state: "missing" }],
    });
    const r = keysTab.reduce(keysTab.init(data), ch("k"), data);
    expect(r.effects).toEqual([]);
    // The input never opens; the reason shows on the list.
    expect(keysTab.busy(r.state)).toBe(false);
    expect(r.state.screen).toBe("list");
    const text = tabText(r.state, data, 100, 24);
    expect(text).toContain("reserved");
    expect(text).toContain("DEEPSEEK_API_KEY");
  });
});

describe("selection, refresh and layout", () => {
  it("keeps the selection by identity across refresh, and separates rows sharing a name", () => {
    const data = makeData({
      keys: [
        { kind: "model", name: "OPENCODE_API_KEY", destination: "opencode-go", usedBy: ["a"], state: "saved" },
        { kind: "model", name: "OPENCODE_API_KEY", destination: "deepseek", usedBy: ["b"], state: "saved" },
      ],
    });
    let state = keysTab.init(data);
    state = keysTab.reduce(state, down, data).state;
    expect(state.cursor).toBe(1);
    expect(state.selected?.destination).toBe("deepseek");
    // A refresh with the same rows keeps the selection.
    const refreshed = keysTab.refresh(state, data);
    expect(refreshed.cursor).toBe(1);
    expect(refreshed.selected?.destination).toBe("deepseek");
    // The selection is not carried onto the row with the same name but another destination.
    const gone = makeData({
      keys: [{ kind: "model", name: "OPENCODE_API_KEY", destination: "opencode-go", usedBy: ["a"], state: "saved" }],
    });
    const after = keysTab.refresh(state, gone);
    expect(after.selected?.destination).not.toBe("deepseek");
  });

  it("drops the least important columns first on narrow terminals", () => {
    const data = makeData();
    const state = keysTab.init(data);
    for (const width of [12, 20, 30, 40, 100]) {
      const lines = keysTab.view(state, data, { width, height: 12 });
      expect(lines.length).toBeLessThanOrEqual(12);
      for (const line of lines) {
        expect(displayWidth(renderLine(line, width, false))).toBeLessThanOrEqual(width);
      }
    }
    // At a wide terminal every column shows; at a narrow one the purpose column is dropped.
    expect(tabText(state, data, 120, 24)).toContain("OpenCode Go");
    const narrow = tabText(state, data, 20, 24);
    expect(narrow).not.toContain("OpenCode Go");
    // The state column stays: "saved" is still drawn.
    expect(narrow).toContain("saved");
    // Moving up and down still works at every size.
    expect(keysTab.reduce(state, down, data).state.cursor).toBe(1);
    expect(keysTab.reduce(state, up, data).state.cursor).toBe(0);
  });

  it("aligns the state column across rows of different lengths, including a wide character", () => {
    const data = makeData({
      keys: [
        { kind: "model", name: "A", destination: "opencode-go", usedBy: ["m1"], state: "saved" },
        { kind: "mcp", name: "BBBBBBBBBB", usedBy: ["brave-server"], state: "env" },
        // A wide character in the name: 本地KEY is 5 characters but 7 display columns.
        { kind: "model", name: "本地KEY", destination: "http://h:8080", usedBy: ["m2"], state: "missing" },
      ],
    });
    const states = ["saved", "from environment", "missing"];
    const width = 100;
    const lines = keysTab.view(keysTab.init(data), data, { width, height: 24 })
      .map((l) => renderLine(l, width, false));
    expect(lines.length).toBe(3);
    // The state label starts at the same display column in every row.
    const starts = lines.map((line, i) => {
      const idx = line.indexOf(states[i]!);
      expect(idx).toBeGreaterThanOrEqual(0);
      return displayWidth(line.slice(0, idx));
    });
    expect(new Set(starts).size).toBe(1);
    expect(starts[0]).toBe(35); // marker 2 + name 10 + gap 2 + kind 5 + gap 2 + purpose 12 + gap 2
  });

  it("lists hints longest first, with d and i only when they apply", () => {
    const data = makeData();
    const state = keysTab.init(data); // the saved row
    const hints = keysTab.hints(state, data);
    expect(hints[0]).toBe("k set key  d delete  tab next tab  esc quit");
    for (let i = 1; i < hints.length; i++) {
      expect(displayWidth(hints[i - 1]!)).toBeGreaterThanOrEqual(displayWidth(hints[i]!));
    }
    // The environment row gets "i import" instead of "d delete".
    const envState = keysTab.reduce(state, down, data).state;
    const envHints = keysTab.hints(envState, data);
    expect(envHints[0]).toBe("k set key  i import  tab next tab  esc quit");
    expect(envHints.join(" ")).not.toContain("d delete");
    // A form and a question have hints of their own.
    const form = keysTab.reduce(state, ch("k"), data).state;
    expect(keysTab.hints(form, data)[0]).toContain("enter save");
    const question = keysTab.reduce(keysTab.init(data), ch("d"), data).state;
    expect(keysTab.hints(question, data)[0]).toContain("y delete");
    // With no rows there is nothing to set: the hint must not offer "k set key".
    const emptyData = makeData({ keys: [] });
    const emptyHints = keysTab.hints(keysTab.init(emptyData), emptyData);
    expect(emptyHints.join(" ")).not.toContain("k set key");
    expect(emptyHints[0]).toBe("tab next tab  esc quit");
  });
});

// ---------------------------------------------------------------------------
// The real app through runSettings
// ---------------------------------------------------------------------------

const ENV_KEYS = [
  "HARNESS_HOME",
  "LOCAL_API_KEY",
  "BRAVE_API_KEY",
  "OPENCODE_API_KEY",
  "DEEPSEEK_API_KEY",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
];

const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const visible = (s: string): string => s.replace(ANSI_RE, "");
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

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

let dirs: string[] = [];
const savedEnv: Record<string, string | undefined> = {};
let home: string;
let repo: string;
const active: { input: FakeInput; promise: Promise<void> }[] = [];

const CONFIG_TEXT = `maxParallel: 3
roles:
  coder: { profile: local-p }
profiles:
  local-p: { backend: custom, baseUrl: "http://h:8080", model: m, tokenEnv: LOCAL_API_KEY }
helper:
  mcpServers:
    brave:
      command: npx
      env: [BRAVE_API_KEY]
`;

beforeEach(() => {
  for (const k of ENV_KEYS) {
    savedEnv[k] = process.env[k];
    delete process.env[k];
  }
  home = mkdtempSync(join(tmpdir(), "th-keys-home-"));
  dirs.push(home);
  process.env.HARNESS_HOME = home;
  const d = mkdtempSync(join(tmpdir(), "th-keys-"));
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
  writeFileSync(join(repo, ".harness", "config.yaml"), CONFIG_TEXT);
});

afterEach(async () => {
  while (active.length) {
    const app = active.pop()!;
    app.input.emitData("\x03");
    await app.promise.catch(() => undefined);
  }
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("the keys tab in the real app", () => {
  it("saves a key through runSettings: the stored file has it and no drawn frame does", async () => {
    const input = new FakeInput();
    const output = makeOutput();
    const promise = runSettings({
      cwd: repo,
      tab: "keys",
      input: input as unknown as NodeJS.ReadStream,
      output: output.stream,
    });
    active.push({ input, promise });
    await sleep(20);
    // The model key row is selected first: open the masked input, type a value, save. The secret
    // has no part that could appear in the UI text (an earlier "s3cr3t-value" ended in "alue",
    // which the form's "Value:" label also contains), so the checks below are free of false hits.
    const secret = "s3cr3t-Qx7Zq9";
    input.emitData("k");
    input.emitData(secret);
    input.emitData("\r");
    await waitFor(() => visible(output.chunks.join("")).includes("Applies from the next helper"));
    // The stored model-key file has the key, bound to its name and destination.
    const store = readFileSync(join(home, "model-keys.json"), "utf8");
    expect(store).toContain("LOCAL_API_KEY");
    expect(store).toContain("http://h:8080");
    expect(store).toContain(secret);
    // The status names the key, never the value.
    const text = visible(output.chunks.join(""));
    expect(text).toContain("Saved model key LOCAL_API_KEY");
    // No drawn frame contains the typed value, not even in part.
    expect(text).not.toContain(secret);
    expect(text).not.toContain(secret.slice(-4));
    input.emitData("\x03");
    await promise;
    active.pop();
  });
});
