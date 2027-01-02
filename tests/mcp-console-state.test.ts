import { describe, expect, it } from "vitest";
import type { ServerEntry } from "../src/helper-mcp/config-edit.js";
import { findPreset } from "../src/helper-mcp/presets.js";
import {
  initialConsoleState,
  reduce,
  tickTest,
  withProbeResult,
  withServers,
  withStatus,
  type ConsoleContext,
  type ConsoleServer,
  type ConsoleState,
} from "../src/mcp-console-state.js";
import type { Key } from "../src/watch-state.js";

const enter: Key = { name: "enter" };
const escape: Key = { name: "escape" };
const ctrlC: Key = { name: "ctrl-c" };
const down: Key = { name: "down" };
const up: Key = { name: "up" };
const space: Key = { name: "char", ch: " " };

const ch = (c: string): Key => ({ name: "char", ch: c });
const textKeys = (s: string): Key[] => Array.from(s).map(ch);
const paste = (s: string): Key => ({ name: "paste", text: s });

const unset: ConsoleContext = { keySet: () => false };
const allSet: ConsoleContext = { keySet: () => true };

function typeKeys(state: ConsoleState, s: string, ctx: ConsoleContext = unset): ConsoleState {
  let cur = state;
  for (const k of textKeys(s)) cur = reduce(cur, k, ctx).state;
  return cur;
}

function server(name: string, entry: ServerEntry, keys: ConsoleServer["keys"] = []): ConsoleServer {
  return { name, entry, keys };
}

/** Drive the add wizard from the list through the preset brave screens up to confirm. */
function braveAtConfirm(): ConsoleState {
  let s = initialConsoleState([], ["coder", "explorer"]);
  s = reduce(s, ch("a"), unset).state;
  s = reduce(s, enter, unset).state; // Brave Search preset
  s = reduce(s, enter, unset).state; // name (prefilled "brave")
  s = reduce(s, enter, unset).state; // roles (all ticked)
  s = reduce(s, enter, unset).state; // cache (default on)
  return s;
}

function braveAtKeyInput(): ConsoleState {
  const s = braveAtConfirm();
  return reduce(s, enter, unset).state;
}

function customAtCommand(): ConsoleState {
  let s = initialConsoleState([], ["coder", "explorer"]);
  s = reduce(s, ch("a"), unset).state;
  s = reduce(s, down, unset).state;
  s = reduce(s, down, unset).state;
  s = reduce(s, down, unset).state; // Custom command
  s = reduce(s, enter, unset).state;
  s = typeKeys(s, "ok-server");
  s = reduce(s, enter, unset).state;
  return s;
}

