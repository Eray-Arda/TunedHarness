import { afterEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { readTestRecord } from "../src/auto-verify.js";
import { doctorCmd } from "../src/doctor.js";
import { JobManager, readJob, type Job } from "../src/jobs.js";
import { removeTree } from "./remove-tree.js";
import { sandboxed } from "./sandboxed.js";

const RUNNER = join(resolve(import.meta.dirname, ".."), "dist", "runner.js");
const dirs: string[] = [];
const savedEnv = { ...process.env };
afterEach(() => {
  process.env = { ...savedEnv };
  while (dirs.length) removeTree(dirs.pop()!);
});
const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

/** A repo whose tests pass while `value.txt` says good, and a helper that runs `script`. */
function setup(script: string, o: { value?: string; config?: string; test?: string } = {}): { repo: string; mgr: JobManager } {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "th-auto-jobs-")));
  dirs.push(dir);
  const repo = join(dir, "repo");
  mkdirSync(join(repo, ".harness"), { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  for (const [k, v] of [["user.name", "T"], ["user.email", "t@example.com"], ["commit.gpgsign", "false"]]) git(repo, "config", k!, v!);
  writeFileSync(join(repo, ".gitignore"), ".harness/jobs/\n.harness/worktrees/\n");
  writeFileSync(join(repo, "value.txt"), `${o.value ?? "good"}\n`);
  writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "x", scripts: { test: o.test ?? "grep -q good value.txt" } }));
  writeFileSync(join(repo, ".harness", "config.yaml"), `roles:
  coder: { profile: go }
  explorer: { profile: go, readOnly: true }
profiles:
  go: { backend: opencode-go, model: m }
${o.config ?? ""}`);
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "init");
  const bin = join(dir, "claude");
  writeFileSync(bin, `#!/bin/sh
echo '{"type":"system","subtype":"init","session_id":"s","permissionMode":"bypassPermissions"}'
${script}
echo '{"type":"result","subtype":"success","is_error":false,"result":"done"}'
`);
  chmodSync(bin, 0o755);
  process.env.HARNESS_CLAUDE_BIN = bin;
  process.env.HARNESS_HOME = join(dir, "home");
  process.env.OPENCODE_API_KEY = "test-token";
  return { repo, mgr: new JobManager(repo, { runnerPath: RUNNER, pollMs: 50 }) };
}
async function run(mgr: JobManager, repo: string, role = "coder"): Promise<Job> {
  const { jobId } = await mgr.dispatch({ role, task: "t" });
  await mgr.wait([jobId], 40);
  return readJob(join(repo, ".harness", "jobs", jobId));
}
const detectTrees = (repo: string): string[] => {
  const dir = join(repo, ".harness", "worktrees");
  return existsSync(dir) ? readdirSync(dir).filter((n) => n.startsWith("detect-")) : [];
};
const ADD = 'echo new > "new-$$.txt"';

