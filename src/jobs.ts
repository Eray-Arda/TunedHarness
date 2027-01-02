import { execFileSync, spawn } from "node:child_process";
import {
  appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync,
} from "node:fs";
import { basename, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import { EFFORT_LEVELS, loadConfig, resolveEffort, resolveRole, roleFindings, sharedWorktreePaths, type Effort, type HarnessConfig } from "./config.js";
import { alreadyFailing, withDetectedTests, type TestNote } from "./auto-verify.js";
import { HarnessError } from "./errors.js";
import type { Finding } from "./findings.js";
import {
  addDetachedWorktree, branchCommits, branchDiff, branchExists, changedFiles, createWorktree, deleteBranch, diffStat, dirtyFiles, hasNewCommits,
  commitLeftovers, copyWorktreePaths, headSha, isInHead, isRegisteredWorktree, isStrictAncestor, linkWorktreePaths, mergeBase, mergeBranch, mergeCheck as predictMerge, predictMergeCommit,
  pruneWorktrees, removeWorktree, revertCommit, runWorktreeCommandAsync, treeOf,
  assertWorktreeIntact, isJobWorktreePath, isShipped, unsafeMergeEntries, worktreeGit,
} from "./git.js";
import {
  lockHeldByLiveProcess, lockOwner, releaseLock, removeStaleLock, tryAcquireLock, tryWithLockSync, withLock, withLockSync,
} from "./lock.js";
import {
  addMessage, listMessages, MAX_MESSAGE_CHARS, MESSAGE_PREVIEW_CHARS, messageLabel, pendingMessages, type MessageFrom,
} from "./messages.js";
import { notifyJob, wakeCodex } from "./notify.js";
import { launchEnv } from "./helper-mcp/keys.js";
import { resolveModelKey } from "./model-keys.js";
import { buildHelperLaunch, missingLaunchEnv } from "./profiles.js";
import { assertRuntimeBinding, bindRuntime, type RuntimeBinding } from "./runtime/binding.js";
import { peekPage } from "./transcript.js";
import { runConfiguredVerification, type VerificationRecord } from "./verify.js";

export type JobState = "queued" | "running" | "done" | "failed" | "cancelled" | "merged";

export interface Job extends RuntimeBinding {
  id: string;
  role: string;
  profileName: string;
  task: string;
  baseRef: string;
  /** Model of the profile this job was dispatched with. */
  model?: string;
  /** Effective helper effort this job runs at ("high" or "max"); absent on old job records and resolved from config. */
  effort?: Effort;
  /**
   * HEAD right after the dependency branches were merged in (or the branch was brought up to the
   * current main HEAD in `merged` mode), just before the helper's first run.
   * Present only on jobs with `dependsOn`; `result` and `diff` measure the job's own work from here.
   */
  ownBase?: string;
  branch: string;
  worktree: string;
  /** One sentence: why this helper was started / what it is for. Shown on `harness watch`. */
  goal?: string;
  state: JobState;
  pid?: number;
  /** Process id of the current helper (a detached process group leader). */
  helperPid?: number;
  helperProcessStart?: string;
  /** Runtime-owned session id reported by the helper on its first run. */
  sessionId?: string;
  /** True while a follow-up run (resume) is queued or running. */
  followUp?: boolean;
  /** True when this resumed run was queued only by a message (no new task or instruction). */
  messageRestart?: boolean;
  /** Jobs whose branches are merged into this one before its first run; it stays queued until they are done. */
  dependsOn?: string[];
  /**
   * When a dependent job may start: `done` (the default, omitted on disk) waits until every dependency is
   * `done`/`merged` and merges their branches in; `merged` waits until every dependency is `merged`.
   */
  dependsOnMode?: "done" | "merged";
  /** Number of helper runs for this job (initial run = 1). */
  runCount?: number;
  /** Earlier prompts when the job has been followed up. */
  taskHistory?: string[];
  exitCode?: number;
  error?: string;
  createdAt: string;
  startedAt?: string;
  endedAt?: string;
  summary?: string;
  /** Structured findings parsed from a findings-enabled helper's final message. */
  findings?: { verdict?: string; items: Finding[]; truncated?: boolean };
  /** Why a findings-enabled helper's final message had no parseable findings block. */
  findingsError?: string;
  lastActivity?: string;
  lastActivityAt?: string;
  /**
   * Byte size of `stream.jsonl` when the current helper run started (the appended stream keeps
   * earlier runs' events); live activity only reads bytes at or after this offset.
   */
  streamStartOffset?: number;
  costUsd?: number;
  tokens?: { input: number; output: number; cacheRead: number };
  /**
   * Context window token limit the helper was launched with (claude-code: the launch's
   * CLAUDE_CODE_MAX_CONTEXT_TOKENS; deepseek-harness: the profile's native.contextWindow).
   * Absent when the limit was unknown at launch and on old job records.
   */
  contextLimit?: number;
  /** Agentic turns and wall duration reported by Claude Code's result event. */
  numTurns?: number;
  durationMs?: number;
  /** Tool calls the helper was refused; above zero, its work is probably incomplete. */
  permissionDenials?: number;
  /** Result of the configured sandboxed verification command, when one ran. */
  verification?: VerificationRecord;
  /** What trying the repo's own test command gave, on the job that tried it (no `verify` configured). */
  testNote?: TestNote;
  /** The merge (or squash) commit this job landed as; absent for jobs closed without their own commit. */
  mergeCommit?: string;
  mergedAt?: string;
  /** Verification run on the predicted merge result (preMerge) or on the merge commit right after merging. */
  mergeVerification?: VerificationRecord;
  /** Set when `revert` undid the merge; the state stays `merged`. */
  revertedAt?: string;
  revertCommit?: string;
  /** Codex session to wake with `codex queue` when this job ends; absent for other hosts. */
  codexThread?: string;
  /** Set when the user stopped the job from `harness watch`, not when the orchestrator cancelled it. */
  cancelledBy?: "user";
}

const FAILS_ON_MAIN = "The project's own tests already fail on the main branch without this job, so they say nothing about it. "
  + "Repair the main branch; the tests count again from the first job that starts on code where they pass.";

export type MergeResult =
  | {
    ok: true; merged: true; commit: string; noChanges?: true; alsoMerged?: string[];
    /** Present when verification ran (before the merge, or after it with preMerge off): whether it passed. */
    verified?: boolean;
    verification?: VerificationRecord; hint?: string;
    /** The repo's own tests already fail on the main branch, so they did not decide about this merge. */
    testNote?: TestNote;
  }
  | {
    ok: true; dryRun: true; merged: false; clean: boolean; conflicts: string[];
    verified?: boolean; verification?: VerificationRecord; hint?: string; testNote?: TestNote;
  }
  | {
    ok: false; reason: "DIRTY" | "CONFLICT" | "NOT_DONE" | "WORKTREE_DIRTY" | "VERIFY_FAILED"
      | "UNDELIVERED_MESSAGE" | "UNEXPECTED_CHANGES";
    conflicts?: string[]; files?: string[]; verification?: VerificationRecord; hint?: string;
  };

export type MessageResult =
  | {
    ok: true; messageId: string; state: JobState;
    delivery: "queued" | "with_task" | "restarted" | "waiting_for_slot" | "waiting_for_keys" | "interrupting";
    /** The message restarted an ended job; `waiting_for_keys` alone also covers one that was already queued. */
    restarted?: true;
    missing?: string[];
  }
  | {
    ok: false;
    reason: "MERGED" | "NEVER_STARTED" | "NO_SESSION" | "NO_WORKTREE" | "BAD_WORKTREE"
      | "WORKTREE_DIRTY" | "STILL_STOPPING" | "COMMIT_FAILED";
    hint: string; kept: boolean;
  };

export interface PeekResult {
  jobId: string;
  state: JobState;
  text: string;
  /** Opaque cursor; pass it back as `since` to read only newer entries. */
  cursor: string;
  /** Entries left out of the newest page (only when `since` was not given). */
  earlier?: number;
  /** Newer entries not returned because of `maxChars` (only when `since` was given). */
  remaining?: number;
  /** True when the log was too large and older bytes were not read. */
  truncated?: boolean;
  /** Messages still waiting for the helper to read them. */
  pending: { from: MessageFrom; text: string; label: string }[];
}

export type RevertResult =
  | { ok: true; commit: string }
  | {
    ok: false;
    reason: "NOT_MERGED" | "ALREADY_REVERTED" | "NO_MERGE_COMMIT" | "NOT_IN_HEAD" | "DIRTY" | "CONFLICT";
    conflicts?: string[]; files?: string[]; hint?: string;
  };

const JOB_STATES: JobState[] = ["queued", "running", "done", "failed", "cancelled", "merged"];
export const MAX_GOAL_CHARS = 300;

/** Trim a dispatch goal; blank/whitespace becomes absent and long goals are capped. */
export function normalizeGoal(goal: unknown): string | undefined {
  if (typeof goal !== "string") return undefined;
  const trimmed = goal.trim();
  if (trimmed.length === 0) return undefined;
  return trimmed.length > MAX_GOAL_CHARS ? trimmed.slice(0, MAX_GOAL_CHARS).trimEnd() : trimmed;
}

function assertEffort(value: unknown): void {
  if (value === undefined) return;
  if (typeof value !== "string" || !(EFFORT_LEVELS as readonly string[]).includes(value)) {
    throw new HarnessError("BAD_ARGS", `effort must be 'high' or 'max'; got '${String(value)}'.`);
  }
}

/** State counts, token sums and the sum of known costs over `jobs` (costUsd omitted when none is known). */
/** Patch that requeues a finished or stopped job as a resumed run (shared by followUp and message restarts). */
export function resumePatch(job: Job, o: { instruction?: string; effort?: Effort }): Partial<Job> {
  const instruction = o.instruction;
  return {
    state: "queued",
    ...(instruction !== undefined
      ? { task: instruction, taskHistory: [...(job.taskHistory ?? []), job.task] }
      : {}),
    ...(o.effort !== undefined ? { effort: o.effort } : {}),
    runCount: (job.runCount ?? 1) + 1,
    followUp: true,
    messageRestart: instruction === undefined ? true : undefined,
    startedAt: undefined,
    lastActivityAt: undefined,
    streamStartOffset: undefined,
    endedAt: undefined,
    pid: undefined,
    helperPid: undefined,
    helperProcessStart: undefined,
    exitCode: undefined,
    error: undefined,
    summary: undefined,
    findings: undefined,
    findingsError: undefined,
    verification: undefined,
    mergeVerification: undefined,
    ...(job.runtime === "deepseek-harness" ? { costUsd: undefined, tokens: undefined, numTurns: undefined, durationMs: undefined } : {}),
    permissionDenials: undefined,
    cancelledBy: undefined,
    lastActivity: "queued for follow-up",
  };
}

export function jobTotals(jobs: Job[]): {
  byState: Record<JobState, number>;
  tokens: { input: number; output: number; cacheRead: number };
  costUsd?: number;
} {
  const byState = Object.fromEntries(JOB_STATES.map((s) => [s, 0])) as Record<JobState, number>;
  const tokens = { input: 0, output: 0, cacheRead: 0 };
  let costUsd: number | undefined;
  for (const j of jobs) {
    byState[j.state]++;
    if (j.tokens) {
      tokens.input += j.tokens.input;
      tokens.output += j.tokens.output;
      tokens.cacheRead += j.tokens.cacheRead;
    }
    if (typeof j.costUsd === "number") costUsd = (costUsd ?? 0) + j.costUsd;
  }
  return { byState, tokens, ...(costUsd !== undefined ? { costUsd } : {}) };
}

/**
 * Milliseconds of silence after which a running helper looks stalled. Same threshold the runner's
 * idle-stall watchdog uses (`helper.stallMinutes * 60_000`).
 */
export function stallTimeoutMs(cfg: { helper: { stallMinutes: number } }): number {
  return cfg.helper.stallMinutes * 60_000;
}

export interface WaitJobLike {
  id: string;
  state: JobState;
  lastActivityAt?: string;
  startedAt?: string;
  createdAt?: string;
}

export interface WaitDecision {
  anyFailed: boolean;
  stalled: string[];
  /** Set only when `returnOnProblem` is true and a watched job failed or looks stalled. */
  earlyReturn?: "failed" | "stalled";
}

/**
 * Reference timestamp (ms) used to decide whether a running job is stalled: the first parseable
 * candidate among `lastActivityAt`, `startedAt`, `createdAt`. A `lastActivityAt` older than the
 * current run's `startedAt` was carried over from a previous run and is ignored.
 */
export function stallReferenceTime(j: WaitJobLike): number | undefined {
  const started = j.startedAt !== undefined ? Date.parse(j.startedAt) : NaN;
  const candidates: Array<[string | undefined, boolean]> = [
    [j.lastActivityAt, true],
    [j.startedAt, false],
    [j.createdAt, false],
  ];
  for (const [raw, isActivity] of candidates) {
    if (raw === undefined) continue;
    const at = Date.parse(raw);
    if (!Number.isFinite(at)) continue;
    if (isActivity && Number.isFinite(started) && at < started) continue;
    return at;
  }
  return undefined;
}

/**
 * Decide whether `wait` should return early. `stalled` always lists running jobs whose reference
 * time (lastActivityAt, or start/creation time before the first output) is at least `stallMs` old.
 * `earlyReturn` is set only when `returnOnProblem` is true; a failed job wins over a stalled one.
 */
export function decideEarlyReturn(
  jobs: WaitJobLike[],
  now: number,
  stallMs: number,
  returnOnProblem: boolean,
): WaitDecision {
  const anyFailed = jobs.some((j) => j.state === "failed");
  const stalled: string[] = [];
  for (const j of jobs) {
    if (j.state !== "running") continue;
    const at = stallReferenceTime(j);
    if (at === undefined) continue;
    if (now - at >= stallMs) stalled.push(j.id);
  }
  const earlyReturn: WaitDecision["earlyReturn"] = returnOnProblem
    ? (anyFailed ? "failed" : stalled.length > 0 ? "stalled" : undefined)
    : undefined;
  return { anyFailed, stalled, ...(earlyReturn !== undefined ? { earlyReturn } : {}) };
}

const TERMINAL: JobState[] = ["done", "failed", "cancelled", "merged"];
const MAX_WAIT_SEC = 600;
export const DEFAULT_STALL_MINUTES = 15;
const MAX_DEPENDENCIES = 5;
const NO_PID_GRACE_MS = 15_000;
const MAX_OVERLAP_JOBS = 10;
const MAX_OVERLAP_FILES = 20;

export function jobsDir(repoRoot: string): string {
  return join(repoRoot, ".harness", "jobs");
}

/** Ids of jobs still expected by a queued or running dependent's `dependsOn`. */
export function protectedByDependentsOf(jobs: Job[]): Set<string> {
  const protectedByDependents = new Set<string>();
  for (const j of jobs) {
    if (j.state !== "queued" && j.state !== "running") continue;
    for (const dep of j.dependsOn ?? []) protectedByDependents.add(dep);
  }
  return protectedByDependents;
}

export type PruneSummary = {
  removedJobs: string[];
  prunedWorktrees: number;
  removedLocks: string[];
  removedVerifyWorktrees: string[];
};

/** Marker in a job dir holding the pid of a runner that only waits for its notify command. */
export const NOTIFY_WAIT_FILE = "notify-wait";

/** `worktree.teardown` is time-limited to two minutes. */
export const TEARDOWN_TIMEOUT_MS = 2 * 60_000;
/** Worst-case wall time of one teardown slot: timeout + 2 s SIGTERM->SIGKILL grace + 1 s forced settle. */
export const TEARDOWN_SLOT_MS = TEARDOWN_TIMEOUT_MS + 5_000;
/** Leftover `*.tmp` and `*.stale.*` files are stale after one hour (lock files are stale only when their owner died). */
export const STALE_TMP_AGE_MS = 60 * 60_000;

/**
 * How long waiters on the merge lock may wait before giving up. A merge can run post-merge/pre-merge
 * verification, and with `worktree.teardown` configured can additionally tear down several worktrees
 * (the merged job plus jobs closed as contained), so reserve `teardownSlots` teardown slots for that
 * (default 3: the merged job plus two contained jobs; callers scale it with the number of done jobs).
 */
export function mergeLockGiveUpMs(cfg: {
  verify?: { timeoutMinutes: number };
  worktree?: { teardown?: string };
}, teardownSlots = 3): number {
  let giveUpMs = 90_000;
  if (cfg.verify) giveUpMs = Math.max(giveUpMs, (cfg.verify.timeoutMinutes + 2) * 60_000);
  if (cfg.worktree?.teardown) giveUpMs += TEARDOWN_SLOT_MS * teardownSlots;
  return giveUpMs;
}

/**
 * Run the configured `worktree.teardown` command via `sh -c` inside the worktree before it is removed
 * (merge, `harness clean`, auto-prune). Uses the async runner so a timeout kills the whole process
 * group; times out after two minutes and never throws (or rejects): a failure or timeout is appended
 * to `teardown.log` in the job dir and removal still goes ahead.
 */
export async function runTeardown(
  repoRoot: string,
  jobDir: string,
  wtPath: string,
  timeoutMs: number = TEARDOWN_TIMEOUT_MS,
): Promise<void> {
  try {
    if (!existsSync(wtPath)) return;
    let cfg;
    try { cfg = loadConfig(repoRoot); } catch { return; }
    const command = cfg.worktree.teardown;
    if (!command) return;
    // A teardown command that uses git must not run where the helper redirected git.
    if (isJobWorktreePath(wtPath) && lstatSync(join(wtPath, ".git"), { throwIfNoEntry: false })) {
      try {
        assertWorktreeIntact(wtPath);
      } catch (e) {
        mkdirSync(jobDir, { recursive: true });
        appendFileSync(join(jobDir, "teardown.log"),
          `[${new Date().toISOString()}] worktree.teardown skipped: ${(e as Error).message}\n`);
        return;
      }
    }
    const r = await runWorktreeCommandAsync(wtPath, command, timeoutMs);
    if (r.ok) return;
    const what = r.timedOut
      ? `timed out after ${timeoutMs / 1000}s`
      : `exit ${r.status ?? r.signal ?? "?"}`;
    const tail = r.output.split("\n").slice(-20).join("\n");
    try {
      mkdirSync(jobDir, { recursive: true });
      appendFileSync(
        join(jobDir, "teardown.log"),
        `[${new Date().toISOString()}] worktree.teardown failed (${what})${tail ? `:\n${tail}` : ""}\n`,
      );
    } catch { /* logging is best effort */ }
  } catch { /* teardown must never block removal or fail a merge */ }
}

function mergeLockPath(repoRoot: string): string {
  return join(jobsDir(repoRoot), ".merge.lock");
}

/**
 * Non-blocking attempt to take the merge lock. A dead owner's lock is taken over by `tryAcquireLock`
 * on the first call (which then returns false because the file is gone), so retry once in that case.
 * Returns false when a live process holds the lock or the lock is unreadable.
 */
function tryAcquireMergeLock(repoRoot: string): boolean {
  mkdirSync(jobsDir(repoRoot), { recursive: true });
  const file = mergeLockPath(repoRoot);
  if (tryAcquireLock(file)) return true;
  return !existsSync(file) && tryAcquireLock(file);
}

function worktreeRegistrationCount(repoRoot: string): number {
  try {
    const out = execFileSync("git", ["worktree", "list", "--porcelain"], {
      cwd: repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
    });
    return out.split("\n").filter((l) => l.startsWith("worktree ")).length;
  } catch {
    return 0;
  }
}

/** All regular files under `dir`, paired with their path relative to `dir` (directories are descended). */
function listFilesRecursive(dir: string, prefix = ""): { file: string; rel: string }[] {
  const out: { file: string; rel: string }[] = [];
  try {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${e.name}` : e.name;
      const full = join(dir, e.name);
      if (e.isDirectory()) out.push(...listFilesRecursive(full, rel));
      else if (e.isFile()) out.push({ file: full, rel });
    }
  } catch { /* unreadable directory */ }
  return out;
}

type RestartFailure = Omit<Extract<MessageResult, { ok: false }>, "ok">;
type RestartOutcome =
  | { kind: "ok"; messageId?: string }
  | { kind: "active"; jobState: JobState; messageId: string }
  | { kind: "refused"; failure: RestartFailure };

const JOB_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

export function isValidJobId(id: string): boolean {
  return JOB_ID_RE.test(id);
}

/**
 * Guard against a tampered job.json pointing at paths or branches outside this job, and against a
 * record that came with the repository: one git tracks was not written by the harness here.
 * When `expectedId` is given (the directory name under .harness/jobs), the record's id must match it too.
 */
export function assertJobOwned(repoRoot: string, job: Job, expectedId?: string): void {
  const raw = job as unknown as { id?: unknown; branch?: unknown; worktree?: unknown } | null;
  const rawId = raw?.id;
  const rawBranch = raw?.branch;
  const rawWorktree = raw?.worktree;
  const id = typeof rawId === "string" ? rawId : undefined;
  const label = id ?? String(rawId);
  const idOk = id !== undefined && isValidJobId(id);
  const dirOk = expectedId === undefined || (id !== undefined && id === expectedId);
  const branchOk = id !== undefined && typeof rawBranch === "string" && rawBranch === `harness/${id}`;
  const expectedWorktree = id !== undefined ? resolve(repoRoot, ".harness", "worktrees", id) : "";
  const worktreeOk = id !== undefined && typeof rawWorktree === "string" && isAbsolute(rawWorktree)
    && resolve(rawWorktree) === expectedWorktree;
  if (!idOk || !dirOk || !branchOk || !worktreeOk) {
    throw new HarnessError(
      "BAD_JOB",
      `Job record ${label} is an invalid job record: its id, worktree or branch does not belong to this ` +
        `job directory (.harness/jobs/${expectedId ?? label}; expected branch harness/${expectedId ?? label} and ` +
        `worktree .harness/worktrees/${expectedId ?? label}).`,
    );
  }
  if (isShipped(repoRoot, `.harness/jobs/${id}/job.json`)) {
    throw new HarnessError(
      "BAD_JOB",
      `Job record ${id} is committed in this repository, so the harness does not trust it. If it is your own, ` +
        "stop tracking it with `git rm -r --cached .harness/jobs`.",
    );
  }
}

export function readJob(jobDir: string): Job {
  return JSON.parse(readFileSync(join(jobDir, "job.json"), "utf8")) as Job;
}

function writeJobFile(jobDir: string, job: Job): void {
  const tmp = join(jobDir, `job.json.${process.pid}.${randomBytes(3).toString("hex")}.tmp`);
  writeFileSync(tmp, JSON.stringify(job, null, 2) + "\n");
  renameSync(tmp, join(jobDir, "job.json"));
}

/** Read-modify-write job.json under its per-job lock. `fn` returns the patch, or null to skip. */
export function patchJob(jobDir: string, fn: (job: Job) => Partial<Job> | null): Job {
  return withLockSync(join(jobDir, ".lock"), () => {
    const job = readJob(jobDir);
    const patch = fn(job);
    if (!patch) return job;
    const next = { ...job, ...patch };
    writeJobFile(jobDir, next);
    return next;
  });
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

function newJobId(): string {
  const d = new Date();
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  return (
    `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-` +
    `${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}-${randomBytes(2).toString("hex")}`
  );
}

export interface JobManagerOptions {
  /** Absolute path of the compiled runner. Defaults to ./runner.js next to this module. */
  runnerPath?: string;
  /** Poll interval for wait(); defaults to 1000 ms. */
  pollMs?: number;
}

/**
 * The command line of `pid`. Linux reads /proc (BusyBox `ps` has no `-p`), with `ps` as the fallback.
 * Throws what `execFileSync` throws when neither can say.
 */
export function processCommand(pid: number, platform: NodeJS.Platform = process.platform, procRoot = "/proc"): string {
  if (platform === "linux") {
    try {
      const cmd = readFileSync(join(procRoot, String(pid), "cmdline"), "utf8").split("\0").join(" ").trim();
      if (cmd) return cmd;
    } catch { /* no /proc entry or no access: ask ps */ }
  }
  return execFileSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
}

/** True when `pid` is one of our runner processes (guards against pid reuse). */
function isRunnerPid(pid: number): boolean {
  try {
    return processCommand(pid).includes("runner.js");
  } catch (e) {
    // `ps` exits with a status when there is no such process. No status means `ps` itself could not
    // run (e.g. blocked by a sandbox): trust the pid we recorded rather than leave the helper running.
    return typeof (e as { status?: unknown }).status !== "number" && pidAlive(pid);
  }
}

/**
 * An opaque start-time token for `pid`, compared only with tokens this function made: `ps lstart`, or
 * the /proc start tick (prefixed `proc:`) where `ps` cannot give it, as on BusyBox.
 */
export function helperProcessStart(pid: number, platform: NodeJS.Platform = process.platform, procRoot = "/proc"): string | undefined {
  try {
    const out = execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    if (out) return out;
  } catch { /* fall through to /proc */ }
  if (platform !== "linux") return undefined;
  try {
    const stat = readFileSync(join(procRoot, String(pid), "stat"), "utf8");
    // Field 22 (starttime); counted after the parenthesised command name, which may contain spaces.
    const ticks = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
    return ticks ? `proc:${ticks}` : undefined;
  } catch { return undefined; }
}

/** True when `pid` looks like one of our helpers (launched with stream-json and a --settings file); guards against pid reuse. */
function isHelperPid(pid: number, job: Job): boolean {
  try {
    const cmd = processCommand(pid);
    if (job.helperProcessStart && helperProcessStart(pid) !== job.helperProcessStart) return false;
    if (job.runtime === "deepseek-harness") {
      return cmd.includes("native-bridge.js") && cmd.includes("--native-launch") && cmd.includes(`/jobs/${job.id}/runtime/`);
    }
    return cmd.includes("stream-json") && cmd.includes("--settings");
  } catch {
    // Never signal a helper we could not identify: without ps there is no identity check.
    return false;
  }
}

/** Stop the helper group left behind when its runner died; best effort. */
function killOrphanedHelper(job: Job): void {
  const pid = job.helperPid;
  if (pid === undefined || !pidAlive(pid) || !isHelperPid(pid, job)) return;
  try { process.kill(-pid, "SIGTERM"); } catch {
    try { process.kill(pid, "SIGTERM"); } catch { /* already gone */ }
  }
}

export class JobManager {
  private runnerPath: string;
  private pollMs: number;

  constructor(private repoRoot: string, opts: JobManagerOptions = {}) {
    this.runnerPath = opts.runnerPath ?? fileURLToPath(new URL("./runner.js", import.meta.url));
    this.pollMs = opts.pollMs ?? 1000;
  }

  /**
   * Serialises merges, reverts and follow-ups. A merge may hold the lock while post-merge verification runs,
   * so waiters give up only after the longest verification could have finished.
   */
  private withMergeLock<T>(fn: () => Promise<T>): Promise<T> {
    mkdirSync(jobsDir(this.repoRoot), { recursive: true });
    let slots = 3;
    try { slots = Math.max(3, 1 + this.listAll().filter((j) => j.state === "done").length); } catch { /* keep default */ }
    let giveUpMs = mergeLockGiveUpMs({}, slots);
    try {
      const cfg = this.checkedConfig();
      // A found check that fails is run again on the main branch, so a merge can take twice as long.
      const twice = cfg.verify && !loadConfig(this.repoRoot).verify;
      giveUpMs = mergeLockGiveUpMs(twice ? { ...cfg, verify: { timeoutMinutes: cfg.verify!.timeoutMinutes * 2 } } : cfg, slots);
    } catch { /* no usable config: keep the default */ }
    return withLock(join(jobsDir(this.repoRoot), ".merge.lock"), fn, giveUpMs);
  }

  /** Run `fn` while holding the merge lock (same lock merges, follow-ups and restarts take). */
  exclusive<T>(fn: () => Promise<T>): Promise<T> {
    return this.withMergeLock(fn);
  }

  /** The config with the check that applies to this repo: the configured one, or its own tests once they passed. */
  private checkedConfig(): HarnessConfig {
    return withDetectedTests(this.repoRoot, loadConfig(this.repoRoot));
  }

  /** The note to return when the failed check was found by the harness and fails on the main branch without this job too. */
  private async failsOnMain(job: Job): Promise<TestNote | undefined> {
    const cfg = loadConfig(this.repoRoot);
    if (cfg.verify) return undefined;
    return alreadyFailing({
      repoRoot: this.repoRoot, cfg, commit: headSha(this.repoRoot), jobId: job.id, tree: `verify-${job.id}-main`,
      signal: new AbortController().signal,
    });
  }

  private dir(id: string): string {
    return join(jobsDir(this.repoRoot), id);
  }

  private listAll(): Job[] {
    const root = jobsDir(this.repoRoot);
    if (!existsSync(root)) return [];
    const jobs: Job[] = [];
    for (const e of readdirSync(root, { withFileTypes: true })) {
      if (!e.isDirectory() || e.name.startsWith(".")) continue;
      if (!isValidJobId(e.name)) continue;
      try {
        const job = readJob(join(root, e.name));
        assertJobOwned(this.repoRoot, job, e.name);
        jobs.push(job);
      } catch { /* half-written, foreign or tampered dir */ }
    }
    return jobs.sort((a, b) => a.id.localeCompare(b.id));
  }

  async dispatch(i: {
    role: string; task: string; baseRef?: string; dependsOn?: string[]; dependsOnMode?: "done" | "merged"; effort?: Effort;
    goal?: string;
  }): Promise<{
    jobId: string; state: JobState; queuePosition?: number; blockedBy?: string[]; error?: string;
  }> {
    assertEffort(i.effort);
    const goal = normalizeGoal(i.goal);
    const cfg = loadConfig(this.repoRoot);
    const { profileName, profile } = resolveRole(cfg, i.role);
    const effort = resolveEffort(cfg.roles[i.role], profile, i.effort);
    // Fail fast on a missing token, before any worktree exists. Nothing is written: the runner
    // rebuilds and owns the per-launch runtime config from its own inherited environment. A saved
    // model key counts as a token; it is passed separately so it never enters the shared launch env.
    const baseEnv = launchEnv(cfg.helper);
    buildHelperLaunch({
      profileName, profile, worktree: this.repoRoot, prompt: i.task, role: i.role, env: baseEnv,
      modelKey: resolveModelKey(profile, baseEnv),
      helper: cfg.helper, readOnly: cfg.roles[i.role].readOnly,
      findings: roleFindings(cfg.roles[i.role]),
      roleInstructions: cfg.roles[i.role].instructions,
      effort,
      validateOnly: true,
    });

    const dependsOnMode = this.validateDependsOnMode(i.dependsOnMode, i.dependsOn);
    const dependsOn = this.validateDependencies(i.dependsOn);

    const requested = i.baseRef ?? "HEAD";
    let baseRef: string;
    try {
      baseRef = execFileSync("git", ["rev-parse", "--verify", `${requested}^{commit}`], {
        cwd: this.repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
      }).trim();
    } catch {
      throw new HarnessError("BAD_REF", `Base ref '${requested}' does not resolve to a commit in ${this.repoRoot}.`);
    }

    const id = newJobId();
    // A job with dependencies gets its worktree and branch only when it actually starts
    // (see `start`), so a dependent that never runs leaves nothing behind for `harness clean`.
    const planned = { path: join(this.repoRoot, ".harness", "worktrees", id), branch: `harness/${id}` };
    const wt = dependsOn.length > 0 ? planned : createWorktree(this.repoRoot, id, baseRef);
    const dir = this.dir(id);
    const job: Job = {
      id, role: i.role, profileName, model: profile.model, effort,
      ...bindRuntime(profileName, profile, cfg.roles[i.role].readOnly === true),
      task: i.task, ...(goal !== undefined ? { goal } : {}), baseRef, branch: wt.branch, worktree: wt.path,
      state: "queued", runCount: 1, createdAt: new Date().toISOString(),
      ...(dependsOn.length > 0 ? { dependsOn } : {}),
      ...(dependsOn.length > 0 && dependsOnMode === "merged" ? { dependsOnMode } : {}),
    };
    try {
      // Serialise with cleanCmd and the scheduler: a dependency can disappear while a dependent
      // is being dispatched, and a new dependent must be visible before clean removes its dependency.
      withLockSync(join(jobsDir(this.repoRoot), ".lock"), () => {
        if (dependsOn.length > 0) this.validateDependencies(i.dependsOn);
        mkdirSync(dir, { recursive: true });
        writeJobFile(dir, job);
      });
    } catch (e) {
      // Nothing tracks this worktree without a job record, so roll it back instead of orphaning it.
      if (dependsOn.length === 0) {
        try { removeWorktree(this.repoRoot, wt.path); } catch { /* best effort */ }
        try { deleteBranch(this.repoRoot, wt.branch); } catch { /* best effort */ }
      }
      throw e;
    }
    this.tick();
    const now = this.get(id);
    let queuePosition: number | undefined;
    let blockedBy: string[] = [];
    if (now.state === "queued") {
      blockedBy = this.blockedBy(now);
      if (blockedBy.length === 0) queuePosition = this.queuePositions().get(id);
    }
    return {
      jobId: id, state: now.state,
      ...(queuePosition !== undefined ? { queuePosition } : {}),
      ...(blockedBy.length > 0 ? { blockedBy } : {}),
      ...(now.state === "failed" && now.error !== undefined ? { error: now.error } : {}),
    };
  }

  async followUp(id: string, task: string, effort?: Effort): Promise<{ jobId: string; state: JobState }> {
    assertEffort(effort);
    await this.withMergeLock(async () => {
      withLockSync(join(jobsDir(this.repoRoot), ".lock"), () => {
        const job = this.get(id);
        if (job.state !== "done" && job.state !== "failed" && job.state !== "cancelled") {
          throw new HarnessError(
            "NOT_FOLLOWABLE",
            `Job '${id}' is ${job.state}; only done, failed or cancelled jobs can be followed up.`,
          );
        }
      });
      const outcome = await this.restartUnderMergeLock(id, {
        instruction: task,
        ...(effort !== undefined ? { effort } : {}),
        validate: (job) => {
          const cfg = loadConfig(this.repoRoot);
          const { profileName, profile } = resolveRole(cfg, job.role);
          assertRuntimeBinding(job, profileName, profile, cfg.roles[job.role].readOnly === true);
          const baseEnv = launchEnv(cfg.helper);
          buildHelperLaunch({
            profileName, profile, worktree: job.worktree, prompt: task, role: job.role, env: baseEnv,
            modelKey: resolveModelKey(profile, baseEnv),
            helper: cfg.helper, readOnly: cfg.roles[job.role].readOnly,
            findings: roleFindings(cfg.roles[job.role]),
            roleInstructions: cfg.roles[job.role].instructions,
            effort: resolveEffort(cfg.roles[job.role], profile, effort ?? job.effort),
            resumeSessionId: job.sessionId,
            validateOnly: true,
          });
        },
      });
      if (outcome.kind === "refused") {
        const f = outcome.failure;
        if (f.reason === "MERGED") {
          throw new HarnessError("NOT_FOLLOWABLE", `Job '${id}' is merged; only done, failed or cancelled jobs can be followed up.`);
        }
        const code = f.reason === "NEVER_STARTED" ? "NO_SESSION" : f.reason;
        throw new HarnessError(code, f.hint);
      }
      if (outcome.kind === "active") {
        throw new HarnessError("NOT_FOLLOWABLE", `Job '${id}' is ${outcome.jobState}; only done, failed or cancelled jobs can be followed up.`);
      }
    });
    this.tick();
    return { jobId: id, state: this.get(id).state };
  }

  tick(): void {
    mkdirSync(jobsDir(this.repoRoot), { recursive: true });
    withLockSync(join(jobsDir(this.repoRoot), ".lock"), () => this.tickLocked());
  }

  /**
   * Non-blocking tick for callers that must not freeze when another process holds the jobs lock
   * (e.g. the `wait` poll loop): skips silently when the lock is busy; a later poll ticks again.
   */
  tickIfFree(): void {
    mkdirSync(jobsDir(this.repoRoot), { recursive: true });
    tryWithLockSync(join(jobsDir(this.repoRoot), ".lock"), () => this.tickLocked());
  }

  private tickLocked(): void {
    let max = 3;
    let cfg: ReturnType<typeof loadConfig> | undefined;
    try { cfg = loadConfig(this.repoRoot); max = cfg.maxParallel; } catch { /* keep default */ }

    let running = 0;
    const queued: Job[] = [];
    const all = this.listAll();
    running = this.failVanishedRunning(all);
    for (const job of all) {
      if (job.state === "queued") queued.push(job);
    }
    // Fail dependents of dead dependencies even when this process lacks keys or has no free slot.
    this.failDeadDependencies(queued);
    for (const job of this.startable(queued)) {
      if (job.state !== "queued") continue;
      // A queued job waiting for keys this process lacks stays queued (the server starts it later).
      if (this.missingEnvFor(job, cfg).length > 0) continue;
      if (running >= max) break;
      if (this.start(job)) running++;
    }
  }

  /**
   * Mark running jobs whose runner vanished as failed (notifying once) and return how many are
   * still running. Callers hold the jobs lock.
   */
  private failVanishedRunning(jobs: Job[]): number {
    let running = 0;
    for (const job of jobs) {
      if (job.state !== "running") continue;
      const gone = job.pid !== undefined
        ? !pidAlive(job.pid)
        : Date.now() - Date.parse(job.startedAt ?? job.createdAt) > NO_PID_GRACE_MS;
      if (!gone) {
        running++;
        continue;
      }
      // The runner is gone, but its detached helper group may still be editing the worktree.
      killOrphanedHelper(job);
      // Re-check under the job lock: the runner may have written its final state meanwhile.
      let vanished = false;
      const next = patchJob(this.dir(job.id), (j) => {
        if (j.state !== "running") return null;
        vanished = true;
        return { state: "failed", error: "helper process vanished", endedAt: new Date().toISOString() };
      });
      if (!vanished) continue;
      job.state = "failed";
      job.error = next.error;
      job.endedAt = next.endedAt;
      notifyJob(this.repoRoot, next);
    }
    return running;
  }

  /** Check `dependsOnMode`: only valid with `dependsOn`, and only the two known values. Defaults to `done`. */
  private validateDependsOnMode(
    mode: "done" | "merged" | undefined,
    dependsOn: string[] | undefined,
  ): "done" | "merged" {
    if (mode === undefined) return "done";
    if (mode !== "done" && mode !== "merged") {
      throw new HarnessError("BAD_ARGS", `dependsOnMode must be 'done' or 'merged'; got '${String(mode)}'.`);
    }
    if ((dependsOn?.length ?? 0) === 0) {
      throw new HarnessError(
        "BAD_ARGS",
        "dependsOnMode is only valid together with dependsOn; pass the dependency job ids as well.",
      );
    }
    return mode;
  }

  /** Deduplicate and check dependency ids at dispatch: each must be an existing job that has not failed or been cancelled. */
  private validateDependencies(ids: string[] | undefined): string[] {
    const deps = [...new Set(ids ?? [])];
    if (deps.length > MAX_DEPENDENCIES) {
      throw new HarnessError("BAD_DEPENDENCY", `A job can depend on at most ${MAX_DEPENDENCIES} jobs; got ${deps.length}.`);
    }
    for (const id of deps) {
      const dep = this.get(id); // NO_SUCH_JOB
      if (dep.state === "failed" || dep.state === "cancelled") {
        throw new HarnessError("BAD_DEPENDENCY", `Cannot depend on job '${id}': it is ${dep.state}.`);
      }
    }
    return deps;
  }

  private dependencyState(id: string): JobState | undefined {
    if (!isValidJobId(id)) return undefined;
    try {
      return this.get(id).state;
    } catch {
      return undefined;
    }
  }

  private waitsOnDependencies(job: Job): boolean {
    return job.state === "queued" && job.followUp !== true && (job.dependsOn?.length ?? 0) > 0;
  }

  private deadDependency(job: Job): { id: string; state: JobState | undefined } | undefined {
    if (!this.waitsOnDependencies(job)) return undefined;
    for (const id of job.dependsOn ?? []) {
      const state = this.dependencyState(id);
      if (state === undefined || state === "failed" || state === "cancelled") return { id, state };
    }
    return undefined;
  }

  /**
   * Fail queued first-run jobs whose dependency failed, was cancelled or vanished, transitively.
   * Callers hold the jobs lock. Each applied failure notifies exactly once; a healthy job stays queued.
   */
  private failDeadDependencies(jobs: Job[]): void {
    const queued = jobs.filter((j) => j.state === "queued");
    if (queued.length === 0) return;
    const failed = new Set<string>();
    for (;;) {
      let changed = false;
      for (const listed of queued) {
        if (failed.has(listed.id)) continue;
        const current = this.readOwnedJob(listed.id);
        if (!current || current.state !== "queued" || !this.waitsOnDependencies(current)) continue;
        const dead = this.deadDependency(current);
        if (!dead) continue;
        const error = `dependency ${dead.id} ${dead.state ?? "missing"}`;
        let applied = false;
        const next = patchJob(this.dir(current.id), (j) => {
          if (j.state !== "queued") return null;
          applied = true;
          return { state: "failed", error, endedAt: new Date().toISOString() };
        });
        if (!applied) continue;
        failed.add(listed.id);
        listed.state = "failed";
        listed.error = next.error;
        listed.endedAt = next.endedAt;
        notifyJob(this.repoRoot, next);
        changed = true;
      }
      if (!changed) break;
    }
  }

  /**
   * Dependencies of a queued first-run job that do not yet satisfy its `dependsOnMode` (empty once it
   * may start): for `done` (default) any state other than `done`/`merged`; for `merged` any state other
   * than `merged` (a done-but-unmerged dependency keeps blocking).
   */
  blockedBy(job: Job): string[] {
    if (!this.waitsOnDependencies(job)) return [];
    const mode = job.dependsOnMode ?? "done";
    return job.dependsOn!.filter((id) => {
      const s = this.dependencyState(id);
      if (mode === "merged") return s !== "merged";
      return s !== "done" && s !== "merged";
    });
  }

  /**
   * The queued jobs that may start now, in order. A job waiting on dependencies is skipped (and so
   * takes no slot); dead dependencies have already been propagated by failDeadDependencies.
   */
  private startable(queued: Job[]): Job[] {
    const ready: Job[] = [];
    for (const job of queued) {
      if (job.state !== "queued") continue;
      if (!this.waitsOnDependencies(job)) { ready.push(job); continue; }
      if (this.blockedBy(job).length === 0) ready.push(job);
    }
    return ready;
  }

  private start(job: Job, opts: { noTick?: boolean } = {}): boolean {
    if (!isValidJobId(job.id)) return false;
    const dir = this.dir(job.id);
    let current: Job;
    try {
      current = readJob(dir);
      assertJobOwned(this.repoRoot, current, job.id);
    } catch {
      return false;
    }
    if (current.state !== "queued") return false;
    job = current;
    const failStart = (error: string): false => {
      let applied = false;
      const next = patchJob(dir, (j) => {
        if (j.state !== "queued") return null;
        applied = true;
        return { state: "failed", error, endedAt: new Date().toISOString() };
      });
      if (applied) notifyJob(this.repoRoot, next);
      return false;
    };
    // Dependent jobs are dispatched without a worktree; create it now from the recorded baseRef,
    // right before the runner merges dependency branches into it.
    if (job.followUp !== true && (job.dependsOn?.length ?? 0) > 0) {
      if (existsSync(job.worktree)) {
        if (!isRegisteredWorktree(this.repoRoot, job.worktree, job.branch)) {
          return failStart(
            `worktree path ${job.worktree} exists but is not a registered git worktree; remove it and re-dispatch`,
          );
        }
      } else {
        try {
          createWorktree(this.repoRoot, job.id, job.baseRef);
        } catch (e) {
          return failStart((e as Error).message);
        }
      }
    }
    let started = false;
    patchJob(dir, (j) => {
      if (j.state !== "queued") return null;
      started = true;
      return { state: "running", startedAt: new Date().toISOString() };
    });
    if (!started) return false;
    try {
      const child = spawn(process.execPath, [this.runnerPath, dir], {
        detached: true,
        stdio: "ignore",
        env: opts.noTick ? { ...process.env, HARNESS_NO_TICK: "1" } : process.env,
      });
      child.on("error", () => { /* surfaces as a vanished pid on the next tick */ });
      child.unref();
      if (child.pid === undefined) throw new Error("runner failed to spawn");
      patchJob(dir, () => ({ pid: child.pid }));
      return true;
    } catch (e) {
      let applied = false;
      const next = patchJob(dir, (j) => {
        if (j.state !== "running") return null;
        applied = true;
        return { state: "failed", error: `could not start runner: ${(e as Error).message}`, endedAt: new Date().toISOString() };
      });
      if (applied) notifyJob(this.repoRoot, next);
      return false;
    }
  }

  /** True when the job's role is configured readOnly; an unusable config means not read-only (callers fail closed). */
  private isReadOnlyRole(job: Job): boolean {
    if (job.readOnly !== undefined) return job.readOnly;
    try {
      return loadConfig(this.repoRoot).roles[job.role]?.readOnly === true;
    } catch {
      return false;
    }
  }

  /** Names of launch environment variables this process lacks for starting `job`. */
  private missingEnvFor(job: Job, cfg?: ReturnType<typeof loadConfig>): string[] {
    try {
      const c = cfg ?? loadConfig(this.repoRoot);
      const { profile } = resolveRole(c, job.role);
      return missingLaunchEnv(profile, c.helper, launchEnv(c.helper), job.role);
    } catch {
      return [];
    }
  }

  private missingFor(id: string): string[] {
    try {
      return this.missingEnvFor(this.get(id));
    } catch {
      return [];
    }
  }

  private stateOf(id: string): JobState {
    return this.get(id).state;
  }

  /**
   * Start only queued job `id` if a slot is free and this process has the keys it needs.
   * Never starts other queued jobs; children get HARNESS_NO_TICK=1 so they also start only themselves.
   * Dead-dependency failures are still propagated to queued dependents without consuming a slot.
   */
  startIfFree(id: string): boolean {
    if (!isValidJobId(id)) return false;
    mkdirSync(jobsDir(this.repoRoot), { recursive: true });
    return withLockSync(join(jobsDir(this.repoRoot), ".lock"), () => {
      let max = 3;
      let cfg: ReturnType<typeof loadConfig> | undefined;
      try { cfg = loadConfig(this.repoRoot); max = cfg.maxParallel; } catch { /* keep default */ }
      this.failVanishedRunning(this.listAll());
      this.failDeadDependencies(this.listAll());
      let running = 0;
      let target: Job | undefined;
      for (const job of this.listAll()) {
        if (job.state === "running") {
          const gone = job.pid !== undefined
            ? !pidAlive(job.pid)
            : Date.now() - Date.parse(job.startedAt ?? job.createdAt) > NO_PID_GRACE_MS;
          if (!gone) running++;
        } else if (job.state === "queued" && job.id === id) {
          target = job;
        }
      }
      if (!target) return false;
      if (running >= max) return false;
      if (this.missingEnvFor(target, cfg).length > 0) return false;
      if (this.waitsOnDependencies(target) && this.blockedBy(target).length > 0) return false;
      return this.start(target, { noTick: true });
    });
  }

  /** Permanent reasons a finished job cannot be restarted (checked before anything is stored). */
  private permanentRestartRefusal(job: Job): RestartFailure | undefined {
    const id = job.id;
    if (job.state === "merged") {
      return { reason: "MERGED", hint: `Job '${id}' is merged and cannot be restarted.`, kept: false };
    }
    if (this.neverStarted(job)) {
      return {
        reason: "NEVER_STARTED",
        hint: `Job '${id}' never started, so it has no session and no branch exists; to retry, dispatch a NEW job ` +
          `with the same task and dependsOn, not a baseRef of 'harness/${id}'.`,
        kept: false,
      };
    }
    if (!job.sessionId) {
      return {
        reason: "NO_SESSION",
        hint: `Job '${id}' has no recorded session id; dispatch a new job with baseRef 'harness/${id}' instead.`,
        kept: false,
      };
    }
    if (!existsSync(job.worktree)) {
      return {
        reason: "NO_WORKTREE",
        hint: `Worktree for job '${id}' no longer exists; dispatch a new job with baseRef 'harness/${id}' instead.`,
        kept: false,
      };
    }
    let branchNow = "";
    try {
      branchNow = worktreeGit(job.worktree, ["branch", "--show-current"]).trim();
    } catch (e) {
      if (e instanceof HarnessError) return { reason: "BAD_WORKTREE", hint: e.message, kept: false };
    }
    if (branchNow !== job.branch) {
      return {
        reason: "BAD_WORKTREE",
        hint: `Worktree for job '${id}' is on branch '${branchNow || "(detached)"}', expected '${job.branch}'.`,
        kept: false,
      };
    }
    return undefined;
  }

  /** Wait up to 10 s for a finished job's old runner/helper processes to exit; true if still alive. */
  private async waitForOldProcesses(job: Job): Promise<boolean> {
    // A runner that is only still waiting for its notify command does not touch the job any more.
    const notifying = (p: number): boolean => {
      try {
        return readFileSync(join(this.dir(job.id), NOTIFY_WAIT_FILE), "utf8") === String(p);
      } catch { return false; }
    };
    const alive = (): boolean =>
      [job.pid, job.helperPid].some((p) => p !== undefined && pidAlive(p) && !notifying(p));
    if (!alive()) return false;
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      if (!alive()) return false;
      await new Promise((r) => setTimeout(r, 25));
    }
    return alive();
  }

  /**
   * Restart a finished/stopped job. The merge lock must already be held. Permanent refusals store
   * nothing; once the message is stored, failures keep it (kept: true). Does not start the job.
   */
  private async restartUnderMergeLock(
    id: string,
    o: {
      instruction?: string; effort?: Effort; message?: { from: MessageFrom; text: string; interrupt?: boolean };
      validate?: (job: Job) => void;
    },
  ): Promise<RestartOutcome> {
    const jobsLock = join(jobsDir(this.repoRoot), ".lock");
    type Checked =
      | { kind: "active"; jobState: JobState; messageId: string }
      | { kind: "refused"; failure: RestartFailure }
      | { kind: "ok"; job: Job; messageId?: string };
    const checked = withLockSync(jobsLock, (): Checked => {
      const j = this.get(id);
      if (o.message && (j.state === "queued" || j.state === "running")) {
        // A concurrent restart requeued or started it before we got the lock: treat as an active job.
        const m = addMessage(this.dir(id), o.message.from, o.message.text, { interrupt: o.message.interrupt === true });
        return { kind: "active", jobState: j.state, messageId: m.id };
      }
      if (!o.message && j.state !== "done" && j.state !== "failed" && j.state !== "cancelled" && j.state !== "merged") {
        throw new HarnessError(
          "NOT_FOLLOWABLE",
          `Job '${id}' is ${j.state}; only done, failed or cancelled jobs can be followed up.`,
        );
      }
      const failure = this.permanentRestartRefusal(j);
      if (failure) return { kind: "refused", failure };
      if (j.runtime || j.routeFingerprint) {
        const cfg = loadConfig(this.repoRoot);
        const { profileName, profile } = resolveRole(cfg, j.role);
        assertRuntimeBinding(j, profileName, profile, cfg.roles[j.role].readOnly === true);
      }
      o.validate?.(j);
      const messageId = o.message
        ? addMessage(this.dir(id), o.message.from, o.message.text, { interrupt: o.message.interrupt === true }).id
        : undefined;
      return { kind: "ok", job: j, ...(messageId !== undefined ? { messageId } : {}) };
    });
    if (checked.kind !== "ok") return checked;
    const job = checked.job;
    const messageId = checked.messageId;

    if (await this.waitForOldProcesses(job)) {
      return {
        kind: "refused",
        failure: {
          reason: "STILL_STOPPING",
          hint: `Job '${id}' is still stopping (its old runner or helper is alive); try again shortly.`,
          kept: true,
        },
      };
    }
    // Stopped and failed (including vanished) writable jobs get their leftovers committed; the old
    // processes are gone by now, so nothing is still writing.
    let nestedRepos: string[] = [];
    if ((job.state === "cancelled" || job.state === "failed") && !this.isReadOnlyRole(job)) {
      try {
        let link: string[] = [];
        try { link = sharedWorktreePaths(this.checkedConfig().worktree); } catch { /* no usable config */ }
        nestedRepos = commitLeftovers(job.worktree, { branch: job.branch, link }).nestedRepos;
      } catch (e) {
        return {
          kind: "refused",
          failure: {
            reason: "COMMIT_FAILED",
            hint: `Could not commit the stopped helper's leftover changes: ${(e as Error).message}`,
            kept: true,
          },
        };
      }
    }
    let dirty: string[] = [];
    try {
      // Left-out nested repositories stay for the follow-up to remove.
      dirty = dirtyFiles(job.worktree, { untracked: true })
        .filter((f) => !nestedRepos.includes(f.replace(/\/$/, "")));
    } catch { /* ignore */ }
    if (dirty.length > 0) {
      return {
        kind: "refused",
        failure: {
          reason: "WORKTREE_DIRTY",
          hint: `Worktree for job '${id}' has uncommitted changes (${dirty.slice(0, 10).join(", ")}); commit or remove them first.`,
          kept: true,
        },
      };
    }
    withLockSync(jobsLock, () => {
      patchJob(this.dir(id), (j) =>
        resumePatch(j, {
          ...(o.instruction !== undefined ? { instruction: o.instruction } : {}),
          ...(o.effort !== undefined ? { effort: o.effort } : {}),
        }));
    });
    return { kind: "ok", ...(messageId !== undefined ? { messageId } : {}) };
  }

  /**
   * Send a message to a job. A queued or running job takes only the jobs lock (never waits for a
   * merge); a finished or stopped job is restarted. `startOnly` starts only this job if a slot is
   * free instead of ticking the queue.
   */
  async message(
    id: string,
    from: MessageFrom,
    text: string,
    o: { startOnly?: boolean; interrupt?: boolean } = {},
  ): Promise<MessageResult> {
    if (typeof text !== "string" || text.trim().length === 0) {
      throw new HarnessError("BAD_MESSAGE", "message text is blank");
    }
    if (text.length > MAX_MESSAGE_CHARS) {
      throw new HarnessError("BAD_MESSAGE", `message text is longer than ${MAX_MESSAGE_CHARS} characters`);
    }
    mkdirSync(jobsDir(this.repoRoot), { recursive: true });
    const jobsLock = join(jobsDir(this.repoRoot), ".lock");
    const active = withLockSync(jobsLock, () => {
      const job = this.get(id);
      if (job.state !== "queued" && job.state !== "running") return undefined;
      const m = addMessage(this.dir(id), from, text, { interrupt: o.interrupt === true });
      return { messageId: m.id, wasQueued: job.state === "queued" };
    });
    if (active) {
      const { messageId, wasQueued } = active;
      if (!wasQueued) {
        return {
          ok: true, messageId, state: this.stateOf(id),
          delivery: o.interrupt === true ? "interrupting" : "queued",
        };
      }
      if (o.startOnly) this.startIfFree(id);
      else this.tick();
      const state = this.stateOf(id);
      if (state === "queued") {
        const missing = this.missingFor(id);
        if (missing.length > 0) {
          return { ok: true, messageId, state, delivery: "waiting_for_keys", missing };
        }
      }
      return { ok: true, messageId, state, delivery: "with_task" };
    }
    const outcome = await this.withMergeLock(() => this.restartUnderMergeLock(id, {
      message: { from, text, ...(o.interrupt === true ? { interrupt: true } : {}) },
    }));
    if (outcome.kind === "refused") {
      return { ok: false, ...outcome.failure };
    }
    if (outcome.kind === "active") {
      return {
        ok: true, messageId: outcome.messageId, state: outcome.jobState,
        delivery: outcome.jobState === "queued"
          ? "with_task"
          : o.interrupt === true ? "interrupting" : "queued",
      };
    }
    const messageId = outcome.messageId!;
    const missing = this.missingFor(id);
    if (missing.length > 0) {
      return { ok: true, messageId, state: this.stateOf(id), delivery: "waiting_for_keys", restarted: true, missing };
    }
    if (o.startOnly) this.startIfFree(id);
    else this.tick();
    const state = this.stateOf(id);
    if (state === "queued") {
      return { ok: true, messageId, state, delivery: "waiting_for_slot", restarted: true };
    }
    return { ok: true, messageId, state, delivery: "restarted", restarted: true };
  }

  status(id?: string): Job[] {
    this.tickIfFree();
    if (id === undefined) return this.listAll();
    return [this.get(id)];
  }

  /**
   * Read a job's transcript without starting, ticking or changing anything. Pass the returned
   * `cursor` back as `since` to continue from where the previous peek stopped.
   */
  peek(id: string, o: { since?: string; maxChars?: number } = {}): PeekResult {
    const job = this.get(id);
    let since: number | undefined;
    if (o.since !== undefined) {
      if (typeof o.since !== "string" || !/^\d+$/.test(o.since) || !Number.isSafeInteger(Number(o.since))) {
        throw new HarnessError("BAD_ARGS", "since must be a non-negative integer cursor returned by peek");
      }
      since = Number(o.since);
    }
    const dir = this.dir(id);
    const page = peekPage(dir, job.state, {
      ...(since !== undefined ? { since } : {}),
      ...(o.maxChars !== undefined ? { maxChars: o.maxChars } : {}),
    });
    // Messages the helper has not been confirmed to have read yet (queued, sent or unconfirmed).
    const pending = listMessages(dir)
      .filter((m) => m.state !== "delivered")
      .map((m) => ({
        from: m.from,
        text: m.text.length > MESSAGE_PREVIEW_CHARS ? m.text.slice(0, MESSAGE_PREVIEW_CHARS) : m.text,
        label: messageLabel(m, job.state),
      }));
    return {
      jobId: id,
      state: job.state,
      text: page.text,
      cursor: String(page.cursor),
      ...(page.earlier !== undefined ? { earlier: page.earlier } : {}),
      ...(page.remaining !== undefined ? { remaining: page.remaining } : {}),
      ...(page.truncated ? { truncated: true } : {}),
      pending,
    };
  }

  /**
   * Record which Codex session to wake when the job ends; undefined forgets an earlier one. Returns the job
   * as it was at that moment: one that had already ended wakes nobody.
   */
  setCodexThread(id: string, thread: string | undefined): Job {
    this.get(id);
    return patchJob(this.dir(id), (j) => (j.codexThread === thread ? null : { codexThread: thread }));
  }

  /** Read-only snapshot of all jobs: no tick, no lock, no writes. For viewers. */
  listJobs(): Job[] {
    return this.listAll();
  }

  private get(id: string): Job {
    if (!isValidJobId(id)) throw new HarnessError("NO_SUCH_JOB", `No job '${id}'.`);
    const dir = this.dir(id);
    if (!existsSync(join(dir, "job.json"))) {
      throw new HarnessError("NO_SUCH_JOB", `No job '${id}'.`);
    }
    const job = readJob(dir);
    assertJobOwned(this.repoRoot, job, id);
    return job;
  }

  /** Validated read of `id`'s record, or undefined when it is missing, unreadable or tampered. */
  private readOwnedJob(id: string): Job | undefined {
    try {
      return this.get(id);
    } catch {
      return undefined;
    }
  }

  async wait(
    ids: string[],
    timeoutSec: number,
    opts: { returnOnProblem?: boolean } = {},
  ): Promise<{
    jobs: Job[];
    timedOut: boolean;
    anyFailed: boolean;
    stalled: string[];
    earlyReturn?: "failed" | "stalled";
  }> {
    const deadline = Date.now() + Math.min(Math.max(timeoutSec, 0), MAX_WAIT_SEC) * 1000;
    let stallMs = DEFAULT_STALL_MINUTES * 60_000;
    try {
      stallMs = stallTimeoutMs(loadConfig(this.repoRoot));
    } catch { /* keep the default */ }
    const returnOnProblem = opts.returnOnProblem === true;
    for (;;) {
      this.tickIfFree();
      const jobs = ids.map((id) => this.get(id));
      const now = Date.now();
      const decision = decideEarlyReturn(jobs, now, stallMs, returnOnProblem);
      if (jobs.every((j) => TERMINAL.includes(j.state))) {
        // Everything is terminal: with returnOnProblem a failed job is still reported as the problem.
        return {
          jobs, timedOut: false, anyFailed: decision.anyFailed, stalled: decision.stalled,
          ...(returnOnProblem && decision.anyFailed ? { earlyReturn: "failed" as const } : {}),
        };
      }
      if (decision.earlyReturn !== undefined) {
        return {
          jobs, timedOut: false, anyFailed: decision.anyFailed, stalled: decision.stalled,
          earlyReturn: decision.earlyReturn,
        };
      }
      if (now >= deadline) {
        return { jobs, timedOut: true, anyFailed: decision.anyFailed, stalled: decision.stalled };
      }
      await new Promise((r) => setTimeout(r, Math.min(this.pollMs, Math.max(0, deadline - Date.now()))));
    }
  }

  result(id: string): {
    job: Job; diffStat: string; diffCommand: string; commits: string[];
    /** Ref diffStat/commits/diffCommand are measured from (same as diff.baseRef); omitted when unknown. */
    effectiveBase?: string;
    inheritedCommits?: string[]; overlaps?: { jobId: string; state: JobState; files: string[] }[];
    mergeCheck?: { clean: boolean; conflicts: string[]; against: string }; noChanges?: true;
    findings?: Job["findings"]; findingsError?: string; readOnly?: true; note?: string;
  } {
    this.tickIfFree();
    const job = this.get(id);
    // A dependent's own work starts after its dependencies were merged in; a branch that has since
    // merged newer main history is measured from the merge-base, not from where it first branched.
    const base = this.effectiveBase(job);
    let stat = "";
    try {
      stat = diffStat(job.worktree, base);
    } catch { /* worktree removed (merged) */ }
    const commits = branchCommits(this.repoRoot, base, job.branch);
    const inherited = job.ownBase ? branchCommits(this.repoRoot, job.baseRef, job.ownBase) : [];
    const neverStarted = this.neverStarted(job);
    const noChanges = !neverStarted && TERMINAL.includes(job.state) && commits.length === 0 ? true : undefined;
    const predicted = job.state === "done" ? predictMerge(this.repoRoot, job.branch) : undefined;
    const check = predicted ? { ...predicted, against: headSha(this.repoRoot).slice(0, 12) } : undefined;
    const overlaps = job.state === "done" ? this.overlapsFor(job) : [];
    const readOnly = this.isReadOnlyRole(job);
    // findings/findingsError are returned at the top level only, not duplicated inside job.
    const { findings: _findings, findingsError: _findingsError, ...jobWithoutFindings } = job;
    return {
      job: jobWithoutFindings, diffStat: stat, diffCommand: neverStarted ? "" : `git diff ${base}...${job.branch}`, commits,
      ...(base ? { effectiveBase: base } : {}),
      ...(job.findings ? { findings: job.findings } : {}),
      ...(job.findingsError ? { findingsError: job.findingsError } : {}),
      ...(readOnly ? { readOnly: true as const, note: "read-only role: no commits expected; see summary/findings" } : {}),
      ...(inherited.length > 0 ? { inheritedCommits: inherited } : {}),
      ...(overlaps.length > 0 ? { overlaps } : {}),
      ...(check ? { mergeCheck: check } : {}),
      ...(noChanges ? { noChanges: true as const } : {}),
    };
  }

  /** True for a job that never started and whose branch does not exist. */
  private neverStarted(job: Job): boolean {
    return job.startedAt === undefined && !branchExists(this.repoRoot, job.branch);
  }

  /** True for a dependent job that has not started yet, so its worktree and branch do not exist. */
  private worktreePending(job: Job): boolean {
    return job.state === "queued"
      && job.followUp !== true
      && job.startedAt === undefined
      && (job.dependsOn?.length ?? 0) > 0
      && !existsSync(job.worktree);
  }

  /**
   * Where the job's own work starts: `ownBase ?? baseRef`, or the merge-base of HEAD and the branch when
   * that is later (the branch merged newer main history, e.g. in a follow-up). Merged jobs keep
   * `ownBase ?? baseRef`: their branch is part of HEAD, so a merge-base would hide their work.
   * A dependent whose inherited commits are not in HEAD yet keeps `ownBase`. Falls back on any git failure.
   */
  private effectiveBase(job: Job): string {
    const start = job.ownBase ?? job.baseRef;
    if (job.state === "merged") return start;
    const mb = mergeBase(this.repoRoot, "HEAD", job.branch);
    return mb && isStrictAncestor(this.repoRoot, start, mb) ? mb : start;
  }

  /**
   * Other done or running jobs with commits of their own that changed some of the same files as `job`
   * (own changes only). Best effort: any git failure skips that job.
   */
  private overlapsFor(job: Job): { jobId: string; state: JobState; files: string[] }[] {
    const out: { jobId: string; state: JobState; files: string[] }[] = [];
    let mine: Set<string>;
    try {
      mine = new Set(changedFiles(this.repoRoot, this.effectiveBase(job), job.branch));
    } catch {
      return out;
    }
    if (mine.size === 0) return out;
    for (const other of this.listAll()) {
      if (out.length >= MAX_OVERLAP_JOBS) break;
      if (other.id === job.id || (other.state !== "done" && other.state !== "running")) continue;
      try {
        assertJobOwned(this.repoRoot, other, other.id);
        const base = this.effectiveBase(other);
        if (!branchExists(this.repoRoot, other.branch)) continue;
        const files = changedFiles(this.repoRoot, base, other.branch).filter((f) => mine.has(f));
        if (files.length > 0) out.push({ jobId: other.id, state: other.state, files: files.slice(0, MAX_OVERLAP_FILES) });
      } catch { /* skip this job */ }
    }
    return out;
  }

  /**
   * The job's own changes (`<effective base>...branch`, see effectiveBase; `baseRef` in the result is the ref actually used),
   * read from the repo root so it works after the worktree is gone.
   */
  diff(id: string, opts: { maxChars?: number; path?: string } = {}): {
    jobId: string; baseRef: string; branch: string; files: string[]; patch: string;
    truncated: boolean; totalChars: number; inheritedFrom?: string[]; hint?: string;
  } {
    const job = this.get(id);
    if (!branchExists(this.repoRoot, job.branch)) {
      if (this.worktreePending(job)) {
        const base = this.effectiveBase(job);
        return {
          jobId: id, baseRef: base, branch: job.branch, files: [], patch: "", truncated: false, totalChars: 0,
          hint: "Job has not started yet; its worktree and branch are created when it starts.",
        };
      }
      throw new HarnessError("NO_BRANCH", `Branch '${job.branch}' of job '${id}' no longer exists, so its diff cannot be read.`);
    }
    const base = this.effectiveBase(job);
    const { files, patch } = branchDiff(this.repoRoot, base, job.branch, opts.path);
    const max = Math.max(0, opts.maxChars ?? 60_000);
    const truncated = patch.length > max;
    return {
      jobId: id, baseRef: base, branch: job.branch, files,
      ...(job.ownBase && job.dependsOn?.length ? { inheritedFrom: job.dependsOn } : {}),
      patch: truncated ? patch.slice(0, max) : patch, truncated, totalChars: patch.length,
      ...(truncated ? { hint: "Patch truncated: call diff again with `path` for single files or a larger maxChars." } : {}),
    };
  }

  async merge(id: string, strategy: "merge" | "squash", opts: { dryRun?: boolean; verify?: boolean } = {}): Promise<MergeResult> {
    return this.withMergeLock(async (): Promise<MergeResult> => {
      this.tick();
      const job = this.get(id);
      if (job.state !== "done") return { ok: false as const, reason: "NOT_DONE" as const };
      let stateNow: JobState = job.state;
      let undelivered = false;
      withLockSync(join(jobsDir(this.repoRoot), ".lock"), () => {
        const fresh = this.get(id);
        stateNow = fresh.state;
        // queued, sent and unconfirmed messages are all undelivered/unconfirmed and block merge.
        if (fresh.state === "done" && pendingMessages(this.dir(id)).length > 0) undelivered = true;
      });
      if (stateNow !== "done") return { ok: false as const, reason: "NOT_DONE" as const };
      if (undelivered) return { ok: false as const, reason: "UNDELIVERED_MESSAGE" as const, hint: "followUp delivers it" };
      // In the helper's worktree untracked files count: removing the worktree would lose them.
      if (existsSync(job.worktree) && dirtyFiles(job.worktree, { untracked: true }).length > 0) {
        return { ok: false as const, reason: "WORKTREE_DIRTY" as const };
      }
      const files = dirtyFiles(this.repoRoot, { untracked: false });
      if (files.length > 0) return { ok: false as const, reason: "DIRTY" as const, files };
      if (this.isReadOnlyRole(job)) {
        const ownBase = job.ownBase ?? job.baseRef;
        const hasBranch = branchExists(this.repoRoot, job.branch);
        let basedOn = false;
        let own: string[] = [];
        if (hasBranch) {
          try {
            execFileSync("git", ["merge-base", "--is-ancestor", ownBase, job.branch], {
              cwd: this.repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
            });
            basedOn = true;
          } catch { /* branch rewritten or base unresolvable: treat as unexpected */ }
          try { own = branchCommits(this.repoRoot, ownBase, job.branch); } catch { own = []; }
        }
        if (!hasBranch || !basedOn || own.length > 0) {
          let changed: string[] = [];
          if (hasBranch) {
            try { changed = changedFiles(this.repoRoot, ownBase, job.branch); } catch { /* best effort */ }
          }
          const detail = !hasBranch
            ? "its branch is missing"
            : own.length > 0
              ? `it has ${own.length} commit${own.length === 1 ? "" : "s"} of its own`
              : "its branch was rewritten";
          return {
            ok: false as const,
            reason: "UNEXPECTED_CHANGES" as const,
            ...(changed.length > 0 ? { files: changed } : {}),
            hint:
              `Job '${id}' has a read-only role, but ${detail} since ` +
              `${job.ownBase ? "ownBase" : "baseRef"} ${ownBase.slice(0, 12)}; nothing was merged. ` +
              "Inspect the branch and reset it to the base if this was accidental.",
          };
        }
      }
      if (opts.dryRun) {
        const check = predictMerge(this.repoRoot, job.branch);
        if (!check) {
          throw new HarnessError(
            "MERGE_CHECK_FAILED",
            `Could not predict the merge of '${job.branch}' (needs git >= 2.38 and an existing branch).`,
          );
        }
        const base = { ok: true as const, dryRun: true as const, merged: false as const, ...check };
        if (!opts.verify) return base;
        if (!check.clean) {
          return { ...base, hint: "The merge would conflict, so nothing was verified; resolve the conflicts first." };
        }
        const cfg = this.checkedConfig();
        if (!cfg.verify) {
          return {
            ...base,
            hint: "No verify command is configured in .harness/config.yaml and no test command that passes was found, so there was nothing to run.",
          };
        }
        const commit = predictMergeCommit(this.repoRoot, job.branch);
        if (!commit) {
          return { ...base, hint: "Could not build the predicted merge result, so nothing was verified." };
        }
        const verification = await this.verifyCommit(job, commit, cfg);
        const testNote = verification.ok ? undefined : await this.failsOnMain(job);
        if (testNote) return { ...base, testNote, hint: FAILS_ON_MAIN };
        return {
          ...base, verified: verification.ok, verification,
          ...(verification.ok ? {} : {
            hint: "The merge applies cleanly but the verify command FAILS on the predicted result: these changes break each other. " +
              "Do not merge as is; fix with followUp or a new job first.",
          }),
        };
      }
      let link: string[] = [];
      try { link = sharedWorktreePaths(this.checkedConfig().worktree); } catch { /* the gate below fails closed */ }
      const unsafe = unsafeMergeEntries(this.repoRoot, job.branch, link);
      const problems = [
        ...(unsafe.gitlinks.length > 0 ? [`adds nested git repositories (${unsafe.gitlinks.join(", ")})`] : []),
        ...(unsafe.linked.length > 0 ? [`adds worktree.link or worktree.copy paths (${unsafe.linked.slice(0, 10).join(", ")})`] : []),
        ...(unsafe.setup.length > 0 ? [`would overwrite local setup files that git does not track (${unsafe.setup.slice(0, 10).join(", ")})`] : []),
      ];
      if (problems.length > 0) {
        throw new HarnessError(
          "UNSAFE_BRANCH",
          `Branch '${job.branch}' ${problems.join(" and ")}; `
            + "nothing was merged. Remove them from the branch with followUp, or merge by hand if they are intended.",
        );
      }
      if (!hasNewCommits(this.repoRoot, job.branch)) {
        try {
          await runTeardown(this.repoRoot, this.dir(id), job.worktree);
          removeWorktree(this.repoRoot, job.worktree);
        } catch { /* already gone */ }
        const now = new Date().toISOString();
        patchJob(this.dir(id), () => ({ state: "merged", endedAt: now, mergedAt: now }));
        return { ok: true as const, merged: true as const, commit: headSha(this.repoRoot), noChanges: true as const };
      }
      // Pre-merge gate: verify the predicted merge result and refuse, merging nothing, if it fails.
      // A conflicting (or unpredictable) merge skips the gate: the real merge below reports CONFLICT as always.
      // Fail closed when the config is missing or unreadable: we cannot know whether verification is required.
      let gateCfg = this.checkedConfig();
      let testNote: TestNote | undefined;
      let predicted: string | undefined;
      let preVerification: VerificationRecord | undefined;
      if (gateCfg.verify?.preMerge) {
        predicted = predictMergeCommit(this.repoRoot, job.branch);
        if (predicted) {
          preVerification = await this.verifyCommit(job, predicted, gateCfg);
          testNote = preVerification.ok ? undefined : await this.failsOnMain(job);
          if (testNote) {
            preVerification = undefined;
            gateCfg = { ...gateCfg, verify: undefined };
          } else if (!preVerification.ok) {
            const failed = preVerification;
            try { patchJob(this.dir(id), () => ({ mergeVerification: failed })); } catch { /* the result still carries it */ }
            return {
              ok: false as const, reason: "VERIFY_FAILED" as const, verification: failed,
              hint:
                "The branch merges cleanly but the project's verify command FAILS on the combined result, so these changes " +
                "break the merged tree. Nothing was merged: the job is still done and the main branch is unchanged. " +
                "Fix it with followUp on this job (or a new coder job with baseRef 'harness/" + id + "'), then merge again.",
            };
          }
        }
      }
      let r;
      try {
        r = mergeBranch(this.repoRoot, job.branch, strategy);
      } catch (e) {
        if (e instanceof HarnessError && e.code === "DIRTY_TREE") return { ok: false as const, reason: "DIRTY" as const };
        throw e;
      }
      if (!r.ok) {
        const head = headSha(this.repoRoot);
        const hint =
          `Dispatch a coder job with baseRef '${job.branch}' and a task to run \`git merge ${head}\`, ` +
          `resolve the conflicts in ${r.conflicts.join(", ")} so both changes work, run the project's tests ` +
          `and commit; then merge that new job.`;
        return { ok: false as const, reason: "CONFLICT" as const, conflicts: r.conflicts, hint };
      }
      try {
        await runTeardown(this.repoRoot, this.dir(id), job.worktree);
        removeWorktree(this.repoRoot, job.worktree);
      } catch { /* already gone; the merge itself succeeded */ }
      const now = new Date().toISOString();
      // The merged tree equals the verified predicted tree unless HEAD moved meanwhile; then verify afterwards as usual.
      let reuse = false;
      if (predicted && preVerification) {
        try { reuse = treeOf(this.repoRoot, r.commit) === treeOf(this.repoRoot, predicted); } catch { /* verify afterwards */ }
      }
      patchJob(this.dir(id), () => ({
        state: "merged", endedAt: now, mergedAt: now, mergeCommit: r.commit,
        ...(reuse ? { mergeVerification: preVerification } : {}),
      }));
      const alsoMerged = await this.closeContained();
      const verification = reuse ? preVerification : await this.verifyMerged(job, r.commit, gateCfg);
      return {
        ok: true as const, merged: true as const, commit: r.commit,
        ...(alsoMerged.length > 0 ? { alsoMerged } : {}),
        ...(testNote ? { testNote, hint: FAILS_ON_MAIN } : {}),
        ...(verification ? { verification, verified: verification.ok } : {}),
        ...(verification && !verification.ok ? {
          hint:
            `The merge is already on the current branch (${r.commit}) and is NOT reverted, but the project's verify command ` +
            `fails on the merged result. This job is merged, so followUp is unavailable: dispatch a new coder job ` +
            `(baseRef defaults to HEAD, which now includes the merge) to fix forward, or call \`revert\` with this jobId to undo the merge.`,
        } : {}),
      };
    });
  }

  /**
   * Run the configured verify command on the merge commit in a throwaway detached worktree
   * (.harness/worktrees/verify-<id>; links applied, setup not run), which is always removed again.
   * Never throws: the merge has already happened, so problems become a failed record.
   */
  private async verifyMerged(
    job: Job,
    commit: string,
    cfg: ReturnType<typeof loadConfig>,
  ): Promise<VerificationRecord | undefined> {
    if (!cfg.verify || !cfg.verify.postMerge) return undefined;
    const record = await this.verifyCommit(job, commit, cfg);
    try {
      patchJob(this.dir(job.id), () => ({ mergeVerification: record }));
    } catch { /* the merge result still carries it */ }
    return record;
  }

  /** Run the verify command on `commit` in a throwaway detached worktree that is always removed. Never throws. */
  private async verifyCommit(job: Job, commit: string, cfg: ReturnType<typeof loadConfig>): Promise<VerificationRecord> {
    const verify = cfg.verify!;
    const wt = join(this.repoRoot, ".harness", "worktrees", `verify-${job.id}`);
    let record: VerificationRecord;
    try {
      if (existsSync(wt)) this.dropWorktree(wt); // left over from a crashed run
      addDetachedWorktree(this.repoRoot, wt, commit);
      await copyWorktreePaths(this.repoRoot, wt, cfg.worktree.copy);
      linkWorktreePaths(this.repoRoot, wt, cfg.worktree.link);
      ({ record } = await runConfiguredVerification(verify, cfg.profiles, wt, {
        helper: cfg.helper,
        link: sharedWorktreePaths(cfg.worktree),
        beforeSecondRun: () => copyWorktreePaths(this.repoRoot, wt, cfg.worktree.copy, { refresh: true }),
      }));
    } catch (e) {
      record = {
        command: verify.command, ok: false,
        outputTail: `verification could not run: ${(e as Error).message}`.slice(0, 2000),
      };
    } finally {
      this.dropWorktree(wt);
    }
    return record;
  }

  /** Best-effort removal of a throwaway worktree: git first, then the directory, then stale git metadata. */
  private dropWorktree(wt: string): void {
    try { removeWorktree(this.repoRoot, wt); } catch { /* not registered or already gone */ }
    try { rmSync(wt, { recursive: true, force: true }); } catch { /* ignore */ }
    try { pruneWorktrees(this.repoRoot); } catch { /* ignore */ }
  }

  /**
   * Undo a merged job's merge with `git revert` on the current branch (a normal new commit).
   * Refusals are structured results, like merge.
   */
  async revert(id: string): Promise<RevertResult> {
    return this.withMergeLock(async (): Promise<RevertResult> => {
      const job = this.get(id);
      if (job.state !== "merged") return { ok: false, reason: "NOT_MERGED" };
      if (job.revertedAt) {
        return { ok: false, reason: "ALREADY_REVERTED", hint: `Already reverted${job.revertCommit ? ` by ${job.revertCommit}` : ""}.` };
      }
      if (!job.mergeCommit) {
        return {
          ok: false, reason: "NO_MERGE_COMMIT",
          hint: "No merge commit was recorded for this job (it was closed without its own merge, e.g. its work arrived " +
            "through another job); revert the relevant commits by hand with `git revert`.",
        };
      }
      if (!isInHead(this.repoRoot, job.mergeCommit)) {
        return { ok: false, reason: "NOT_IN_HEAD", hint: `Merge commit ${job.mergeCommit} is not an ancestor of the current HEAD.` };
      }
      const files = dirtyFiles(this.repoRoot, { untracked: false });
      if (files.length > 0) return { ok: false, reason: "DIRTY", files };
      const r = revertCommit(this.repoRoot, job.mergeCommit);
      if (!r.ok) {
        return {
          ok: false, reason: "CONFLICT", conflicts: r.conflicts,
          hint: `Reverting ${job.mergeCommit} conflicts with later changes in ${r.conflicts.join(", ")}; the tree is unchanged. ` +
            "Revert by hand and resolve the conflicts, or dispatch a coder job to remove the work.",
        };
      }
      patchJob(this.dir(id), () => ({ revertedAt: new Date().toISOString(), revertCommit: r.commit }));
      return { ok: true, commit: r.commit };
    });
  }

  /** 1-based position of each queued job in the order the scheduler will start them. */
  queuePositions(): Map<string, number> {
    const positions = new Map<string, number>();
    for (const job of this.listAll()) {
      if (job.state === "queued" && this.blockedBy(job).length === 0) positions.set(job.id, positions.size + 1);
    }
    return positions;
  }

  /**
   * Mark done jobs whose work reached HEAD through another job (a follow-up built on their branch).
   * Teardown time under the merge lock grows with the number of contained jobs; `withMergeLock` therefore
   * scales the `mergeLockGiveUpMs` teardown-slot budget with the number of done jobs when the wait starts.
   */
  private async closeContained(): Promise<string[]> {
    const closed: string[] = [];
    for (const job of this.listAll()) {
      if (job.state !== "done") continue;
      // Any message not confirmed delivered (queued, sent or unconfirmed) keeps the job open.
      if (pendingMessages(this.dir(job.id)).length > 0) continue;
      // A job with no commits of its own is "contained" trivially: leave it for an explicit merge.
      if (branchCommits(this.repoRoot, job.baseRef, job.branch).length === 0) continue;
      if (!isInHead(this.repoRoot, job.branch)) continue;
      try {
        if (dirtyFiles(job.worktree, { untracked: true }).length > 0) continue;
        await runTeardown(this.repoRoot, this.dir(job.id), job.worktree);
        removeWorktree(this.repoRoot, job.worktree);
      } catch { /* worktree already gone */ }
      const now = new Date().toISOString();
      patchJob(this.dir(job.id), () => ({ state: "merged", endedAt: now, mergedAt: now }));
      closed.push(job.id);
    }
    return closed;
  }

  /**
   * Best-effort housekeeping for stale state; never throws. Idempotent and safe alongside a live runner:
   * (a) `git worktree prune`; (b) leftover throwaway `verify-*` worktrees, skipped while a live merge
   * holds the merge lock; (c) stale lock/temp files under `.harness/jobs` (dead-owner locks only, never
   * by age; `*.stale.*`; `*.tmp` older than an hour); (d) `worktree.retainDays` cleanup of old
   * merged/cancelled/failed jobs.
   */
  async pruneStale(): Promise<PruneSummary> {
    const summary: PruneSummary = {
      removedJobs: [], prunedWorktrees: 0, removedLocks: [], removedVerifyWorktrees: [],
    };
    try {
      const before = worktreeRegistrationCount(this.repoRoot);
      pruneWorktrees(this.repoRoot);
      const after = worktreeRegistrationCount(this.repoRoot);
      summary.prunedWorktrees = Math.max(0, before - after);
    } catch { /* best effort */ }
    try { this.pruneVerifyWorktrees(summary); } catch { /* best effort */ }
    try { this.pruneDetectWorktrees(summary); } catch { /* best effort */ }
    try { this.pruneLockFiles(summary); } catch { /* best effort */ }
    try { await this.pruneRetainedJobs(summary); } catch { /* best effort */ }
    return summary;
  }

  /** `detect-<jobId>` is in use exactly while that job runs; afterwards it is left over from a crash. */
  private pruneDetectWorktrees(summary: PruneSummary): void {
    const wtRoot = join(this.repoRoot, ".harness", "worktrees");
    if (!existsSync(wtRoot)) return;
    const running = new Set(this.listAll().filter((j) => j.state === "running").map((j) => `detect-${j.id}`));
    for (const e of readdirSync(wtRoot, { withFileTypes: true })) {
      if (!e.name.startsWith("detect-") || running.has(e.name) || !(e.isDirectory() || e.isSymbolicLink())) continue;
      const wt = join(wtRoot, e.name);
      this.dropWorktree(wt);
      if (!existsSync(wt)) summary.removedVerifyWorktrees.push(e.name);
    }
  }

  private pruneVerifyWorktrees(summary: PruneSummary): void {
    const wtRoot = join(this.repoRoot, ".harness", "worktrees");
    let verifyNames: string[];
    try {
      verifyNames = readdirSync(wtRoot, { withFileTypes: true })
        .filter((e) => e.name.startsWith("verify-") && (e.isDirectory() || e.isSymbolicLink()))
        .map((e) => e.name);
    } catch {
      return;
    }
    if (verifyNames.length === 0) return;
    const mergeLock = mergeLockPath(this.repoRoot);
    let deadMergeLock = false;
    try {
      deadMergeLock = existsSync(mergeLock) && lockOwner(mergeLock) !== undefined && !lockHeldByLiveProcess(mergeLock);
    } catch { /* treat as not dead */ }
    let acquired = false;
    try {
      acquired = tryAcquireMergeLock(this.repoRoot);
    } catch {
      return;
    }
    if (!acquired) return; // a live merge holds the lock: skip this step
    try {
      for (const name of verifyNames) {
        const wt = join(wtRoot, name);
        try { removeWorktree(this.repoRoot, wt); } catch { /* not registered or already gone */ }
        try { rmSync(wt, { recursive: true, force: true }); } catch { /* ignore */ }
        if (!existsSync(wt)) summary.removedVerifyWorktrees.push(name);
      }
      try { pruneWorktrees(this.repoRoot); } catch { /* ignore */ }
      if (deadMergeLock && !summary.removedLocks.includes(".merge.lock")) {
        summary.removedLocks.push(".merge.lock");
      }
    } finally {
      try { releaseLock(mergeLock); } catch { /* ignore */ }
    }
  }

  private pruneLockFiles(summary: PruneSummary): void {
    const root = jobsDir(this.repoRoot);
    if (!existsSync(root)) return;
    const now = Date.now();
    for (const { file, rel } of listFilesRecursive(root)) {
      try {
        const name = basename(file);
        if (name.endsWith(".lock")) {
          if (removeStaleLock(file)) summary.removedLocks.push(rel);
          continue;
        }
        if ((name.includes(".stale.") || name.endsWith(".tmp")) && now - lstatSync(file).mtimeMs > STALE_TMP_AGE_MS) {
          rmSync(file, { force: true });
          if (!existsSync(file)) summary.removedLocks.push(rel);
        }
      } catch { /* ignore this file */ }
    }
  }

  private async pruneRetainedJobs(summary: PruneSummary): Promise<void> {
    let locked = false;
    try { locked = tryAcquireMergeLock(this.repoRoot); } catch { locked = false; }
    if (!locked) return; // a live merge/followUp/revert holds the merge lock: skip this step
    const mergeLock = mergeLockPath(this.repoRoot);
    try {
      let retainDays: number | undefined;
      try { retainDays = loadConfig(this.repoRoot).worktree.retainDays; } catch { return; }
      if (retainDays === undefined) return;
      const cutoff = Date.now() - retainDays * 86400_000;
      const all = this.listAll();
      // Never remove a job that a queued or running dependent still expects to merge.
      const protectedByDependents = protectedByDependentsOf(all);
      for (const listed of all) {
        if (listed.state !== "merged" && listed.state !== "cancelled" && listed.state !== "failed") continue;
        if (protectedByDependents.has(listed.id)) continue;
        const ended = listed.endedAt ? Date.parse(listed.endedAt) : NaN;
        if (!Number.isFinite(ended) || ended >= cutoff) continue;
        try {
          assertJobOwned(this.repoRoot, listed, listed.id);
        } catch { continue; }
        const dir = this.dir(listed.id);
        // Re-read under the merge lock: followUp/revert decide under the same lock, so this sees their result.
        let job: Job | undefined;
        try {
          job = readJob(dir);
          assertJobOwned(this.repoRoot, job, listed.id);
        } catch { continue; }
        if (!job) continue;
        if (job.state !== "merged" && job.state !== "cancelled" && job.state !== "failed") continue;
        if (protectedByDependents.has(job.id)) continue;
        const end = job.endedAt ? Date.parse(job.endedAt) : NaN;
        if (!Number.isFinite(end) || end >= cutoff) continue;
        if (job.state !== "merged" && existsSync(job.worktree)) {
          try {
            if (dirtyFiles(job.worktree, { untracked: true }).length > 0) continue;
          } catch { continue; }
        }
        await runTeardown(this.repoRoot, dir, job.worktree);
        // Recheck and remove under the jobs lock (never across the awaited teardown): dispatch writes
        // dependents under it, so a dependent queued during teardown is seen before anything is deleted.
        const removed = await withLock(join(jobsDir(this.repoRoot), ".lock"), () => {
          if (protectedByDependentsOf(this.listAll()).has(job.id)) return false;
          let fresh: Job;
          try {
            fresh = readJob(dir);
            assertJobOwned(this.repoRoot, fresh, job.id);
          } catch {
            return false;
          }
          if (fresh.state !== "merged" && fresh.state !== "cancelled" && fresh.state !== "failed") return false;
          const freshEnded = fresh.endedAt ? Date.parse(fresh.endedAt) : NaN;
          if (!Number.isFinite(freshEnded) || freshEnded >= cutoff) return false;
          if (fresh.state !== "merged" && existsSync(fresh.worktree)) {
            try {
              if (dirtyFiles(fresh.worktree, { untracked: true }).length > 0) return false;
            } catch {
              return false;
            }
          }
          if (existsSync(fresh.worktree)) {
            try { removeWorktree(this.repoRoot, fresh.worktree); } catch { return false; }
          }
          if (branchExists(this.repoRoot, fresh.branch)) {
            try { deleteBranch(this.repoRoot, fresh.branch); } catch { return false; }
          }
          rmSync(dir, { recursive: true, force: true });
          return true;
        });
        if (removed) summary.removedJobs.push(job.id);
      }
      try { pruneWorktrees(this.repoRoot); } catch { /* ignore */ }
    } finally {
      try { releaseLock(mergeLock); } catch { /* ignore */ }
    }
  }

  cancel(id: string, by?: "user"): Job {
    mkdirSync(jobsDir(this.repoRoot), { recursive: true });
    return withLockSync(join(jobsDir(this.repoRoot), ".lock"), () => {
      const job = this.get(id);
      if (job.state !== "queued" && job.state !== "running") return job;
      // Record the cancelled state before signalling: a runner reacting to SIGTERM (e.g. aborting
      // verify) must observe a non-running job so it cannot terminalize the record as failed first.
      let changed = false;
      const next = patchJob(this.dir(id), (j) => {
        if (j.state !== "queued" && j.state !== "running") return null;
        changed = true;
        return { state: "cancelled", cancelledBy: by, endedAt: new Date().toISOString() };
      });
      if (!changed) return next;
      wakeCodex(this.repoRoot, next);
      const runnerOk = job.pid !== undefined && isRunnerPid(job.pid);
      if (runnerOk) {
        // The runner leads its own process group; its SIGTERM handler also stops the helper group.
        // (Skipped when the pid was recycled by an unrelated process.)
        try { process.kill(-job.pid!, "SIGTERM"); } catch { /* already gone */ }
      }
      if (job.helperPid !== undefined && isHelperPid(job.helperPid, job)) {
        // The helper is the leader of its own detached group; stop it even if the runner is dead or
        // its pid was recycled. The ps check guards against signalling an unrelated recycled pid.
        try { process.kill(-job.helperPid, "SIGTERM"); } catch {
          try { process.kill(job.helperPid, "SIGTERM"); } catch { /* already gone */ }
        }
      }
      this.failDeadDependencies(this.listAll());
      return next;
    });
  }
}
