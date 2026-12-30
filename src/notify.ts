import { spawn } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CREDENTIAL_ENV_NAMES, loadConfig, mcpEnvNames, type HarnessConfig, type NotifyEvent } from "./config.js";
import { JobManager, NOTIFY_WAIT_FILE, type Job } from "./jobs.js";
import { waitingForMergeOf, wakeText } from "./wake.js";

export type { NotifyEvent };

const SUMMARY_MAX_CHARS = 500;
const CODEX_QUEUE_TIMEOUT_MS = 30_000;

/** The notification event a final job represents; pending/cancelled/merged jobs never notify. */
export function notifyEventFor(job: Job): NotifyEvent | undefined {
  if (job.state === "done") return "done";
  if (job.state === "failed") {
    return job.error?.startsWith("helper stalled") ? "stalled" : "failed";
  }
  return undefined;
}

function oneLine(value: string | undefined, max = SUMMARY_MAX_CHARS): string {
  return (value ?? "").replace(/\s+/g, " ").trim().slice(0, max);
}

function firstLine(value: string | undefined, max = SUMMARY_MAX_CHARS): string {
  const line = (value ?? "").split(/\r?\n/).find((l) => l.trim() !== "");
  return oneLine(line, max);
}

function scrubEnv(
  env: NodeJS.ProcessEnv,
  profiles: HarnessConfig["profiles"],
  extraSecretNames: string[] = [],
): Record<string, string> {
  const tokenNames = new Set<string>([...extraSecretNames, ...CREDENTIAL_ENV_NAMES]);
  for (const profile of Object.values(profiles)) {
    if (profile.tokenEnv) tokenNames.add(profile.tokenEnv);
  }
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (key.startsWith("ANTHROPIC_") || key === "OPENCODE_API_KEY" || tokenNames.has(key)) continue;
    out[key] = value;
  }
  return out;
}

export function buildNotifyEnv(
  repoRoot: string,
  job: Job,
  event: NotifyEvent,
  env: NodeJS.ProcessEnv,
  profiles: HarnessConfig["profiles"],
  extraSecretNames: string[] = [],
): Record<string, string> {
  return {
    ...scrubEnv(env, profiles, extraSecretNames),
    HARNESS_EVENT: event,
    HARNESS_JOB_ID: job.id,
    HARNESS_JOB_ROLE: job.role,
    HARNESS_JOB_STATE: job.state,
    HARNESS_JOB_BRANCH: job.branch,
    HARNESS_JOB_SUMMARY: oneLine(job.summary),
    HARNESS_JOB_ERROR: firstLine(job.error),
    HARNESS_REPO_ROOT: repoRoot,
  };
}

/** Notify and wake-up commands still running, resolved when each exits or its time limit kills it. */
const pending = new Set<Promise<void>>();

/**
 * Wait for every running notify or wake-up command, at most until its time limit kills its group.
 * For the short-lived runner, which would otherwise exit and leave the limit unenforced; `jobDir`
 * gets a marker meanwhile so this process is not mistaken for one still working on the job.
 */
export async function flushNotifications(jobDir?: string): Promise<void> {
  if (pending.size === 0) return;
  const marker = jobDir === undefined ? undefined : join(jobDir, NOTIFY_WAIT_FILE);
  try { if (marker) writeFileSync(marker, String(process.pid)); } catch { /* job dir gone */ }
  await Promise.all(pending);
  try { if (marker) rmSync(marker, { force: true }); } catch { /* best effort */ }
}

/** Start a detached command whose process group is killed after `timeoutMs`. */
function runLimited(command: string, args: string[], cwd: string, env: Record<string, string>, timeoutMs: number): void {
  const child = spawn(command, args, { cwd, env, detached: true, stdio: "ignore" });
  let timer: NodeJS.Timeout | undefined;
  let settle = (): void => {};
  const done = new Promise<void>((resolve) => { settle = resolve; });
  const clear = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    pending.delete(done);
    settle();
  };
  timer = setTimeout(() => {
    timer = undefined;
    if (child.pid !== undefined && child.pid > 1) {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        try { child.kill("SIGKILL"); } catch { /* already gone */ }
      }
    }
    clear();
  }, timeoutMs);
  pending.add(done);
  child.once("exit", clear);
  child.once("error", clear);
  child.unref();
}

/**
 * Wake the Codex session that started `job`, when there is one and the job ended. `codex queue` starts a
 * turn in an idle session, waits for the current turn in a busy one, and keeps the message for a closed
 * one. Best-effort like `notifyJob`.
 */
export function wakeCodex(repoRoot: string, job: Job): void {
  if (job.codexThread === undefined) return;
  try {
    const text = wakeText(job, waitingForMergeOf(job.id, new JobManager(repoRoot).listJobs()));
    if (text === undefined) return;
    let env: Record<string, string>;
    try {
      const cfg = loadConfig(repoRoot);
      env = scrubEnv(process.env, cfg.profiles, mcpEnvNames(cfg.helper));
    } catch {
      env = scrubEnv(process.env, {});
    }
    runLimited("codex", ["queue", "--thread", job.codexThread, "--message", text], repoRoot, env, CODEX_QUEUE_TIMEOUT_MS);
  } catch {
    /* a missed wake-up must never affect the job; `status` still shows it */
  }
}

/**
 * Tell the outside world that a job just reached a terminal state: wake its Codex session and run the
 * configured `notify.command`.
 * Detached, non-blocking, best-effort: never throws, never blocks or fails the job.
 * Task text/summaries reach the command only through environment variables, never the command string.
 */
export function notifyJob(repoRoot: string, job: Job, event?: NotifyEvent): void {
  wakeCodex(repoRoot, job);
  try {
    const ev = event ?? notifyEventFor(job);
    if (!ev) return;
    const cfg = loadConfig(repoRoot);
    const notify = cfg.notify;
    if (!notify) return;
    if (!notify.on.includes(ev)) return;
    runLimited(
      "sh", ["-c", notify.command], repoRoot,
      buildNotifyEnv(repoRoot, job, ev, process.env, cfg.profiles, mcpEnvNames(cfg.helper)),
      notify.timeoutSeconds * 1000,
    );
  } catch {
    /* notifications are best-effort and must never affect the job */
  }
}
