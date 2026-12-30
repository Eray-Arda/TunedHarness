import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { HarnessConfig } from "../src/config.js";
import { JobManager, readJob } from "../src/jobs.js";
import { compactJob } from "../src/mcp.js";
import { runConfiguredVerification, type VerifyResult } from "../src/verify.js";
import { verifyCacheDir } from "../src/verify-cache.js";
import { removeTree } from "./remove-tree.js";
import { sandboxed } from "./sandboxed.js";

const RUNNER = join(resolve(import.meta.dirname, ".."), "dist", "runner.js");
const NOTE = "passed on the second gate run";
const dirs: string[] = [];
const savedEnv = { ...process.env };
let dir: string;
let repo: string;

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "th-second-run-")));
  dirs.push(dir);
  process.env.HARNESS_HOME = join(dir, "home");
  repo = join(dir, "repo");
  mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  for (const [k, v] of [["user.name", "T"], ["user.email", "t@example.com"], ["commit.gpgsign", "false"]]) {
    git(repo, "config", k, v);
  }
  writeFileSync(join(repo, ".gitignore"), ".harness/\nseen\n");
  writeFileSync(join(repo, "a.txt"), "base\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "init");
});
afterEach(() => {
  process.env = { ...savedEnv };
  while (dirs.length) removeTree(dirs.pop()!);
});

const res = (over: Partial<VerifyResult> = {}): VerifyResult =>
  ({ ok: false, exitCode: 1, signal: null, timedOut: false, output: "first boom", durationMs: 5, ...over });
const pass = res({ ok: true, exitCode: 0, output: "all good" });

/** Run the gate with scripted results (the sandbox itself cannot be nested here) and count the runs. */
async function gate(
  results: VerifyResult[],
  o: {
    verify?: Partial<NonNullable<HarnessConfig["verify"]>>;
    during?: (run: number) => void | Promise<void>;
    beforeSecondRun?: () => Promise<void>;
    signal?: AbortSignal;
  } = {},
) {
  const limits: number[] = [];
  const out = await runConfiguredVerification(
    { command: "check", timeoutMinutes: 10, preMerge: true, postMerge: true, cache: true, secondRun: true, ...o.verify },
    {}, repo,
    {
      signal: o.signal,
      beforeSecondRun: o.beforeSecondRun,
      run: async (input) => {
        limits.push(input.timeoutMs);
        await o.during?.(limits.length);
        return results[limits.length - 1]!;
      },
    },
  );
  return { ...out, limits, runs: limits.length };
}

