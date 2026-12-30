import type { Job } from "./jobs.js";

const UUID_RE = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
export const WAKE_PREFIX = "[TunedHarness] Automatic message, not from the user.";

/**
 * The message that wakes the orchestrator when `job` ended, or undefined when there is nothing to say.
 * Codex shows it as a user message, so it holds only fixed wording and job ids: never helper output,
 * errors or task text.
 */
export function wakeText(job: Pick<Job, "id" | "state" | "cancelledBy">, waitingForMerge: string[] = []): string | undefined {
  const line = job.state === "done" ? `Job ${job.id} is done. Next: call \`result\`.`
    : job.state === "failed" ? `Job ${job.id} failed. Next: call \`result\`.`
    : job.state === "cancelled" && job.cancelledBy === "user" ? `Job ${job.id} was stopped by the user. Next: call \`status\`.`
    : undefined;
  if (line === undefined) return undefined;
  const merge = job.state === "done" && waitingForMerge.length > 0
    ? `\nWaiting for you to merge ${job.id}: ${waitingForMerge.join(", ")}.`
    : "";
  return `${WAKE_PREFIX}\n${line}${merge}`;
}

/** Queued jobs that start only after `id` is merged. */
export function waitingForMergeOf(id: string, jobs: Job[]): string[] {
  return jobs
    .filter((j) => j.state === "queued" && j.dependsOnMode === "merged" && (j.dependsOn ?? []).includes(id))
    .map((j) => j.id);
}

/**
 * The Codex session that made an MCP call, from the call's `_meta`. Undefined for other hosts, for
 * sub-agents, and for `codex exec`, which exits after its turn and would lose the message.
 */
export function codexThread(meta: unknown): string | undefined {
  if (typeof meta !== "object" || meta === null) return undefined;
  const { threadId, "x-codex-turn-metadata": turn } = meta as Record<string, unknown>;
  if (typeof turn !== "object" || turn === null) return undefined;
  const { thread_source: source, turn_trigger: trigger } = turn as Record<string, unknown>;
  if (trigger === "exec" || (source !== undefined && source !== "user")) return undefined;
  return typeof threadId === "string" && UUID_RE.test(threadId) ? threadId : undefined;
}
