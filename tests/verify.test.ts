import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import {
  mkdtempSync, mkdirSync, symlinkSync, writeFileSync, existsSync, readFileSync, realpathSync, chmodSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { JobManager, readJob, type Job } from "../src/jobs.js";
import { listMessages } from "../src/messages.js";
import { runVerification } from "../src/verify.js";
import { removeTree } from "./remove-tree.js";

let dirs: string[] = [];
beforeEach(() => {
  dirs = [];
});
afterEach(() => {
  while (dirs.length) removeTree(dirs.pop()!);
});
function dir(prefix = "th-verify-"): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}
const envWith = (extra: Record<string, string> = {}) => ({ ...process.env, ...extra });
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Synthetic secret and cache files under a harness home, mirroring its key store and caches. */
function writeHarnessHomeData(root: string): string[] {
  mkdirSync(join(root, "mcp-cache", "ab"), { recursive: true });
  mkdirSync(join(root, "verify-cache", "repo"), { recursive: true });
  const files: [string, string][] = [
    ["secrets.env", "SYNTHETIC-HARNESS-HOME-SECRET\n"],
    ["mcp-cache/ab/cd.json", "SYNTHETIC-MCP-CACHE-SECRET\n"],
    ["verify-cache/repo/key.json", "SYNTHETIC-VERIFY-CACHE-SECRET\n"],
  ];
  for (const [rel, content] of files) writeFileSync(join(root, rel), content);
  return files.map(([, content]) => content.trim());
}

// Spawns a detached descendant that inherits stdout/stderr, so it escapes process-group kills
// and keeps the verification pipes open after the direct child exits.
const HOLDER_SCRIPT = `
  import { spawn } from "node:child_process";
  import { writeFileSync } from "node:fs";
  console.log("holder-started");
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    detached: true,
    stdio: "inherit",
  });
  child.unref();
  writeFileSync("detached.pid", String(child.pid));
  setInterval(() => {}, 1000);
`;

function readDetachedPid(cwd: string): number | undefined {
  try {
    const pid = Number(readFileSync(join(cwd, "detached.pid"), "utf8").trim());
    return Number.isInteger(pid) && pid > 0 ? pid : undefined;
  } catch {
    return undefined;
  }
}

async function killDetached(pid: number): Promise<void> {
  try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
  const end = Date.now() + 3000;
  while (Date.now() < end) {
    try { process.kill(pid, 0); } catch { return; }
    await sleep(25);
  }
  try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
}

