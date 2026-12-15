import { describe, it, expect } from "vitest";
import { HELPER_PREAMBLE } from "../src/profiles.js";

describe("writable preamble consistency", () => {
  it("no longer asks the helper to run tests/checks before finishing", () => {
    expect(HELPER_PREAMBLE).not.toContain("Run the relevant tests or checks before finishing");
  });

  it("tells the helper to re-read its diff and reason about types and tests", () => {
    expect(HELPER_PREAMBLE).toMatch(/re-?read your own diff/i);
    expect(HELPER_PREAMBLE).toMatch(/reason carefully about types and tests/i);
    expect(HELPER_PREAMBLE).toMatch(/fix problems you can see/i);
  });

  it("allows simple checks runnable with plain shell tools", () => {
    expect(HELPER_PREAMBLE).toMatch(/plain shell tools/i);
    expect(HELPER_PREAMBLE).toContain("grep");
    expect(HELPER_PREAMBLE).toContain("node --check");
  });

  it("still says npx, tsc and vitest cannot run in the sandbox", () => {
    expect(HELPER_PREAMBLE).toContain(
      "npx, tsc and vitest (and package installs) cannot run in this sandbox, so do not spend turns trying them.",
    );
  });
});
