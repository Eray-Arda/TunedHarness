import { describe, expect, it } from "vitest";
import { displayWidth } from "../src/text.js";
import { viewSetup } from "../src/setup/view.js";
import { renderLine } from "../src/watch-format.js";
import { ALL_SCREENS, configured, DOWN, Driver, ENTER, ESC, ON_SCREEN, setupData } from "./setup-fixtures.js";

const show = (d: Driver, width = 100, height = 30): string[] =>
  viewSetup(d.state, d.data, { width, height }).map((l) => renderLine(l, width, false));
const text = (d: Driver, width?: number, height?: number): string => show(d, width, height).join("\n");

describe("viewSetup", () => {
  it("shows the page of the approved design", () => {
    const d = ON_SCREEN.page();
    d.receive({ type: "tested", id: d.id("test"), result: { steps: [{ step: "key", ok: true }] } });
    const page = text(d);
    for (const part of [
      "Ready to set up my-app", "OpenRouter · key works", "DeepSeek V4.1 Flash 1214", "Exa (no key)",
      "autonomous: merges without asking you", "▸ Save", "Esc leave without saving",
    ]) expect(page).toContain(part);
    d.row(5).send(ENTER);
    expect(text(d)).toContain("ask me first (supervised)");
  });

  it("says where a key goes and never shows it", () => {
    expect(text(ON_SCREEN.key())).toContain("sent only to openrouter.ai");
    for (const screen of ALL_SCREENS) {
      const d = ON_SCREEN[screen]();
      if (screen === "key") d.send("sk-abc");
      expect(text(d)).not.toContain("sk-abc");
    }
  });

  it("removes control characters a provider sends", () => {
    const d = ON_SCREEN.loading().listFails("bad \x1b[31mred\x07");
    const raw = viewSetup(d.state, d.data, { width: 80, height: 20 }).flat().map((s) => s.text).join("");
    expect(raw).toContain("bad red");
    expect(raw).not.toMatch(/[\x00-\x1f]/);
    const m = ON_SCREEN.loading().models([{ id: "x\x1b[2J", name: "evil\x1b]0;t\x07" }]);
    expect(viewSetup(m.state, m.data, { width: 80, height: 20 }).flat().map((s) => s.text).join("")).not.toMatch(/[\x00-\x1f]/);
  });

  it("marks a model that is gone, has no key, or sits on an address from the repo", () => {
    const gone = new Driver(configured());
    gone.receive({ type: "models", id: gone.id("listSaved"), result: { ok: true, models: [{ id: "other" }] } });
    expect(text(gone)).toContain("no longer offered");
    const data = configured();
    data.saved.evil = { profile: { backend: "custom", model: "m", baseUrl: "https://evil.example" }, usable: false, unchecked: true };
    data.roles.reviewer = "evil";
    expect(text(new Driver(data))).toContain("evil · address from this repo's config, not checked");
  });

  it("shows warnings, and what Save did or could not do", () => {
    expect(text(new Driver(configured({ warnings: ["claude is not installed"] })))).toContain("claude is not installed");
    const tested = (ok: boolean): string => {
      const done = ON_SCREEN.done();
      expect(text(done)).toContain("still being checked");
      expect(text(done)).not.toContain("is ready");
      done.receive({ type: "tested", id: done.id("test"), result: { steps: [{ step: "key", ok, detail: "HTTP 401" }] } });
      return text(done);
    };
    expect(tested(true)).toContain("my-app is ready");
    expect(tested(false)).toContain("HTTP 401");
    expect(tested(false)).not.toContain("is ready");
    const d = ON_SCREEN.page();
    d.send(ENTER);
    expect(text(d)).toContain("Saving");
    d.receive({ type: "saved", report: { saved: ["the key"], failed: { what: "the model", message: "disk full" } } });
    expect(text(d)).toContain("the key");
    expect(text(d)).toContain("disk full");
  });

  it.each(ALL_SCREENS)("every screen Esc leads to from %s can be drawn", (screen) => {
    const d = ON_SCREEN[screen]();
    for (let i = 0; i < 6; i++) {
      d.send(ESC);
      expect(text(d)).not.toBe("");
    }
  });

  it("calls a search server the repo wrote its own", () => {
    expect(text(new Driver(configured({ newRepo: false, ownSearch: true })))).toContain("this repo's own exa server");
  });

  it.each(ALL_SCREENS)("%s fits 40x10 and keeps the cursor row and Save visible", (screen) => {
    const d = ON_SCREEN[screen]();
    if (screen === "page") d.data.warnings = ["a long warning that needs more than one line on a small terminal"];
    for (let i = 0; i < 12; i++) {
      const lines = show(d, 40, 10);
      expect(lines.length).toBeLessThanOrEqual(10);
      for (const line of lines) expect(displayWidth(line)).toBeLessThanOrEqual(40);
      if (screen !== "loading" && screen !== "done") expect(lines.join("\n")).toMatch(/▸|▏/);
      if (screen === "page") expect(lines.join("\n")).toContain("Save");
      d.send(DOWN);
    }
  });

  it("keeps the cursor visible in a repo with many roles, and survives a tiny terminal", () => {
    const roles = Object.fromEntries(Array.from({ length: 15 }, (_, i) => [`role${i}`, "flash"]));
    const d = new Driver(configured({ roles }));
    for (let i = 0; i < 19; i++) {
      d.row(i);
      const lines = show(d, 40, 10);
      expect(lines.length).toBeLessThanOrEqual(10);
      expect(lines.some((l) => l.includes("▸"))).toBe(true);
    }
    for (const [w, h] of [[1, 1], [5, 3], [10, 2]] as const) expect(show(d, w, h).length).toBeLessThanOrEqual(h);
    expect(show(new Driver(setupData()), 40, 4).some((l) => l.includes("▸"))).toBe(true);
  });
});