describe("console add flow", () => {
  it("with preset brave emits one save effect with the preset entry and moves to key entry", () => {
    let s = initialConsoleState([], ["coder", "explorer"]);
    let r = reduce(s, ch("a"), unset);
    expect(r.state.screen).toMatchObject({ kind: "wizard", flow: "add", step: "preset" });
    s = r.state;
    r = reduce(s, enter, unset);
    expect(r.state.screen).toMatchObject({ kind: "wizard", step: "name", name: "brave", presetId: "brave" });
    s = r.state;
    r = reduce(s, enter, unset);
    expect(r.state.screen).toMatchObject({ kind: "wizard", step: "roles" });
    s = r.state;
    r = reduce(s, enter, unset);
    expect(r.state.screen).toMatchObject({ kind: "wizard", step: "cache", cacheOn: true });
    s = r.state;
    r = reduce(s, enter, unset);
    expect(r.state.screen).toMatchObject({ kind: "wizard", step: "confirm" });
    s = r.state;
    r = reduce(s, enter, unset);

    const brave = findPreset("brave")!;
    const saves = r.effects.filter((e) => e.type === "save");
    expect(saves).toEqual([
      { type: "save", name: "brave", entry: brave.entry, replace: false },
    ]);
    expect(r.effects).toContainEqual({ type: "reload" });
    expect(r.state.screen).toMatchObject({
      kind: "key",
      phase: "input",
      keyName: "BRAVE_API_KEY",
      origin: "post-save",
      serverName: "brave",
    });
  });

  it("preset flow skips the command and env steps", () => {
    const s = braveAtKeyInput();
    expect(s.screen.kind).toBe("key");
  });

  it("rejects an invalid custom name and stays on the step with an error", () => {
    let s = initialConsoleState([], ["coder"]);
    s = reduce(s, ch("a"), unset).state;
    s = reduce(s, down, unset).state;
    s = reduce(s, down, unset).state;
    s = reduce(s, down, unset).state;
    s = reduce(s, enter, unset).state;
    expect(s.screen).toMatchObject({ kind: "wizard", flow: "add", step: "name" });
    if (s.screen.kind === "wizard") expect(s.screen.presetId).toBeUndefined();

    s = typeKeys(s, "Bad Name");
    const r = reduce(s, enter, unset);
    expect(r.effects).toEqual([]);
    expect(r.state.screen).toMatchObject({ kind: "wizard", step: "name" });
    if (r.state.screen.kind === "wizard") {
      expect(r.state.screen.error).toMatch(/Invalid server name/);
    }

    // The reserved name "harness" is rejected too.
    let h = initialConsoleState([], ["coder"]);
    h = reduce(h, ch("a"), unset).state;
    h = reduce(h, down, unset).state;
    h = reduce(h, down, unset).state;
    h = reduce(h, down, unset).state;
    h = reduce(h, enter, unset).state;
    h = typeKeys(h, "harness");
    const hr = reduce(h, enter, unset);
    expect(hr.effects).toEqual([]);
    expect(hr.state.screen).toMatchObject({ kind: "wizard", step: "name" });
  });

  it("rejects a duplicate custom name on add", () => {
    let s = initialConsoleState([server("taken", { command: "npx" })], ["coder"]);
    s = reduce(s, ch("a"), unset).state;
    s = reduce(s, down, unset).state;
    s = reduce(s, down, unset).state;
    s = reduce(s, down, unset).state;
    s = reduce(s, enter, unset).state;
    s = typeKeys(s, "taken");
    const r = reduce(s, enter, unset);
    expect(r.effects).toEqual([]);
    expect(r.state.screen).toMatchObject({ kind: "wizard", step: "name" });
    if (r.state.screen.kind === "wizard") {
      expect(r.state.screen.error).toMatch(/already exists/);
    }
  });

  it("rejects a command line with a pipe and stays on the command step", () => {
    let s = customAtCommand();
    expect(s.screen).toMatchObject({ kind: "wizard", step: "command" });
    s = typeKeys(s, "npx x | y");
    const r = reduce(s, enter, unset);
    expect(r.effects).toEqual([]);
    expect(r.state.screen).toMatchObject({ kind: "wizard", step: "command" });
    if (r.state.screen.kind === "wizard") {
      expect(r.state.screen.error).toMatch(/not supported/);
    }
  });

  it("parses a pasted command line and saves without roles when every role is ticked", () => {
    let s = customAtCommand();
    s = reduce(s, paste('npx -y pkg@1 --q "a b"'), unset).state;
    s = reduce(s, enter, unset).state;
    expect(s.screen).toMatchObject({
      kind: "wizard",
      step: "env",
      command: "npx",
      args: ["-y", "pkg@1", "--q", "a b"],
    });
    s = reduce(s, enter, unset).state; // empty env
    expect(s.screen).toMatchObject({ kind: "wizard", step: "roles" });
    if (s.screen.kind === "wizard") expect(s.screen.ticked).toEqual(["coder", "explorer"]);
    s = reduce(s, enter, unset).state; // all ticked; cache step skipped
    expect(s.screen).toMatchObject({ kind: "wizard", step: "confirm" });
    const r = reduce(s, enter, unset);
    const save = r.effects.find((e) => e.type === "save");
    expect(save).toEqual({
      type: "save",
      name: "ok-server",
      entry: { command: "npx", args: ["-y", "pkg@1", "--q", "a b"] },
      replace: false,
    });
    if (save && save.type === "save") {
      expect("roles" in save.entry).toBe(false);
      expect("env" in save.entry).toBe(false);
      expect("cache" in save.entry).toBe(false);
    }
    expect(r.state.screen).toEqual({ kind: "offer", serverName: "ok-server" });
  });

  it("saves the ticked role subset and offers cache when env is non-empty", () => {
    let s = customAtCommand();
    s = reduce(s, paste("npx -y pkg"), unset).state;
    s = reduce(s, enter, unset).state; // env
    s = typeKeys(s, "MY_KEY");
    s = reduce(s, enter, unset).state; // roles
    s = reduce(s, space, unset).state; // untick coder (cursor 0)
    s = reduce(s, enter, unset).state; // cache offered because env non-empty
    expect(s.screen).toMatchObject({ kind: "wizard", step: "cache", cacheOn: false });
    s = reduce(s, ch("y"), unset).state; // turn cache on
    s = reduce(s, enter, unset).state;
    const r = reduce(s, enter, allSet);
    const save = r.effects.find((e) => e.type === "save");
    expect(save).toEqual({
      type: "save",
      name: "ok-server",
      entry: {
        command: "npx",
        args: ["-y", "pkg"],
        env: ["MY_KEY"],
        roles: ["explorer"],
        cache: true,
      },
      replace: false,
    });
  });

  it("validates env names and rejects reserved names", () => {
    let s = customAtCommand();
    s = reduce(s, paste("npx -y pkg"), unset).state;
    s = reduce(s, enter, unset).state;
    s = typeKeys(s, "BAD-NAME");
    const bad = reduce(s, enter, unset);
    expect(bad.effects).toEqual([]);
    expect(bad.state.screen).toMatchObject({ kind: "wizard", step: "env" });
    if (bad.state.screen.kind === "wizard") expect(bad.state.screen.error).toMatch(/Invalid environment/);

    let r = customAtCommand();
    r = reduce(r, paste("npx -y pkg"), unset).state;
    r = reduce(r, enter, unset).state;
    r = typeKeys(r, "ANTHROPIC_API_KEY");
    const reserved = reduce(r, enter, unset);
    expect(reserved.effects).toEqual([]);
    expect(reserved.state.screen).toMatchObject({ kind: "wizard", step: "env" });
    if (reserved.state.screen.kind === "wizard") expect(reserved.state.screen.error).toMatch(/reserved/);
  });
});

