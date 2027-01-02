#!/usr/bin/env node
import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { alreadyFailing, tryTests, withDetectedTests, type TestNote } from "./auto-verify.js";
import { loadConfig, resolveEffort, resolveRole, resolveRuntime, roleFindings, sharedWorktreePaths, type HarnessConfig } from "./config.js";
import { parseFindings } from "./findings.js";
import {
  assertWorktreeIntact, commitLeftovers, dirtyFiles, hasGitlinks, headSha, isRegisteredWorktree, mergeDependencyBranches,
  copyWorktreePaths, mergeMainHead, prepareWorktree, unsafeMergeEntries, worktreeGit, worktreeHeadRef,
} from "./git.js";
import { createDelivery } from "./delivery.js";
import { JobManager, assertJobOwned, helperProcessStart, isValidJobId, jobsDir, patchJob, readJob, resumePatch, type Job } from "./jobs.js";
import { assertRuntimeBinding } from "./runtime/binding.js";
import { withLockSync } from "./lock.js";
import { markUnconfirmed, pendingMessages, queuedMessages, wrapMessage } from "./messages.js";
import { flushNotifications, notifyJob } from "./notify.js";
import { launchEnv } from "./helper-mcp/keys.js";
import { resolveModelKey } from "./model-keys.js";
import { buildHelperLaunch, removeHelperLaunchConfig } from "./profiles.js";
import { runConfiguredVerification, type VerificationRecord, type VerifyResult } from "./verify.js";

const MAX_ERROR_CHARS = 2000;
const HELPER_KILL_GRACE_MS = 5000;
/** After the helper exits, wait at most this long for stdout/stderr to close before settling. */
const PIPE_SETTLE_GRACE_MS = 1000;

function describeEvent(ev: any): string | undefined {
  if (ev?.type === "assistant" && Array.isArray(ev.message?.content)) {
    for (const block of ev.message.content) {
      if (block.type === "tool_use") return `tool: ${block.name}`;
      if (block.type === "text" && block.text) return String(block.text).slice(0, 200);
    }
  }
  if (ev?.type === "result") return "finished";
  return undefined;
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

/**
 * The verify cache runs a plain `git status` in the worktree, which would enter a submodule and run
 * its filters: no caching for a job worktree that has one.
 */
function verifyConfigFor<T extends { cache?: boolean }>(verify: T, worktree: string): T {
  return hasGitlinks(worktree) ? { ...verify, cache: false } : verify;
}

/** SIGKILL whatever is left of the helper's process group; never pid <= 1 or the runner's own group. */
function reapGroup(pid: number | undefined): void {
  if (pid === undefined || pid <= 1 || pid === process.pid) return;
  try { process.kill(-pid, "SIGKILL"); } catch { /* group already gone */ }
}

/** True when a dirty path is one of the configured worktree.link or worktree.copy paths (or inside one). */
function isLinkedPath(file: string, links: string[]): boolean {
  const norm = (p: string) => p.replace(/^\/+/, "").replace(/\/+$/, "");
  const f = norm(file);
  return links.some((link) => {
    const l = norm(link);
    return l !== "" && (f === l || f.startsWith(`${l}/`));
  });
}

/** Best-effort leftover commit for a failed or timed-out helper: never masks the original error. */
function commitLeftoversQuietly(worktree: string, readOnly: boolean, branch: string, link: string[]): void {
  if (readOnly) return;
  try {
    commitLeftovers(worktree, { branch, link });
  } catch { /* keep the original error */ }
}

function lastStderrLines(file: string, maxLines: number): string {
  let raw: string;
  try { raw = readFileSync(file, "utf8"); } catch { return ""; }
  const lines = raw.replace(/\r\n/g, "\n").split("\n");
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  if (lines.length === 0) return "";
  return lines.slice(-maxLines).join("\n");
}

function failureError(
  base: string,
  detail: { subtype?: string; text?: string },
  stderrFile: string,
): string {
  const parts = [base];
  if (detail.subtype !== undefined || detail.text !== undefined) {
    const sub = detail.subtype ?? "?";
    const text = detail.text ? `: ${detail.text}` : "";
    parts.push(`result [${sub}]${text}`);
  }
  const tail = lastStderrLines(stderrFile, 10);
  if (tail) parts.push(`stderr:\n${tail}`);
  return parts.join("\n").slice(0, MAX_ERROR_CHARS);
}

/** One-line reason a configured verify command did not pass. */
function verifyFailureReason(v: VerifyResult, verify: { timeoutMinutes: number }, record: VerificationRecord): string {
  return v.timedOut
    ? `verification timed out after ${verify.timeoutMinutes} minutes`
    : v.exitCode !== null
      ? `verification failed${record.runs === 2 ? " twice" : ""} (exit ${v.exitCode})`
      : `verification failed (${v.signal ?? "error"})`;
}

/** True when Claude Code could not price one of the models in the result. */
function hasUnknownCost(ev: any): boolean {
  const usage = ev?.modelUsage;
  if (!usage || typeof usage !== "object") return false;
  return Object.values(usage).some((entry: any) => entry?.costBasis === "unknown");
}

/** A positive integer context window limit from a config number or an env string; undefined otherwise. */
function positiveIntLimit(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isInteger(value) && value > 0) return value;
  if (typeof value === "string" && /^\d+$/.test(value)) {
    const n = Number(value);
    return Number.isSafeInteger(n) && n > 0 ? n : undefined;
  }
  return undefined;
}

