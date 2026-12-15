import { describe, it, expect, afterEach } from "vitest";
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tryWithLockSync } from "../src/lock.js";
import { JobManager, jobsDir, type Job } from "../src/jobs.js";

const dirs: string[] = [];
const children: ChildProcess[] = [];
afterEach(() => {
  while (children.length) {
    const c = children.pop()!;
    try { c.kill("SIGKILL"); } catch { /* already gone */ }
  }
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function lockFile(): string {
  const d = mkdtempSync(join(tmpdir(), "th-lock-nb-"));
  dirs.push(d);
  return join(d, ".lock");
}

function liveForeignPid(file: string): void {
  const child = spawn("sleep", ["30"], { stdio: "ignore" });
  children.push(child);
  if (child.pid === undefined) throw new Error("failed to spawn sleep");
  writeFileSync(file, String(child.pid));
}

describe("tryWithLockSync", () => {
  it("runs fn and releases the lock when free", () => {
    const f = lockFile();
    const r = tryWithLockSync(f, () => {
      expect(readFileSync(f, "utf8")).toBe(String(process.pid));
      return 42;
    });
    expect(r).toEqual({ ran: true, value: 42 });
    expect(existsSync(f)).toBe(false);
  });

  it("returns ran:false immediately when the lock is held by a live process", () => {
    const f = lockFile();
    liveForeignPid(f);
    let called = false;
    const t = Date.now();
    const r = tryWithLockSync(f, () => { called = true; return 1; });
    expect(r).toEqual({ ran: false });
    expect(called).toBe(false);
    expect(Date.now() - t).toBeLessThan(1000);
    // The foreign lock is untouched.
    expect(existsSync(f)).toBe(true);
  });
});

describe("JobManager.wait with a busy jobs lock", () => {
  it("returns on its timeout instead of blocking on the lock", async () => {
    const d = mkdtempSync(join(tmpdir(), "th-wait-nb-"));
    const repo = realpathSync(d);
    dirs.push(repo);
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
    const id = "20260101-000000-0000";
    const dir = join(jobsDir(repo), id);
    mkdirSync(dir, { recursive: true });
    const job: Job = {
      id, role: "coder", profileName: "p", task: "t", baseRef: "HEAD", branch: `harness/${id}`,
      worktree: join(repo, ".harness", "worktrees", id), state: "queued", createdAt: new Date().toISOString(),
    };
    writeFileSync(join(dir, "job.json"), JSON.stringify(job));
    liveForeignPid(join(jobsDir(repo), ".lock"));

    const t = Date.now();
    const r = await new JobManager(repo, { pollMs: 50 }).wait([id], 1);
    const elapsed = Date.now() - t;
    expect(r.timedOut).toBe(true);
    expect(r.jobs[0].state).toBe("queued");
    expect(elapsed).toBeLessThan(5000);
  });
});
