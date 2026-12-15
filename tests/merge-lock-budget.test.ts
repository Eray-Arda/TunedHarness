import { describe, it, expect } from "vitest";
import { mergeLockGiveUpMs, TEARDOWN_SLOT_MS } from "../src/jobs.js";

describe("mergeLockGiveUpMs teardown slots", () => {
  it("keeps the default three slots when omitted or when teardown is not configured", () => {
    expect(mergeLockGiveUpMs({})).toBe(90_000);
    expect(mergeLockGiveUpMs({ worktree: {} })).toBe(90_000);
    expect(mergeLockGiveUpMs({ worktree: {} }, 10)).toBe(90_000);
    expect(mergeLockGiveUpMs({ worktree: { teardown: "true" } })).toBe(90_000 + TEARDOWN_SLOT_MS * 3);
  });

  it("scales with the given teardown slot count", () => {
    const cfg = { worktree: { teardown: "true" } };
    expect(mergeLockGiveUpMs(cfg, 3)).toBe(90_000 + TEARDOWN_SLOT_MS * 3);
    expect(mergeLockGiveUpMs(cfg, 10)).toBe(90_000 + TEARDOWN_SLOT_MS * 10);
    expect(mergeLockGiveUpMs(cfg, 10)).toBeGreaterThan(mergeLockGiveUpMs(cfg, 3));
  });

  it("combines verification timeout and scaled teardown slots", () => {
    expect(mergeLockGiveUpMs({ verify: { timeoutMinutes: 10 }, worktree: { teardown: "true" } }, 10))
      .toBe(720_000 + TEARDOWN_SLOT_MS * 10);
  });
});