describe("console key entry", () => {
  it("submits the masked value once, drops it from state and offers to test", () => {
    let s = braveAtKeyInput();
    expect(s.screen).toMatchObject({ kind: "key", phase: "input", keyName: "BRAVE_API_KEY" });
    s = typeKeys(s, "s3cr3t");
    const r = reduce(s, enter, unset);
    expect(r.effects).toEqual([
      { type: "setKey", name: "BRAVE_API_KEY", value: "s3cr3t" },
      { type: "reload" },
    ]);
    expect(r.state.screen).toEqual({ kind: "offer", serverName: "brave" });
    expect(JSON.stringify(r.state)).not.toContain("s3cr3t");

    const t = reduce(r.state, ch("t"), unset);
    expect(t.effects).toEqual([{ type: "probe", name: "brave" }]);
    expect(t.state.screen).toMatchObject({ kind: "test", serverName: "brave", phase: "running" });
  });

  it("walks through each missing key after saving and skips keys already set", () => {
    // Two missing keys: A and B; a third listed key is already set.
    let s = customAtCommand();
    s = reduce(s, paste("npx -y pkg"), unset).state;
    s = reduce(s, enter, unset).state;
    s = typeKeys(s, "A, B, ALREADY");
    s = reduce(s, enter, unset).state; // roles
    s = reduce(s, enter, unset).state; // cache
    s = reduce(s, enter, unset).state; // confirm
    const ctx: ConsoleContext = { keySet: (n) => n === "ALREADY" };
    const saved = reduce(s, enter, ctx);
    expect(saved.state.screen).toMatchObject({
      kind: "key",
      phase: "input",
      keyName: "A",
      origin: "post-save",
    });
    let x = typeKeys(saved.state, "va");
    const first = reduce(x, enter, ctx);
    expect(first.effects).toEqual([
      { type: "setKey", name: "A", value: "va" },
      { type: "reload" },
    ]);
    expect(first.state.screen).toMatchObject({ kind: "key", phase: "input", keyName: "B" });
    x = typeKeys(first.state, "vb");
    const second = reduce(x, enter, ctx);
    expect(second.effects).toEqual([
      { type: "setKey", name: "B", value: "vb" },
      { type: "reload" },
    ]);
    expect(second.state.screen).toEqual({ kind: "offer", serverName: "ok-server" });
    expect(JSON.stringify(first.state)).not.toContain("va");
    expect(JSON.stringify(second.state)).not.toContain("vb");
  });

  it("rejects an empty key value and keeps the input step", () => {
    const s = braveAtKeyInput();
    const r = reduce(s, enter, unset);
    expect(r.effects).toEqual([]);
    expect(r.state.screen).toMatchObject({ kind: "key", phase: "input", keyName: "BRAVE_API_KEY" });
    if (r.state.screen.kind === "key") expect(r.state.screen.error).toMatch(/empty/);
  });

  it("k on the list picks one of the server's key names and submits a value", () => {
    const s0 = initialConsoleState([server("brave", { command: "npx", env: ["A", "B"] })], ["coder"]);
    let s = reduce(s0, ch("k"), unset).state;
    expect(s.screen).toMatchObject({ kind: "key", phase: "pick", names: ["A", "B"], pickIndex: 0 });
    s = reduce(s, down, unset).state;
    s = reduce(s, enter, unset).state;
    expect(s.screen).toMatchObject({ kind: "key", phase: "input", keyName: "B" });
    s = reduce(s, paste("val-123"), unset).state;
    const back = reduce(s, escape, unset);
    expect(back.effects).toEqual([]);
    expect(back.state.screen).toMatchObject({ kind: "key", phase: "pick" });
    expect(JSON.stringify(back.state)).not.toContain("val-123");

    const r = reduce(s, enter, unset);
    expect(r.effects).toEqual([
      { type: "setKey", name: "B", value: "val-123" },
      { type: "reload" },
    ]);
    expect(r.state.screen).toEqual({ kind: "list" });
    expect(JSON.stringify(r.state)).not.toContain("val-123");
  });
});

