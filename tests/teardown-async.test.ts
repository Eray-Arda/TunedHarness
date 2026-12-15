import { describe, it, expect, afterEach } from "vitest";
import { spawnSync } from "node:child_process";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runWorktreeCommandAsync } from "../src/git.js";
import { runTeardown } from "../src/jobs.js";

const dirs: string[] = [];
const leakedPids: number[] = [];

function tempDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}

function writeConfig(repoRoot: string, teardown: string): void {
  mkdirSync(join(repoRoot, ".harness"), { recursive: true });
  writeFileSync(
    join(repoRoot, ".harness", "config.yaml"),
    `maxParallel: 3
roles:
  coder: { profile: go }
profiles:
  go: { backend: opencode-go, model: m1 }
worktree:
  teardown: '${teardown}'
`,
  );
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Only ESRCH counts as dead: EPERM (or anything else) means the process still exists. */
function gone(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ESRCH";
  }
}

async function waitForPidFile(pidFile: string, timeoutMs = 3000): Promise<number | undefined> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const raw = readFileSync(pidFile, "utf8").trim();
      const n = Number(raw);
      if (raw && Number.isInteger(n) && n > 0) return n;
    } catch { /* not written yet */ }
    await sleep(25);
  }
  return undefined;
}

async function waitDead(pid: number, timeoutMs = 3000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && !gone(pid)) await sleep(25);
  return gone(pid);
}

function hasCommand(bin: string): boolean {
  return spawnSync("sh", ["-c", `command -v ${bin}`], { stdio: "ignore" }).status === 0;
}

const daemonTool: "setsid" | "perl" | undefined = hasCommand("setsid")
  ? "setsid"
  : hasCommand("perl")
    ? "perl"
    : undefined;

afterEach(() => {
  while (leakedPids.length) {
    const pid = leakedPids.pop()!;
    try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
  }
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("runWorktreeCommandAsync", () => {
  it("returns ok, exit status and combined output for a trivial command", async () => {
    const ok = await runWorktreeCommandAsync(process.cwd(), "echo out; echo err >&2");
    expect(ok.ok).toBe(true);
    expect(ok.status).toBe(0);
    expect(ok.signal).toBeNull();
    expect(ok.timedOut).toBe(false);
    expect(ok.output).toContain("out");
    expect(ok.output).toContain("err");

    const bad = await runWorktreeCommandAsync(process.cwd(), "echo nope >&2; exit 4");
    expect(bad.ok).toBe(false);
    expect(bad.status).toBe(4);
    expect(bad.timedOut).toBe(false);
    expect(bad.output).toContain("nope");
  });

  it("on timeout kills the whole process group, including background children", async () => {
    const d = tempDir("th-teardown-group-");
    const pidFile = join(d, "sleep.pid");
    const timeoutMs = 1500;
    const started = Date.now();
    const run = runWorktreeCommandAsync(d, `sleep 30 & echo $! > "${pidFile}"; wait`, timeoutMs);
    const pid = await waitForPidFile(pidFile);
    if (pid !== undefined) leakedPids.push(pid);
    expect(pid).toBeGreaterThan(0);
    const r = await run;
    expect(r.timedOut).toBe(true);
    expect(r.ok).toBe(false);
    expect(Date.now() - started).toBeLessThan(timeoutMs + 4000);
    expect(await waitDead(pid!)).toBe(true);
  }, 15000);

  it("escalates to SIGKILL when the process group ignores SIGTERM", async () => {
    const d = tempDir("th-teardown-ignore-");
    const timeoutMs = 800;
    const started = Date.now();
    const r = await runWorktreeCommandAsync(d, "trap '' TERM; sleep 30", timeoutMs);
    expect(r.timedOut).toBe(true);
    expect(r.ok).toBe(false);
    // Must not wait forever: SIGKILL lands 2 s after the timeout, then the child exits.
    expect(Date.now() - started).toBeLessThan(timeoutMs + 4000);
  }, 15000);

  it.skipIf(!daemonTool)("does not hang when a session-detached descendant holds the pipes open", async () => {
    const d = tempDir("th-teardown-daemon-");
    const pidFile = join(d, "daemon.pid");
    const cmd = daemonTool === "setsid"
      ? `setsid sh -c 'echo $$ > "${pidFile}"; exec sleep 30' & wait`
      : `perl -e 'use POSIX; POSIX::setsid(); open my $f, ">", $ARGV[0]; print $f $$; close $f; sleep 30' "${pidFile}" & wait`;
    const timeoutMs = 1000;
    const started = Date.now();
    const run = runWorktreeCommandAsync(d, cmd, timeoutMs);
    const pid = await waitForPidFile(pidFile);
    if (pid !== undefined) leakedPids.push(pid);
    expect(pid).toBeGreaterThan(0);
    const r = await run;
    expect(r.timedOut).toBe(true);
    expect(r.ok).toBe(false);
    // Timeout + 2 s SIGTERM->SIGKILL grace + ~1 s forced settle; the daemon still holds the pipes.
    expect(Date.now() - started).toBeLessThan(timeoutMs + 4000);
  }, 15000);

  it("resolves ok: false without throwing when the cwd does not exist", async () => {
    const missing = join(tmpdir(), `th-missing-cwd-${process.pid}-${Date.now()}`);
    const r = await runWorktreeCommandAsync(missing, "echo hi", 1000);
    expect(r.ok).toBe(false);
    expect(r.timedOut).toBe(false);
    expect(r.status).toBeNull();
  });
});

describe("runTeardown", () => {
  it("logs a failing teardown to teardown.log in the job dir", async () => {
    const root = tempDir("th-teardown-repo-");
    const wt = tempDir("th-teardown-wt-");
    writeConfig(root, "echo teardown-boom >&2; exit 7");
    const jobDir = join(root, ".harness", "jobs", "j-tear");
    await runTeardown(root, jobDir, wt);
    const log = readFileSync(join(jobDir, "teardown.log"), "utf8");
    expect(log).toContain("worktree.teardown failed (exit 7)");
    expect(log).toContain("teardown-boom");
  });

  it("logs a timed-out teardown to teardown.log", async () => {
    const root = tempDir("th-teardown-repo-");
    const wt = tempDir("th-teardown-wt-");
    writeConfig(root, "sleep 30");
    const jobDir = join(root, ".harness", "jobs", "j-tear-timeout");
    await runTeardown(root, jobDir, wt, 200);
    const log = readFileSync(join(jobDir, "teardown.log"), "utf8");
    expect(log).toContain("worktree.teardown failed (timed out after 0.2s)");
  });

  it("writes no log when the teardown succeeds or the worktree is gone", async () => {
    const root = tempDir("th-teardown-repo-");
    const wt = tempDir("th-teardown-wt-");
    writeConfig(root, "echo fine");
    const jobDir = join(root, ".harness", "jobs", "j-tear");
    await runTeardown(root, jobDir, wt);
    expect(existsSync(join(jobDir, "teardown.log"))).toBe(false);
    await runTeardown(root, jobDir, join(wt, "missing"));
    expect(existsSync(join(jobDir, "teardown.log"))).toBe(false);
  });
});
