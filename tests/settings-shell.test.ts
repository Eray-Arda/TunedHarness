import { describe, expect, it } from "vitest";
import type { ServerEntry } from "../src/helper-mcp/config-edit.js";
import type { ConsoleServer } from "../src/mcp-console-state.js";
import { displayWidth } from "../src/text.js";
import { renderLine } from "../src/watch-format.js";
import type { Key } from "../src/watch-state.js";
import {
  deliverToShell,
  failActiveTab,
  fitLine,
  initialShell,
  reduceShell,
  routeResult,
  viewShell,
  type ShellState,
} from "../src/settings/shell.js";
import type { HarnessConfig } from "../src/config.js";
import type { AsyncResult, ModelRow, SettingsData, TabId } from "../src/settings/types.js";

const ch = (c: string): Key => ({ name: "char", ch: c });
const enter: Key = { name: "enter" };
const escape: Key = { name: "escape" };
const tab: Key = { name: "tab" };
const shiftTab: Key = { name: "shift-tab" };
const ctrlC: Key = { name: "ctrl-c" };

const BRAVE: ServerEntry = { command: "npx", env: ["BRAVE_API_KEY"] };

const SERVER: ConsoleServer = {
  name: "brave",
  entry: BRAVE,
  keys: [{ name: "BRAVE_API_KEY", set: true, source: "store" }],
};

const MODEL: ModelRow = {
  name: "local-qwen",
  profile: { backend: "custom", baseUrl: "http://h:8080", model: "m" },
  source: "shared",
  key: "not-needed",
  roles: ["coder"],
};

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

function makeData(overrides: Partial<SettingsData> = {}): SettingsData {
  return {
    repoRoot: "/repo",
    repoName: "repo",
    config: CONFIG,
    models: [MODEL],
    roles: [{ name: "coder", role: { profile: "local-qwen" } }],
    servers: [SERVER],
    keys: [
      { kind: "mcp", name: "BRAVE_API_KEY", usedBy: ["brave"], state: "saved" },
    ],
    rawRepo: {},
    rawShared: {},
    ...overrides,
  };
}

function frame(state: ShellState, data: SettingsData, width: number, height: number): string {
  return viewShell(state, data, { width, height })
    .map((line) => renderLine(line, width, false))
    .join("\n");
}

/** The kind of the MCP tab's console screen, typed for the assertions. */
function mcpScreenKind(state: ShellState): string {
  const tabState = state.tabStates.mcp;
  expect(tabState !== undefined).toBe(true);
  return (tabState as { console: { screen: { kind: string } } }).console.screen.kind;
}

describe("tab switching on list screens", () => {
  it("switches tabs with tab, shift-tab and 1 to 5 on list screens", () => {
    const data = makeData();
    let state = initialShell(data, "models");
    expect(state.active).toBe("models");

    state = reduceShell(state, tab, data).state;
    expect(state.active).toBe("roles");

    state = reduceShell(state, shiftTab, data).state;
    expect(state.active).toBe("models");

    state = reduceShell(state, ch("3"), data).state;
    expect(state.active).toBe("mcp");

    state = reduceShell(state, ch("5"), data).state;
    expect(state.active).toBe("limits");

    state = reduceShell(state, ch("1"), data).state;
    expect(state.active).toBe("models");
  });

  it("passes tab and digits to a busy tab instead of switching", () => {
    const data = makeData();
    let state = initialShell(data, "mcp");
    // 'a' opens the add wizard, which is busy.
    state = reduceShell(state, ch("a"), data).state;
    expect(mcpScreenKind(state)).toBe("wizard");

    const afterTab = reduceShell(state, tab, data);
    expect(afterTab.state.active).toBe("mcp");
    const afterDigit = reduceShell(state, ch("1"), data);
    expect(afterDigit.state.active).toBe("mcp");
  });
});

