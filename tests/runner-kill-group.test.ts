import { describe, it, expect, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { JobManager, readJob } from "../src/jobs.js";

const ROOT = resolve(import.meta.dirname, "..");
const RUNNER = join(ROOT, "dist", "runner.js");

const dirs: string[] = [];
const pids: number[] = [];
const savedEnv = { ...process.env };
afterEach(() => {
  process.env = { ...savedEnv };
  for (const pid of pids.splice(0)) {
    if (pid > 1 && pid !== process.pid) { try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } }
  }
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}
async function until(cond: () => boolean, ms = 10_000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (cond()) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return cond();
}
function readPid(file: string): number {
  const pid = Number(readFileSync(file, "utf8").trim());
  pids.push(pid);
  return pid;
}

function setup(script: string, config = ""): { repo: string; pidFile: string; mgr: JobManager } {
  const d = realpathSync(mkdtempSync(join(tmpdir(), "th-killgroup-")));
  dirs.push(d);
  const repo = join(d, "repo");
  mkdirSync(join(repo, ".harness"), { recursive: true });
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "ignore" });
  git("init", "-q", "-b", "main");
  git("config", "user.name", "T");
  git("config", "user.email", "t@example.com");
  git("config", "commit.gpgsign", "false");
  writeFileSync(join(repo, ".gitignore"), ".harness/\n");
  git("add", "-A");
  git("commit", "-q", "-m", "init");
  writeFileSync(join(repo, ".harness", "config.yaml"),
    `roles:\n  coder: { profile: go }\nprofiles:\n  go: { backend: opencode-go, model: m1 }\n${config}`);
  const pidFile = join(d, "pid");
  const bin = join(d, "helper.sh");
  writeFileSync(bin, `#!/bin/sh\nPIDFILE='${pidFile}'\nIFS= read -r _first\n${script}\n`);
  chmodSync(bin, 0o755);
  process.env.HARNESS_HOME = join(d, "home");
  process.env.HARNESS_CLAUDE_BIN = bin;
  process.env.OPENCODE_API_KEY = "test-token";
  return { repo, pidFile, mgr: new JobManager(repo, { runnerPath: RUNNER, pollMs: 50 }) };
}

// A grandchild that ignores SIGTERM and holds no pipe, while the group leader dies on SIGTERM.
const STUBBORN = `sh -c 'trap "" TERM; echo $$ > "$0"; while :; do sleep 1; done' "$PIDFILE" >/dev/null 2>&1 </dev/null &`;
const init = (mode: string) =>
  `printf '%s\\n' '{"type":"system","subtype":"init","permissionMode":"${mode}","session_id":"s1"}'`;

describe("abnormal endings kill the helper's whole process group", () => {
  it.each([
    ["timeout", `${STUBBORN}\nexec sleep 60`, "helper:\n  timeoutMinutes: 0.1\n", "timed out"],
    ["stall", `${STUBBORN}\nexec sleep 60`, "helper:\n  stallMinutes: 0.03\n", "stalled"],
    ["wrong mode", `${STUBBORN}\nsleep 0.5\n${init("default")}\nexec sleep 60`, "", "permission mode"],
  ])("%s", async (_name, script, config, error) => {
    const { repo, pidFile, mgr } = setup(script, config);
    const { jobId } = await mgr.dispatch({ role: "coder", task: "t" });
    await mgr.wait([jobId], 40);
    expect(readJob(join(repo, ".harness", "jobs", jobId)).error).toContain(error);
    expect(await until(() => existsSync(pidFile))).toBe(true);
    const pid = readPid(pidFile);
    expect(await until(() => !alive(pid), 4000)).toBe(true);
  }, 60_000);

  it("cancel", async () => {
    const { pidFile, mgr } = setup(`${STUBBORN}\nexec sleep 60`);
    const { jobId } = await mgr.dispatch({ role: "coder", task: "t" });
    expect(await until(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").trim() !== "")).toBe(true);
    const pid = readPid(pidFile);
    mgr.cancel(jobId);
    expect(await until(() => !alive(pid), 5000)).toBe(true);
  }, 60_000);
});

describe("notify.timeoutSeconds", () => {
  it("is enforced by the runner without delaying the final state or blocking followUp", async () => {
    const { repo, pidFile, mgr } = setup(
      `${init("bypassPermissions")}\nprintf '%s\\n' '{"type":"result","subtype":"success","is_error":false,"result":"ok","session_id":"s1"}'`,
    );
    writeFileSync(join(repo, ".harness", "config.yaml"), `${readFileSync(join(repo, ".harness", "config.yaml"), "utf8")}notify:
  command: sleep 60 & echo $! > '${pidFile}'; wait
  timeoutSeconds: 4
`);
    const { jobId } = await mgr.dispatch({ role: "coder", task: "t" });
    await mgr.wait([jobId], 40);
    const dir = join(repo, ".harness", "jobs", jobId);
    expect(readJob(dir).state).toBe("done");
    expect(await until(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").trim() !== "")).toBe(true);
    const sleeper = readPid(pidFile);
    const runner = readJob(dir).pid!;
    expect(alive(sleeper)).toBe(true);
    expect(await until(() => existsSync(join(dir, "notify-wait")), 3000)).toBe(true);
    expect(alive(runner)).toBe(true);
    const before = Date.now();
    await mgr.followUp(jobId, "again");
    expect(Date.now() - before).toBeLessThan(3000);
    expect(await until(() => !alive(sleeper), 8000)).toBe(true);
    expect(await until(() => !alive(runner), 5000)).toBe(true);
    await mgr.wait([jobId], 40);
  }, 90_000);
});
