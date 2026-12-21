import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JobManager, readJob, type Job } from "../src/jobs.js";

const ENV_KEYS = ["HARNESS_HOME", "OPENCODE_API_KEY", "HARNESS_CLAUDE_BIN", "MARKER_FILE"];
const saved: Record<string, string | undefined> = {};
const dirs: string[] = [];

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function until(cond: () => boolean, ms = 3000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (cond()) return true;
    await sleep(10);
  }
  return cond();
}

function markerLines(marker: string): string[] {
  try {
    return readFileSync(marker, "utf8").split("\n").filter(Boolean);
  } catch {
    return [];
  }
}

function makeRepo(opts: { maxParallel?: number; notify?: boolean } = {}): { repo: string; marker: string } {
  const d = mkdtempSync(join(tmpdir(), "th-dep-notify-"));
  dirs.push(d);
  const repo = join(d, "repo");
  mkdirSync(repo);
  const r = realpathSync(repo);
  git(r, "init", "-q", "-b", "main");
  git(r, "config", "user.name", "T");
  git(r, "config", "user.email", "t@example.com");
  git(r, "config", "commit.gpgsign", "false");
  writeFileSync(join(r, ".gitignore"), ".harness/\n");
  writeFileSync(join(r, "a.txt"), "base\n");
  const marker = join(d, "notify.log");
  mkdirSync(join(r, ".harness"), { recursive: true });
  writeFileSync(
    join(r, ".harness", "config.yaml"),
    `maxParallel: ${opts.maxParallel ?? 3}
roles:
  coder: { profile: go }
profiles:
  go: { backend: opencode-go, model: m1 }
` + (opts.notify === false
      ? ""
      : `notify:\n  command: 'echo "$HARNESS_JOB_ID $HARNESS_JOB_STATE" >> "$MARKER_FILE"'\n  on: [failed]\n`),
  );
  process.env.MARKER_FILE = marker;
  git(r, "add", "-A");
  git(r, "commit", "-q", "-m", "init");
  return { repo: r, marker };
}

function writeJob(
  r: string,
  id: string,
  opts: {
    state: Job["state"]; dependsOn?: string[]; dependsOnMode?: "done" | "merged";
    pid?: number; startedAt?: string;
  },
): Job {
  const dir = join(r, ".harness", "jobs", id);
  const job: Job = {
    id, role: "coder", profileName: "go", task: "t",
    baseRef: git(r, "rev-parse", "HEAD").trim(),
    branch: `harness/${id}`,
    worktree: join(r, ".harness", "worktrees", id),
    state: opts.state,
    createdAt: new Date().toISOString(),
    ...(opts.dependsOn ? { dependsOn: opts.dependsOn } : {}),
    ...(opts.dependsOnMode ? { dependsOnMode: opts.dependsOnMode } : {}),
    ...(opts.pid !== undefined ? { pid: opts.pid } : {}),
    ...(opts.startedAt ? { startedAt: opts.startedAt } : {}),
  };
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "job.json"), JSON.stringify(job, null, 2) + "\n");
  return job;
}

function readState(repo: string, id: string): Job {
  return readJob(join(repo, ".harness", "jobs", id));
}

beforeEach(() => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  const home = mkdtempSync(join(tmpdir(), "th-dep-notify-home-"));
  dirs.push(home);
  process.env.HARNESS_HOME = home;
  process.env.OPENCODE_API_KEY = "sk-dummy-token-VALUE-12345";
  delete process.env.HARNESS_CLAUDE_BIN;
});

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