describe("console navigation and back", () => {
  it("Esc on the first add step returns to the list; Esc inside the wizard goes back one step", () => {
    let s = initialConsoleState([], ["coder"]);
    s = reduce(s, ch("a"), unset).state;
    let r = reduce(s, escape, unset);
    expect(r.state.screen).toEqual({ kind: "list" });
    expect(r.effects).toEqual([]);

    s = reduce(r.state, ch("a"), unset).state;
    s = reduce(s, enter, unset).state; // name
    r = reduce(s, escape, unset);
    expect(r.state.screen).toMatchObject({ kind: "wizard", step: "preset" });
    expect(r.effects).toEqual([]);
  });

  it("Esc on the first edit step returns to the list", () => {
    const s0 = initialConsoleState([server("brave", { command: "npx" })], ["coder"]);
    let s = reduce(s0, ch("e"), unset).state;
    expect(s.screen).toMatchObject({ kind: "wizard", flow: "edit", step: "name" });
    const r = reduce(s, escape, unset);
    expect(r.state.screen).toEqual({ kind: "list" });
  });

  it("Ctrl-C mid-wizard emits only quit and never saves", () => {
    let s = customAtCommand();
    s = typeKeys(s, "npx x");
    const r = reduce(s, ctrlC, unset);
    expect(r.effects).toEqual([{ type: "quit" }]);
  });

  it("Ctrl-C during key entry emits only quit and drops the typed value", () => {
    let s = braveAtKeyInput();
    s = typeKeys(s, "topsecret");
    const r = reduce(s, ctrlC, unset);
    expect(r.effects).toEqual([{ type: "quit" }]);
    expect(JSON.stringify(r.state)).not.toContain("topsecret");
  });

  it("Ctrl-C on the confirm step emits only quit", () => {
    const s = braveAtConfirm();
    const r = reduce(s, ctrlC, unset);
    expect(r.effects).toEqual([{ type: "quit" }]);
  });

  it("q on the list quits and arrows or j move the selection", () => {
    const s0 = initialConsoleState(
      [server("a", { command: "x" }), server("b", { command: "x" })],
      ["coder"],
    );
    let r = reduce(s0, down, unset);
    expect(r.state.selected).toBe("b");
    r = reduce(r.state, up, unset);
    expect(r.state.selected).toBe("a");
    r = reduce(r.state, ch("j"), unset);
    expect(r.state.selected).toBe("b");
    expect(reduce(r.state, ch("q"), unset).effects).toEqual([{ type: "quit" }]);
  });
});

