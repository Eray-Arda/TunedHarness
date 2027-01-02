import { describe, expect, it } from "vitest";
import { clearSetupSecrets, receiveSetup } from "../src/setup/state.js";
import { ALL_SCREENS, configured, CTRL_C, DOWN, Driver, ENTER, ESC, FLASH, GLM, LIST, ON_SCREEN, setupData, UP } from "./setup-fixtures.js";

const allNew = (model: unknown) => {
  const c = { kind: "new", model };
  return { coder: c, explorer: c, reviewer: c };
};
const saveOf = (d: Driver) => {
  const e = d.send(ENTER).find((x) => x.type === "save");
  return e?.type === "save" ? e.answers : undefined;
};

describe("first screen", () => {
  it("a new computer starts on the picker, a configured one on Save", () => {
    expect(new Driver(setupData()).state.screen).toBe("picker");
    const d = new Driver(configured());
    expect(d.state.screen).toBe("page");
    expect(d.effects).toEqual([{ type: "listSaved", id: expect.any(Number), name: "flash" }]);
    expect(saveOf(d)).toEqual({
      roles: { coder: { kind: "saved", name: "flash" }, explorer: { kind: "saved", name: "flash" }, reviewer: { kind: "saved", name: "flash" } },
      search: true, mode: "autonomous",
    });
  });

  it("a saved model without a working key brings the picker back", () => {
    const data = configured();
    data.saved.flash!.usable = false;
    const d = new Driver(data);
    expect(d.state.screen).toBe("picker");
    expect(d.effects).toEqual([]);
  });
});

describe("choosing a provider", () => {
  it("Flash 1214 fills every role after the list arrives, and one test starts for it", () => {
    const d = ON_SCREEN.loading();
    const provider = { id: "openrouter", key: { from: "typed", value: "sk-abc" } };
    expect(d.effects.at(-1)).toEqual({ type: "list", id: expect.any(Number), provider });
    d.models();
    expect(d.state.screen).toBe("page");
    expect(d.effects.at(-1)).toEqual({ type: "test", id: expect.any(Number), provider, model: FLASH });
    expect(saveOf(d)).toEqual({ provider, roles: allNew(FLASH), search: true, mode: "autonomous" });
  });

  it("no DeepSeek Flash opens the list once and the choice fills every role", () => {
    const d = ON_SCREEN.loading().models([GLM]);
    expect(d.state.screen).toBe("models");
    expect(d.send(ENTER)).toEqual([expect.objectContaining({ type: "test", model: GLM })]);
    expect(d.state.screen).toBe("page");
    expect(saveOf(d)?.roles).toEqual(allNew(GLM));
  });

  it("Claude needs no key and no list: one choice of its three names fills every role", () => {
    const d = new Driver(setupData()).pick("claude");
    expect(d.state.screen).toBe("models");
    d.send("opus", ENTER);
    expect(saveOf(d)).toMatchObject({ provider: { id: "claude", key: { from: "login" } }, roles: allNew({ id: "opus" }) });
  });

  it("a saved key skips the key screen; one from the environment is offered first", () => {
    const saved = new Driver(setupData({ keys: { openrouter: "saved" } })).pick("openrouter");
    expect(saved.effects.at(-1)).toMatchObject({ type: "list", provider: { key: { from: "saved" } } });
    const env = new Driver(setupData({ keys: { openrouter: "env" } })).pick("openrouter");
    expect(env.state.screen).toBe("key");
    expect(env.send(ENTER)).toEqual([expect.objectContaining({ type: "list", provider: { id: "openrouter", key: { from: "env" } } })]);
    const typed = new Driver(setupData({ keys: { openrouter: "env" } })).pick("openrouter");
    expect(typed.send("sk-x", ENTER)).toEqual([expect.objectContaining({ provider: { id: "openrouter", key: { from: "typed", value: "sk-x" } } })]);
  });

  it("an empty key asks for one instead of going on", () => {
    const d = ON_SCREEN.key();
    expect(d.send(ENTER)).toEqual([]);
    expect(d.state.screen).toBe("key");
    expect(d.state.keyForm.error).toBeTruthy();
  });

  it("a key pasted with a trailing newline is kept clean and saves nothing", () => {
    const d = ON_SCREEN.key();
    expect(d.send("\x1b[200~sk-abc\n\x1b[201~\r\r")).toEqual([
      expect.objectContaining({ type: "list", provider: { id: "openrouter", key: { from: "typed", value: "sk-abc" } } }),
    ]);
    expect(d.state.screen).toBe("loading");
  });

  it("keys typed after a screen change in the same chunk are dropped", () => {
    const d = new Driver(setupData());
    d.send(`${ENTER}secret${ENTER}`);
    expect(d.state.screen).toBe("key");
    expect(d.state.keyForm.text).toBe("");
  });
});

