import { describe, expect, it } from "vitest";
import type { ServerEntry } from "../src/helper-mcp/config-edit.js";
import {
  initialConsoleState,
  reduce,
  withProbeResult,
  withStatus,
  type ConsoleContext,
  type ConsoleServer,
  type ConsoleState,
} from "../src/mcp-console-state.js";
import { renderConsoleView } from "../src/mcp-console-view.js";
import { displayWidth } from "../src/text.js";
import type { Key } from "../src/watch-state.js";

const enter: Key = { name: "enter" };
const down: Key = { name: "down" };
const escape: Key = { name: "escape" };
const ch = (c: string): Key => ({ name: "char", ch: c });
const unset: ConsoleContext = { keySet: () => false };

const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;

const BRAVE: ServerEntry = {
  command: "npx",
  args: ["-y", "@brave/brave-search-mcp-server@2.2.0", "--transport", "stdio"],
  env: ["BRAVE_API_KEY"],
  cache: true,
};

const CONTEXT7: ServerEntry = {
  command: "npx",
  args: ["-y", "@upstash/context7-mcp@4.9.15"],
  env: ["CONTEXT7_API_KEY"],
  roles: ["explorer"],
};

const SERVERS: ConsoleServer[] = [
  {
    name: "brave",
    entry: BRAVE,
    keys: [{ name: "BRAVE_API_KEY", set: true, source: "store" }],
  },
  {
    name: "context7",
    entry: CONTEXT7,
    keys: [{ name: "CONTEXT7_API_KEY", set: false, source: null }],
  },
];

function view(state: ConsoleState, width = 100, height = 24, color = false): string[] {
  return renderConsoleView({ state, width, height, color });
}

function firstKey(state: ConsoleState, key: Key, ctx: ConsoleContext = unset): ConsoleState {
  return reduce(state, key, ctx).state;
}

describe("console list view", () => {
  it("renders the header, servers, roles, key status and cache", () => {
    const state = initialConsoleState(SERVERS, ["coder", "explorer"]);
    const lines = view(state);
    expect(lines[0]).toContain("Helper MCP servers");
    expect(lines[0]).toContain(".harness/config.yaml");
    const text = lines.join("\n");
    expect(text).toContain("✓ BRAVE_API_KEY");
    expect(text).toContain("✗ CONTEXT7_API_KEY");
    expect(text).toContain("all roles");
    expect(text).toContain("explorer");
    expect(text).toContain("cached");
    expect(text).toContain("a add");
    expect(text).toContain("q quit");
    expect(text).not.toContain("\x1b");
  });

  it("truncates rows at width 40 without wrapping", () => {
    const state = initialConsoleState(SERVERS, ["coder", "explorer"]);
    const lines = view(state, 40, 24);
    expect(lines.length).toBe(24);
    for (const line of lines) {
      expect(displayWidth(line)).toBeLessThanOrEqual(40);
    }
    const row = lines.find((l) => l.includes("brave"))!;
    expect(row).toBeDefined();
    expect(row.endsWith("…")).toBe(true);
    // Exactly one line per server: nothing wrapped onto a second line.
    expect(lines.filter((l) => l.includes("context7")).length).toBe(1);
  });

  it("shows a hint when no servers are configured", () => {
    const state = initialConsoleState([], ["coder"]);
    const text = view(state).join("\n");
    expect(text).toContain("No MCP servers configured");
  });

  it("paints the selected row with accent and keeps the layout when color is on", () => {
    const state = initialConsoleState(SERVERS, ["coder", "explorer"]);
    const colored = view(state, 100, 24, true).join("\n");
    expect(colored).toContain("\x1b[36m▸\x1b[0m");
    const visible = colored.replace(ANSI_RE, "");
    expect(visible).toContain("✓ BRAVE_API_KEY");
    expect(visible).toContain("✗ CONTEXT7_API_KEY");
  });

  it("shows an error status line instead of the hints", () => {
    const state = withStatus(initialConsoleState([], ["coder"]), "error", "BAD_CONFIG: broken yaml");
    const lines = view(state);
    expect(lines[lines.length - 1]).toContain("BAD_CONFIG: broken yaml");
    expect(lines.join("\n")).not.toContain("a add");
  });
});

describe("console key view", () => {
  it("masks a typed key with one bullet per character and never renders the value", () => {
    const state0 = initialConsoleState([SERVERS[0]!], ["coder"]);
    let state = firstKey(state0, ch("k"));
    expect(state.screen).toMatchObject({ kind: "key", phase: "pick" });
    state = firstKey(state, enter);
    for (const c of Array.from("s3cr3t-val")) state = firstKey(state, ch(c));

    const plain = view(state, 80, 24).join("\n");
    expect(plain).toContain("•".repeat(10));
    expect(plain).not.toContain("s3cr3t");
    expect(plain).not.toContain("val");
    expect(plain).toContain("BRAVE_API_KEY");

    const coloredRaw = view(state, 80, 24, true).join("\n");
    const colored = coloredRaw.replace(ANSI_RE, "");
    expect(colored).toContain("•".repeat(10));
    expect(colored).not.toContain("s3cr3t");
  });

  it("lists key names with ✓/✗ on the pick screen", () => {
    const entry: ServerEntry = { command: "npx", env: ["SET_KEY", "MISSING_KEY"] };
    const state0 = initialConsoleState([
      {
        name: "srv",
        entry,
        keys: [
          { name: "SET_KEY", set: true, source: "env" },
          { name: "MISSING_KEY", set: false, source: null },
        ],
      },
    ], ["coder"]);
    const state = firstKey(state0, ch("k"));
    const text = view(state).join("\n");
    expect(text).toContain("✓ SET_KEY");
    expect(text).toContain("✗ MISSING_KEY");
  });
});