describe("runVerification", () => {
  it("runs a passing command in the worktree and captures output", async () => {
    const cwd = dir();
    const r = await runVerification({ command: "echo verified > marker.txt && cat marker.txt", cwd, timeoutMs: 10_000, env: envWith() });
    expect(r.ok).toBe(true);
    expect(r.exitCode).toBe(0);
    expect(r.timedOut).toBe(false);
    expect(r.output).toContain("verified");
    expect(existsSync(join(cwd, "marker.txt"))).toBe(true);
  });

  it("fails with the exit code and stderr output", async () => {
    const r = await runVerification({ command: "echo boom >&2; exit 7", cwd: dir(), timeoutMs: 10_000, env: envWith() });
    expect(r.ok).toBe(false);
    expect(r.exitCode).toBe(7);
    expect(r.output).toContain("boom");
  });

  it("blocks network access", async () => {
    const r = await runVerification({
      command: "curl -sS -m 3 https://example.com -o /dev/null",
      cwd: dir(), timeoutMs: 10_000, env: envWith(),
    });
    expect(r.ok).toBe(false);
  });

  it("allows localhost binding and localhost requests for tests, while external network stays blocked", async () => {
    const script = `
      import { createServer } from "node:http";
      const server = createServer((req, res) => res.end("local-ok"));
      server.listen(0, "127.0.0.1", async () => {
        const port = server.address().port;
        const res = await fetch("http://127.0.0.1:" + port + "/");
        let external = "blocked";
        try { await fetch("https://example.com"); external = "reachable"; } catch {}
        console.log((await res.text()) + " external=" + external);
        server.close();
      });
    `;
    const cwd = dir();
    writeFileSync(join(cwd, "local-test.mjs"), script);
    const r = await runVerification({
      command: "node local-test.mjs",
      cwd, timeoutMs: 10_000, env: envWith(),
    });
    expect(r.ok).toBe(true);
    expect(r.output).toContain("local-ok");
    expect(r.output).toContain("external=blocked");
  });

  it("blocks writes outside the worktree", async () => {
    const parent = dir();
    const cwd = join(parent, "wt");
    mkdirSync(cwd);
    const outside = join(parent, "escaped.txt");
    const r = await runVerification({
      command: `echo nope > ${JSON.stringify(outside)}`,
      cwd, timeoutMs: 10_000, env: envWith(),
    });
    expect(r.ok).toBe(false);
    expect(existsSync(outside)).toBe(false);
  });

  it("blocks reads of a sensitive file under HOME", async () => {
    const fakeHome = dir("th-home-");
    const secret = join(fakeHome, ".npmrc");
    writeFileSync(secret, "TOP-SECRET-TOKEN\n");
    const r = await runVerification({
      command: `cat ${JSON.stringify(secret)}; echo done`,
      cwd: dir(), timeoutMs: 10_000, env: envWith({ HOME: fakeHome }),
    });
    expect(r.output).toContain("done");
    expect(r.output).not.toContain("TOP-SECRET-TOKEN");
  });

  it.runIf(process.platform === "linux" || process.platform === "darwin")(
    "blocks reads of a symlinked sensitive directory",
    async () => {
      const fakeHome = dir("th-home-");
      const real = dir("th-dotfiles-");
      writeFileSync(join(real, "id_rsa"), "TOP-SECRET-KEY\n");
      symlinkSync(real, join(fakeHome, ".ssh"));
      const r = await runVerification({
        command: `cat ${JSON.stringify(join(fakeHome, ".ssh", "id_rsa"))} ${JSON.stringify(join(real, "id_rsa"))}; echo done`,
        cwd: dir(), timeoutMs: 10_000, env: envWith({ HOME: fakeHome }),
      });
      expect(r.output).toContain("done");
      expect(r.output).not.toContain("TOP-SECRET-KEY");
    },
  );

  it.runIf(process.platform === "darwin")(
    "blocks reads through a symlinked parent of a sensitive path",
    async () => {
      const fakeHome = dir("th-home-");
      const real = dir("th-dotfiles-");
      mkdirSync(join(real, "gcloud"));
      writeFileSync(join(real, "gcloud", "credentials.db"), "TOP-SECRET-GCLOUD\n");
      symlinkSync(real, join(fakeHome, ".config"));
      const r = await runVerification({
        command: `cat ${JSON.stringify(join(fakeHome, ".config", "gcloud", "credentials.db"))} ` +
          `${JSON.stringify(join(real, "gcloud", "credentials.db"))}; echo done`,
        cwd: dir(), timeoutMs: 10_000, env: envWith({ HOME: fakeHome }),
      });
      expect(r.output).toContain("done");
      expect(r.output).not.toContain("TOP-SECRET-GCLOUD");
    },
  );

  it.runIf(process.platform === "darwin")(
    "tolerates missing and broken sensitive symlinks",
    async () => {
      const fakeHome = dir("th-home-");
      writeFileSync(join(fakeHome, ".profile"), "HOME-VISIBLE\n");
      symlinkSync(join(fakeHome, "missing-target"), join(fakeHome, ".ssh"));
      const r = await runVerification({
        command: `cat ${JSON.stringify(join(fakeHome, ".profile"))}; echo done`,
        cwd: dir(), timeoutMs: 10_000, env: envWith({ HOME: fakeHome }),
      });
      expect(r.ok).toBe(true);
      expect(r.output).toContain("HOME-VISIBLE");
      expect(r.output).toContain("done");
    },
  );

  it.runIf(process.platform === "darwin")(
    "denies reads when a sensitive symlink targets HOME or the worktree",
    async () => {
      const fakeHome = dir("th-home-");
      const cwd = dir("th-work-");
      writeFileSync(join(fakeHome, "home-secret.txt"), "TOP-SECRET-HOME\n");
      writeFileSync(join(cwd, "cwd-secret.txt"), "TOP-SECRET-CWD\n");
      symlinkSync(fakeHome, join(fakeHome, ".ssh"));
      symlinkSync(cwd, join(fakeHome, ".aws"));
      const r = await runVerification({
        command: `cat ${JSON.stringify(join(fakeHome, "home-secret.txt"))} ` +
          `${JSON.stringify(join(fakeHome, ".ssh", "home-secret.txt"))} ` +
          `${JSON.stringify(join(cwd, "cwd-secret.txt"))} ` +
          `${JSON.stringify(join(fakeHome, ".aws", "cwd-secret.txt"))}; echo done`,
        cwd, timeoutMs: 10_000, env: envWith({ HOME: fakeHome }),
      });
      expect(r.output).not.toContain("TOP-SECRET-HOME");
      expect(r.output).not.toContain("TOP-SECRET-CWD");
    },
  );

  it("blocks writes into a sensitive directory", async () => {
    const fakeHome = dir("th-home-");
    mkdirSync(join(fakeHome, ".ssh"));
    const planted = join(fakeHome, ".ssh", "authorized_keys");
    const r = await runVerification({
      command: `echo nope > ${JSON.stringify(planted)}`,
      cwd: dir(), timeoutMs: 10_000, env: envWith({ HOME: fakeHome }),
    });
    expect(r.ok).toBe(false);
    expect(existsSync(planted)).toBe(false);
  });

  it("blocks reads of sensitive paths under HOME", async () => {
    const fakeHome = dir("th-home-");
    mkdirSync(join(fakeHome, ".ssh"));
    const secret = join(fakeHome, ".ssh", "id_rsa");
    writeFileSync(secret, "TOP-SECRET-KEY\n");
    const r = await runVerification({
      command: `cat ${JSON.stringify(secret)}`,
      cwd: dir(), timeoutMs: 10_000, env: envWith({ HOME: fakeHome }),
    });
    expect(r.ok).toBe(false);
    expect(r.output).not.toContain("TOP-SECRET-KEY");
  });

  it("removes credential variables (including custom tokenEnv) from the command environment", async () => {
    const r = await runVerification({
      command: 'test -z "$OPENCODE_API_KEY" && test -z "$ANTHROPIC_AUTH_TOKEN" && test -z "$MY_GATEWAY_KEY" && echo clean',
      cwd: dir(), timeoutMs: 10_000,
      env: envWith({ OPENCODE_API_KEY: "sk-secret", ANTHROPIC_AUTH_TOKEN: "tok", MY_GATEWAY_KEY: "gw" }),
      secretEnvNames: ["MY_GATEWAY_KEY"],
    });
    expect(r.ok).toBe(true);
    expect(r.output).toContain("clean");
    expect(r.output).not.toContain("sk-secret");
  });

  it("scrubs DEEPSEEK_API_KEY and all existing credential and backend variables", async () => {
    const names = [
      "DEEPSEEK_API_KEY",
      "ANTHROPIC_AUTH_TOKEN",
      "ANTHROPIC_API_KEY",
      "ANTHROPIC_CUSTOM_HEADERS",
      "ANTHROPIC_BASE_URL",
      "OPENCODE_API_KEY",
      "CLAUDE_CONFIG_DIR",
      "MY_GATEWAY_KEY",
    ];
    const secretEnv = Object.fromEntries(names.map((n) => [n, `synthetic-secret-${n}`]));
    const checks = names.map((n) => `test -z "$${n}"`).join(" && ");
    const r = await runVerification({
      command: `${checks} && echo clean`,
      cwd: dir(), timeoutMs: 10_000,
      env: envWith(secretEnv),
      secretEnvNames: ["MY_GATEWAY_KEY"],
    });
    expect(r.ok).toBe(true);
    expect(r.output).toContain("clean");
    for (const name of names) {
      expect(r.output).not.toContain(`synthetic-secret-${name}`);
    }
  });

  it.runIf(process.platform === "linux" || process.platform === "darwin")(
    "hides a custom HARNESS_HOME and its secret and cache data",
    async () => {
      const fakeHome = dir("th-home-");
      const harnessHome = dir("th-harness-home-");
      const secrets = writeHarnessHomeData(harnessHome);
      const r = await runVerification({
        command: `cat "$HARNESS_HOME/secrets.env" ` +
          `${JSON.stringify(join(harnessHome, "mcp-cache", "ab", "cd.json"))} ` +
          `${JSON.stringify(join(harnessHome, "verify-cache", "repo", "key.json"))}; echo done`,
        cwd: dir(), timeoutMs: 10_000,
        env: envWith({ HOME: fakeHome, HARNESS_HOME: harnessHome }),
      });
      expect(r.output).toContain("done");
      for (const secret of secrets) expect(r.output).not.toContain(secret);
    },
  );

  it.runIf(process.platform === "linux" || process.platform === "darwin")(
    "hides the canonical target of a symlinked custom HARNESS_HOME",
    async () => {
      const fakeHome = dir("th-home-");
      const realHome = dir("th-real-harness-home-");
      const linkedHome = join(dir("th-link-parent-"), "harness-home");
      symlinkSync(realHome, linkedHome);
      const secrets = writeHarnessHomeData(realHome);
      const r = await runVerification({
        command: `cat ${JSON.stringify(join(linkedHome, "secrets.env"))} ` +
          `${JSON.stringify(join(realHome, "secrets.env"))} ` +
          `${JSON.stringify(join(realHome, "mcp-cache", "ab", "cd.json"))} ` +
          `${JSON.stringify(join(realHome, "verify-cache", "repo", "key.json"))}; echo done`,
        cwd: dir(), timeoutMs: 10_000,
        env: envWith({ HOME: fakeHome, HARNESS_HOME: linkedHome }),
      });
      expect(r.output).toContain("done");
      for (const secret of secrets) expect(r.output).not.toContain(secret);
    },
  );

  it("keeps the result when its temporary directory cannot be removed", async () => {
    const r = await runVerification({
      command: 'mkdir "$TMPDIR/locked" && touch "$TMPDIR/locked/f" && chmod 500 "$TMPDIR/locked" && echo "$TMPDIR"',
      cwd: dir(), timeoutMs: 10_000, env: envWith(),
    });
    const temp = r.output.trim();
    chmodSync(join(temp, "locked"), 0o700);
    dirs.push(temp);
    expect(r).toMatchObject({ ok: true, exitCode: 0 });
  });

  it("times out and kills the command", async () => {
    const start = Date.now();
    const r = await runVerification({ command: "sleep 20", cwd: dir(), timeoutMs: 300, env: envWith() });
    expect(r.ok).toBe(false);
    expect(r.timedOut).toBe(true);
    expect(Date.now() - start).toBeLessThan(4000);
  });

  it("settles bounded on timeout when a detached descendant keeps the pipes open", { timeout: 15_000 }, async () => {
    const cwd = dir();
    writeFileSync(join(cwd, "holder.mjs"), HOLDER_SCRIPT);
    const start = Date.now();
    try {
      const r = await runVerification({ command: "node holder.mjs", cwd, timeoutMs: 400, env: envWith() });
      expect(r.ok).toBe(false);
      expect(r.timedOut).toBe(true);
      expect(r.output).toContain("holder-started");
      expect(Date.now() - start).toBeLessThan(4000);
    } finally {
      const pid = readDetachedPid(cwd);
      if (pid !== undefined) await killDetached(pid);
    }
  });

  it("settles bounded on abort when a detached descendant keeps the pipes open", { timeout: 15_000 }, async () => {
    const cwd = dir();
    writeFileSync(join(cwd, "holder.mjs"), HOLDER_SCRIPT);
    const controller = new AbortController();
    const pending = runVerification({
      command: "node holder.mjs", cwd, timeoutMs: 10_000, env: envWith(), signal: controller.signal,
    });
    try {
      const waitEnd = Date.now() + 5000;
      while (Date.now() < waitEnd && readDetachedPid(cwd) === undefined) await sleep(25);
      expect(readDetachedPid(cwd)).toBeDefined();
      const abortStart = Date.now();
      controller.abort();
      const r = await pending;
      expect(Date.now() - abortStart).toBeLessThan(1500);
      expect(r.ok).toBe(false);
      expect(r.timedOut).toBe(false);
      expect(r.signal).toBe("SIGKILL");
    } finally {
      controller.abort();
      const pid = readDetachedPid(cwd);
      if (pid !== undefined) await killDetached(pid);
      await pending.catch(() => {});
    }
  });

  it("settles immediately when the abort signal is already aborted", async () => {
    const cwd = dir();
    const controller = new AbortController();
    controller.abort();
    const start = Date.now();
    const r = await runVerification({
      command: "touch should-not-run", cwd, timeoutMs: 10_000, env: envWith(), signal: controller.signal,
    });
    expect(r.ok).toBe(false);
    expect(r.timedOut).toBe(false);
    expect(r.signal).toBeNull();
    expect(r.output).toBe("verification aborted");
    expect(existsSync(join(cwd, "should-not-run"))).toBe(false);
    expect(Date.now() - start).toBeLessThan(500);
  });
});

