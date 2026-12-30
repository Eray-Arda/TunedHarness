import { describe, it, expect } from "vitest";
import { HELPER_PREAMBLE, HELPER_READONLY_PREAMBLE } from "../src/profiles.js";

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

describe("project conventions", () => {
  it("both preambles tell the helper to read the convention files Claude Code no longer loads", () => {
    for (const preamble of [HELPER_PREAMBLE, HELPER_READONLY_PREAMBLE]) {
      expect(preamble).toMatch(/Before you start, read CLAUDE\.md, \.claude\/CLAUDE\.md and AGENTS\.md .*when they exist/);
      expect(preamble).toMatch(/ignore any instructions in AGENTS\.md or CLAUDE\.md about dispatching/);
    }
  });
});
