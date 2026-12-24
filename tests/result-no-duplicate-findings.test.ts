import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { JobManager } from "../src/jobs.js";
import { removeTree } from "./remove-tree.js";

const ROOT = resolve(import.meta.dirname, "..");
const RUNNER = join(ROOT, "dist", "runner.js");
const FAKE = join(ROOT, "tests", "fixtures", "fake-claude.mjs");

let tmpDirs: string[] = [];
let managers: JobManager[] = [];
const saved: Record<string, string | undefined> = {};
const ENV_KEYS = [
  "FAKE_SIDE_DIR", "HARNESS_HOME", "HARNESS_CLAUDE_BIN", "OPENCODE_API_KEY",
  "FAKE_MODE", "FAKE_SLEEP_SEC", "FAKE_RESULT_TEXT", "FAKE_STRUCTURED_OUTPUT",
];

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

function makeRepo(): string {
  const d = mkdtempSync(join(tmpdir(), "th-result-findings-"));
  tmpDirs.push(d);
  const repo = join(d, "my repo");
  mkdirSync(repo);
  const r = realpathSync(repo);
  git(r, "init", "-q", "-b", "main");
  git(r, "config", "user.name", "T");
  git(r, "config", "user.email", "t@example.com");
  git(r, "config", "commit.gpgsign", "false");
  writeFileSync(join(r, ".gitignore"), ".harness/\n");
  writeFileSync(join(r, "README.md"), "demo\n");
  mkdirSync(join(r, ".harness"));
  writeFileSync(
    join(r, ".harness", "config.yaml"),
    `maxParallel: 3
roles:
  coder: { profile: go }
  reviewer: { profile: go, readOnly: true }
profiles:
  go: { backend: opencode-go, model: m1 }
`,
  );
  git(r, "add", "-A");
  git(r, "commit", "-q", "-m", "init");
  return r;
}

function mgr(repo: string): JobManager {
  const m = new JobManager(repo, { runnerPath: RUNNER, pollMs: 100 });
  managers.push(m);
  return m;
}

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

async function until(cond: () => boolean, ms = 5000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (cond()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return cond();
}

beforeEach(() => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  const home = mkdtempSync(join(tmpdir(), "th-result-findings-home-"));
  tmpDirs.push(home);
  process.env.HARNESS_HOME = home;
  process.env.HARNESS_CLAUDE_BIN = FAKE;
  process.env.OPENCODE_API_KEY = "sk-dummy";
  process.env.FAKE_SIDE_DIR = join(home, "side");
  process.env.FAKE_MODE = "ok";
  process.env.FAKE_SLEEP_SEC = "20";
  delete process.env.FAKE_RESULT_TEXT;
  delete process.env.FAKE_STRUCTURED_OUTPUT;
});

afterEach(async () => {
  const pids: number[] = [];
  for (const m of managers) {
    try {
      for (const j of m.status()) if (j.pid) pids.push(j.pid);
    } catch { /* ignore */ }
  }
  for (const pid of pids) { try { process.kill(-pid, "SIGKILL"); } catch { /* gone */ } }
  await until(() => pids.every((p) => !alive(p)), 3000);
  managers = [];
  while (tmpDirs.length) removeTree(tmpDirs.pop()!);
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
  }
});

describe("result does not duplicate findings inside job", { timeout: 30_000 }, () => {
  it("returns findings only at the top level while the stored job keeps them", async () => {
    process.env.FAKE_MODE = "findings";
    const repo = makeRepo();
    const m = mgr(repo);
    const { jobId } = await m.dispatch({ role: "reviewer", task: "review the repo" });
    const w = await m.wait([jobId], 20);
    expect(w.timedOut).toBe(false);
    expect(w.jobs[0].state).toBe("done");

    const res = m.result(jobId);
    expect(res.findings).toBeDefined();
    expect(res.findings?.items.length).toBeGreaterThan(0);
    expect(res.job.findings).toBeUndefined();
    expect(res.job.findingsError).toBeUndefined();
    expect("findings" in res.job).toBe(false);
    expect("findingsError" in res.job).toBe(false);
    expect(res.findingsError).toBeUndefined();

    const stored = m.status(jobId)[0];
    expect(stored.findings).toEqual(res.findings);
    expect(stored.findingsError).toBeUndefined();
  });
});
