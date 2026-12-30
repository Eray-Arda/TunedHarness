import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import {
  CREDENTIAL_ENV_NAMES,
  SCRUBBED_ENV_NAMES,
  loadConfig,
  mcpEnvNames,
  type HarnessConfig,
  sharedWorktreePaths,
} from "./config.js";
import { HarnessError } from "./errors.js";
import { cleanHead, readVerifyCache, resolveVerifyCacheContext, writeVerifyCache } from "./verify-cache.js";

export interface VerifyResult {
  ok: boolean;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  output: string;
  durationMs: number;
  /** On a cache hit: the duration of the run that originally produced the cached result. */
  originalDurationMs?: number;
}

const MAX_OUTPUT_CHARS = 20_000;
/** Grace period between SIGTERM and SIGKILL after a timeout. */
const KILL_GRACE_MS = 2000;
/** After SIGKILL/abort, how long to wait for pipes (possibly held by escaped descendants) before forcing settlement. */
const FORCE_SETTLE_MS = 250;
const CREDENTIAL_VARS = [
  ...CREDENTIAL_ENV_NAMES,
  ...SCRUBBED_ENV_NAMES,
  "ANTHROPIC_CUSTOM_HEADERS",
  "DEEPSEEK_API_KEY",
];
const SENSITIVE_HOME_PATHS = [
  ".ssh", ".aws", ".gnupg", ".kube", ".azure", ".claude", ".harness",
  ".config/gcloud", ".npmrc", ".git-credentials", ".netrc", ".vault-token",
  ".terraform.d/credentials.tfrc.json", ".terraformrc",
];

