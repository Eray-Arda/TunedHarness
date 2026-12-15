import { describe, it, expect } from "vitest";
import { decideEarlyReturn, stallTimeoutMs, type Job } from "../src/jobs.js";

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

describe("stallTimeoutMs", () => {
  it("converts helper.stallMinutes to milliseconds", () => {
    expect(stallTimeoutMs({ helper: { stallMinutes: 15 } })).toBe(900_000);
    expect(stallTimeoutMs({ helper: { stallMinutes: 0.5 } })).toBe(30_000);
  });
});

describe("decideEarlyReturn", () => {
  it("reports nothing for a healthy running job", () => {
    const jobs = [job("a", "running", { lastActivityAt: ago(1000) })];
    expect(decideEarlyReturn(jobs, NOW, STALL_MS, false)).toEqual({ anyFailed: false, stalled: [] });
    expect(decideEarlyReturn(jobs, NOW, STALL_MS, true)).toEqual({ anyFailed: false, stalled: [] });
  });

  it("sets anyFailed always, but earlyReturn only when the flag is on", () => {
    const jobs = [job("f", "failed"), job("r", "running", { lastActivityAt: ago(1000) })];
    const off = decideEarlyReturn(jobs, NOW, STALL_MS, false);
    expect(off.anyFailed).toBe(true);
    expect(off.earlyReturn).toBeUndefined();
    const on = decideEarlyReturn(jobs, NOW, STALL_MS, true);
    expect(on.anyFailed).toBe(true);
    expect(on.earlyReturn).toBe("failed");
  });

  it("lists stalled running jobs and returns early as stalled when the flag is on", () => {
    const jobs = [
      job("stale", "running", { lastActivityAt: ago(STALL_MS + 1) }),
      job("fresh", "running", { lastActivityAt: ago(STALL_MS - 1) }),
      job("done", "done", { lastActivityAt: ago(STALL_MS * 10) }),
    ];
    const off = decideEarlyReturn(jobs, NOW, STALL_MS, false);
    expect(off).toEqual({ anyFailed: false, stalled: ["stale"] });
    const on = decideEarlyReturn(jobs, NOW, STALL_MS, true);
    expect(on).toEqual({ anyFailed: false, stalled: ["stale"], earlyReturn: "stalled" });
  });

  it("matches the watchdog threshold (elapsed >= stallMs)", () => {
    const jobs = [job("edge", "running", { lastActivityAt: ago(STALL_MS) })];
    expect(decideEarlyReturn(jobs, NOW, STALL_MS, false).stalled).toEqual(["edge"]);
  });

  it("prefers failed over stalled when both are present", () => {
    const jobs = [
      job("stale", "running", { lastActivityAt: ago(STALL_MS + 5000) }),
      job("bad", "failed"),
    ];
    const r = decideEarlyReturn(jobs, NOW, STALL_MS, true);
    expect(r.anyFailed).toBe(true);
    expect(r.stalled).toEqual(["stale"]);
    expect(r.earlyReturn).toBe("failed");
  });

  it("falls back to startedAt/createdAt for a running job with no lastActivityAt", () => {
    const old = [job("old", "running", { startedAt: ago(STALL_MS + 1000) })];
    expect(decideEarlyReturn(old, NOW, STALL_MS, true).earlyReturn).toBe("stalled");
    const recent = [job("new", "running", { startedAt: ago(1000) })];
    expect(decideEarlyReturn(recent, NOW, STALL_MS, true).earlyReturn).toBeUndefined();
  });
});
