import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { mcpEnvNames, type HarnessConfig } from "./config.js";
import { HarnessError } from "./errors.js";
import { addDetachedWorktree, copyWorktreePaths, headSha, linkWorktreePaths, pruneWorktrees, removeWorktree } from "./git.js";
import { releaseLock, tryAcquireLock } from "./lock.js";
import { harnessHome } from "./paths.js";
import { repoKey } from "./state.js";
import { detectTests } from "./test-detect.js";
import { runVerification, verifySandboxAvailable } from "./verify.js";

/**
 * The test command a repo without a `verify` section gets: found in its project files, tried once on
 * unchanged code, and used as the check only if it passed there. What was learned is kept outside the
 * repo, because an edit to its config would leave uncommitted changes, which block merges.
 */

export type TestState = "passes" | "fails" | "timed-out";

export interface TestRecord {
  command: string;
  state: TestState;
  /** The unchanged commit it was tried on. */
  commit: string;
  checkedAt: string;
  /** The end of the output when it did not pass. */
  detail?: string;
}

/** What a job's result says about it. */
export interface TestNote {
  state: TestState | "none" | "off" | "no-sandbox" | "error";
  command?: string;
  detail?: string;
}

const TIMEOUT_MINUTES = 10;
const LOCK_GIVE_UP_MS = (TIMEOUT_MINUTES + 2) * 60_000;
const STATES: readonly unknown[] = ["passes", "fails", "timed-out"];

export function testRecordFile(repoRoot: string, env: NodeJS.ProcessEnv = process.env): string {
  return join(harnessHome(env), "tests", `${repoKey(repoRoot)}.json`);
}

/** Missing, unreadable or damaged: no record, so the command is simply tried again. */
export function readTestRecord(repoRoot: string, env: NodeJS.ProcessEnv = process.env): TestRecord | undefined {
  try {
    const r = JSON.parse(readFileSync(testRecordFile(repoRoot, env), "utf8")) as Partial<TestRecord> | null;
    if (typeof r?.command !== "string" || typeof r.commit !== "string" || !STATES.includes(r.state)) return undefined;
    return {
      command: r.command, state: r.state as TestState, commit: r.commit, checkedAt: String(r.checkedAt),
      ...(typeof r.detail === "string" ? { detail: r.detail } : {}),
    };
  } catch {
    return undefined;
  }
}

function writeTestRecord(repoRoot: string, record: TestRecord, env: NodeJS.ProcessEnv): void {
  const file = testRecordFile(repoRoot, env);
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(record) + "\n");
    renameSync(tmp, file);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

/** The detected folders the config does not already provide in its own way. */
function missingCopies(cfg: HarnessConfig, copy: string[]): string[] {
  if (cfg.worktree.setup !== undefined) return [];
  const have = [...cfg.worktree.link, ...cfg.worktree.copy];
  const overlaps = (a: string, b: string): boolean => a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
  return copy.filter((c) => !have.some((h) => overlaps(h, c)));
}

/**
 * The config with the found test command as its `verify`, when that command passed on unchanged code.
 * A configured `verify` or `detectTests: false` returns the config itself.
 */
export function withDetectedTests(
  repoRoot: string, cfg: HarnessConfig, env: NodeJS.ProcessEnv = process.env,
): HarnessConfig {
  if (cfg.verify || !cfg.detectTests) return cfg;
  const record = readTestRecord(repoRoot, env);
  if (record?.state !== "passes") return cfg;
  const found = detectTests(repoRoot);
  if (found?.command !== record.command) return cfg;
  return {
    ...cfg,
    verify: {
      command: found.command, timeoutMinutes: TIMEOUT_MINUTES, preMerge: true, postMerge: true, secondRun: false, cache: true,
    },
    worktree: { ...cfg.worktree, copy: [...cfg.worktree.copy, ...missingCopies(cfg, found.copy)] },
  };
}

/** A record that answers the question for this commit without another run. */
function settled(record: TestRecord | undefined, command: string, commit: string, recheck = false): TestNote | undefined {
  if (record?.command !== command) return undefined;
  if (recheck && record.state === "passes" && record.commit !== commit) return undefined;
  // A failure may be fixed by a newer commit; a timeout would cost the full limit on every job.
  if (record.state === "fails" && record.commit !== commit) return undefined;
  return { state: record.state, command, ...(record.detail ? { detail: record.detail } : {}) };
}

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e)).slice(0, 2000);

/**
 * Try the repo's test command once on `commit`, in a throwaway worktree and the check's sandbox, and
 * remember the answer. Jobs that start together share one try. Never throws.
 */
