import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { JobManager } from "../src/jobs.js";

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
const NOTE = "read-only role: no commits expected; see summary/findings";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

function makeRepo(): string {
  const d = mkdtempSync(join(tmpdir(), "th-findings-"));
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
  const home = mkdtempSync(join(tmpdir(), "th-findings-home-"));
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
  while (tmpDirs.length) rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
  }
});

describe("findings on jobs", { timeout: 30_000 }, () => {
  it("a read-only role job stores findings and result exposes them with the readOnly note", async () => {
    process.env.FAKE_MODE = "findings";
    const repo = makeRepo();
    const m = mgr(repo);
    const { jobId } = await m.dispatch({ role: "reviewer", task: "review the repo" });
    const w = await m.wait([jobId], 20);
    expect(w.timedOut).toBe(false);
    expect(w.jobs[0].state).toBe("done");

    const res = m.result(jobId);
    expect(res.findings).toEqual({
      verdict: "One issue worth fixing before merge.",
      items: [{
        severity: "high",
        title: "Missing edge-case test",
        file: "src/a.ts",
        line: 12,
        detail: "The error path is untested.",
        suggestion: "Add a test.",
      }],
    });
    expect(res.job.findings).toEqual(res.findings);
    expect(res.job.findingsError).toBeUndefined();
    expect(res.findingsError).toBeUndefined();
    expect(res.readOnly).toBe(true);
    expect(res.note).toBe(NOTE);
    expect(res.noChanges).toBe(true);
    expect(res.diffStat).toBe("");
    expect(res.job.summary).toContain("Reviewed the requested files.");

    const prompt = readFileSync(join(process.env.FAKE_SIDE_DIR!, jobId, "prompt.txt"), "utf8");
    expect(prompt).toContain("```json");
    expect(prompt).toContain("verdict");
  });

  it("a writable role does not store findings even when the output contains a findings block", async () => {
    process.env.FAKE_MODE = "findings";
    const repo = makeRepo();
    const m = mgr(repo);
    const { jobId } = await m.dispatch({ role: "coder", task: "do work" });
    const w = await m.wait([jobId], 20);
    expect(w.timedOut).toBe(false);
    expect(w.jobs[0].state).toBe("done");

    const res = m.result(jobId);
    expect(res.findings).toBeUndefined();
    expect(res.job.findings).toBeUndefined();
    expect(res.findingsError).toBeUndefined();
    expect(res.job.findingsError).toBeUndefined();
    expect(res.readOnly).toBeUndefined();
    expect(res.note).toBeUndefined();
  });

  it("prefers structured_output from the result event", async () => {
    process.env.FAKE_MODE = "findings";
    process.env.FAKE_RESULT_TEXT = "No fenced block here, only prose.";
    process.env.FAKE_STRUCTURED_OUTPUT = JSON.stringify({
      verdict: "LGTM",
      findings: [{ severity: "low", title: "Nit", file: "README.md", detail: "Typo." }],
    });
    const repo = makeRepo();
    const m = mgr(repo);
    const { jobId } = await m.dispatch({ role: "reviewer", task: "review" });
    const w = await m.wait([jobId], 20);
    expect(w.jobs[0].state).toBe("done");
    expect(m.result(jobId).findings).toEqual({
      verdict: "LGTM",
      items: [{ severity: "low", title: "Nit", file: "README.md", detail: "Typo." }],
    });
  });

  it("followUp clears findings as soon as the resume is queued or running", async () => {
    process.env.FAKE_MODE = "findings";
    const repo = makeRepo();
    const m = mgr(repo);
    const { jobId } = await m.dispatch({ role: "reviewer", task: "review" });
    expect((await m.wait([jobId], 20)).jobs[0].state).toBe("done");
    expect(m.result(jobId).findings).toBeDefined();

    process.env.FAKE_MODE = "sleep";
    const f = await m.followUp(jobId, "look again");
    expect(f.jobId).toBe(jobId);
    const during = m.status(jobId)[0];
    expect(["queued", "running"]).toContain(during.state);
    expect(during.findings).toBeUndefined();
    expect(during.findingsError).toBeUndefined();
    m.cancel(jobId);
  });

  it("a follow-up run without a findings block replaces findings with findingsError", async () => {
    process.env.FAKE_MODE = "findings";
    const repo = makeRepo();
    const m = mgr(repo);
    const { jobId } = await m.dispatch({ role: "reviewer", task: "review" });
    expect((await m.wait([jobId], 20)).jobs[0].state).toBe("done");
    expect(m.result(jobId).findings).toBeDefined();

    process.env.FAKE_MODE = "noop";
    const f = await m.followUp(jobId, "say nothing structured");
    expect(f.jobId).toBe(jobId);
    const w = await m.wait([jobId], 20);
    expect(w.timedOut).toBe(false);
    expect(w.jobs[0].state).toBe("done");

    const res = m.result(jobId);
    expect(res.job.runCount).toBe(2);
    expect(res.findings).toBeUndefined();
    expect(res.job.findings).toBeUndefined();
    expect(res.findingsError).toBeTruthy();
    expect(res.job.findingsError).toBe(res.findingsError);
    expect(res.readOnly).toBe(true);
    expect(res.note).toBe(NOTE);
  });
});