describe("a custom server", () => {
  it("takes a found address, and asks for no key", () => {
    const d = ON_SCREEN.address();
    d.receive({ type: "local", id: d.id("findLocal"), addresses: ["http://127.0.0.1:11434"] });
    expect(d.send(ENTER)).toEqual([expect.objectContaining({
      type: "list", provider: { id: "custom", baseUrl: "http://127.0.0.1:11434", key: { from: "none" } },
    })]);
  });

  it("takes a typed address, and says what is wrong with a bad one", () => {
    const d = ON_SCREEN.address();
    d.send("ftp://x", ENTER);
    expect(d.state.screen).toBe("address");
    expect(d.state.address.error).toContain("http");
    for (let i = 0; i < 7; i++) d.send("\x7f");
    expect(d.send("box.local:8080/v1", ENTER)).toEqual([expect.objectContaining({
      provider: { id: "custom", baseUrl: "http://box.local:8080", key: { from: "none" } },
    })]);
  });

  it("reuses the key of a saved model on the same address", () => {
    const d = new Driver(setupData({
      saved: { box: { profile: { backend: "custom", model: "m", baseUrl: "https://box.example", tokenEnv: "BOX_KEY" }, usable: true } },
    })).pick("custom");
    expect(d.send("https://box.example", ENTER)).toEqual([expect.objectContaining({
      provider: { id: "custom", baseUrl: "https://box.example", tokenEnv: "BOX_KEY", key: { from: "saved" } },
    })]);
  });

  it("typing a model name is offered only for a custom server with no list", () => {
    const d = ON_SCREEN.address();
    d.send("localhost:9000", ENTER);
    d.listFails("HTTP 404");
    expect(d.choices()).toContain("type");
    d.send(...d.to("type"), ENTER);
    expect(d.state.screen).toBe("models");
    d.send("my-model", ENTER);
    expect(saveOf(d)).toMatchObject({ provider: { id: "custom", baseUrl: "http://localhost:9000" }, roles: allNew({ id: "my-model" }) });
    expect(ON_SCREEN.loading().listFails().choices()).not.toContain("type");
  });
});

describe("a list that fails or comes late", () => {
  it("shows the reason with Retry, and saved models can still be chosen", () => {
    const d = new Driver(configured()).row(0);
    d.send(ENTER);
    d.pick("openrouter").send("sk-abc", ENTER);
    d.listFails("HTTP 401");
    expect(d.state.draft?.message).toBe("HTTP 401");
    expect(d.choices()).toEqual(["retry", "key", "saved"]);
    expect(d.send(ENTER)).toEqual([expect.objectContaining({ type: "list" })]);
    d.listFails();
    d.send(...d.to("saved"), ENTER);
    expect(d.state.screen).toBe("models");
    d.send(ENTER);
    expect(d.state.screen).toBe("page");
    expect(saveOf(d)).toMatchObject({ roles: { coder: { kind: "saved", name: "flash" } } });
  });

  it("Esc while the list loads or has failed goes back to the key, where another one can be typed", () => {
    for (const d of [ON_SCREEN.loading(), ON_SCREEN.loading().listFails()]) {
      d.send(ESC);
      expect(d.state.screen).toBe("key");
      expect(d.send("sk-2", ENTER)).toEqual([expect.objectContaining({
        type: "list", provider: { id: "openrouter", key: { from: "typed", value: "sk-2" } },
      })]);
    }
  });

  it("a list with nothing usable counts as failed", () => {
    expect(ON_SCREEN.loading().models([]).choices()).toContain("retry");
  });

  it("a list for an older request id changes nothing", () => {
    const d = ON_SCREEN.loading();
    const old = d.id("list");
    expect(d.send(ESC)).toEqual([{ type: "cancel", id: old }]);
    d.send(ESC);
    d.pick("opencode-go").send("other", ENTER);
    const before = d.state;
    expect(receiveSetup(before, { type: "models", id: old, result: { ok: true, models: LIST } }, d.data).state).toBe(before);
    expect(receiveSetup(before, { type: "tested", id: 999, result: { steps: [] } }, d.data).state).toBe(before);
  });
});