describe("console edit, roles and delete", () => {
  it("edit flow is prefilled and saves with replace", () => {
    const entry: ServerEntry = {
      command: "npx",
      args: ["-y", "pkg"],
      env: ["KEY"],
      roles: ["explorer"],
      cache: true,
    };
    const s0 = initialConsoleState(
      [server("pkg", entry, [{ name: "KEY", set: true, source: "store" }])],
      ["coder", "explorer"],
    );
    let s = reduce(s0, ch("e"), unset).state;
    expect(s.screen).toMatchObject({
      kind: "wizard",
      flow: "edit",
      step: "name",
      name: "pkg",
      originalName: "pkg",
    });
    s = reduce(s, enter, unset).state;
    expect(s.screen).toMatchObject({ kind: "wizard", step: "command", commandText: "npx -y pkg" });
    s = reduce(s, enter, unset).state;
    expect(s.screen).toMatchObject({ kind: "wizard", step: "env", envText: "KEY" });
    s = reduce(s, enter, unset).state;
    expect(s.screen).toMatchObject({ kind: "wizard", step: "roles", ticked: ["explorer"] });
    s = reduce(s, enter, unset).state;
    expect(s.screen).toMatchObject({ kind: "wizard", step: "cache", cacheOn: true });
    s = reduce(s, enter, unset).state;
    expect(s.screen).toMatchObject({ kind: "wizard", step: "confirm" });
    const r = reduce(s, enter, allSet);
    expect(r.effects.filter((e) => e.type === "save")).toEqual([
      { type: "save", name: "pkg", entry, replace: true },
    ]);
    expect(r.state.screen).toEqual({ kind: "offer", serverName: "pkg" });
  });

  it("list roles screen sets roles to undefined when all are ticked", () => {
    const s0 = initialConsoleState([server("brave", { command: "npx" })], ["coder", "explorer"]);
    const s = reduce(s0, ch("r"), unset).state;
    expect(s.screen).toMatchObject({ kind: "roles", serverName: "brave", ticked: ["coder", "explorer"] });
    const r = reduce(s, enter, unset);
    expect(r.effects).toEqual([
      { type: "setRoles", name: "brave", roles: undefined },
      { type: "reload" },
    ]);
    expect(r.state.screen).toEqual({ kind: "list" });
  });

  it("list roles screen toggles with space and saves the ticked subset", () => {
    const s0 = initialConsoleState([server("brave", { command: "npx" })], ["coder", "explorer"]);
    let s = reduce(s0, ch("r"), unset).state;
    s = reduce(s, space, unset).state; // untick coder
    s = reduce(s, down, unset).state; // move to explorer
    s = reduce(s, down, unset).state; // clamped at end
    const r = reduce(s, enter, unset);
    expect(r.effects).toEqual([
      { type: "setRoles", name: "brave", roles: ["explorer"] },
      { type: "reload" },
    ]);
  });

  it("delete needs y", () => {
    const s0 = initialConsoleState(
      [server("brave", { command: "npx" }), server("other", { command: "x" })],
      ["coder"],
    );
    let s = reduce(s0, ch("d"), unset).state;
    expect(s.screen).toEqual({ kind: "delete", serverName: "brave" });
    for (const k of [enter, escape, ch("n")]) {
      const r = reduce(s, k, unset);
      expect(r.effects).toEqual([]);
      expect(r.state.screen).toEqual({ kind: "list" });
    }
    const r = reduce(s, ch("y"), unset);
    expect(r.effects).toEqual([
      { type: "remove", name: "brave" },
      { type: "reload" },
    ]);
    expect(r.state.screen).toEqual({ kind: "list" });
    expect(r.state.selected).toBe("other");
  });

  it("t on the list starts a probe; results apply, r retests and esc returns", () => {
    const s0 = initialConsoleState([server("brave", { command: "npx" })], ["coder"]);
    const r = reduce(s0, ch("t"), unset);
    expect(r.effects).toEqual([{ type: "probe", name: "brave" }]);
    expect(r.state.screen).toMatchObject({ kind: "test", serverName: "brave", phase: "running" });

    const ticked = tickTest(r.state);
    expect(ticked.screen).toMatchObject({ kind: "test", frame: 1 });
    expect(tickTest(s0)).toBe(s0);

    const done = withProbeResult(ticked, "brave", { ok: true, tools: [{ name: "search" }], ms: 12 });
    expect(done.screen).toMatchObject({ kind: "test", phase: "result" });
    // A result for another server or after leaving the test screen is ignored.
    expect(withProbeResult(ticked, "other", { ok: true, tools: [], ms: 1 })).toBe(ticked);

    const again = reduce(done, ch("r"), unset);
    expect(again.effects).toEqual([{ type: "probe", name: "brave" }]);
    expect(again.state.screen).toMatchObject({ kind: "test", phase: "running" });

    const back = reduce(done, escape, unset);
    expect(back.state.screen).toEqual({ kind: "list" });
    expect(back.effects).toEqual([]);
  });
});

