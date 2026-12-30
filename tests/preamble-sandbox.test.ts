import { describe, it, expect } from "vitest";
import { HELPER_PREAMBLE, HELPER_READONLY_PREAMBLE } from "../src/profiles.js";

describe("sandbox preamble guidance", () => {
  it("neither preamble says the project's tools cannot run", () => {
    for (const p of [HELPER_PREAMBLE, HELPER_READONLY_PREAMBLE]) {
      expect(p).not.toMatch(/cannot run in this sandbox|not executable here/i);
      expect(p).toMatch(/If the sandbox blocks a tool/);
    }
  });

  it("read-only preamble allows a type check that writes nothing, but not the test suite", () => {
    expect(HELPER_READONLY_PREAMBLE).toContain("npx --no-install tsc --noEmit");
    expect(HELPER_READONLY_PREAMBLE).toMatch(/do not try to run the test suite/i);
  });

  it("writable preamble asks for an honest account of the checks", () => {
    expect(HELPER_PREAMBLE).toMatch(/If the project has a verify gate, it runs automatically/);
    expect(HELPER_PREAMBLE).toMatch(/never say a check passed if you did not run it/);
  });

  it("still says the sandbox has no network by design", () => {
    for (const p of [HELPER_PREAMBLE, HELPER_READONLY_PREAMBLE]) {
      expect(p).toMatch(/no network by design/i);
      expect(p).toMatch(/do not mention blocked network access in the final summary unless it prevented the task/i);
    }
  });
});