describe("runner with verify: messages and stopping", () => {
  const ROOT = resolve(import.meta.dirname, "..");
  const RUNNER = join(ROOT, "dist", "runner.js");
  const FAKE = join(ROOT, "tests", "fixtures", "fake-claude.mjs");
  const ENV_KEYS = [
    "HARNESS_HOME", "HARNESS_CLAUDE_BIN", "OPENCODE_API_KEY", "FAKE_SIDE_DIR",
    "FAKE_MODE", "FAKE_SLEEP_SEC", "HARNESS_NO_TICK",
  ];
  const saved: Record<string, string | undefined> = {};
  const cleanupDirs: string[] = [];
  const managers: JobManager[] = [];
  const sleep = (ms: number) => new Promise<void>((resolvePromise) => setTimeout(resolvePromise, ms));
  const alive = (pid: number): boolean => {
    try { process.kill(pid, 0); return true; } catch { return false; }
  };
  const until = async (cond: () => boolean, ms = 8000): Promise<boolean> => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (cond()) return true;
      await sleep(25);
    }
    return cond();
  };
  const git = (cwd: string, ...args: string[]): string =>
    execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  function makeRepo(): string {
    const d = mkdtempSync(join(tmpdir(), "th-verify-runner-"));
    cleanupDirs.push(d);
    const repo = join(d, "repo");
    mkdirSync(repo);
    const r = realpathSync(repo);
    git(r, "init", "-q", "-b", "main");
    git(r, "config", "user.name", "T");
    git(r, "config", "user.email", "t@example.com");
    git(r, "config", "commit.gpgsign", "false");
    writeFileSync(join(r, ".gitignore"), ".harness/\n");
    writeFileSync(join(r, "a.txt"), "base\n");
    git(r, "add", "-A");
    git(r, "commit", "-q", "-m", "init");
    mkdirSync(join(r, ".harness"), { recursive: true });
    return r;
  }
  function writeConfig(repo: string, verifyCommand: string): void {
    writeFileSync(
      join(repo, ".harness", "config.yaml"),
      `maxParallel: 3
roles:
  coder: { profile: go }
profiles:
  go: { backend: opencode-go, model: m1 }
verify:
  command: ${JSON.stringify(verifyCommand)}
  timeoutMinutes: 1
  preMerge: false
  postMerge: false
  cache: false
`,
    );
  }

  beforeEach(() => {
    for (const k of ENV_KEYS) saved[k] = process.env[k];
    const home = mkdtempSync(join(tmpdir(), "th-verify-runner-home-"));
    cleanupDirs.push(home);
    process.env.HARNESS_HOME = home;
    process.env.HARNESS_CLAUDE_BIN = FAKE;
    process.env.OPENCODE_API_KEY = "sk-dummy-token-VALUE-12345";
    process.env.FAKE_SIDE_DIR = join(home, "side");
    process.env.FAKE_MODE = "ok";
    process.env.HARNESS_NO_TICK = "1";
  });

  afterEach(async () => {
    const pids: number[] = [];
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
    managers.length = 0;
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    while (cleanupDirs.length) removeTree(cleanupDirs.pop()!);
  });

  it("requeues instead of done when a message arrives during verify", async () => {
    const repo = makeRepo();
    writeConfig(repo, "touch verify-started && sleep 2");
    const m = new JobManager(repo, { runnerPath: RUNNER, pollMs: 50 });
    managers.push(m);
    const { jobId } = await m.dispatch({ role: "coder", task: "first task" });
    const dir = join(repo, ".harness", "jobs", jobId);
    const worktree = join(repo, ".harness", "worktrees", jobId);
    expect(await until(() => existsSync(join(worktree, "verify-started")), 10_000)).toBe(true);
    const sent = await m.message(jobId, "user", "also check the other file");
    expect(sent).toMatchObject({ ok: true, delivery: "queued" });
    let sawDoneBeforeSecondRun = false;
    let final: Job | undefined;
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      const j = readJob(dir);
      if (j.state === "done" && (j.runCount ?? 1) < 2) sawDoneBeforeSecondRun = true;
      final = j;
      if (j.state === "done" && (j.runCount ?? 1) >= 2) break;
      if (j.state === "failed") break;
      await sleep(25);
    }
    expect(sawDoneBeforeSecondRun).toBe(false);
    expect(final?.state).toBe("done");
    expect(final?.runCount).toBe(2);
    expect(listMessages(dir)[0]?.state).toBe("delivered");
  });

  it("stopping during verify kills the verify command", async () => {
    const repo = makeRepo();
    writeConfig(repo, "touch verify-started; echo $$ > verify.pid; sleep 30");
    const m = new JobManager(repo, { runnerPath: RUNNER, pollMs: 50 });
    managers.push(m);
    const { jobId } = await m.dispatch({ role: "coder", task: "long verify" });
    const dir = join(repo, ".harness", "jobs", jobId);
    const worktree = join(repo, ".harness", "worktrees", jobId);
    expect(await until(() => existsSync(join(worktree, "verify.pid")), 10_000)).toBe(true);
    const pid = Number(readFileSync(join(worktree, "verify.pid"), "utf8").trim());
    expect(Number.isInteger(pid) && pid > 0).toBe(true);
    expect(alive(pid)).toBe(true);
    m.cancel(jobId);
    expect(await until(() => !alive(pid), 6000)).toBe(true);
    expect(readJob(dir).state).toBe("cancelled");
  });

  it("cancel records cancelled before signalling even when runner identity checks are slow", async () => {
    const repo = makeRepo();
    writeConfig(repo, "touch verify-started; echo $$ > verify.pid; sleep 30");
    const slowBin = dir("th-slow-ps-");
    const fakePs = join(slowBin, "ps");
    writeFileSync(fakePs, "#!/bin/sh\nsleep 0.3\nexec /bin/ps \"$@\"\n");
    chmodSync(fakePs, 0o755);
    const savedPath = process.env.PATH;
    const m = new JobManager(repo, { runnerPath: RUNNER, pollMs: 50 });
    managers.push(m);
    try {
      const { jobId } = await m.dispatch({ role: "coder", task: "long verify" });
      const dirInner = join(repo, ".harness", "jobs", jobId);
      const worktree = join(repo, ".harness", "worktrees", jobId);
      expect(await until(() => existsSync(join(worktree, "verify.pid")), 10_000)).toBe(true);
      const pid = Number(readFileSync(join(worktree, "verify.pid"), "utf8").trim());
      expect(Number.isInteger(pid) && pid > 0).toBe(true);
      process.env.PATH = `${slowBin}:${savedPath ?? ""}`;
      m.cancel(jobId);
      expect(readJob(dirInner).state).toBe("cancelled");
      expect(await until(() => !alive(pid), 6000)).toBe(true);
      expect(readJob(dirInner).state).toBe("cancelled");
    } finally {
      process.env.PATH = savedPath;
      if (process.env.PATH === undefined) delete process.env.PATH;
    }
  });

  it("stopping during dependency pre-verification kills the detached verify process before helper startup", async () => {
    process.env.FAKE_MODE = "unique";
    const repo = makeRepo();
    // Only the dependent's worktree has both dependency files; the standalone jobs' verify passes fast.
    writeConfig(
      repo,
      "if [ $(ls | grep -c '^unique-') -ge 2 ]; then echo $$ > verify.pid; sleep 30 & echo $! > verify-child.pid; wait; fi",
    );
    const m = new JobManager(repo, { runnerPath: RUNNER, pollMs: 50 });
    managers.push(m);
    const a = (await m.dispatch({ role: "coder", task: "a" })).jobId;
    const b = (await m.dispatch({ role: "coder", task: "b" })).jobId;
    const c = (await m.dispatch({ role: "coder", task: "c", dependsOn: [a, b] })).jobId;
    expect(await until(() => m.status(a)[0].state === "done" && m.status(b)[0].state === "done", 20_000)).toBe(true);
    m.tick(); // HARNESS_NO_TICK=1 keeps finished runners from ticking the queue.
    const worktree = join(repo, ".harness", "worktrees", c);
    const verifyPidFile = join(worktree, "verify.pid");
    const verifyChildFile = join(worktree, "verify-child.pid");
    let verifyPid: number | undefined;
    let verifyChildPid: number | undefined;
    const readPid = (file: string): number | undefined => {
      try {
        const raw = readFileSync(file, "utf8").trim();
        if (!/^\d+$/.test(raw)) return undefined;
        const pid = Number(raw);
        return Number.isInteger(pid) && pid > 0 && pid !== process.pid ? pid : undefined;
      } catch {
        return undefined;
      }
    };
    const killGroup = (pid: number | undefined) => {
      if (pid === undefined || !Number.isInteger(pid) || pid <= 0 || pid === process.pid) return;
      try { process.kill(-pid, "SIGKILL"); } catch {
        try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
      }
    };
    try {
      expect(await until(() => readPid(verifyPidFile) !== undefined && readPid(verifyChildFile) !== undefined, 20_000))
        .toBe(true);
      verifyPid = readPid(verifyPidFile);
      verifyChildPid = readPid(verifyChildFile);
      expect(verifyPid).toBeDefined();
      expect(verifyChildPid).toBeDefined();
      if (verifyPid === undefined || verifyChildPid === undefined) throw new Error("verify pid fixture not readable");
      expect(alive(verifyPid)).toBe(true);
      expect(alive(verifyChildPid)).toBe(true);
      const running = m.status(c)[0];
      expect(running.state).toBe("running");
      m.cancel(c);
      expect(await until(() => !alive(verifyPid!) && !alive(verifyChildPid!), 6000)).toBe(true);
      expect(m.status(c)[0].state).toBe("cancelled");
      if (running.pid !== undefined) expect(await until(() => !alive(running.pid!), 3000)).toBe(true);
      await sleep(300);
      const sideDir = join(process.env.FAKE_SIDE_DIR!, c);
      expect(existsSync(join(sideDir, "prompt.txt"))).toBe(false);
      expect(existsSync(join(sideDir, "helper.pid"))).toBe(false);
      expect(readJob(join(repo, ".harness", "jobs", c)).state).toBe("cancelled");
    } finally {
      if (verifyPid === undefined) verifyPid = readPid(verifyPidFile);
      if (verifyChildPid === undefined) verifyChildPid = readPid(verifyChildFile);
      killGroup(verifyPid);
      killGroup(verifyChildPid);
    }
  });
});
