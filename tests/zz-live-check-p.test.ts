import { describe, it, expect } from "vitest";
import { LIVE_CHECK } from "../src/zz-live-check.js";

describe("live check P", () => {
  it("exports 1", () => {
    expect(LIVE_CHECK).toBe(1);
  });
});
