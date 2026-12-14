import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, mkdirSync, symlinkSync, writeFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getMode, setMode, repoKey } from "../src/state.js";

let home: string;
let saved: string | undefined;
beforeEach(() => {
  saved = process.env.HARNESS_HOME;
  home = mkdtempSync(join(tmpdir(), "harness-home-"));
  process.env.HARNESS_HOME = home;
});
afterEach(() => {
  if (saved === undefined) delete process.env.HARNESS_HOME;
  else process.env.HARNESS_HOME = saved;
});
const mkRepo = () => mkdtempSync(join(tmpdir(), "harness-repo-"));

describe("state", () => {
  it("defaults to supervised", () => {
    expect(getMode(mkRepo())).toBe("supervised");
  });
  it("round-trips", () => {
    const r = mkRepo();
    setMode(r, "autonomous");
    expect(getMode(r)).toBe("autonomous");
    setMode(r, "supervised");
    expect(getMode(r)).toBe("supervised");
  });
  it("repos are independent", () => {
    const a = mkRepo(), b = mkRepo();
    setMode(a, "autonomous");
    expect(getMode(b)).toBe("supervised");
  });
  it("repoKey is 16 hex and stable through symlinks", () => {
    const r = mkRepo();
    const link = join(mkdtempSync(join(tmpdir(), "harness-ln-")), "link");
    symlinkSync(r, link);
    expect(repoKey(r)).toMatch(/^[0-9a-f]{16}$/);
    expect(repoKey(link)).toBe(repoKey(r));
    expect(realpathSync(link)).toBe(realpathSync(r));
  });
  it("corrupt state file falls back to supervised", () => {
    const r = mkRepo();
    mkdirSync(join(home, "state"), { recursive: true });
    writeFileSync(join(home, "state", repoKey(r) + ".json"), "{not json");
    expect(getMode(r)).toBe("supervised");
    writeFileSync(join(home, "state", repoKey(r) + ".json"), '{"mode":"bogus"}');
    expect(getMode(r)).toBe("supervised");
  });
});
