import { describe, it, expect } from "vitest";
import { HELPER_PREAMBLE, HELPER_READONLY_PREAMBLE } from "../src/profiles.js";

describe("sandbox preamble guidance", () => {
  it("both preambles say npx, tsc, vitest and package installs cannot run in the sandbox", () => {
    for (const p of [HELPER_PREAMBLE, HELPER_READONLY_PREAMBLE]) {
      expect(p).toContain("npx");
      expect(p).toContain("tsc");
      expect(p).toContain("vitest");
      expect(p).toMatch(/cannot run in this sandbox/i);
      expect(p).toMatch(/do not spend turns trying/i);
    }
  });

  it("read-only preamble says not to try to run the test suite", () => {
    expect(HELPER_READONLY_PREAMBLE).toMatch(/do not try to run the test suite/i);
  });

  it("writable preamble says the verify gate runs automatically and not to report tests as not run", () => {
    expect(HELPER_PREAMBLE).toMatch(/verify gate runs automatically/i);
    expect(HELPER_PREAMBLE).toMatch(/not run/i);
    expect(HELPER_PREAMBLE).toMatch(/tests written, not executable here; the verify gate runs them/i);
  });

  it("still says the sandbox has no network by design", () => {
    for (const p of [HELPER_PREAMBLE, HELPER_READONLY_PREAMBLE]) {
      expect(p).toMatch(/no network by design/i);
      expect(p).toMatch(/do not mention blocked network access in the final summary unless it prevented the task/i);
    }
  });
});
