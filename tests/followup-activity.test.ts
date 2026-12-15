import { describe, it, expect } from "vitest";
import { decideEarlyReturn, stallReferenceTime, type Job } from "../src/jobs.js";

const NOW = Date.parse("2026-01-01T12:00:00.000Z");
const STALL_MS = 15 * 60_000;
const ago = (ms: number) => new Date(NOW - ms).toISOString();

function job(id: string, state: Job["state"], over: Partial<Job> = {}): Job {
  return {
    id, role: "coder", profileName: "go", task: "t", baseRef: "HEAD",
    branch: `harness/${id}`, worktree: `/tmp/${id}`, state,
    createdAt: ago(60_000), ...over,
  };
}

describe("stall reference for follow-up runs", () => {
  it("ignores a lastActivityAt carried over from an older run", () => {
    const j = job("fu", "running", {
      startedAt: ago(1000),
      lastActivityAt: ago(STALL_MS + 60_000),
    });
    expect(stallReferenceTime(j)).toBe(Date.parse(j.startedAt!));
    expect(decideEarlyReturn([j], NOW, STALL_MS, false)).toEqual({ anyFailed: false, stalled: [] });
    expect(decideEarlyReturn([j], NOW, STALL_MS, true)).toEqual({ anyFailed: false, stalled: [] });
  });

  it("falls back to startedAt when it is too old even if an older lastActivityAt exists", () => {
    const j = job("fu", "running", {
      startedAt: ago(STALL_MS + 1),
      lastActivityAt: ago(STALL_MS * 4),
    });
    expect(stallReferenceTime(j)).toBe(Date.parse(j.startedAt!));
    expect(decideEarlyReturn([j], NOW, STALL_MS, true)).toEqual({
      anyFailed: false, stalled: ["fu"], earlyReturn: "stalled",
    });
  });

  it("keeps a lastActivityAt newer than the current run's startedAt", () => {
    const j = job("fu", "running", {
      startedAt: ago(STALL_MS * 2),
      lastActivityAt: ago(1000),
    });
    expect(stallReferenceTime(j)).toBe(Date.parse(j.lastActivityAt!));
    expect(decideEarlyReturn([j], NOW, STALL_MS, true)).toEqual({ anyFailed: false, stalled: [] });
  });

  it("treats lastActivityAt equal to startedAt as belonging to the current run", () => {
    const startedAt = ago(STALL_MS);
    const j = job("fu", "running", { startedAt, lastActivityAt: startedAt });
    expect(stallReferenceTime(j)).toBe(Date.parse(startedAt));
    expect(decideEarlyReturn([j], NOW, STALL_MS, true).earlyReturn).toBe("stalled");
  });

  it("does not let an unparseable lastActivityAt block fallbacks", () => {
    const fresh = job("fresh", "running", { startedAt: ago(1000), lastActivityAt: "not-a-date" });
    expect(stallReferenceTime(fresh)).toBe(Date.parse(fresh.startedAt!));
    expect(decideEarlyReturn([fresh], NOW, STALL_MS, true)).toEqual({ anyFailed: false, stalled: [] });

    const stale = job("stale", "running", { startedAt: ago(STALL_MS + 1), lastActivityAt: "not-a-date" });
    expect(stallReferenceTime(stale)).toBe(Date.parse(stale.startedAt!));
    expect(decideEarlyReturn([stale], NOW, STALL_MS, true)).toEqual({
      anyFailed: false, stalled: ["stale"], earlyReturn: "stalled",
    });
  });

  it("falls back to createdAt when lastActivityAt and startedAt are unparseable or absent", () => {
    const j = job("old", "running", { createdAt: ago(STALL_MS + 1000), lastActivityAt: "nope" });
    expect(stallReferenceTime(j)).toBe(Date.parse(j.createdAt));
    expect(decideEarlyReturn([j], NOW, STALL_MS, true).earlyReturn).toBe("stalled");

    const missing = job("missing", "running", { createdAt: "also-bad", startedAt: "bad" });
    expect(stallReferenceTime(missing)).toBeUndefined();
    expect(decideEarlyReturn([missing], NOW, STALL_MS, true)).toEqual({ anyFailed: false, stalled: [] });
  });

  it("uses a finite lastActivityAt when startedAt is unparseable", () => {
    const j = job("bad-start", "running", {
      startedAt: "garbage",
      lastActivityAt: ago(1000),
    });
    expect(stallReferenceTime(j)).toBe(Date.parse(j.lastActivityAt!));
    expect(decideEarlyReturn([j], NOW, STALL_MS, true)).toEqual({ anyFailed: false, stalled: [] });
  });

  it("treats a freshly started follow-up with no lastActivityAt as healthy", () => {
    const j = job("fu-fresh", "running", { startedAt: ago(1000) });
    expect(decideEarlyReturn([j], NOW, STALL_MS, true)).toEqual({ anyFailed: false, stalled: [] });
  });
});