function sbpl(path: string): string {
  return `"${path.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/**
 * Harness-home locations that hold the key store, caches and helper state: a custom HARNESS_HOME
 * (both the env passed to the command and the harness process's own), plus the default ~/.harness.
 * Relative values are resolved against both the harness cwd and the verification cwd so neither
 * interpretation can escape the deny.
 */
function harnessHomePaths(env: NodeJS.ProcessEnv, cwd: string): string[] {
  const paths = new Set<string>();
  const add = (raw: string | undefined) => {
    if (typeof raw !== "string" || raw.trim() === "") return;
    paths.add(resolve(raw));
    if (!isAbsolute(raw)) paths.add(resolve(cwd, raw));
  };
  add(env.HARNESS_HOME);
  add(process.env.HARNESS_HOME);
  paths.add(join(homedir(), ".harness"));
  return [...paths];
}

/**
 * Paths whose reads the macOS profile must deny: each literal sensitive HOME path (so absent
 * paths and broken symlinks stay covered), every harness home and its resolved target, plus the
 * resolved target when any path is symlinked. Every resolved target is denied, including broad
 * ones such as HOME or the worktree; those make verification fail closed rather than leaving the
 * target readable.
 */
function darwinSensitiveReadPaths(home: string, env: NodeJS.ProcessEnv, cwd: string): string[] {
  const paths = new Set<string>();
  const add = (path: string) => {
    paths.add(path);
    try {
      paths.add(realpathSync(path));
    } catch {
      // Missing path, broken symlink, or unreadable component: the literal deny still applies.
    }
  };
  for (const rel of SENSITIVE_HOME_PATHS) add(resolve(home, rel));
  for (const path of harnessHomePaths(env, cwd)) add(path);
  return [...paths];
}

/** macOS sandbox profile: no network, writes only in cwd/temp, reads blocked for sensitive HOME files. */
function darwinProfile(cwd: string, tempDir: string, home: string, env: NodeJS.ProcessEnv): string {
  const lines = [
    "(version 1)",
    "(allow default)",
    "(deny network-outbound)",
    "(deny network-inbound)",
    "(deny network-bind)",
    `(allow network-bind (local ip "localhost:*"))`,
    `(allow network-inbound (local ip "localhost:*"))`,
    `(allow network-outbound (remote ip "localhost:*"))`,
    "(deny file-write*)",
    `(allow file-write* (subpath ${sbpl(cwd)}) (subpath ${sbpl(tempDir)}) ` +
      '(literal "/dev/null") (literal "/dev/zero") (literal "/dev/tty") ' +
      '(literal "/dev/stdout") (literal "/dev/stderr") (literal "/dev/fd"))',
  ];
  for (const path of darwinSensitiveReadPaths(home, env, cwd)) {
    lines.push(`(deny file-read* (subpath ${sbpl(path)}))`);
  }
  return lines.join("\n");
}

/**
 * bwrap arguments that hide the sensitive HOME paths and harness home: an empty read-only tmpfs
 * over a directory, /dev/null over a file. Symlinks are resolved so the target is hidden too;
 * absent paths are skipped (there is nothing to read, and bwrap cannot create a mount point on
 * the read-only root).
 */
function linuxMasks(home: string, env: NodeJS.ProcessEnv, cwd: string): string[] {
  const seen = new Set<string>();
  const args: string[] = [];
  const candidates = [
    ...SENSITIVE_HOME_PATHS.map((rel) => resolve(home, rel)),
    ...harnessHomePaths(env, cwd),
  ];
  for (const candidate of candidates) {
    let path: string;
    let isDir: boolean;
    try {
      path = realpathSync(candidate);
      isDir = statSync(path).isDirectory();
    } catch {
      continue;
    }
    if (seen.has(path)) continue;
    seen.add(path);
    args.push(...(isDir ? ["--tmpfs", path, "--remount-ro", path] : ["--ro-bind", "/dev/null", path]));
  }
  return args;
}

/** Fixed system locations only: a sandbox binary is never taken from PATH. */
const BWRAP_PATHS = ["/usr/bin/bwrap", "/bin/bwrap"];
const findBwrap = (): string | undefined => BWRAP_PATHS.find((p) => existsSync(p));

/** bubblewrap arguments. Order matters: a later mount covers an earlier one. */
export function linuxSandboxArgs(command: string, cwd: string, tempDir: string, masks: string[]): string[] {
  return [
    "--die-with-parent", "--unshare-net",
    // The read-only root first, or it would cover the fresh /proc and /dev (no writable /dev/null).
    "--ro-bind", "/", "/", "--proc", "/proc", "--dev", "/dev",
    "--bind", cwd, cwd, "--bind", tempDir, tempDir,
    // After the writable binds, so that none of them can re-expose a hidden path.
    ...masks,
    "--chdir", cwd, "--", "/bin/sh", "-c", command,
  ];
}

function commandForSandbox(command: string, cwd: string, tempDir: string, env: NodeJS.ProcessEnv): {
  bin: string;
  args: string[];
} {
  if (process.platform === "darwin") {
    if (!existsSync("/usr/bin/sandbox-exec")) {
      throw new HarnessError("VERIFY_SANDBOX_UNAVAILABLE", "verify needs /usr/bin/sandbox-exec on macOS");
    }
    const homeInput = env.HOME || tmpdir();
    let home: string;
    try {
      home = realpathSync(homeInput);
    } catch {
      // Missing/broken HOME: keep a normalized literal path so the profile can still be built.
      home = resolve(homeInput);
    }
    return {
      bin: "/usr/bin/sandbox-exec",
      args: ["-p", darwinProfile(cwd, tempDir, home, env), "/bin/sh", "-c", command],
    };
  }
  const bwrap = findBwrap();
  if (process.platform === "linux" && bwrap) {
    return {
      bin: bwrap,
      args: linuxSandboxArgs(command, cwd, tempDir, linuxMasks(env.HOME || homedir(), env, cwd)),
    };
  }
  throw new HarnessError(
    "VERIFY_SANDBOX_UNAVAILABLE",
    `verify needs sandbox-exec (macOS) or bubblewrap at ${BWRAP_PATHS.join(" or ")} (Linux); unavailable on ${process.platform}`,
  );
}

function scrubEnv(env: NodeJS.ProcessEnv, extraNames: string[] = []): Record<string, string> {
  const drop = new Set([...CREDENTIAL_VARS, ...extraNames]);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined || drop.has(k) || k.startsWith("ANTHROPIC_")) continue;
    out[k] = v;
  }
  return out;
}

/** Run a project's verification command inside an OS sandbox (no network, no writes outside cwd/temp). */
export async function runVerification(input: {
  command: string;
  cwd: string;
  timeoutMs: number;
  env?: NodeJS.ProcessEnv;
  secretEnvNames?: string[];
  /** Aborting this signal SIGKILLs the command's process group. */
  signal?: AbortSignal;
}): Promise<VerifyResult> {
  const started = Date.now();
  const cwd = realpathSync(input.cwd);
  const tempDir = realpathSync(mkdtempSync(join(tmpdir(), "harness-verify-")));
  mkdirSync(join(tempDir, "npm-logs"), { recursive: true });
  const baseEnv = input.env ?? process.env;
  const env: Record<string, string> = {
    ...scrubEnv(baseEnv, input.secretEnvNames),
    TMPDIR: tempDir,
    npm_config_logs_dir: join(tempDir, "npm-logs"),
  };
  const { bin, args } = commandForSandbox(input.command, cwd, tempDir, env);

  let output = "";
  const append = (chunk: Buffer | string) => {
    output += chunk.toString();
    if (output.length > MAX_OUTPUT_CHARS) output = output.slice(-MAX_OUTPUT_CHARS);
  };

  try {
    return await new Promise<VerifyResult>((resolvePromise) => {
      if (input.signal?.aborted) {
        resolvePromise({
          ok: false, exitCode: null, signal: null, timedOut: false,
          output: "verification aborted", durationMs: Date.now() - started,
        });
        return;
      }
      let child: ReturnType<typeof spawn>;
      try {
        child = spawn(bin, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"], detached: true });
      } catch (e) {
        resolvePromise({
          ok: false, exitCode: null, signal: null, timedOut: false,
          output: e instanceof Error ? e.message : String(e), durationMs: Date.now() - started,
        });
        return;
      }
      let settled = false;
      let timedOut = false;
      let aborted = false;
      let exited = false;
      let exitCode: number | null = null;
      let exitSignal: NodeJS.Signals | null = null;
      let timer: NodeJS.Timeout | undefined;
      let killTimer: NodeJS.Timeout | undefined;
      let forceTimer: NodeJS.Timeout | undefined;
      let onAbort: () => void = () => {};
      const clearTimers = () => {
        if (timer) { clearTimeout(timer); timer = undefined; }
        if (killTimer) { clearTimeout(killTimer); killTimer = undefined; }
        if (forceTimer) { clearTimeout(forceTimer); forceTimer = undefined; }
      };
      const detachAbort = () => input.signal?.removeEventListener("abort", onAbort);
      const destroyPipes = () => {
        try { child.stdout?.destroy(); } catch { /* already closed */ }
        try { child.stderr?.destroy(); } catch { /* already closed */ }
      };
      const settle = (result: VerifyResult) => {
        if (settled) return;
        settled = true;
        clearTimers();
        detachAbort();
        resolvePromise(result);
      };
      const killGroup = (sig: NodeJS.Signals) => {
        if (child.pid === undefined) return;
        try { process.kill(-child.pid, sig); } catch { try { child.kill(sig); } catch { /* gone */ } }
      };
      // A detached descendant can inherit stdout/stderr and keep the pipes open after the command exits
      // (and outlive its process group kill). Force settlement once the kill has had its chance.
      const armForceSettle = (delayMs: number) => {
        if (forceTimer || settled) return;
        forceTimer = setTimeout(() => {
          forceTimer = undefined;
          if (settled) return;
          const code = exited ? exitCode : null;
          const signal = exited ? exitSignal : "SIGKILL";
          settle({
            ok: false,
            exitCode: code,
            signal,
            timedOut,
            output: output.trim(),
            durationMs: Date.now() - started,
          });
          destroyPipes();
          try { child.unref(); } catch { /* already exited */ }
        }, delayMs);
        forceTimer.unref();
      };
      onAbort = () => {
        if (settled) return;
        aborted = true;
        if (timer) { clearTimeout(timer); timer = undefined; }
        if (killTimer) { clearTimeout(killTimer); killTimer = undefined; }
        killGroup("SIGKILL");
        armForceSettle(FORCE_SETTLE_MS);
      };
      child.stdout?.on("data", append);
      child.stderr?.on("data", append);
      child.on("exit", (code, signal) => {
        exited = true;
        exitCode = code;
        exitSignal = signal;
      });
      child.on("error", (e) => {
        if (settled) return;
        append(e.message);
        settle({
          ok: false, exitCode: null, signal: null, timedOut, output: output.trim(), durationMs: Date.now() - started,
        });
        destroyPipes();
      });
      child.on("close", (code, signal) => {
        if (settled) return;
        exited = true;
        exitCode = code;
        exitSignal = signal;
        settle({
          ok: !timedOut && !aborted && code === 0 && signal === null,
          exitCode: code,
          signal,
          timedOut,
          output: output.trim(),
          durationMs: Date.now() - started,
        });
      });
      if (!settled) {
        input.signal?.addEventListener("abort", onAbort, { once: true });
        timer = setTimeout(() => {
          timer = undefined;
          if (settled) return;
          timedOut = true;
          killGroup("SIGTERM");
          killTimer = setTimeout(() => {
            killTimer = undefined;
            if (settled) return;
            killGroup("SIGKILL");
            armForceSettle(FORCE_SETTLE_MS);
          }, KILL_GRACE_MS);
          killTimer.unref();
        }, input.timeoutMs);
        timer.unref();
      }
    });
  } finally {
    // A process the command left behind can still be writing here: a failed cleanup must not replace the result.
    try { rmSync(tempDir, { recursive: true, force: true }); } catch { /* left in the temp folder */ }
  }
}

/** True when this platform has a sandbox executable runVerification can use. */
export function verifySandboxAvailable(): boolean {
  if (process.platform === "darwin") return existsSync("/usr/bin/sandbox-exec");
  return process.platform === "linux" && findBwrap() !== undefined;
}

/** A verification outcome as stored on a job. */
export interface VerificationRecord {
  command: string;
  ok: boolean;
  exitCode?: number;
  signal?: string;
  timedOut?: boolean;
  durationMs?: number;
  outputTail?: string;
  /** True when this passing result came from the verify cache instead of running the command. */
  cached?: boolean;
  /** On a cache hit: the duration of the run that originally produced the cached result. */
  originalDurationMs?: number;
  /** The worktree/checkout path where the cached verification actually ran (stored in the cache entry). */
  originalWorktreePath?: string;
  /** 2 when the first run failed and `verify.secondRun` ran the command to the end once more. */
  runs?: 2;
  /** The first of two runs: what failed before the second one. */
  firstFailure?: { exitCode?: number; durationMs: number; outputTail: string };
  /** True when a second run was started but did not finish, so this is still the first failure. */
  secondRunIncomplete?: true;
}

const MAX_FIRST_FAILURE_CHARS = 4000;

/** What a finished job's owner should know about a gate that passed only when it was repeated. */
export function secondRunNote(
  job: { state: string; verification?: VerificationRecord; mergeVerification?: VerificationRecord },
): string | undefined {
  if (job.state !== "done" && job.state !== "merged") return undefined;
  return [job.verification, job.mergeVerification].some((v) => v?.ok && v.runs === 2)
    ? "passed on the second gate run"
    : undefined;
}

/** True when the command ran to its end and reported a failure itself: only that can pass when repeated. */
function reportedFailure(r: VerifyResult): boolean {
  if (r.ok || r.timedOut || r.signal !== null || r.exitCode === null) return false;
  // 126 and 127: the shell could not run the command; from 128: a signal ended it.
  if (r.exitCode < 1 || r.exitCode >= 126) return false;
  return !(r.exitCode === 71 && r.output.includes("sandbox_apply"));
}

export function tailLines(text: string, maxLines: number): string {
  if (!text) return "";
  const lines = text.replace(/\r\n/g, "\n").trimEnd().split("\n");
  if (lines.length === 1 && lines[0] === "") return "";
  return lines.slice(-maxLines).join("\n");
}

function resultFromCachedRecord(record: VerificationRecord): VerifyResult {
  return {
    ok: true,
    exitCode: record.exitCode ?? 0,
    signal: null,
    timedOut: false,
    output: record.outputTail ?? "",
    durationMs: record.durationMs ?? 0,
    ...(record.originalDurationMs !== undefined ? { originalDurationMs: record.originalDurationMs } : {}),
  };
}

function replaceAllLiteral(text: string, needle: string, replacement: string): string {
  if (!needle) return text;
  return text.split(needle).join(replacement);
}

/** Best-effort load of the main repo's helper config, for callers that only pass profiles (e.g. jobs.ts). */
function discoveredHelper(cwd: string): HarnessConfig["helper"] | undefined {
  try {
    const common = execFileSync("git", ["rev-parse", "--git-common-dir"], {
      cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    }).trim();
    if (!common) return undefined;
    const commonDir = isAbsolute(common) ? common : resolve(cwd, common);
    return loadConfig(dirname(commonDir)).helper;
  } catch {
    return undefined;
  }
}

/**
 * Run the configured `verify` command in `cwd` with the harness's usual environment and secret scrubbing.
 * Passing results are cached by command + git tree sha + a fingerprint of the configured `worktree.link` and `worktree.copy`
 * paths for clean worktrees; a hit does not spawn the sandbox and returns the stored record with `cached: true`.
 * `opts.run` overrides the sandboxed runner for tests; `opts.link` overrides the configured link list.
 * `opts.helper` supplies MCP env names to scrub; when omitted the main repo config is loaded best-effort.
 * With `verify.secondRun` a reported failure is run once more on the unchanged commit, in the time that is left.
 * `opts.beforeSecondRun` restores what the first run may have changed outside git (the copied paths).
 */
export async function runConfiguredVerification(
  verify: NonNullable<HarnessConfig["verify"]>,
  profiles: HarnessConfig["profiles"],
  cwd: string,
  opts: {
    run?: typeof runVerification; link?: string[]; helper?: HarnessConfig["helper"]; signal?: AbortSignal;
    beforeSecondRun?: () => Promise<void>;
  } = {},
): Promise<{ result: VerifyResult; record: VerificationRecord }> {
  let cacheCtx: ReturnType<typeof resolveVerifyCacheContext> = undefined;
  if (verify.cache !== false) {
    try {
      const base = resolveVerifyCacheContext(cwd, verify.command);
      let linkPaths = opts.link;
      if (linkPaths === undefined && base) {
        try {
          linkPaths = sharedWorktreePaths(loadConfig(base.repoRoot).worktree);
        } catch { /* no usable config: no linked paths to fingerprint */ }
      }
      cacheCtx = linkPaths && linkPaths.length > 0
        ? resolveVerifyCacheContext(cwd, verify.command, linkPaths)
        : base;
    } catch { /* cache errors never affect verification */ }
  }
  if (cacheCtx) {
    const lookupStarted = Date.now();
    let hit: VerificationRecord | undefined;
    try {
      hit = readVerifyCache(cacheCtx);
    } catch { /* treat as a miss */ }
    if (hit) {
      let currentPath = cwd;
      try { currentPath = realpathSync(cwd); } catch { /* keep cwd as given */ }
      // Old cache entries predate originalWorktreePath: leave their outputTail untouched.
      const outputTail = hit.outputTail !== undefined && hit.originalWorktreePath
        ? replaceAllLiteral(hit.outputTail, hit.originalWorktreePath, currentPath)
        : hit.outputTail;
      const originalDurationMs = hit.durationMs;
      const record: VerificationRecord = {
        ...hit,
        ...(outputTail !== undefined ? { outputTail } : {}),
        cached: true,
        durationMs: Date.now() - lookupStarted,
        ...(originalDurationMs !== undefined ? { originalDurationMs } : {}),
      };
      return { result: resultFromCachedRecord(record), record };
    }
  }
  const run = opts.run ?? runVerification;
  const helper = opts.helper ?? discoveredHelper(cwd);
  const secretEnvNames = [...new Set([
    ...Object.values(profiles).map((p) => p.tokenEnv).filter((n): n is string => !!n),
    ...mcpEnvNames(helper),
  ])];
  const runFor = (timeoutMs: number) => run({
    command: verify.command,
    cwd,
    timeoutMs,
    env: process.env,
    secretEnvNames,
    ...(opts.signal ? { signal: opts.signal } : {}),
  });
  const deadline = Date.now() + verify.timeoutMinutes * 60_000;
  const headBefore = verify.secondRun ? cleanHead(cwd) : undefined;
  const first = await runFor(verify.timeoutMinutes * 60_000);
  let second: VerifyResult | undefined;
  if (headBefore !== undefined && reportedFailure(first) && !opts.signal?.aborted && cleanHead(cwd) === headBefore) {
    let ready = true;
    try { await opts.beforeSecondRun?.(); } catch { ready = false; /* the first failure stands */ }
    const left = deadline - Date.now();
    if (ready && left > 0 && !opts.signal?.aborted) second = await runFor(left);
  }
  const repeated = second !== undefined && (second.ok || reportedFailure(second));
  const result = repeated ? second! : first;
  const outputTail = tailLines(result.output, 20);
  let verifiedWorktreePath: string | undefined;
  // Only a first-run pass is reused later: one that needed a second run must prove itself again.
  const cacheable = cacheCtx !== undefined && result.ok && !repeated;
  if (cacheable) {
    try { verifiedWorktreePath = realpathSync(cwd); } catch { verifiedWorktreePath = cwd; }
  }
  const record: VerificationRecord = {
    command: verify.command,
    ok: result.ok,
    ...(result.exitCode !== null ? { exitCode: result.exitCode } : {}),
    ...(result.signal ? { signal: result.signal } : {}),
    ...(result.timedOut ? { timedOut: true } : {}),
    durationMs: result.durationMs,
    ...(outputTail ? { outputTail } : {}),
    ...(verifiedWorktreePath !== undefined ? { originalWorktreePath: verifiedWorktreePath } : {}),
    ...(repeated ? {
      runs: 2 as const,
      firstFailure: {
        ...(first.exitCode !== null ? { exitCode: first.exitCode } : {}),
        durationMs: first.durationMs,
        outputTail: first.output.slice(-MAX_FIRST_FAILURE_CHARS),
      },
    } : second ? { secondRunIncomplete: true as const } : {}),
  };
  if (cacheCtx && cacheable) {
    try {
      writeVerifyCache(cacheCtx, record);
    } catch { /* cache errors never affect verification */ }
  }
  return { result, record };
}