describe("console helpers", () => {
  it("withServers keeps a valid selection and drops a missing one", () => {
    const a = server("a", { command: "x" });
    const b = server("b", { command: "x" });
    const s0 = initialConsoleState([a, b], ["coder"]);
    const moved = reduce(s0, down, unset).state;
    expect(moved.selected).toBe("b");
    expect(withServers(moved, [a, b]).selected).toBe("b");
    expect(withServers(moved, [a]).selected).toBe("a");
    expect(withServers(moved, [], ["x"]).selected).toBeUndefined();
    expect(withStatus(moved, "error", "boom").status).toEqual({ kind: "error", text: "boom" });
  });

  it("a key press clears the status line", () => {
    const s0 = initialConsoleState([], ["coder"]);
    const errored = withStatus(s0, "error", "Invalid config");
    expect(errored.status).toEqual({ kind: "error", text: "Invalid config" });
    const after = reduce(errored, ch("a"), unset).state;
    expect(after.status).toBeUndefined();
  });

  it("k on a server with no keys shows a status message", () => {
    const s0 = initialConsoleState([server("bare", { command: "npx" })], ["coder"]);
    const r = reduce(s0, ch("k"), unset);
    expect(r.effects).toEqual([]);
    expect(r.state.screen).toEqual({ kind: "list" });
    expect(r.state.status?.text).toMatch(/no keys/);
  });
});

describe("console legacy server names", () => {
  it("edit flow retains existing legacy names and saves with replace", () => {
    for (const name of [
      "Legacy.Server",
      "harness",
      "HARNESS",
      "  Padded.Legacy  ",
      "foo..bar",
      "team/server",
      "constructor",
    ]) {
      const entry: ServerEntry = { command: "npx", roles: ["coder"] };
      let s = initialConsoleState([server(name, entry)], ["coder", "explorer"]);
      const r0 = reduce(s, ch("e"), unset);
      expect(r0.state.screen).toMatchObject({
        kind: "wizard",
        flow: "edit",
        step: "name",
        name,
        originalName: name,
      });
      s = reduce(r0.state, enter, unset).state;
      expect(s.screen).toMatchObject({ kind: "wizard", step: "command" });
      s = reduce(s, enter, unset).state; // command -> env
      expect(s.screen).toMatchObject({ kind: "wizard", step: "env" });
      s = reduce(s, enter, unset).state; // env -> roles
      expect(s.screen).toMatchObject({ kind: "wizard", step: "roles" });
      s = reduce(s, enter, unset).state; // roles -> confirm
      expect(s.screen).toMatchObject({ kind: "wizard", step: "confirm" });
      const done = reduce(s, enter, allSet);
      expect(done.effects).toEqual([
        { type: "save", name, entry, replace: true },
        { type: "reload" },
      ]);
      expect(done.state.screen).toEqual({ kind: "offer", serverName: name });
    }
  });

  it("edit flow still rejects a new invalid name while keeping legacy original", () => {
    let s = reduce(
      initialConsoleState([server("Legacy.Server", { command: "npx" })], ["coder"]),
      ch("e"),
      unset,
    ).state;
    s = typeKeys(s, "x");
    const r = reduce(s, enter, unset);
    expect(r.effects).toEqual([]);
    expect(r.state.screen).toMatchObject({ kind: "wizard", step: "name" });
    if (r.state.screen.kind === "wizard") expect(r.state.screen.error).toMatch(/Invalid server name/);
  });

  it("roles and delete screens emit effects for legacy names", () => {
    const s0 = initialConsoleState(
      [
        server("Legacy.Server", { command: "npx" }),
        server("harness", { command: "node" }),
      ],
      ["coder"],
    );
    const roles = reduce(s0, ch("r"), unset);
    let s = roles.state;
    expect(s.screen).toMatchObject({ kind: "roles", serverName: "Legacy.Server" });
    const roleResult = reduce(s, enter, unset);
    expect(roleResult.effects).toEqual([
      { type: "setRoles", name: "Legacy.Server", roles: undefined },
      { type: "reload" },
    ]);

    s = reduce(s0, down, unset).state;
    expect(s.selected).toBe("harness");
    const delScreen = reduce(s, ch("d"), unset).state;
    expect(delScreen.screen).toEqual({ kind: "delete", serverName: "harness" });
    const del = reduce(delScreen, ch("y"), unset);
    expect(del.effects).toEqual([
      { type: "remove", name: "harness" },
      { type: "reload" },
    ]);
  });
});