describe("quitting", () => {
  it("esc quits from a list; ctrl-c always quits and clears typed secrets", () => {
    const data = makeData();
    const listState = initialShell(data, "models");
    expect(reduceShell(listState, escape, data).effects).toEqual([{ type: "quit" }]);
    expect(reduceShell(listState, ctrlC, data).effects).toEqual([{ type: "quit" }]);

    // Drive the MCP tab into its key-entry screen and type a secret.
    let state = initialShell(data, "mcp");
    state = reduceShell(state, ch("k"), data).state; // key pick
    expect(mcpScreenKind(state)).toBe("key");
    state = reduceShell(state, enter, data).state; // input phase
    for (const c of "s3cr3t") state = reduceShell(state, ch(c), data).state;

    const r = reduceShell(state, ctrlC, data);
    expect(r.effects).toEqual([{ type: "quit" }]);
    // The typed secret is gone from the cleared state.
    expect(JSON.stringify(r.state)).not.toContain("s3cr3t");
  });
});

describe("outside a harness repo and with an invalid config", () => {
  it("shows 'run harness init' for repo tabs outside a harness repo", () => {
    const data = makeData({ repoRoot: undefined, repoName: undefined, config: undefined });
    const state = initialShell(data, "roles");
    const text = frame(state, data, 80, 20);
    expect(text).toContain("harness init");
    // A repo tab outside a repo sends no effects.
    expect(reduceShell(state, ch("a"), data).effects).toEqual([]);
    expect(reduceShell(state, enter, data).effects).toEqual([]);
  });

  it("shows an invalid config as file, line and message, and sends no effects", () => {
    const data = makeData({
      config: undefined,
      error: "/repo/.harness/config.yaml: invalid YAML at line 2: bad indent",
    });
    const state = initialShell(data, "roles");
    const text = frame(state, data, 100, 20);
    expect(text).toContain("config.yaml");
    expect(text).toMatch(/line 2/);
    expect(text).toContain("bad indent");
    expect(reduceShell(state, ch("a"), data).effects).toEqual([]);
    expect(reduceShell(state, enter, data).effects).toEqual([]);
  });

  it("keeps esc, tab, shift-tab, 1-5 and q working on a blocked repo tab", () => {
    // Outside a harness repo: navigation and quitting work; only the tab's own reduce is skipped.
    const data = makeData({ repoRoot: undefined, repoName: undefined, config: undefined });
    let state = initialShell(data, "mcp");
    expect(reduceShell(state, ch("a"), data).state.active).toBe("mcp");
    expect(reduceShell(state, ch("a"), data).effects).toEqual([]);
    // The blocked tab's own reduce never ran.
    expect(mcpScreenKind(state)).toBe("list");

    state = reduceShell(state, tab, data).state;
    expect(state.active).toBe("keys");
    state = reduceShell(state, shiftTab, data).state;
    expect(state.active).toBe("mcp");
    state = reduceShell(state, ch("2"), data).state;
    expect(state.active).toBe("roles");
    expect(reduceShell(state, escape, data).effects).toEqual([{ type: "quit" }]);

    // q quits on the MCP tab even while it is blocked.
    const blockedMcp = initialShell(data, "mcp");
    expect(reduceShell(blockedMcp, ch("q"), data).effects).toEqual([{ type: "quit" }]);

    // With an invalid config the same holds.
    const invalid = makeData({
      config: undefined,
      error: "/repo/.harness/config.yaml: invalid YAML at line 2: bad indent",
    });
    const blockedRoles = initialShell(invalid, "roles");
    expect(reduceShell(blockedRoles, tab, invalid).state.active).toBe("mcp");
    expect(reduceShell(blockedRoles, escape, invalid).effects).toEqual([{ type: "quit" }]);
  });

  it("opens the error screen on every tab for an invalid config, and writes nothing", () => {
    const invalid = makeData({
      config: undefined,
      configError: true,
      error: "/repo/.harness/config.yaml: invalid YAML at line 2: bad indent",
    });
    for (const active of ["models", "roles", "mcp", "keys", "limits"] as const) {
      const state = initialShell(invalid, active);
      const text = frame(state, invalid, 100, 20);
      expect(text).toContain("Invalid config");
      expect(text).toContain("config.yaml");
      expect(text).toContain("bad indent");
      expect(text).toContain("Nothing is written until the file is fixed.");
      expect(text).toContain("tab next tab  esc quit");
      // No tab action runs on the error screen, so nothing can be written.
      for (const key of [ch("a"), enter, ch("k"), ch("d"), ch("y")]) {
        const r = reduceShell(state, key, invalid);
        expect(r.effects).toEqual([]);
        expect(r.state).toBe(state);
      }
    }
    // A broken models.yaml blocks Models and Keys the same way as a broken config.
    const badShared = makeData({
      config: undefined,
      configError: true,
      error: "/home/models.yaml: invalid YAML at line 1: bad",
    });
    for (const active of ["models", "keys"] as const) {
      const state = initialShell(badShared, active);
      const text = frame(state, badShared, 100, 20);
      expect(text).toContain("Invalid config");
      expect(text).toContain("models.yaml");
      expect(reduceShell(state, ch("a"), badShared).effects).toEqual([]);
      expect(reduceShell(state, ch("k"), badShared).effects).toEqual([]);
      expect(reduceShell(state, ch("k"), badShared).state).toBe(state);
    }
    // Data built without the flag still blocks a harness repo whose config did not load.
    const manual = makeData({ config: undefined, error: "/repo/.harness/config.yaml: bad" });
    expect(frame(initialShell(manual, "models"), manual, 100, 20)).toContain("Invalid config");
    expect(frame(initialShell(manual, "keys"), manual, 100, 20)).toContain("Invalid config");
  });

  it("outside a repo or in a repo without a harness config, Models and Keys keep working", () => {
    const datas = [
      makeData({ repoRoot: undefined, repoName: undefined, config: undefined }),
      makeData({ repoRoot: "/repo", repoName: undefined, config: undefined }),
    ];
    for (const data of datas) {
      const modelsText = frame(initialShell(data, "models"), data, 100, 20);
      expect(modelsText).not.toContain("Invalid config");
      expect(modelsText).not.toContain("harness init");
      expect(modelsText).toContain("local-qwen");
      const keysText = frame(initialShell(data, "keys"), data, 100, 20);
      expect(keysText).not.toContain("Invalid config");
      expect(keysText).not.toContain("harness init");
      expect(keysText).toContain("BRAVE_API_KEY");
      // The tabs themselves stay usable: a opens the add wizard and k opens the key form.
      const add = reduceShell(initialShell(data, "models"), ch("a"), data);
      expect((add.state.tabStates.models as { screen: { kind: string } }).screen.kind).toBe("wizard");
      const set = reduceShell(initialShell(data, "keys"), ch("k"), data);
      expect((set.state.tabStates.keys as { screen: string }).screen).toBe("form");
      // A repo tab still shows the init screen.
      expect(frame(initialShell(data, "roles"), data, 100, 20)).toContain("harness init");
    }
  });

  it("shows only the navigation hint in the footer while a repo tab is blocked", () => {
    const invalid = makeData({
      config: undefined,
      error: "/repo/.harness/config.yaml: invalid YAML at line 2: bad indent",
    });
    const mcpText = frame(initialShell(invalid, "mcp"), invalid, 100, 20);
    expect(mcpText).toContain("tab next tab  esc quit");
    // The MCP list's own hints would offer actions the blocked tab cannot run.
    expect(mcpText).not.toContain("a add");
    expect(mcpText).not.toContain("t test");
    expect(mcpText).not.toContain("e edit");

    // Outside a harness repo the init screen is blocked the same way.
    const outside = makeData({ repoRoot: undefined, repoName: undefined, config: undefined });
    const rolesText = frame(initialShell(outside, "roles"), outside, 100, 20);
    expect(rolesText).toContain("tab next tab  esc quit");
  });
});