describe("verify.secondRun", () => {
  it("accepts a pass on the second run and keeps what failed first", async () => {
    const r = await gate([res({ exitCode: 3 }), pass]);
    expect(r.runs).toBe(2);
    expect(r.result.ok).toBe(true);
    expect(r.record).toMatchObject({
      ok: true, exitCode: 0, runs: 2, outputTail: "all good",
      firstFailure: { exitCode: 3, durationMs: 5, outputTail: "first boom" },
    });
  });

  it("fails when both runs fail, with the second output", async () => {
    const r = await gate([res(), res({ exitCode: 2, output: "second boom" })]);
    expect(r.runs).toBe(2);
    expect(r.result).toMatchObject({ ok: false, exitCode: 2 });
    expect(r.record).toMatchObject({ ok: false, runs: 2, exitCode: 2, outputTail: "second boom" });
    expect(r.record.firstFailure?.outputTail).toBe("first boom");
  });

  it("runs once when it is off or the first run passes", async () => {
    const off = await gate([res()], { verify: { secondRun: false } });
    expect(off.runs).toBe(1);
    expect(off.record).not.toHaveProperty("runs");
    expect(off.record).not.toHaveProperty("firstFailure");
    expect((await gate([pass])).runs).toBe(1);
  });

  it.each([
    ["a timeout", res({ timedOut: true, exitCode: null, signal: "SIGTERM" })],
    ["a timeout that still exited", res({ timedOut: true })],
    ["a kill", res({ exitCode: null, signal: "SIGKILL" })],
    ["a gate that could not start", res({ exitCode: null })],
    ["exit 0 without a pass", res({ exitCode: 0 })],
    ["a command that is not executable", res({ exitCode: 126 })],
    ["a missing command", res({ exitCode: 127 })],
    ["a killed child", res({ exitCode: 137 })],
    ["a sandbox that did not start", res({ exitCode: 71, output: "sandbox-exec: sandbox_apply: Operation not permitted" })],
  ])("does not repeat after %s", async (_name, first) => {
    const r = await gate([first, pass]);
    expect(r.runs).toBe(1);
    expect(r.result.ok).toBe(false);
  });

  it("repeats an ordinary exit 71", async () => {
    expect((await gate([res({ exitCode: 71 }), pass])).result.ok).toBe(true);
  });

  it("does not repeat when the first run changed a tracked file, added a file or moved HEAD", async () => {
    const changes = [
      () => writeFileSync(join(repo, "new.txt"), "x"),
      () => { git(repo, "add", "-A"); git(repo, "commit", "-q", "-m", "gate commit"); },
      () => writeFileSync(join(repo, "a.txt"), "changed\n"),
    ];
    for (const change of changes) expect((await gate([res(), pass], { during: change })).runs).toBe(1);
  });

  it("never runs git again in a worktree with a submodule, where the first run could have planted settings", async () => {
    // What a clone without its submodules looks like: the entry is committed and its directory is empty.
    git(repo, "update-index", "--add", "--cacheinfo", `160000,${git(repo, "rev-parse", "HEAD").trim()},sub`);
    git(repo, "commit", "-q", "-m", "submodule");
    mkdirSync(join(repo, "sub"));
    const planted = join(dir, "planted-ran");
    const r = await gate([res(), pass], {
      verify: { cache: false },
      during: () => {
        const sub = join(repo, "sub");
        git(sub, "init", "-q");
        git(sub, "config", "core.fsmonitor", `touch ${planted}; false`);
      },
    });
    expect(existsSync(planted)).toBe(false);
    expect(r.runs).toBe(1);
  });

  it("gives the second run only the time that is left", async () => {
    const slow = () => new Promise<void>((r) => setTimeout(r, 300));
    const r = await gate([res(), pass], { during: (n) => (n === 1 ? slow() : undefined) });
    expect(r.limits[0]).toBe(600_000);
    expect(r.limits[1]).toBeLessThanOrEqual(599_710);
    expect(r.limits[1]).toBeGreaterThan(590_000);
    expect((await gate([res(), pass], { verify: { timeoutMinutes: 0.004 }, during: slow })).runs).toBe(1);
  });

  it.each([
    ["ran out of time", res({ timedOut: true, exitCode: null, output: "second" })],
    ["was killed", res({ exitCode: null, signal: "SIGKILL", output: "second" })],
  ])("keeps the first failure when the second run %s", async (_name, second) => {
    const r = await gate([res({ exitCode: 4 }), second]);
    expect(r.runs).toBe(2);
    expect(r.result).toMatchObject({ ok: false, exitCode: 4, timedOut: false });
    expect(r.record).toMatchObject({ exitCode: 4, outputTail: "first boom", secondRunIncomplete: true });
    expect(r.record).not.toHaveProperty("runs");
  });

  it("does not repeat after a cancel", async () => {
    const stop = new AbortController();
    const r = await gate([res(), pass], { signal: stop.signal, during: () => stop.abort() });
    expect(r.runs).toBe(1);
  });

  it("does not start the second run when the cancel arrives while the copies are refreshed", async () => {
    const stop = new AbortController();
    const r = await gate([res(), pass], { signal: stop.signal, beforeSecondRun: async () => stop.abort() });
    expect(r.runs).toBe(1);
    expect(r.result.ok).toBe(false);
  });

  it("prepares the worktree between the runs, and keeps the first failure when that fails", async () => {
    const order: string[] = [];
    await gate([res(), pass], {
      during: (n) => { order.push(`run ${n}`); },
      beforeSecondRun: async () => { order.push("prepare"); },
    });
    expect(order).toEqual(["run 1", "prepare", "run 2"]);
    const r = await gate([res(), pass], { beforeSecondRun: async () => { throw new Error("no space"); } });
    expect(r.runs).toBe(1);
    expect(r.record).toMatchObject({ ok: false, outputTail: "first boom" });
  });

  it("never caches a second-run pass, but still caches a first-run pass", async () => {
    await gate([res(), pass]);
    expect(existsSync(verifyCacheDir(repo))).toBe(false);
    await gate([pass]);
    expect((await gate([res()])).record.cached).toBe(true);
  });

  it("keeps up to 4,000 characters of the first output", async () => {
    const long = `FAIL the test\n${"x\n".repeat(60)}`;
    expect((await gate([res({ output: long }), pass])).record.firstFailure?.outputTail).toContain("FAIL the test");
    const huge = await gate([res({ output: "y".repeat(9000) }), pass]);
    expect(huge.record.firstFailure?.outputTail).toHaveLength(4000);
  });
});

