import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { JobManager, readJob } from "../src/jobs.js";

const ROOT = resolve(import.meta.dirname, "..");
const RUNNER = join(ROOT, "dist", "runner.js");
const FAKE = join(ROOT, "tests", "fixtures", "fake-claude.mjs");
const TOKEN = "sk-dummy-token-VALUE-12345";

let tmpDirs: string[] = [];
let managers: JobManager[] = [];
let extraPids: number[] = [];
const saved: Record<string, string | undefined> = {};
const ENV_KEYS = [
  "FAKE_SIDE_DIR", "FAKE_MODE", "FAKE_SLEEP_SEC", "HARNESS_HOME", "HARNESS_CLAUDE_BIN",
  "OPENCODE_API_KEY", "HARNESS_NO_TICK",
];

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

function makeRepo(): string {
  const d = mkdtempSync(join(tmpdir(), "th-runner-robust-"));
  tmpDirs.push(d);
  const repo = join(d, "repo");
  mkdirSync(repo);
  const r = realpathSync(repo);
  git(r, "init", "-q", "-b", "main");
  git(r, "config", "user.name", "T");
  git(r, "config", "user.email", "t@example.com");
  git(r, "config", "commit.gpgsign", "false");
  writeFileSync(join(r, ".gitignore"), ".harness/\n");
  writeFileSync(join(r, "a.txt"), "base\n");
  mkdirSync(join(r, ".harness"), { recursive: true });
  writeFileSync(
    join(r, ".harness", "config.yaml"),
    `maxParallel: 3
roles:
  coder: { profile: go }
profiles:
  go: { backend: opencode-go, model: m1 }
`,
  );
  git(r, "add", "-A");
  git(r, "commit", "-q", "-m", "init");
  return r;
}

function writeVerifyConfig(repo: string, command: string): void {
  writeFileSync(
    join(repo, ".harness", "config.yaml"),
    `maxParallel: 3
roles:
  coder: { profile: go }
profiles:
  go: { backend: opencode-go, model: m1 }
verify:
  command: ${JSON.stringify(command)}
  timeoutMinutes: 1
  preMerge: false
  postMerge: false
  cache: false
`,
  );
}

function mgr(repo: string): JobManager {
  const m = new JobManager(repo, { runnerPath: RUNNER, pollMs: 50 });
  managers.push(m);
  return m;
}

function jobDir(repo: string, id: string): string {
  return join(repo, ".harness", "jobs", id);
}

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

async function until(cond: () => boolean, ms = 8000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (cond()) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return cond();
}

beforeEach(() => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  delete process.env.HARNESS_NO_TICK;
  const home = mkdtempSync(join(tmpdir(), "th-runner-robust-home-"));
  tmpDirs.push(home);
  process.env.HARNESS_HOME = home;
  process.env.HARNESS_CLAUDE_BIN = FAKE;
  process.env.OPENCODE_API_KEY = TOKEN;
  process.env.FAKE_SIDE_DIR = join(home, "side");
  process.env.FAKE_MODE = "ok";
  process.env.FAKE_SLEEP_SEC = "20";
});

afterEach(async () => {
  const pids: number[] = [...extraPids];
  for (const m of managers) {
    try {
      for (const j of m.status()) {
        if (j.pid !== undefined) pids.push(j.pid);
        if (j.helperPid !== undefined) pids.push(j.helperPid);
      }
    } catch { /* ignore */ }
  }
  for (const pid of pids) {
    try { process.kill(-pid, "SIGKILL"); } catch {
      try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
    }
  }
  await until(() => pids.every((p) => !alive(p)), 3000);
  managers = [];
  extraPids = [];
  while (tmpDirs.length) rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
  }
});