describe("a damaged key store with a working config", () => {
  it("blocks repo tabs only when the config is missing; the error shows as a red line above the body", () => {
    const data = makeData({ error: "/home/secrets.env: cannot be read" });
    // The config loaded, so the repo tab stays usable: the tab's own keys still reach it.
    const opened = reduceShell(initialShell(data, "mcp"), ch("a"), data);
    expect(opened.state.active).toBe("mcp");
    expect(opened.effects).toEqual([]);
    expect(mcpScreenKind(opened.state)).toBe("wizard");

    // The error shows as one red line above the tab's body, and the tab stays usable.
    for (const active of ["models", "keys"] as const) {
      const text = frame(initialShell(data, active), data, 100, 20);
      expect(text).toContain("/home/secrets.env: cannot be read");
      // The tab itself still shows below the error, not a screen that blocks it.
      expect(text).not.toContain("harness init");
      expect(text.split("\n").slice(3).filter((l) => l.trim() !== "").length).toBeGreaterThan(2);
    }
    // The MCP tab shows the error above its server list too.
    const mcpText = frame(initialShell(data, "mcp"), data, 100, 20);
    expect(mcpText).toContain("/home/secrets.env: cannot be read");
    expect(mcpText).toContain("brave");
  });
});

describe("rendering at every size", () => {
  it.each([[20, 8], [40, 12], [200, 60]])(
    "renders %sx%s without a line wider than the screen",
    (width, height) => {
      const data = makeData();
      for (const active of ["models", "mcp", "keys", "limits"] as const) {
        const state = initialShell(data, active);
        const lines = viewShell(state, data, { width, height });
        expect(lines.length).toBeLessThanOrEqual(height);
        for (const line of lines) {
          expect(displayWidth(renderLine(line, width, false))).toBeLessThanOrEqual(width);
        }
      }
    },
  );

  it("keeps the header, tab bar and footer at the minimum height of 5", () => {
    const data = makeData();
    const state = initialShell(data, "models");
    const lines = viewShell(state, data, { width: 60, height: 5 });
    expect(lines.length).toBe(5);
    const text = lines.map((l) => renderLine(l, 60, false)).join("\n");
    expect(text).toContain("harness settings");
    expect(text).toContain("[Models]");
  });
});