describe("the key test", () => {
  it("a passing test says so; other failures stay on the page, where Save still works", () => {
    const ok = ON_SCREEN.page();
    ok.receive({ type: "tested", id: ok.id("test"), result: { steps: [{ step: "key", ok: true }] } });
    expect(ok.state.catalogs[0]?.test).toMatchObject({ state: "ok" });
    const bad = ON_SCREEN.page();
    bad.receive({ type: "tested", id: bad.id("test"), result: { steps: [{ step: "key", ok: true }, { step: "model", ok: false, detail: "HTTP 402" }] } });
    expect(bad.state.screen).toBe("page");
    expect(bad.state.catalogs[0]?.test).toMatchObject({ state: "failed", message: "HTTP 402" });
    expect(saveOf(bad)?.roles).toEqual(allNew(FLASH));
  });

  it("a refused key returns to the key screen with the message; Esc still allows saving", () => {
    const d = ON_SCREEN.page();
    d.receive({ type: "tested", id: d.id("test"), result: { steps: [{ step: "key", ok: false, detail: "HTTP 401" }] } });
    expect(d.state.screen).toBe("key");
    expect(d.state.keyForm).toMatchObject({ text: "", error: "HTTP 401" });
    d.send(ESC);
    expect(d.state.screen).toBe("page");
    expect(saveOf(d)).toBeDefined();
  });

  it("a test that ends while Save runs, or after it, changes no screen but is remembered", () => {
    const d = ON_SCREEN.page();
    d.send(ENTER);
    d.receive({ type: "tested", id: d.id("test"), result: { steps: [{ step: "key", ok: false }] } });
    expect(d.state.screen).toBe("page");
    expect(d.state.catalogs[0]?.test?.state).toBe("failed");
    const done = ON_SCREEN.done();
    done.receive({ type: "tested", id: done.id("test"), result: { steps: [{ step: "key", ok: true }] } });
    expect(done.state.screen).toBe("done");
    expect(done.state.catalogs[0]?.test?.state).toBe("ok");
  });
});

describe("the page", () => {
  it("changing one role asks about the others; No changes only that role, Yes changes all", () => {
    const no = ON_SCREEN.forAll();
    expect(no.state.screen).toBe("forAll");
    no.send(DOWN, ENTER);
    expect(saveOf(no.row(6))?.roles).toEqual({ ...allNew(FLASH), coder: { kind: "new", model: GLM } });
    const yes = ON_SCREEN.forAll();
    yes.send(ENTER);
    expect(saveOf(yes.row(6))?.roles).toEqual(allNew(GLM));
  });

  it("a saved model missing from the fresh list marks its row and moves the cursor there", () => {
    const d = new Driver(configured());
    d.receive({ type: "models", id: d.id("listSaved"), result: { ok: true, models: [GLM] } });
    expect(d.gone()).toEqual(["coder", "explorer", "reviewer"]);
    expect(d.state.page).toBe(1);
    const fine = new Driver(configured());
    fine.receive({ type: "models", id: fine.id("listSaved"), result: { ok: true, models: LIST } });
    expect(fine.gone()).toEqual([]);
    const offline = new Driver(configured());
    offline.receive({ type: "models", id: offline.id("listSaved"), result: { ok: false, message: "no network" } });
    expect(offline.gone()).toEqual([]);
  });

  it("a new model from the saved provider's own list keeps its key", () => {
    const d = new Driver(configured({ newRepo: false }));
    d.receive({ type: "models", id: d.id("listSaved"), result: { ok: true, models: LIST } });
    d.row(3).send(ENTER);
    d.send("glm", ENTER);
    d.send(DOWN, ENTER);
    expect(saveOf(d.row(6))).toEqual({
      provider: { id: "opencode-go", key: { from: "saved" } }, roles: { reviewer: { kind: "new", model: GLM } },
    });
  });

  it("Save on an existing repo carries only the changed rows", () => {
    expect(saveOf(new Driver(configured({ newRepo: false })))).toEqual({ roles: {} });
    const d = new Driver(configured({ newRepo: false })).row(4);
    d.send(ENTER, DOWN, ENTER, DOWN);
    expect(saveOf(d)).toEqual({ roles: {}, search: false, mode: "supervised" });
  });

  it("entering a lost key again for the same model changes no role but carries the key", () => {
    const data = configured({ newRepo: false, keys: {} });
    data.saved.flash!.usable = false;
    const d = new Driver(data).pick("opencode-go");
    d.send("sk-new", ENTER);
    expect(saveOf(d.models([FLASH]))).toEqual({
      provider: { id: "opencode-go", key: { from: "typed", value: "sk-new" } }, roles: {},
    });
  });

  it("Save asks for a model when a role has none", () => {
    const d = ON_SCREEN.loading().models([GLM]);
    d.send(ESC);
    expect(d.state.screen).toBe("page");
    expect(saveOf(d)).toBeUndefined();
    expect(d.state.notice).toContain("coder");
  });

  it("a second Enter while saving does not save twice", () => {
    const d = ON_SCREEN.page();
    d.send(ENTER);
    expect(d.send(ENTER)).toEqual([]);
  });

  it("choosing another provider and going back keeps the page as it was", () => {
    const d = ON_SCREEN.page().row(0);
    d.send(ENTER);
    d.pick("opencode-go").send(ESC, ESC);
    expect(d.state.screen).toBe("page");
    expect(saveOf(d.row(6))).toMatchObject({ provider: { id: "openrouter" }, roles: allNew(FLASH) });
  });
});