let queueDirForStart: string | undefined;

async function main(): Promise<void> {
  const rawJobDir = process.argv[2];
  if (!rawJobDir) throw new Error("usage: harness-runner <jobDir>");
  // <repo>/.harness/jobs/<id>; validate the path and record before touching anything.
  const jobDir = resolve(rawJobDir);
  const jobsRoot = dirname(jobDir);
  const harnessRoot = dirname(jobsRoot);
  const repoRoot = dirname(harnessRoot);
  const jobId = basename(jobDir);
  if (basename(jobsRoot) !== "jobs" || basename(harnessRoot) !== ".harness" || !isValidJobId(jobId)) {
    throw new Error(`invalid job directory: ${rawJobDir}`);
  }
  const job = readJob(jobDir);
  assertJobOwned(repoRoot, job, jobId);
  queueDirForStart = jobDir;
  const verifyAbort = new AbortController();
  let stopping = false;
  let helperChild: ReturnType<typeof spawn> | undefined;
  let killTimer: NodeJS.Timeout | undefined;
  const killHelper = (sig: NodeJS.Signals) => {
    const pid = helperChild?.pid;
    if (pid === undefined) return;
    try { process.kill(-pid, sig); } catch { try { helperChild!.kill(sig); } catch { /* already gone */ } }
  };
  const killHelperGracefully = () => {
    killHelper("SIGTERM");
    if (killTimer !== undefined) clearTimeout(killTimer);
    killTimer = setTimeout(() => killHelper("SIGKILL"), HELPER_KILL_GRACE_MS);
    killTimer.unref();
  };
  // Install cancellation handling before any await or child spawn: a detached dependency
  // pre-verification process must be killed even when SIGTERM arrives before the helper exists.
  const onSigterm = () => {
    if (stopping) return;
    stopping = true;
    verifyAbort.abort();
    killHelper("SIGTERM");
    const t = setTimeout(() => { killHelper("SIGKILL"); process.exit(143); }, 1500);
    t.unref();
  };
  process.on("SIGTERM", onSigterm);
  // A missing or unreadable job record means the job is gone (deleted or cleaned): treat it as
  // stopped so cancellation checks never spawn a helper or terminalize a record that no longer exists.
  const jobNotRunning = (): boolean => {
    try { return readJob(jobDir).state !== "running"; } catch { return true; }
  };
  const stopRequested = (): boolean => stopping || verifyAbort.signal.aborted;
  const cancelled = (): boolean => stopRequested() || jobNotRunning();
  const yieldToSignals = (): Promise<void> => new Promise((resolvePromise) => setImmediate(resolvePromise));
  let finished = false;
  const finish = (patch: Partial<Job>) => {
    if (finished) return readJob(jobDir);
    finished = true;
    let applied = false;
    const next = patchJob(jobDir, (j) => {
      if (j.state !== "running") return null;
      applied = true;
      return { ...patch, followUp: undefined, messageRestart: undefined, endedAt: new Date().toISOString() };
    });
    if (applied) notifyJob(repoRoot, next);
    return next;
  };

  let launchConfigDir: string | undefined;
  const testAbort = new AbortController();
  let testAttempt: Promise<TestNote> | undefined;
  try {
    const configured = loadConfig(repoRoot);
    const cfg = withDetectedTests(repoRoot, configured);
    /** A check the harness found by itself must not blame a job for tests that fail without its work. */
    const failsWithout = async (commit: string): Promise<TestNote | undefined> => {
      if (configured.verify) return undefined;
      patchJob(jobDir, (j) => (j.state === "running"
        ? { lastActivity: "the tests failed: trying them without this job's work", lastActivityAt: new Date().toISOString() }
        : null));
      return alreadyFailing({ repoRoot, cfg: configured, commit, jobId: job.id, signal: verifyAbort.signal });
    };
    const { profileName, profile } = resolveRole(cfg, job.role);
    const readOnly = cfg.roles[job.role].readOnly === true;
    const shared = sharedWorktreePaths(cfg.worktree);
    const verifyOptions = (c: HarnessConfig) => ({
      helper: c.helper, signal: verifyAbort.signal, link: sharedWorktreePaths(c.worktree),
      beforeSecondRun: () => copyWorktreePaths(repoRoot, job.worktree, c.worktree.copy, { refresh: true }),
    });
    assertRuntimeBinding(job, profileName, profile, readOnly);
    const permissionMode = resolveRuntime(profile) === "deepseek-harness" ? "tuned-native" : "bypassPermissions";
    const commonGitDir = resolve(repoRoot, git(repoRoot, ["rev-parse", "--git-common-dir"]).trim());
    const resumed = job.followUp === true;
    if (resumed) {
      if (!job.sessionId) throw new Error("follow-up job has no session id to resume");
      if (!existsSync(job.worktree)) throw new Error(`follow-up worktree is missing: ${job.worktree}`);
    } else {
      await copyWorktreePaths(repoRoot, job.worktree, cfg.worktree.copy);
      prepareWorktree(repoRoot, job.worktree, cfg.worktree);
    }
    // Fails the job (WORKTREE_TAMPERED) before git or a helper runs in a changed worktree; also the
    // source of the admin dir whose metadata files the helper's sandbox must keep read-only.
    const { adminDir } = assertWorktreeIntact(job.worktree);
    // Linked and copied paths (e.g. node_modules) come from the main tree; never auto-commit them.
    if (!resumed && shared.length > 0) {
      const p = worktreeGit(job.worktree, ["rev-parse", "--git-path", "info/exclude"]).trim();
      const file = isAbsolute(p) ? p : resolve(job.worktree, p);
      mkdirSync(dirname(file), { recursive: true });
      // The exclude file is shared by all worktrees: only append lines that are missing.
      const have = new Set((existsSync(file) ? readFileSync(file, "utf8") : "").split("\n"));
      const missing = [...new Set(shared.map((l) => `/${l.replace(/^\/+/, "")}`))].filter((l) => !have.has(l));
      if (missing.length > 0) {
        const cur = existsSync(file) ? readFileSync(file, "utf8") : "";
        appendFileSync(file, (cur === "" || cur.endsWith("\n") ? "" : "\n") + missing.join("\n") + "\n");
      }
    }
    if (!resumed && job.dependsOn?.length) {
      if (job.dependsOnMode === "merged") {
        // Dependencies are already merged into main: bring the branch up to the current main HEAD.
        mergeMainHead(job.worktree, headSha(repoRoot));
      } else {
        mergeDependencyBranches(job.worktree, job.dependsOn);
      }
      // Everything before this commit is inherited from the dependencies; `result` and `diff` start from here.
      const ownBase = worktreeGit(job.worktree, ["rev-parse", "HEAD"]).trim();
      patchJob(jobDir, (j) => (j.state === "running" ? { ownBase } : null));
      // Several dependencies can break each other even though each passes alone: find out before spending a helper run.
      if (job.dependsOn.length >= 2 && cfg.verify && !readOnly) {
        await yieldToSignals();
        if (cancelled()) return;
        const { result: v, record } = await runConfiguredVerification(
          verifyConfigFor(cfg.verify, job.worktree), cfg.profiles, job.worktree,
          verifyOptions(cfg),
        );
        if (cancelled()) return;
        // In "merged" mode the worktree is the main branch itself; otherwise it is the base plus the dependencies.
        const blameless = v.ok ? undefined : await failsWithout(job.dependsOnMode === "merged" ? ownBase : job.baseRef);
        if (cancelled()) return;
        if (!v.ok && !blameless) {
          const tail = record.outputTail ?? "";
          const msg = `dependencies do not pass verify together: ${verifyFailureReason(v, cfg.verify, record)}: ${cfg.verify.command}` +
            (tail ? `\n${tail}` : "");
          finish({ state: "failed", verification: record, error: msg.slice(0, MAX_ERROR_CHARS) });
          return;
        }
      }
    }
    // Expected HEAD after dependency prep; read-only roles must not move it or leave dirty files.
    const expectedHead = readOnly ? worktreeGit(job.worktree, ["rev-parse", "HEAD"]).trim() : undefined;
    await yieldToSignals();
    if (cancelled()) return;
    if (resumed) markUnconfirmed(jobDir);
    // Every message not yet confirmed delivered is (re)tried in this run: queued on a first run,
    // and queued plus previously sent/unconfirmed on a resume. Confirmed (delivered) ones are left out.
    const retryPending = pendingMessages(jobDir);
    const wrappedPending = retryPending.map(wrapMessage);
    const includedMessageIds = retryPending.map((m) => m.id);
    // First run: task then any messages queued before it started. Resumed run: waiting messages first,
    // then the follow-up instruction (a message restart has no task or instruction).
    const promptBody = job.messageRestart === true
      ? wrappedPending.join("\n\n")
      : resumed
        ? [...wrappedPending, job.task].join("\n\n")
        : [job.task, ...wrappedPending].join("\n\n");
    // The token comes from the inherited environment or the saved model key store; nothing is
    // persisted in the job record. The resolved key travels as modelKey, never in the shared
    // launch env. Every launch gets its own immutable runtime config dir under the job dir; a
    // follow-up or restart must not remove an older launch's dir while a previous helper might
    // still be shutting down.
    const baseEnv = launchEnv(cfg.helper);
    const launch = buildHelperLaunch({
      profileName, profile, worktree: job.worktree, prompt: promptBody, role: job.role, env: baseEnv,
      modelKey: resolveModelKey(profile, baseEnv),
      helper: cfg.helper, readOnly, gitCommonDir: commonGitDir, gitAdminDir: adminDir,
      tokenEnvNames: Object.values(cfg.profiles)
        .map((p) => (p.backend === "opencode-go" ? "OPENCODE_API_KEY" : p.tokenEnv))
        .filter((n): n is string => !!n),
      findings: roleFindings(cfg.roles[job.role]),
      roleInstructions: cfg.roles[job.role].instructions,
      effort: job.effort ?? resolveEffort(cfg.roles[job.role], profile),
      resumeSessionId: resumed ? job.sessionId : undefined,
      configRoot: join(jobDir, "runtime"),
    });
    launchConfigDir = launch.configDir;
    if (cancelled()) return;

    const streamFile = join(jobDir, "stream.jsonl");
    const stderrFile = join(jobDir, "stderr.log");
    if (!resumed) {
      writeFileSync(streamFile, "");
      writeFileSync(stderrFile, "");
    } else {
      if (!existsSync(streamFile)) writeFileSync(streamFile, "");
      if (!existsSync(stderrFile)) writeFileSync(stderrFile, "");
    }
    // The stream is appended across runs: record where this run's output starts so live activity
    // never shows the previous run's actions, and replace any stale follow-up queue text right away.
    const streamStartOffset = statSync(streamFile).size;
    if (resumed) {
      const marker = JSON.stringify({
        type: "harness",
        subtype: "run",
        run: job.runCount ?? 2,
        ...(job.messageRestart === true ? {} : { instruction: job.task }),
      }) + "\n";
      const existing = readFileSync(streamFile, "utf8");
      appendFileSync(streamFile, (existing !== "" && !existing.endsWith("\n") ? "\n" : "") + marker);
    }
    const runStartedAt = new Date().toISOString();
    // Record the launch's context window limit so `harness watch` can show context use. Every
    // launch refreshes it (a follow-up re-reads the config), and an unknown limit removes the
    // older value; old job records without the field stay valid.
    const contextLimit = resolveRuntime(profile) === "deepseek-harness"
      ? positiveIntLimit(profile.native?.contextWindow)
      : positiveIntLimit(launch.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS);
    patchJob(jobDir, (j) => (j.state === "running"
      ? { streamStartOffset, lastActivity: "helper started", lastActivityAt: runStartedAt, contextLimit }
      : null));

    await yieldToSignals();
    if (cancelled()) return;
    const startCommit = worktreeGit(job.worktree, ["rev-parse", "HEAD"]).trim();
    const child = spawn(launch.bin, launch.args, {
      cwd: job.worktree,
      env: launch.env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: true,
    });
    helperChild = child;
    // No check is set up and nothing is known about this repo's tests: try them on the code the helper
    // starts from while it works, so the answer is ready when the helper is done.
    if (!readOnly && !resumed && !cfg.verify) {
      testAttempt = tryTests({
        repoRoot, cfg, commit: startCommit, jobId: job.id,
        signal: AbortSignal.any([verifyAbort.signal, testAbort.signal]),
      });
    }
    if (child.pid !== undefined) {
      const processStart = helperProcessStart(child.pid);
      patchJob(jobDir, (j) => (j.state === "running" ? { helperPid: child.pid, helperProcessStart: processStart } : null));
    }
    const delivery = createDelivery({
      jobDir, stdin: child.stdin!,
      active: () => readJob(jobDir).state === "running",
    });
    try {
      delivery.start(launch.prompt, includedMessageIds);
    } catch { /* delivery trouble must never fail the job */ }
    const pollTimer = setInterval(() => {
      try { delivery.poll(); } catch { /* delivery trouble must never fail the job */ }
    }, 500);
    pollTimer.unref();
    let sessionId: string | undefined = job.sessionId;
    let summary: string | undefined;
    let costUsd: number | undefined;
    let tokens: Job["tokens"];
    let numTurns: number | undefined;
    let durationMs: number | undefined;
    let resultIsError = false;
    let resultSubtype: string | undefined;
    let resultText: string | undefined;
    let structuredOutput: unknown;
    let lastActivity: string | undefined;
    let flushedActivity: string | undefined;
    let lastFlush = 0;
    let buf = "";
    let timedOut = false;
    let wrongMode: string | undefined;
    let nativeInitialized = false;
    let permissionDenials = 0;
    let usageInput = 0;
    let usageOutput = 0;
    let usageCacheRead = 0;
    let usageSeen = false;
    let lastModelUsage: Job["tokens"] | undefined;

    /**
     * Success path: take the jobs lock and requeue with messageRestart if a queued message arrived
     * while stdin was closed (commit/verify); otherwise write done and notify. Sent/unconfirmed
     * messages are not auto-requeued: the terminal job stays merge-blocked until an explicit retry.
     * The runner that writes done and a sender storing a message are serialised by this lock, so no
     * message is lost either way.
     */
    const finishSuccess = (patch: Partial<Job>): void => {
      if (finished) return;
      finished = true;
      let applied = false;
      let requeued = false;
      let next: Job | undefined;
      withLockSync(join(jobsDir(repoRoot), ".lock"), () => {
        const pending = queuedMessages(jobDir);
        const shouldRequeue = pending.length > 0 && sessionId !== undefined;
        next = patchJob(jobDir, (j) => {
          if (j.state !== "running") return null;
          applied = true;
          if (shouldRequeue) {
            requeued = true;
            return {
              ...patch,
              ...(sessionId !== undefined ? { sessionId } : {}),
              ...resumePatch(j, {}),
            };
          }
          return { ...patch, followUp: undefined, messageRestart: undefined, endedAt: new Date().toISOString() };
        });
      });
      if (applied && !requeued && next) notifyJob(repoRoot, next);
    };

    const timeoutMs = cfg.helper.timeoutMinutes * 60_000;
    const timeoutTimer = setTimeout(() => {
      if (stalled) return;
      timedOut = true;
      killHelperGracefully();
    }, timeoutMs);
    timeoutTimer.unref();

    // Idle-stall watchdog: a hung helper (process alive, no output) would otherwise burn the whole timeout.
    const stallMs = cfg.helper.stallMinutes * 60_000;
    let lastOutputAt = Date.now();
    let lastBeat = 0;
    let stalled = false;
    let exited = false;
    child.on("exit", () => { exited = true; });
    const noteOutput = () => {
      lastOutputAt = Date.now();
      if (lastOutputAt - lastBeat > 5000) {
        lastBeat = lastOutputAt;
        const at = new Date(lastOutputAt).toISOString();
        patchJob(jobDir, (j) => (j.state === "running" ? { lastActivityAt: at } : null));
      }
    };
    const stallTimer = setInterval(() => {
      if (exited || timedOut || stalled || wrongMode !== undefined) return;
      if (Date.now() - lastOutputAt < stallMs) return;
      stalled = true;
      clearInterval(stallTimer);
      killHelperGracefully();
    }, Math.min(10_000, stallMs / 4));
    stallTimer.unref();

    const handleLine = (line: string) => {
      if (!line.trim()) return;
      let ev: any;
      try { ev = JSON.parse(line); } catch { return; }
      try { delivery.handle(ev); } catch { /* delivery trouble must never fail the job */ }
      const act = describeEvent(ev);
      if (act) lastActivity = act;
      if (typeof ev.session_id === "string" && ev.session_id && ev.session_id !== sessionId) {
        sessionId = ev.session_id;
        patchJob(jobDir, (j) => (j.state === "running" ? { sessionId } : null));
      }
      // Without bypassPermissions a headless helper is refused every edit and command: stop it at once.
      if (ev.type === "system" && ev.subtype === "init" && typeof ev.permissionMode === "string"
        && ev.permissionMode !== permissionMode) {
        if (wrongMode === undefined) {
          wrongMode = ev.permissionMode;
          killHelperGracefully();
        }
      }
      if (ev.type === "system" && ev.subtype === "init" && ev.permissionMode === "tuned-native") nativeInitialized = true;
      if (ev.type === "result") {
        // Per-turn fields add up across turns; session running totals (cost, modelUsage) come from the last result.
        if (Array.isArray(ev.permission_denials)) permissionDenials += ev.permission_denials.length;
        summary = typeof ev.result === "string" ? ev.result : undefined;
        if (typeof ev.result === "string") {
          resultText = ev.result;
        } else if (Array.isArray(ev.errors) && ev.errors.length > 0) {
          resultText = ev.errors.map(String).join("; ");
        } else {
          resultText = undefined;
        }
        structuredOutput = ev.structured_output;
        resultSubtype = typeof ev.subtype === "string" ? ev.subtype : undefined;
        resultIsError = ev.is_error === true;
        if (typeof ev.num_turns === "number" && Number.isFinite(ev.num_turns)) {
          numTurns = (numTurns ?? 0) + ev.num_turns;
        }
        if (typeof ev.duration_ms === "number" && Number.isFinite(ev.duration_ms)) {
          durationMs = (durationMs ?? 0) + ev.duration_ms;
        }
        const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
        if (ev.usage && typeof ev.usage === "object") {
          usageSeen = true;
          usageInput += num(ev.usage.input_tokens);
          usageOutput += num(ev.usage.output_tokens);
          usageCacheRead += num(ev.usage.cache_read_input_tokens);
        }
        let fromModelUsage: Job["tokens"];
        if (ev.modelUsage && typeof ev.modelUsage === "object") {
          let input = 0, output = 0, cacheRead = 0, seen = false;
          for (const entry of Object.values(ev.modelUsage) as any[]) {
            if (!entry || typeof entry !== "object") continue;
            if (typeof entry.inputTokens === "number" || typeof entry.outputTokens === "number"
              || typeof entry.cacheReadInputTokens === "number") {
              seen = true;
              input += num(entry.inputTokens);
              output += num(entry.outputTokens);
              cacheRead += num(entry.cacheReadInputTokens);
            }
          }
          if (seen) fromModelUsage = { input, output, cacheRead };
        }
        if (fromModelUsage) lastModelUsage = fromModelUsage;
        tokens = lastModelUsage ?? (usageSeen
          ? { input: usageInput, output: usageOutput, cacheRead: usageCacheRead }
          : undefined);
        if (tokens !== undefined) {
          patchJob(jobDir, (j) => (j.state === "running" ? { tokens } : null));
        }
        if (hasUnknownCost(ev)) {
          costUsd = undefined;
        } else if (typeof ev.total_cost_usd === "number") {
          costUsd = ev.total_cost_usd;
        } else {
          costUsd = undefined;
        }
      }
      if (lastActivity !== flushedActivity && Date.now() - lastFlush > 500) {
        flushedActivity = lastActivity;
        lastFlush = Date.now();
        const lastActivityAt = new Date().toISOString();
        patchJob(jobDir, (j) => (j.state === "running" ? { lastActivity, lastActivityAt } : null));
      }
    };

    const decoder = new StringDecoder("utf8");
    const drainLines = () => {
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        handleLine(buf.slice(0, nl));
        buf = buf.slice(nl + 1);
      }
    };
    child.stdout.on("data", (chunk: Buffer) => {
      noteOutput();
      appendFileSync(streamFile, chunk);
      buf += decoder.write(chunk);
      drainLines();
    });
    child.stderr.on("data", (chunk: Buffer) => { noteOutput(); appendFileSync(stderrFile, chunk); });

    let code: number | null;
    let signal: NodeJS.Signals | null;
    let forcedSettle = false;
    try {
      ({ code, signal } = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
        let settled = false;
        let exitCode: number | null = null;
        let exitSignal: NodeJS.Signals | null = null;
        let settleTimer: NodeJS.Timeout | undefined;
        const settle = (c: number | null, s: NodeJS.Signals | null) => {
          if (settled) return;
          settled = true;
          if (settleTimer !== undefined) clearTimeout(settleTimer);
          resolve({ code: c, signal: s });
        };
        child.on("error", (e) => {
          if (settled) return;
          settled = true;
          if (settleTimer !== undefined) clearTimeout(settleTimer);
          reject(e);
        });
        child.on("exit", (c, s) => {
          if (settled) return;
          exitCode = c;
          exitSignal = s;
          // A descendant that escaped the helper's process group can inherit stdout/stderr and keep
          // the pipes open after the helper exits, so "close" would never fire: settle after a bound.
          settleTimer = setTimeout(() => {
            forcedSettle = true;
            child.stdout?.destroy();
            child.stderr?.destroy();
            child.stdin?.destroy();
            settle(exitCode, exitSignal);
          }, PIPE_SETTLE_GRACE_MS);
        });
        child.on("close", (c, s) => settle(c, s));
      }));
    } finally {
      clearTimeout(timeoutTimer);
      clearInterval(stallTimer);
      clearInterval(pollTimer);
      if (killTimer !== undefined) clearTimeout(killTimer);
      // A grandchild that ignores SIGTERM outlives the group leader: finish the group off now.
      if (timedOut || stalled || wrongMode !== undefined || cancelled()) reapGroup(child.pid);
      // The delivery grace timer is not unref'ed and would keep this runner alive after the helper exits.
      try { delivery.close(); } catch { /* helper already gone */ }
    }
    buf += decoder.end();
    drainLines();
    handleLine(buf);

    const base: Partial<Job> = {
      ...(sessionId !== undefined ? { sessionId } : {}),
      ...(summary !== undefined ? { summary } : {}),
      ...(costUsd !== undefined ? { costUsd } : {}),
      ...(tokens !== undefined ? { tokens } : {}),
      ...(numTurns !== undefined ? { numTurns } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(permissionDenials > 0 ? { permissionDenials } : {}),
      ...(lastActivity !== undefined ? { lastActivity } : {}),
    };
    const detail = { subtype: resultSubtype, text: resultText };
    const abortIfCancelled = (): boolean => {
      if (!cancelled()) return false;
      if (!jobNotRunning()) finish({ ...base, state: "failed", exitCode: 0, error: "helper cancelled" });
      return true;
    };

    if (wrongMode !== undefined) {
      finish({
        ...base,
        state: "failed",
        error: `helper started in permission mode '${wrongMode}', not ${permissionMode}; `
          + "a setting or environment variable is overriding the launch flags",
      });
    } else if (timedOut) {
      commitLeftoversQuietly(job.worktree, readOnly, job.branch, shared);
      finish({
        ...base,
        state: "failed",
        ...(code !== null ? { exitCode: code } : {}),
        error: failureError(`helper timed out after ${cfg.helper.timeoutMinutes} minutes`, detail, stderrFile),
      });
    } else if (stalled) {
      commitLeftoversQuietly(job.worktree, readOnly, job.branch, shared);
      finish({
        ...base,
        state: "failed",
        ...(code !== null ? { exitCode: code } : {}),
        error: failureError(`helper stalled: no output for ${cfg.helper.stallMinutes} minutes`, detail, stderrFile),
      });
    } else if (forcedSettle) {
      commitLeftoversQuietly(job.worktree, readOnly, job.branch, shared);
      finish({
        ...base,
        state: "failed",
        ...(code !== null ? { exitCode: code } : {}),
        error: failureError(
          "helper exited but a descendant still holds its stdout/stderr pipes open",
          detail,
          stderrFile,
        ),
      });
    } else if (permissionMode === "tuned-native" && code === 0 && !cancelled() && (!nativeInitialized || resultSubtype === undefined)) {
      finish({ ...base, state: "failed", error: "native helper exited without a validated initialization and terminal result" });
    } else if (code === 0 && !resultIsError && !cancelled()) {
      // Throws WORKTREE_TAMPERED (failing the job) before any git runs in a changed worktree.
      assertWorktreeIntact(job.worktree);
      if (readOnly) {
        const reject = (detail: string) => finish({
          ...base,
          state: "failed",
          exitCode: 0,
          error: `read-only helper changed its own branch or worktree: ${detail}`,
        });
        if (!isRegisteredWorktree(repoRoot, job.worktree, job.branch)) {
          reject(`expected branch '${job.branch}' in worktree ${job.worktree}`);
          return;
        }
        const headNow = worktreeGit(job.worktree, ["rev-parse", "HEAD"]).trim();
        if (headNow !== expectedHead) {
          reject(`HEAD moved from ${(expectedHead ?? "?").slice(0, 12)} to ${headNow.slice(0, 12)}`);
          return;
        }
        const dirty = dirtyFiles(job.worktree, { untracked: true })
          .filter((f) => !isLinkedPath(f, shared));
        if (dirty.length > 0) {
          reject(`left uncommitted changes (${dirty.slice(0, 10).join(", ")})`);
          return;
        }
      } else {
        // Commits on another branch or a detached HEAD would be lost: merge only looks at the job branch.
        const headRef = worktreeHeadRef(job.worktree);
        if (headRef !== `refs/heads/${job.branch}`) {
          const sha = worktreeGit(job.worktree, ["rev-parse", "HEAD"]).trim();
          const where = headRef === undefined ? "a detached HEAD" : `branch '${headRef.replace("refs/heads/", "")}'`;
          finish({
            ...base,
            state: "failed",
            exitCode: 0,
            error: `helper left the worktree on ${where} instead of '${job.branch}', at commit ${sha}; nothing from it `
              + `was committed or will be merged. The worktree is kept at ${job.worktree}; save the work with `
              + `\`git branch <name> ${sha}\` before removing it.`,
          });
          return;
        }
        let nested: string[];
        try {
          const left = commitLeftovers(job.worktree, { branch: job.branch, link: shared });
          const head = worktreeGit(job.worktree, ["rev-parse", "HEAD"]).trim();
          nested = [...new Set([...left.nestedRepos, ...unsafeMergeEntries(repoRoot, head).gitlinks])];
        } catch (e) {
          finish({ ...base, state: "failed", exitCode: 0, error: `could not commit leftover changes: ${(e as Error).message}` });
          return;
        }
        if (nested.length > 0) {
          finish({
            ...base,
            state: "failed",
            exitCode: 0,
            error: (`nested git repository in the worktree at: ${nested.join(", ")}. The harness never commits `
              + "or merges a nested repository. The other changes are committed; remove the path or its .git "
              + "directory (`git rm --cached <path>` if it was committed) and follow up.").slice(0, MAX_ERROR_CHARS),
          });
          return;
        }
      }
      if (abortIfCancelled()) return;
      let verification: Job["verification"];
      let gate = cfg;
      // Without changes there is nothing to check, so the job does not wait for the answer.
      if (testAttempt && worktreeGit(job.worktree, ["rev-parse", "HEAD"]).trim() !== job.baseRef) {
        patchJob(jobDir, (j) => (j.state === "running"
          ? { lastActivity: "waiting for the first test run of this repo", lastActivityAt: new Date().toISOString() }
          : null));
        base.testNote = await testAttempt;
        if (abortIfCancelled()) return;
        gate = withDetectedTests(repoRoot, cfg);
      }
      if (gate.verify && !readOnly) {
        const head = worktreeGit(job.worktree, ["rev-parse", "HEAD"]).trim();
        if (head !== job.baseRef) {
          // The helper could write to its copies: check the work against the main tree's own files.
          await copyWorktreePaths(repoRoot, job.worktree, gate.worktree.copy, { refresh: true });
          if (abortIfCancelled()) return;
          const { result: v, record } = await runConfiguredVerification(
            verifyConfigFor(gate.verify, job.worktree), gate.profiles, job.worktree, verifyOptions(gate),
          );
          if (abortIfCancelled()) return;
          const outputTail = record.outputTail ?? "";
          const blameless = v.ok ? undefined : await failsWithout(readJob(jobDir).ownBase ?? job.baseRef);
          if (abortIfCancelled()) return;
          if (blameless) base.testNote = blameless;
          else verification = record;
          if (!v.ok && !blameless) {
            const reason = verifyFailureReason(v, gate.verify, record);
            const msg = `${reason}: ${gate.verify.command}` + (outputTail ? `\n${outputTail}` : "");
            finish({ ...base, verification, state: "failed", exitCode: 0, error: msg.slice(0, MAX_ERROR_CHARS) });
            return;
          }
        }
      }
      if (abortIfCancelled()) return;
      let findingsPatch: Partial<Job> = {};
      if (roleFindings(cfg.roles[job.role])) {
        const parsed = parseFindings(resultText, structuredOutput);
        if ("error" in parsed) {
          findingsPatch = { findingsError: parsed.error };
        } else {
          findingsPatch = {
            findings: {
              ...(parsed.verdict !== undefined ? { verdict: parsed.verdict } : {}),
              items: parsed.findings,
              ...(parsed.truncated ? { truncated: true } : {}),
            },
          };
        }
      }
      finishSuccess({ ...base, ...findingsPatch, ...(verification ? { verification } : {}), state: "done", exitCode: 0 });
    } else if (code === 0 && !resultIsError) {
      // The helper exited cleanly while a stop was in flight: never report done after cancellation.
      commitLeftoversQuietly(job.worktree, readOnly, job.branch, shared);
      if (!jobNotRunning()) finish({ ...base, state: "failed", exitCode: 0, error: "helper cancelled" });
    } else {
      commitLeftoversQuietly(job.worktree, readOnly, job.branch, shared);
      const baseError = code !== null
        ? (code === 0 && resultIsError ? "helper reported an error" : `helper exited with code ${code}`)
        : `helper killed by ${signal}`;
      finish({
        ...base,
        state: "failed",
        ...(code !== null ? { exitCode: code } : {}),
        error: failureError(baseError, detail, stderrFile),
      });
    }
  } catch (e) {
    if (!cancelled()) finish({ state: "failed", error: (e as Error).message });
  } finally {
    // A job that ended early no longer needs the answer: stop the try and let it remove its worktree.
    testAbort.abort();
    await testAttempt;
    // The helper has exited; remove only this launch's config dir (job prune/clean handles crashes).
    if (launchConfigDir) removeHelperLaunchConfig({ configDir: launchConfigDir });
  }
}

/**
 * Start queued jobs now that a slot is free; never let this fail the runner. A runner started by
 * `startIfFree` (HARNESS_NO_TICK=1) only retries its own job, never the rest of the queue.
 */
function startQueue(jobDir: string): void {
  try {
    const mgr = new JobManager(dirname(dirname(dirname(jobDir))));
    if (process.env.HARNESS_NO_TICK === "1") mgr.startIfFree(basename(jobDir));
    else mgr.tick();
  } catch { /* the next tool call will tick */ }
}

async function shutdown(code: number): Promise<never> {
  if (queueDirForStart !== undefined) startQueue(queueDirForStart);
  // The job's final state is already written; only this process stays to enforce notify.timeoutSeconds.
  await flushNotifications(queueDirForStart);
  process.exit(code);
}

main().then(() => shutdown(0), () => shutdown(1));
