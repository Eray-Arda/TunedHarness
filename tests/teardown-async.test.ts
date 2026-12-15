import { describe, it, expect, afterEach } from "vitest";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runWorktreeCommandAsync } from "../src/git.js";
import { runTeardown } from "../src/jobs.js";

const dirs: string[] = [];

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

afterEach(() => {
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
    const cmd = `sh -c 'sleep 30 & echo $! > "${pidFile}"; wait'`;
    const started = Date.now();
    const r = await runWorktreeCommandAsync(d, cmd, 300);
    expect(r.timedOut).toBe(true);
    expect(r.ok).toBe(false);
    expect(Date.now() - started).toBeLessThan(5000);

    let pid: number | undefined;
    const readDeadline = Date.now() + 3000;
    while (Date.now() < readDeadline) {
      try {
        const raw = readFileSync(pidFile, "utf8").trim();
        const n = Number(raw);
        if (raw && Number.isInteger(n) && n > 0) {
          pid = n;
          break;
        }
      } catch { /* not written yet */ }
      await sleep(25);
    }
    expect(pid).toBeGreaterThan(0);

    const gone = (p: number): boolean => {
      try {
        process.kill(p, 0);
        return false;
      } catch (e) {
        return (e as NodeJS.ErrnoException).code === "ESRCH";
      }
    };
    const killDeadline = Date.now() + 3000;
    while (Date.now() < killDeadline && !gone(pid!)) await sleep(25);
    expect(gone(pid!)).toBe(true);
  });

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