describe("console wizard view", () => {
  function addState(): ConsoleState {
    return firstKey(initialConsoleState([], ["coder", "explorer"]), ch("a"));
  }

  it("shows preset options and Custom", () => {
    const text = view(addState()).join("\n");
    expect(text).toContain("Brave Search");
    expect(text).toContain("Context7");
    expect(text).toContain("Custom command");
    expect(text).toContain("step: preset");
  });

  it("shows the roles checkboxes and the cache choice", () => {
    let state = addState();
    state = firstKey(state, enter); // brave name
    state = firstKey(state, enter); // -> roles
    const rolesText = view(state, 80, 24).join("\n");
    expect(rolesText).toContain("[x] coder");
    expect(rolesText).toContain("[x] explorer");
    expect(rolesText).toContain("all ticked = every role");
    state = firstKey(state, enter); // -> cache
    const cacheText = view(state, 80, 24).join("\n");
    expect(cacheText).toContain("Cache results?");
    expect(cacheText).toContain("● yes");
  });

  it("shows a step error without wrapping past the width", () => {
    let state = addState();
    state = firstKey(state, down);
    state = firstKey(state, down);
    state = firstKey(state, enter); // custom -> name
    for (const c of Array.from("Bad Name")) state = firstKey(state, ch(c));
    state = firstKey(state, enter); // error
    const lines = view(state, 40, 24);
    for (const line of lines) expect(displayWidth(line)).toBeLessThanOrEqual(40);
    expect(lines.join("\n")).toContain("Invalid server name");
  });

  it("shows a confirm summary with command, args, roles and cache", () => {
    let state = addState();
    state = firstKey(state, enter); // choose brave -> name
    state = firstKey(state, enter); // name -> roles
    state = firstKey(state, enter); // roles -> cache
    state = firstKey(state, enter); // cache -> confirm
    expect(state.screen).toMatchObject({ kind: "wizard", step: "confirm" });
    const text = view(state, 100, 24).join("\n");
    expect(text).toContain("Save server 'brave'?");
    expect(text).toContain("Command:");
    expect(text).toContain("npx");
    expect(text).toContain("Args:");
    expect(text).toContain("-y, @brave/brave-search-mcp-server@2.2.0, --transport, stdio");
    expect(text).toContain("Roles:");
    expect(text).toContain("all roles");
    expect(text).toContain("Cache:");
    expect(text).toContain("on");
  });
});

describe("console test, delete, roles and offer views", () => {
  it("shows a spinner while a probe runs and results afterwards", () => {
    const state0 = initialConsoleState([SERVERS[0]!], ["coder"]);
    const running = firstKey(state0, ch("t"));
    const runningText = view(running).join("\n");
    expect(runningText).toContain("Testing brave");
    expect(runningText).toContain("esc back");

    const okState = withProbeResult(running, "brave", {
      ok: true,
      tools: [{ name: "search", description: "Fake search" }],
      ms: 42,
    });
    const okText = view(okState).join("\n");
    expect(okText).toContain("✓");
    expect(okText).toContain("brave ok in 42 ms");
    expect(okText).toContain("search");
    expect(okText).toContain("Fake search");
    expect(okText).toContain("r retest");

    const badState = withProbeResult(running, "brave", {
      ok: false,
      stage: "initialize",
      message: "handshake failed",
      stderrTail: "boom\nsecond line",
    });
    const badText = view(badState).join("\n");
    expect(badText).toContain("✗");
    expect(badText).toContain("initialize");
    expect(badText).toContain("handshake failed");
    expect(badText).toContain("boom");
    expect(badText).toContain("second line");
  });

  it("shows the delete confirmation and the roles checkboxes", () => {
    const state0 = initialConsoleState([SERVERS[0]!], ["coder", "explorer"]);
    const del = firstKey(state0, ch("d"));
    const delText = view(del).join("\n");
    expect(delText).toContain("Delete server 'brave'?");
    expect(delText).toContain("y delete");
    expect(delText).toContain("esc cancel");

    const roles = firstKey(state0, ch("r"));
    const rolesText = view(roles).join("\n");
    expect(rolesText).toContain("Roles · brave");
    expect(rolesText).toContain("[x] coder");
    expect(rolesText).toContain("[x] explorer");
  });

  it("shows the saved offer to test", () => {
    const state: ConsoleState = {
      ...initialConsoleState([SERVERS[0]!], ["coder"]),
      screen: { kind: "offer", serverName: "brave" },
    };
    const text = view(state).join("\n");
    expect(text).toContain("Saved server 'brave'");
    expect(text).toContain("t test");
  });

  it("handles tiny heights and widths without exceeding them", () => {
    const state = initialConsoleState(SERVERS, ["coder", "explorer"]);
    expect(renderConsoleView({ state, width: 80, height: 0, color: false })).toEqual([]);
    const height1 = renderConsoleView({ state, width: 80, height: 1, color: false });
    expect(height1.length).toBe(1);
    const height2 = renderConsoleView({ state, width: 80, height: 2, color: false });
    expect(height2.length).toBe(2);
    const narrow = renderConsoleView({ state, width: 12, height: 8, color: false });
    expect(narrow.length).toBe(8);
    for (const line of narrow) expect(displayWidth(line)).toBeLessThanOrEqual(12);
  });

  it("esc from the key picker returns to the list view", () => {
    const state0 = initialConsoleState([SERVERS[0]!], ["coder"]);
    const keyPick = firstKey(state0, ch("k"));
    const back = firstKey(keyPick, escape);
    expect(back.screen).toEqual({ kind: "list" });
    expect(view(back).join("\n")).toContain("Helper MCP servers");
  });
});