describe("changing the provider on the page", () => {
  it("drops the other provider's new models, also when the model list is left with Esc", () => {
    const d = ON_SCREEN.page().row(0);
    d.send(ENTER);
    d.pick("claude").send(ESC);
    expect(d.state.screen).toBe("page");
    expect(d.state.catalogs[0]?.provider.id).toBe("claude");
    expect(saveOf(d.row(6))).toBeUndefined();
    expect(d.state.notice).toContain("coder");
    d.row(1).send(ENTER);
    d.send("sonnet", ENTER);
    d.send(DOWN, ENTER);
    expect(saveOf(d.row(6))).toBeUndefined();
    expect(d.state.notice).toContain("explorer");
  });

  it("gives a role its saved model back", () => {
    const d = new Driver(configured({ newRepo: false }));
    d.receive({ type: "models", id: d.id("listSaved"), result: { ok: true, models: LIST } });
    d.row(3).send(ENTER);
    d.send("glm", ENTER);
    d.send(DOWN, ENTER);
    d.row(0).send(ENTER);
    d.pick("claude").send(ESC);
    expect(saveOf(d.row(6))).toEqual({ roles: {} });
  });

  it("another key for the same provider keeps the chosen models", () => {
    const d = ON_SCREEN.loading().models([GLM]);
    d.send(ENTER);
    d.receive({ type: "tested", id: d.id("test"), result: { steps: [{ step: "key", ok: false, detail: "HTTP 401" }] } });
    d.send("sk-new", ENTER);
    d.models([GLM]).send(ESC);
    expect(saveOf(d)).toMatchObject({ provider: { key: { value: "sk-new" } }, roles: allNew(GLM) });
  });
});

describe("leaving", () => {
  it.each(ALL_SCREENS)("Esc and Ctrl+C on %s emit no save", (screen) => {
    const d = ON_SCREEN[screen]();
    d.effects = [];
    for (let i = 0; i < 6 && !d.effects.some((e) => e.type === "quit"); i++) d.send(ESC);
    expect(d.effects.some((e) => e.type === "quit")).toBe(true);
    expect(d.effects.some((e) => e.type === "save")).toBe(false);
    expect(ON_SCREEN[screen]().send(CTRL_C)).toEqual([{ type: "quit" }]);
  });

  it("clearSetupSecrets removes the typed key from everywhere", () => {
    for (const screen of ALL_SCREENS) {
      const d = ON_SCREEN[screen]();
      if (screen === "key") d.send("sk-abc");
      expect(JSON.stringify(clearSetupSecrets(d.state))).not.toContain("sk-abc");
    }
  });

  it("moving past the ends of a list stays inside it", () => {
    const d = new Driver(setupData());
    d.send(UP);
    expect(d.state.picker).toBe(0);
    d.send(...Array.from({ length: 40 }, () => DOWN));
    expect(d.state.picker).toBe(d.data.providers.length - 1);
  });
});
