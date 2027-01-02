import type { ListedModel } from "../src/model-check.js";
import { PROVIDERS } from "../src/providers.js";
import { goneRoles, initSetup, loadingChoices, receiveSetup, reduceKeys, type SetupState } from "../src/setup/state.js";
import type { SetupData, SetupEffect, SetupEvent, SetupScreen } from "../src/setup/types.js";
import { createKeyParser } from "../src/watch-state.js";

export const FLASH: ListedModel = { id: "deepseek/deepseek-v4.1-flash-1214", name: "DeepSeek V4.1 Flash 1214" };
export const GLM: ListedModel = { id: "z-ai/glm-5", name: "GLM 5" };
export const LIST = [GLM, FLASH];

export function setupData(over: Partial<SetupData> = {}): SetupData {
  return {
    repoName: "my-app", newRepo: true, saved: {}, search: true, mode: "autonomous",
    roles: { coder: undefined, explorer: undefined, reviewer: undefined },
    keys: {}, providers: [...PROVIDERS], warnings: [], ...over,
  };
}
/** A computer with one working saved model, used by every role. */
export const configured = (over: Partial<SetupData> = {}): SetupData => setupData({
  saved: { flash: { profile: { backend: "opencode-go", model: FLASH.id }, usable: true } },
  roles: { coder: "flash", explorer: "flash", reviewer: "flash" }, keys: { "opencode-go": "saved" }, ...over,
});

export const ENTER = "\r", ESC = "\x1b\x1b", UP = "\x1b[A", DOWN = "\x1b[B", CTRL_C = "\x03";

/** A setup driven like the real one: text goes through the key parser, effects are collected. */
export class Driver {
  state: SetupState;
  effects: SetupEffect[];
  constructor(readonly data: SetupData) {
    const r = initSetup(data);
    this.state = r.state;
    this.effects = r.effects;
  }
  /** Each argument is one chunk of input. Returns the effects these chunks caused. */
  send(...chunks: string[]): SetupEffect[] {
    const out: SetupEffect[] = [];
    for (const chunk of chunks) {
      const r = reduceKeys(this.state, chunk === ESC ? [{ name: "escape" }] : createKeyParser()(chunk), this.data);
      this.state = r.state;
      out.push(...r.effects);
    }
    this.effects.push(...out);
    return out;
  }
  receive(event: SetupEvent): SetupEffect[] {
    const r = receiveSetup(this.state, event, this.data);
    this.state = r.state;
    this.effects.push(...r.effects);
    return r.effects;
  }
  /** Id of the newest effect of this type. */
  id(type: "list" | "test" | "listSaved" | "findLocal"): number {
    const e = this.effects.filter((x) => x.type === type).at(-1);
    if (!e || !("id" in e)) throw new Error(`no ${type} effect`);
    return e.id;
  }
  /** What the screen of a failed list offers, and the keys that move to one of them. */
  choices(): string[] { return loadingChoices(this.state, this.data).map((c) => c.id); }
  to(choice: string): string[] { return Array.from({ length: this.choices().indexOf(choice) }, () => DOWN); }
  gone(): string[] { return goneRoles(this.state, this.data); }
  pick(provider: string): this {
    const index = this.data.providers.findIndex((p) => p.id === provider);
    this.send(...Array.from({ length: 20 }, () => UP), ...Array.from({ length: index }, () => DOWN), ENTER);
    return this;
  }
  models(models: ListedModel[] = LIST): this {
    this.receive({ type: "models", id: this.id("list"), result: { ok: true, models } });
    return this;
  }
  listFails(message = "HTTP 500"): this {
    this.receive({ type: "models", id: this.id("list"), result: { ok: false, message } });
    return this;
  }
  /** Move the page cursor to a row counted from the top: 0 provider, 1.. roles, then search, mode, Save. */
  row(index: number): this {
    this.send(...Array.from({ length: 30 }, () => UP), ...Array.from({ length: index }, () => DOWN));
    return this;
  }
}

/** One setup standing on each screen. */
export const ON_SCREEN: Record<SetupScreen, () => Driver> = {
  picker: () => new Driver(setupData()),
  address: () => new Driver(setupData()).pick("custom"),
  key: () => new Driver(setupData()).pick("openrouter"),
  loading: () => { const d = ON_SCREEN.key(); d.send("sk-abc", ENTER); return d; },
  page: () => ON_SCREEN.loading().models(),
  models: () => { const d = ON_SCREEN.page().row(1); d.send(ENTER); return d; },
  forAll: () => { const d = ON_SCREEN.models(); d.send("glm", ENTER); return d; },
  done: () => {
    const d = ON_SCREEN.page();
    d.send(ENTER);
    d.receive({ type: "saved", report: { saved: ["key", "model"] } });
    return d;
  },
};
export const ALL_SCREENS = Object.keys(ON_SCREEN) as SetupScreen[];