describe("runner robustness", { timeout: 45_000 }, () => {
  it("kills a detached dependency pre-verification process cancelled before helper startup", async () => {
    process.env.FAKE_MODE = "unique";
    const repo = makeRepo();
    // Only the dependent's worktree has both dependency files; the standalone jobs' verify passes fast.
    writeVerifyConfig(
      repo,
      "if [ $(ls | grep -c '^unique-') -ge 2 ]; then echo $$ > verify.pid; sleep 30 & echo $! > verify-child.pid; wait; fi",
    );
    const m = mgr(repo);
    const a = (await m.dispatch({ role: "coder", task: "a" })).jobId;
    const b = (await m.dispatch({ role: "coder", task: "b" })).jobId;
    const c = (await m.dispatch({ role: "coder", task: "c", dependsOn: [a, b] })).jobId;
    const worktree = join(repo, ".harness", "worktrees", c);
    const verifyPidFile = join(worktree, "verify.pid");
    const verifyChildFile = join(worktree, "verify-child.pid");
    const readPid = (file: string): number => Number(readFileSync(file, "utf8").trim());
    expect(await until(() =>
      existsSync(verifyPidFile) && readFileSync(verifyPidFile, "utf8").trim() !== ""
      && existsSync(verifyChildFile) && readFileSync(verifyChildFile, "utf8").trim() !== "", 20_000)).toBe(true);
    const verifyPid = readPid(verifyPidFile);
    const verifyChildPid = readPid(verifyChildFile);
    extraPids.push(verifyPid, verifyChildPid);
    expect(alive(verifyPid)).toBe(true);
    expect(alive(verifyChildPid)).toBe(true);
    const running = m.status(c)[0];
    expect(running.state).toBe("running");
    m.cancel(c);
    expect(await until(() => !alive(verifyPid) && !alive(verifyChildPid), 6000)).toBe(true);
    expect(m.status(c)[0].state).toBe("cancelled");
    if (running.pid !== undefined) expect(await until(() => !alive(running.pid!), 3000)).toBe(true);
    await new Promise((r) => setTimeout(r, 300));
    const sideDir = join(process.env.FAKE_SIDE_DIR!, c);
    expect(existsSync(join(sideDir, "prompt.txt"))).toBe(false);
    expect(existsSync(join(sideDir, "helper.pid"))).toBe(false);
    expect(readJob(jobDir(repo, c)).state).toBe("cancelled");
  });

  it("does not spawn a helper when cancelled during worktree setup", async () => {
    const repo = makeRepo();
    const cfg = join(repo, ".harness", "config.yaml");
    writeFileSync(
      cfg,
      readFileSync(cfg, "utf8") + `worktree:\n  setup: ${JSON.stringify("trap '' TERM; echo $$ > setup.pid; sleep 1")}\n`,
    );
    const m = mgr(repo);
    const { jobId } = await m.dispatch({ role: "coder", task: "setup cancel" });
    const worktree = join(repo, ".harness", "worktrees", jobId);
    expect(await until(() => existsSync(join(worktree, "setup.pid")), 8000)).toBe(true);
    const runnerPid = m.status(jobId)[0].pid;
    expect(runnerPid).toBeDefined();
    m.cancel(jobId);
    expect(await until(() => !alive(runnerPid!), 6000)).toBe(true);
    await new Promise((r) => setTimeout(r, 1200));
    const sideDir = join(process.env.FAKE_SIDE_DIR!, jobId);
    expect(existsSync(join(sideDir, "prompt.txt"))).toBe(false);
    expect(existsSync(join(sideDir, "helper.pid"))).toBe(false);
    expect(readJob(jobDir(repo, jobId)).state).toBe("cancelled");
  });

  it("SIGKILLs a helper that ignores SIGTERM after a wrong permission mode", async () => {
    process.env.FAKE_MODE = "default-mode-ignore-term";
    const repo = makeRepo();
    const m = mgr(repo);
    const { jobId } = await m.dispatch({ role: "coder", task: "x" });
    const helperPidFile = join(process.env.FAKE_SIDE_DIR!, jobId, "helper.pid");
    expect(await until(() => existsSync(helperPidFile))).toBe(true);
    const helperPid = Number(readFileSync(helperPidFile, "utf8").trim());
    extraPids.push(helperPid);
    const runnerPid = m.status(jobId)[0].pid;
    const started = Date.now();
    const job = (await m.wait([jobId], 15)).jobs[0];
    expect(job.state).toBe("failed");
    expect(job.error).toContain("permission mode 'default'");
    expect(Date.now() - started).toBeLessThan(12_000);
    expect(await until(() => !alive(helperPid), 3000)).toBe(true);
    if (runnerPid !== undefined) expect(await until(() => !alive(runnerPid), 3000)).toBe(true);
  });

  it("decodes split UTF-8 chunks without corrupting a partial final line", async () => {
    process.env.FAKE_MODE = "utf8-split";
    const repo = makeRepo();
    const m = mgr(repo);
    const { jobId } = await m.dispatch({ role: "coder", task: "utf8" });
    const job = (await m.wait([jobId], 15)).jobs[0];
    expect(job.state).toBe("done");
    expect(job.summary).toBe("héllo 🚀 世界 — fin");
    const stream = readFileSync(join(jobDir(repo, jobId), "stream.jsonl"));
    expect(stream.includes(Buffer.from("héllo 🚀 世界 — fin", "utf8"))).toBe(true);
    expect(stream.includes(Buffer.from("�", "utf8"))).toBe(false);
  });
});
