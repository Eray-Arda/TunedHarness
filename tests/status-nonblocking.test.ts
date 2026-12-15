import { describe, it, expect, afterEach } from "vitest";
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JobManager, jobsDir, type Job } from "../src/jobs.js";

const dirs: string[] = [];
const children: ChildProcess[] = [];
afterEach(() => {
  while (children.length) { try { children.pop()!.kill("SIGKILL"); } catch { /* gone */ } }
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("read paths do not freeze on a foreign-held jobs lock", () => {
  it("status and result return promptly", () => {
    const repo = realpathSync(mkdtempSync(join(tmpdir(), "th-status-nb-")));
    dirs.push(repo);
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
    const id = "20260101-000000-0000";
    const dir = join(jobsDir(repo), id);
    mkdirSync(dir, { recursive: true });
    const job: Job = {
      id, role: "coder", profileName: "p", task: "t", baseRef: "HEAD", branch: `harness/${id}`,
      worktree: join(repo, ".harness", "worktrees", id), state: "done", createdAt: new Date().toISOString(),
    };
    writeFileSync(join(dir, "job.json"), JSON.stringify(job));
    const holder = spawn("sleep", ["30"], { stdio: "ignore" });
    children.push(holder);
    writeFileSync(join(jobsDir(repo), ".lock"), String(holder.pid));

    const m = new JobManager(repo);
    const t0 = Date.now();
    expect(m.status().map((j) => j.id)).toEqual([id]);
    expect(m.status(id).map((j) => j.id)).toEqual([id]);
    try { m.result(id); } catch { /* git ref lookups may throw for a fake job; only timing matters */ }
    expect(Date.now() - t0).toBeLessThan(5000);
  });
});
