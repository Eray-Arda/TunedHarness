import { describe, it, expect } from "vitest";
import { HELPER_PREAMBLE } from "../src/profiles.js";

describe("writable preamble consistency", () => {
  it("asks for the type checker and the related tests, not the whole suite", () => {
    expect(HELPER_PREAMBLE).toContain("npx --no-install tsc --noEmit");
    expect(HELPER_PREAMBLE).toMatch(/run the type checker and the tests for what you changed/);
    expect(HELPER_PREAMBLE).toMatch(/only the related test files, not the whole suite/);
  });

  it("tells the helper to re-read its diff and fix what its change broke", () => {
    expect(HELPER_PREAMBLE).toMatch(/re-?read your own diff/i);
    expect(HELPER_PREAMBLE).toMatch(/fix the problems your change caused/);
  });

  it("falls back to reasoning when the sandbox blocks a tool", () => {
    expect(HELPER_PREAMBLE).toMatch(/If the sandbox blocks a tool .*do not work around it or retry it/);
    expect(HELPER_PREAMBLE).toMatch(/reason carefully about types and tests instead/);
  });
});