describe("dependency failure notification and propagation", { timeout: 20_000 }, () => {
  it("tick fails dead and missing dependencies once and notifies exactly once", async () => {
    const { repo, marker } = makeRepo();
    const failedDep = writeJob(repo, "dep-failed", { state: "failed" });
    const dependent = writeJob(repo, "job-dependent", { state: "queued", dependsOn: [failedDep.id] });
    const missingDepId = "20260101-000000-miss";
    const missing = writeJob(repo, "job-missing", { state: "queued", dependsOn: [missingDepId] });
    const m = new JobManager(repo);

    m.tick();
    expect(readState(repo, dependent.id)).toMatchObject({
      state: "failed", error: `dependency ${failedDep.id} failed`,
    });
    expect(readState(repo, missing.id)).toMatchObject({
      state: "failed", error: `dependency ${missingDepId} missing`,
    });
    expect(existsSync(dependent.worktree)).toBe(false);
    expect(existsSync(missing.worktree)).toBe(false);
    expect(await until(() => markerLines(marker).length >= 2)).toBe(true);
    expect(markerLines(marker).sort()).toEqual([`${dependent.id} failed`, `${missing.id} failed`].sort());

    // Additional ticks / status refresh must not notify again.
    m.tick();
    m.status(dependent.id);
    m.status(missing.id);
    await sleep(150);
    expect(markerLines(marker)).toHaveLength(2);
  });

  it("keyless tick still fails dead dependents while healthy keyless jobs stay queued", async () => {
    const { repo, marker } = makeRepo();
    const failedDep = writeJob(repo, "dep-bad", { state: "cancelled" });
    const dead = writeJob(repo, "job-dead", { state: "queued", dependsOn: [failedDep.id] });
    const healthy = writeJob(repo, "job-healthy", { state: "queued" });
    delete process.env.OPENCODE_API_KEY;
    const m = new JobManager(repo);

    m.tick();
    expect(readState(repo, dead.id)).toMatchObject({
      state: "failed", error: `dependency ${failedDep.id} cancelled`,
    });
    expect(readState(repo, healthy.id).state).toBe("queued");
    expect(await until(() => markerLines(marker).length === 1)).toBe(true);
    await sleep(100);
    expect(markerLines(marker)).toEqual([`${dead.id} failed`]);
  });

  it("startIfFree propagates dead dependencies transitively without keys or free capacity", async () => {
    const { repo, marker } = makeRepo({ maxParallel: 1 });
    writeJob(repo, "job-running", {
      state: "running", pid: process.pid, startedAt: new Date().toISOString(),
    });
    const failedDep = writeJob(repo, "dep-root", { state: "failed" });
    const b = writeJob(repo, "job-b", { state: "queued", dependsOn: [failedDep.id] });
    const c = writeJob(repo, "job-c", { state: "queued", dependsOn: [b.id] });
    const d = writeJob(repo, "job-d", { state: "queued", dependsOn: [c.id], dependsOnMode: "merged" });
    const healthy = writeJob(repo, "job-healthy", { state: "queued" });
    delete process.env.OPENCODE_API_KEY;
    const m = new JobManager(repo);

    expect(m.startIfFree(healthy.id)).toBe(false);
    expect(readState(repo, healthy.id).state).toBe("queued");
    expect(m.startIfFree(d.id)).toBe(false);

    expect(readState(repo, b.id)).toMatchObject({ state: "failed", error: `dependency ${failedDep.id} failed` });
    expect(readState(repo, c.id)).toMatchObject({ state: "failed", error: `dependency ${b.id} failed` });
    expect(readState(repo, d.id)).toMatchObject({ state: "failed", error: `dependency ${c.id} failed` });
    expect(readState(repo, healthy.id).state).toBe("queued");
    expect(existsSync(b.worktree)).toBe(false);
    expect(existsSync(c.worktree)).toBe(false);
    expect(existsSync(d.worktree)).toBe(false);
    expect(await until(() => markerLines(marker).length === 3)).toBe(true);
    expect(markerLines(marker).sort()).toEqual(
      [`${b.id} failed`, `${c.id} failed`, `${d.id} failed`].sort(),
    );
    m.startIfFree(d.id);
    await sleep(100);
    expect(markerLines(marker)).toHaveLength(3);
  });

  it("cancel fails queued dependents transitively without needing a tick and notifies once", async () => {
    const { repo, marker } = makeRepo();
    const dep = writeJob(repo, "job-cancel", { state: "queued" });
    const b = writeJob(repo, "job-b", { state: "queued", dependsOn: [dep.id] });
    const c = writeJob(repo, "job-c", { state: "queued", dependsOn: [b.id], dependsOnMode: "merged" });
    const m = new JobManager(repo);

    const cancelled = m.cancel(dep.id);
    expect(cancelled.state).toBe("cancelled");
    expect(readState(repo, b.id)).toMatchObject({ state: "failed", error: `dependency ${dep.id} cancelled` });
    expect(readState(repo, c.id)).toMatchObject({ state: "failed", error: `dependency ${b.id} failed` });
    expect(existsSync(b.worktree)).toBe(false);
    expect(existsSync(c.worktree)).toBe(false);
    expect(await until(() => markerLines(marker).length === 2)).toBe(true);
    expect(markerLines(marker).sort()).toEqual([`${b.id} failed`, `${c.id} failed`].sort());

    expect(m.cancel(dep.id).state).toBe("cancelled");
    await sleep(100);
    expect(markerLines(marker)).toHaveLength(2);
  });

  it("spawn failure marks the job failed and notifies exactly once", async () => {
    const { repo, marker } = makeRepo();
    const job = writeJob(repo, "job-spawn-fail", { state: "queued" });
    const m = new JobManager(repo);
    const original = Object.getOwnPropertyDescriptor(process, "execPath")!;
    Object.defineProperty(process, "execPath", { ...original, value: "/nonexistent-node-for-harness-test" });
    try {
      expect(m.startIfFree(job.id)).toBe(false);
    } finally {
      Object.defineProperty(process, "execPath", original);
    }
    const after = readState(repo, job.id);
    expect(after.state).toBe("failed");
    expect(after.error).toMatch(/could not start runner/);
    expect(await until(() => markerLines(marker).length === 1)).toBe(true);
    expect(markerLines(marker)).toEqual([`${job.id} failed`]);
    m.tick();
    m.startIfFree(job.id);
    await sleep(100);
    expect(markerLines(marker)).toHaveLength(1);
  });
});