// Each job runs its verify command in a sandbox, and macOS cannot nest one: skip only when already inside one.
describe.skipIf(sandboxed)("jobs with verify.secondRun", { timeout: 60_000 }, () => {
  /** Fails the first time in each worktree. It also spoils the copied dependency, which a second run must not see. */
  const FLAKY = "if [ -f seen ]; then grep -q good node_modules/dep; else touch seen; echo bad > node_modules/dep; echo FAIL flaky; exit 3; fi";

  function setup(command: string, extra = ""): JobManager {
    mkdirSync(join(repo, "node_modules"));
    writeFileSync(join(repo, "node_modules", "dep"), "good\n");
    mkdirSync(join(repo, ".harness"));
    writeFileSync(join(repo, ".harness", "config.yaml"), `roles:
  coder: { profile: go }
profiles:
  go: { backend: opencode-go, model: m }
verify:
  command: ${JSON.stringify(command)}
${extra}worktree:
  copy: [node_modules]
`);
    const bin = join(dir, "claude");
    writeFileSync(bin, `#!/bin/sh
echo '{"type":"system","subtype":"init","session_id":"s","permissionMode":"bypassPermissions"}'
echo x > "f-$(basename "$PWD")"
echo '{"type":"result","subtype":"success","is_error":false,"result":"done"}'
`);
    chmodSync(bin, 0o755);
    process.env.HARNESS_CLAUDE_BIN = bin;
    process.env.OPENCODE_API_KEY = "test-token";
    return new JobManager(repo, { runnerPath: RUNNER, pollMs: 50 });
  }
  async function run(mgr: JobManager, dependsOn?: string[]) {
    const { jobId } = await mgr.dispatch({ role: "coder", task: "t", ...(dependsOn ? { dependsOn } : {}) });
    await mgr.wait([jobId], 40);
    return readJob(join(repo, ".harness", "jobs", jobId));
  }
  function moveMain(): void {
    writeFileSync(join(repo, "b.txt"), "main moved\n");
    git(repo, "add", "b.txt");
    git(repo, "commit", "-q", "-m", "move main");
  }

  it("finishes the job, says so, and repeats the gate again before merging", async () => {
    const mgr = setup(FLAKY, "  secondRun: true\n");
    const job = await run(mgr);
    expect(job.error).toBeUndefined();
    expect(job.state).toBe("done");
    expect(job.verification).toMatchObject({ ok: true, runs: 2, firstFailure: { exitCode: 3, outputTail: "FAIL flaky" } });
    expect(compactJob(job)).toMatchObject({ gate: NOTE });
    moveMain();
    expect(await mgr.merge(job.id, "merge", { dryRun: true, verify: true }))
      .toMatchObject({ verified: true, verification: { runs: 2 } });
    const merged = await mgr.merge(job.id);
    expect(merged).toMatchObject({ ok: true, verified: true, verification: { runs: 2, firstFailure: { exitCode: 3 } } });
  });

  it("also repeats a check that runs after the merge", async () => {
    const mgr = setup(FLAKY, "  secondRun: true\n  preMerge: false\n");
    const job = await run(mgr);
    expect(await mgr.merge(job.id)).toMatchObject({ ok: true, verified: true, verification: { runs: 2 } });
  });

  it("fails the job as before when it is off", async () => {
    const job = await run(setup(FLAKY));
    expect(job.state).toBe("failed");
    expect(job.error).toMatch(/^verification failed \(exit 3\): /);
    expect(compactJob(job)).not.toHaveProperty("gate", NOTE);
  });

  it("says that the gate failed twice", async () => {
    const job = await run(setup("echo broken; exit 5", "  secondRun: true\n"));
    expect(job.state).toBe("failed");
    expect(job.error).toMatch(/^verification failed twice \(exit 5\): .*\nbroken$/s);
  });

  it("covers the check of several dependencies together", async () => {
    const mgr = setup(FLAKY, "  secondRun: true\n");
    const [a, b] = await Promise.all([run(mgr), run(mgr)]);
    const job = await run(mgr, [a.id, b.id]);
    expect(job.error).toBeUndefined();
    expect(job.state).toBe("done");
    // The job's own check came later in the same worktree and passed at once.
    expect(job.verification).toMatchObject({ ok: true });
    expect(job.verification).not.toHaveProperty("runs");
  });
});