export async function tryTests(o: {
  repoRoot: string;
  cfg: HarnessConfig;
  commit: string;
  jobId: string;
  signal: AbortSignal;
  env?: NodeJS.ProcessEnv;
  run?: typeof runVerification;
  sandbox?: () => boolean;
  timeoutMs?: number;
  /** Look again although the tests passed on another commit: code outside the jobs may have broken them since. */
  recheck?: boolean;
  /** Name of the throwaway worktree. */
  tree?: string;
}): Promise<TestNote> {
  const env = o.env ?? process.env;
  const { repoRoot, cfg, commit } = o;
  if (cfg.verify || !cfg.detectTests) return { state: "off" };
  let command: string | undefined;
  try {
    const found = detectTests(repoRoot);
    if (!found) return { state: "none" };
    command = found.command;
    const known = settled(readTestRecord(repoRoot, env), command, commit, o.recheck);
    if (known) return known;
    if (!(o.sandbox ?? verifySandboxAvailable)()) return { state: "no-sandbox", command };
    const lock = testRecordFile(repoRoot, env).replace(/\.json$/, ".lock");
    await acquire(lock, o.signal);
    try {
      const learned = settled(readTestRecord(repoRoot, env), command, commit, o.recheck);
      if (learned) return learned;
      const wt = join(repoRoot, ".harness", "worktrees", o.tree ?? `detect-${o.jobId}`);
      try {
        addDetachedWorktree(repoRoot, wt, commit);
        await copyWorktreePaths(repoRoot, wt, [...cfg.worktree.copy, ...missingCopies(cfg, found.copy)]);
        linkWorktreePaths(repoRoot, wt, cfg.worktree.link);
        const result = await (o.run ?? runVerification)({
          command, cwd: wt, timeoutMs: o.timeoutMs ?? TIMEOUT_MINUTES * 60_000, env, signal: o.signal,
          secretEnvNames: [
            ...Object.values(cfg.profiles).map((p) => p.tokenEnv).filter((n): n is string => !!n),
            ...mcpEnvNames(cfg.helper),
          ],
        });
        if (o.signal.aborted) return { state: "error", command, detail: "stopped before it finished" };
        const state: TestState = result.ok ? "passes" : result.timedOut ? "timed-out" : "fails";
        const detail = state === "passes" ? "" : result.output.split("\n").slice(-20).join("\n").slice(-2000);
        // A second look at older code must not switch the check off for a main branch that is fine.
        if (state === "passes" || !o.recheck || commit === headSha(repoRoot)) {
          writeTestRecord(repoRoot, {
            command, state, commit, checkedAt: new Date().toISOString(), ...(detail ? { detail } : {}),
          }, env);
        }
        return { state, command, ...(detail ? { detail } : {}) };
      } finally {
        dropWorktree(repoRoot, wt);
      }
    } finally {
      releaseLock(lock);
    }
  } catch (e) {
    return { state: "error", ...(command !== undefined ? { command } : {}), detail: message(e) };
  }
}

/**
 * After a found check failed: the note to finish with when it fails on `commit` too, the code without the
 * job's work. Undefined when the job broke the tests, or when that could not be found out.
 */
export async function alreadyFailing(o: Omit<Parameters<typeof tryTests>[0], "recheck">): Promise<TestNote | undefined> {
  const note = await tryTests({ ...o, recheck: true });
  return note.state === "fails" || note.state === "timed-out" ? note : undefined;
}

/** Wait for the lock in steps, so a cancelled job stops waiting at once. */
async function acquire(lock: string, signal: AbortSignal): Promise<void> {
  mkdirSync(dirname(lock), { recursive: true });
  const deadline = Date.now() + LOCK_GIVE_UP_MS;
  for (;;) {
    if (signal.aborted) throw new Error("stopped before it finished");
    if (tryAcquireLock(lock)) return;
    if (Date.now() > deadline) throw new HarnessError("LOCK_TIMEOUT", "another job is still trying the test command");
    await new Promise((r) => setTimeout(r, 100));
  }
}

function dropWorktree(repoRoot: string, wt: string): void {
  try { removeWorktree(repoRoot, wt); } catch { /* not registered or already gone */ }
  try { rmSync(wt, { recursive: true, force: true }); } catch { /* ignore */ }
  try { pruneWorktrees(repoRoot); } catch { /* ignore */ }
}

/** One line for `harness doctor` on a repo without a configured `verify`. */
export function detectedTestsText(repoRoot: string, cfg: HarnessConfig, env: NodeJS.ProcessEnv = process.env): string {
  if (!cfg.detectTests) return "off (detectTests: false)";
  const found = detectTests(repoRoot);
  if (!found) return "no test command found";
  const record = readTestRecord(repoRoot, env);
  const state = record?.command !== found.command ? "not tried yet, the first job does that"
    : record.state === "passes" ? "passes"
      : record.state === "fails" ? "fails on the current code, so jobs are not checked"
        : "takes too long, so jobs are not checked";
  return `${found.command} (found automatically, ${state})`;
}
