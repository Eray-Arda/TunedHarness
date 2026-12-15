import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JobManager, jobsDir, type Job } from "../src/jobs.js";

function repoWithJobs(states: Job["state"][]): { repo: string; ids: string[] } {
  const d = mkdtempSync(join(tmpdir(), "th-wait-term-"));
  const repo = realpathSync(d);
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
  const ids = states.map((state, i) => {
    const id = `20260101-000000-000${i}`;
    const dir = join(jobsDir(repo), id);
    mkdirSync(dir, { recursive: true });
    const job: Job = {
      id, role: "coder", profileName: "p", task: "t", baseRef: "HEAD", branch: `harness/${id}`,
      worktree: join(repo, ".harness", "worktrees", id), state, createdAt: new Date().toISOString(),
    };
    writeFileSync(join(dir, "job.json"), JSON.stringify(job));
    return id;
  });
  return { repo, ids };
}

describe("wait returnOnProblem when every watched job is already terminal", () => {
  it("reports earlyReturn 'failed' when a watched job failed", async () => {
    const { repo, ids } = repoWithJobs(["done", "failed"]);
    try {
      const r = await new JobManager(repo, { pollMs: 10 }).wait(ids, 5, { returnOnProblem: true });
      expect(r.anyFailed).toBe(true);
      expect(r.timedOut).toBe(false);
      expect(r.earlyReturn).toBe("failed");
    } finally { rmSync(repo, { recursive: true, force: true }); }
  });

  it("omits earlyReturn without the flag or without a failure", async () => {
    const { repo, ids } = repoWithJobs(["done", "failed"]);
    const ok = repoWithJobs(["done", "merged"]);
    try {
      const noFlag = await new JobManager(repo, { pollMs: 10 }).wait(ids, 5);
      expect(noFlag.anyFailed).toBe(true);
      expect(noFlag.earlyReturn).toBeUndefined();
      const clean = await new JobManager(ok.repo, { pollMs: 10 }).wait(ok.ids, 5, { returnOnProblem: true });
      expect(clean.earlyReturn).toBeUndefined();
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(ok.repo, { recursive: true, force: true });
    }
  });
});