describe("header and tab bar", () => {
  it("shows the repo name on the right of the header, and nothing outside a harness repo", () => {
    const data = makeData();
    const lines = viewShell(initialShell(data, "models"), data, { width: 80, height: 20 });
    const header = renderLine(lines[0]!, 80, false);
    expect(header).toContain("harness settings");
    expect(header).toContain("repo");
    expect(header).not.toContain("TunedHarness");
    // Outside a harness repo the header right side is empty. The init screen still mentions "repo",
    // so only the header line is checked.
    const outside = makeData({ repoRoot: undefined, repoName: undefined, config: undefined });
    const outsideLines = viewShell(initialShell(outside, "models"), outside, { width: 80, height: 20 });
    const outsideHeader = renderLine(outsideLines[0]!, 80, false);
    expect(outsideHeader).toContain("harness settings");
    expect(outsideHeader).not.toContain("repo");
  });

  it("keeps the active tab readable on a narrow terminal", () => {
    const data = makeData();
    // The full bar does not fit at width 14; the active tab shows with its position instead.
    const text = frame(initialShell(data, "keys"), data, 14, 10);
    expect(text).toContain("[Keys]");
    expect(text).toContain("4/5");
    // The MCP tab, whose title is long, stays readable too (its bracketed title fits at 14).
    expect(frame(initialShell(data, "mcp"), data, 14, 10)).toContain("[MCP servers]");
    // When the full bar fits, every tab is shown.
    expect(frame(initialShell(data, "models"), data, 200, 10)).toContain("Models");
    expect(frame(initialShell(data, "models"), data, 200, 10)).toContain("Limits");
  });

  it("stops fitLine completely once a character did not fit", () => {
    // A wide CJK character (width 2) does not fit after "a" at budget 1, so nothing after it may
    // be appended: the result stops at "a…".
    const wide = "中";
    expect(displayWidth(wide)).toBe(2);
    const line = fitLine([{ text: `a${wide}b` }, { text: "cd" }], 3);
    expect(line.map((sp) => sp.text).join("")).toBe("a…");
    // A line that fits is returned unchanged.
    expect(fitLine([{ text: "ab" }], 10).map((sp) => sp.text).join("")).toBe("ab");
  });
});

