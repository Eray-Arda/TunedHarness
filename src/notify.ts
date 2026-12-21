import { spawn } from "node:child_process";
import { CREDENTIAL_ENV_NAMES, loadConfig, mcpEnvNames, type HarnessConfig, type NotifyEvent } from "./config.js";
import type { Job } from "./jobs.js";

export type { NotifyEvent };

const SUMMARY_MAX_CHARS = 500;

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

/**
 * Run the configured `notify.command` for a job that just reached a terminal state.
 * Detached, non-blocking, best-effort: never throws, never blocks or fails the job.
 * Task text/summaries reach the command only through environment variables, never the command string.
 */
export function notifyJob(repoRoot: string, job: Job, event?: NotifyEvent): void {
  try {
    const ev = event ?? notifyEventFor(job);
    if (!ev) return;
    const cfg = loadConfig(repoRoot);
    const notify = cfg.notify;
    if (!notify) return;
    if (!notify.on.includes(ev)) return;

    const child = spawn("sh", ["-c", notify.command], {
      cwd: repoRoot,
      env: buildNotifyEnv(repoRoot, job, ev, process.env, cfg.profiles, mcpEnvNames(cfg.helper)),
      detached: true,
      stdio: "ignore",
    });
    let timer: NodeJS.Timeout | undefined;
    const clear = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
    };
    timer = setTimeout(() => {
      timer = undefined;
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        try { child.kill("SIGKILL"); } catch { /* already gone */ }
      }
    }, notify.timeoutSeconds * 1000);
    child.once("exit", clear);
    child.once("error", clear);
    child.unref();
  } catch {
    /* notifications are best-effort and must never affect the job */
  }
}