// The check runs in a sandbox, and macOS cannot nest one: skip only when already inside one.
describe.skipIf(sandboxed)("jobs in a repo without a configured check", { timeout: 60_000 }, () => {
  it("the first job finds the tests and is checked by them, and the checkout stays clean for the merge", async () => {
    const { repo, mgr } = setup(ADD);
    const job = await run(mgr, repo);
    expect(job.error).toBeUndefined();
    expect(job).toMatchObject({
      state: "done", testNote: { state: "passes", command: "npm test" }, verification: { command: "npm test", ok: true },
    });
    expect(mgr.result(job.id).job.testNote).toEqual({ state: "passes", command: "npm test" });
    expect(git(repo, "status", "--porcelain")).toBe("");
    expect(detectTrees(repo)).toEqual([]);
    expect(await mgr.merge(job.id, "merge")).toMatchObject({ ok: true, merged: true, verified: true });
  });

  it("the first job that breaks the tests fails with their output", async () => {
    const { repo, mgr } = setup("echo bad > value.txt", { test: "grep -q good value.txt || { echo value is bad; exit 1; }" });
    const job = await run(mgr, repo);
    expect(job.state).toBe("failed");
    expect(job.error).toContain("npm test");
    expect(job.error).toContain("value is bad");
  });

  it("tests that fail on untouched code never fail a job", async () => {
    const { repo, mgr } = setup(ADD, { value: "broken before" });
    const job = await run(mgr, repo);
    expect(job.state).toBe("done");
    expect(job.testNote?.state).toBe("fails");
    expect(job.verification).toBeUndefined();
    expect(await mgr.merge(job.id, "merge")).toMatchObject({ ok: true, merged: true });
  });

  it("the second job does not try again", async () => {
    const { repo, mgr } = setup(ADD);
    await run(mgr, repo);
    const checkedAt = readTestRecord(repo)!.checkedAt;
    const second = await run(mgr, repo);
    expect(second).toMatchObject({ state: "done", verification: { ok: true } });
    expect(second.testNote).toBeUndefined();
    expect(readTestRecord(repo)!.checkedAt).toBe(checkedAt);
  });

  it("a merge that would break the tests is refused", async () => {
    const { repo, mgr } = setup(ADD, { test: "test $(ls | grep -c new-) -lt 2" });
    const jobs = [await run(mgr, repo), await run(mgr, repo)];
    expect(await mgr.merge(jobs[0]!.id, "merge")).toMatchObject({ ok: true, verified: true });
    const refused = await mgr.merge(jobs[1]!.id, "merge");
    expect(refused).toMatchObject({ ok: false, reason: "VERIFY_FAILED" });
    expect(readTestRecord(repo)?.state).toBe("passes");
  });

  const breakMain = (repo: string): void => {
    writeFileSync(join(repo, "value.txt"), "bad\n");
    git(repo, "commit", "-qam", "break main");
  };

  it("tests that break on main later fail no job, and count again once main is repaired", async () => {
    const { repo, mgr } = setup(ADD);
    await run(mgr, repo);
    breakMain(repo);
    const job = await run(mgr, repo);
    expect(job.error).toBeUndefined();
    expect(job).toMatchObject({ state: "done", testNote: { state: "fails", command: "npm test" } });
    expect(job.verification).toBeUndefined();
    writeFileSync(join(repo, "value.txt"), "good\n");
    git(repo, "commit", "-qam", "repair main");
    expect(await run(mgr, repo)).toMatchObject({ state: "done", testNote: { state: "passes" }, verification: { ok: true } });
  });

  it("a merge is not refused for tests that already fail on main, and says so", async () => {
    const { repo, mgr } = setup(ADD);
    const jobs = [await run(mgr, repo), await run(mgr, repo)];
    breakMain(repo);
    const dry = await mgr.merge(jobs[0]!.id, "merge", { dryRun: true, verify: true });
    expect(dry).toMatchObject({ ok: true, clean: true, testNote: { state: "fails" } });
    expect(dry).not.toHaveProperty("verified");
    writeFileSync(join(repo, "other.txt"), "newer\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "still broken");
    const merged = await mgr.merge(jobs[1]!.id, "merge");
    expect(merged).toMatchObject({ ok: true, merged: true });
    expect(merged).not.toHaveProperty("verified");
    expect(readdirSync(join(repo, ".harness", "worktrees")).filter((n) => n.startsWith("verify-"))).toEqual([]);
  });

  it("dependencies are not blamed for tests that already fail on main", async () => {
    const { repo, mgr } = setup(ADD);
    const jobs = [await run(mgr, repo), await run(mgr, repo)];
    breakMain(repo);
    const { jobId } = await mgr.dispatch({ role: "coder", task: "t", dependsOn: jobs.map((j) => j.id) });
    await mgr.wait([jobId], 40);
    const job = readJob(join(repo, ".harness", "jobs", jobId));
    expect(job.error).toBeUndefined();
    expect(job).toMatchObject({ state: "done", testNote: { state: "fails" } });
  });

  it("a read-only job and detectTests: false try nothing", async () => {
    const readOnly = setup("true");
    expect((await run(readOnly.mgr, readOnly.repo, "explorer")).testNote).toBeUndefined();
    expect(readTestRecord(readOnly.repo)).toBeUndefined();
    const off = setup(ADD, { config: "detectTests: false\n" });
    expect(await run(off.mgr, off.repo)).toMatchObject({ state: "done", testNote: { state: "off" } });
    expect(readTestRecord(off.repo)).toBeUndefined();
  });

  it("a helper that fails stops the try, and no worktree is left", async () => {
    const { repo, mgr } = setup("sleep 1; exit 3", { test: "sleep 30" });
    const started = Date.now();
    const job = await run(mgr, repo);
    expect(job.state).toBe("failed");
    while (detectTrees(repo).length > 0 && Date.now() - started < 15_000) await new Promise((r) => setTimeout(r, 50));
    expect(detectTrees(repo)).toEqual([]);
    expect(Date.now() - started).toBeLessThan(15_000);
    expect(readTestRecord(repo)).toBeUndefined();
  });

  it("cancelling the helper stops the try, and no worktree is left", async () => {
    const { repo, mgr } = setup("sleep 30", { test: "sleep 30" });
    const { jobId } = await mgr.dispatch({ role: "coder", task: "t" });
    const until = async (done: () => boolean): Promise<void> => {
      const deadline = Date.now() + 15_000;
      while (!done()) {
        if (Date.now() > deadline) throw new Error("took too long");
        await new Promise((r) => setTimeout(r, 50));
      }
    };
    await until(() => detectTrees(repo).length === 1);
    mgr.cancel(jobId);
    await until(() => detectTrees(repo).length === 0);
    expect(readTestRecord(repo)).toBeUndefined();
  });

  it("a follow-up starts no try of its own", async () => {
    const { repo, mgr } = setup("exit 3", { test: "sleep 30" });
    const job = await run(mgr, repo);
    expect(job.state).toBe("failed");
    writeFileSync(process.env.HARNESS_CLAUDE_BIN!, readFileSync(process.env.HARNESS_CLAUDE_BIN!, "utf8").replace("exit 3", ADD));
    await mgr.followUp(job.id, "go on");
    await mgr.wait([job.id], 40);
    const after = readJob(join(repo, ".harness", "jobs", job.id));
    expect(after.state).toBe("done");
    expect(after.testNote).toBeUndefined();
    expect(readTestRecord(repo)).toBeUndefined();
  });

  it("doctor says what was found", async () => {
    const { repo, mgr } = setup(ADD);
    const doctor = (): string => {
      const lines: string[] = [];
      doctorCmd(repo, (l: string) => { lines.push(l); }, { probeBins: false });
      return lines.find((l) => l.includes("verify")) ?? "";
    };
    expect(doctor()).toContain("npm test (found automatically, not tried yet");
    await run(mgr, repo);
    expect(doctor()).toContain("npm test (found automatically, passes)");
  });
});

describe("leftover detect-* worktrees", () => {
  it("are removed unless their job is running", async () => {
    const { repo, mgr } = setup("true");
    for (const id of ["gone", "live"]) mkdirSync(join(repo, ".harness", "worktrees", `detect-${id}`), { recursive: true });
    mkdirSync(join(repo, ".harness", "jobs", "live"), { recursive: true });
    const record = { id: "live", role: "coder", profileName: "go", task: "t", baseRef: git(repo, "rev-parse", "HEAD"),
      branch: "harness/live", worktree: join(repo, ".harness", "worktrees", "live"), state: "running",
      createdAt: new Date().toISOString(), startedAt: new Date().toISOString(), runnerPid: process.pid };
    writeFileSync(join(repo, ".harness", "jobs", "live", "job.json"), JSON.stringify(record));
    await mgr.pruneStale();
    expect(detectTrees(repo)).toEqual(["detect-live"]);
    expect(readFileSync(join(repo, ".harness", "jobs", "live", "job.json"), "utf8")).toContain('"running"');
  });
});