describe("a failed effect reaches the active tab", () => {
  it("the MCP tab returns to its list screen through failActiveTab", () => {
    const data = makeData();
    const state = reduceShell(initialShell(data, "mcp"), ch("a"), data).state;
    expect(mcpScreenKind(state)).toBe("wizard");
    const failed = failActiveTab(state, "boom", data);
    expect(mcpScreenKind(failed)).toBe("list");
  });

  it("returns the MCP tab to its list when the tested server is gone", () => {
    const data = makeData();
    const running = reduceShell(initialShell(data, "mcp"), ch("t"), data).state;
    expect(mcpScreenKind(running)).toBe("test");
    const gone = makeData({ servers: [] });
    const failed = failActiveTab(running, "MCP server 'brave' not found.", gone);
    expect(mcpScreenKind(failed)).toBe("list");
    expect(frame(failed, gone, 100, 20)).not.toContain("Testing brave");
  });

  it("failActiveTab passes the error code to the active tab's failed()", () => {
    const data = makeData();
    let state = initialShell(data, "keys");
    state = reduceShell(state, ch("k"), data).state; // masked input
    state = reduceShell(state, ch("x"), data).state;
    state = reduceShell(state, enter, data).state; // submitted save: list + sent "save"
    // A plain failure reopens the key form; CHANGED returns to the list with the reloaded value.
    const restored = failActiveTab(state, "boom", data);
    expect((restored.tabStates.keys as { screen: string }).screen).toBe("form");
    const changed = failActiveTab(state, "changed", data, "CHANGED");
    expect((changed.tabStates.keys as { screen: string }).screen).toBe("list");
  });
});

describe("async result routing", () => {
  it("routes results to the tab that started them", () => {
    const requestTabs = new Map<number, TabId>([[1, "mcp"]]);
    const probeTabs = new Map<string, TabId>([["brave", "mcp"]]);
    expect(routeResult({ type: "models", id: 1, result: { ok: true, models: [] } }, requestTabs, probeTabs)).toBe("mcp");
    expect(routeResult({ type: "test", id: 1, result: { steps: [] } }, requestTabs, probeTabs)).toBe("mcp");
    expect(routeResult({ type: "probe", name: "brave", result: { ok: true, tools: [], ms: 5 } }, requestTabs, probeTabs)).toBe("mcp");
    // movePlan/moved always go to the models tab; unregistered ids fall back to their consumer.
    expect(routeResult({ type: "movePlan", plan: { models: [], envKeys: [] } }, requestTabs, probeTabs)).toBe("models");
    expect(routeResult({ type: "moved", report: [] }, requestTabs, probeTabs)).toBe("models");
    expect(routeResult({ type: "models", id: 99, result: { ok: false, message: "x" } }, requestTabs, probeTabs)).toBe("models");
    expect(routeResult({ type: "probe", name: "ghost", result: { ok: true, tools: [], ms: 1 } }, requestTabs, probeTabs)).toBe("mcp");
  });

  it("delivers a probe result to the MCP tab while another tab is active", () => {
    const data = makeData();
    let state = initialShell(data, "mcp");
    state = reduceShell(state, ch("t"), data).state; // the running test screen for brave
    expect(mcpScreenKind(state)).toBe("test");
    // Another tab becomes active; the result still reaches the MCP tab that started the probe.
    const hidden: ShellState = { ...state, active: "keys" };
    const result: AsyncResult = { type: "probe", name: "brave", result: { ok: true, tools: [], ms: 5 } };
    const routed = routeResult(result, new Map<number, TabId>(), new Map<string, TabId>([["brave", "mcp"]]));
    expect(routed).toBe("mcp");
    const delivered = deliverToShell(hidden, routed, result, data);
    const mcpState = delivered.tabStates.mcp as { console: { screen: { kind: string; phase?: string } } };
    expect(mcpState.console.screen.kind).toBe("test");
    expect(mcpState.console.screen.phase).toBe("result");
  });
});
