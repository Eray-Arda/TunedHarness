#!/usr/bin/env node
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { repoRootOf } from "./git.js";
import { isValidJobId, JobManager, jobsDir, readJob } from "./jobs.js";
import { waitingForMergeOf, WAKE_PREFIX, wakeText } from "./wake.js";

/** Just under the hook's own 6 hour limit in templates/orchestrate.md, so the model hears about it. */
const MAX_WATCH_MS = (5 * 60 + 50) * 60_000;
/** `message` deliveries that restarted the job; any other goes to a job that is already being watched. */
const RESTARTED = ["restarted", "waiting_for_slot", "waiting_for_keys"];

export interface WakeHookOptions {
  env: NodeJS.ProcessEnv;
  pollMs?: number;
  maxMs?: number;
  /** False once the session that started this hook is gone. */
  alive?: () => boolean;
}

function parse(text: string): Record<string, any> {
  try {
    const v = JSON.parse(text);
    return typeof v === "object" && v !== null ? v : {};
  } catch {
    return {};
  }
}

/** The JSON reply of an MCP tool call, as the hook input carries it. */
function toolReply(response: unknown): Record<string, any> {
  const content = Array.isArray(response) ? response : (response as any)?.content;
  const text = typeof response === "string" ? response : Array.isArray(content) ? content[0]?.text : undefined;
  return typeof text === "string" ? parse(text) : {};
}

/** The job a tool call started or restarted, if any. */
function startedJob(input: Record<string, any>): string | undefined {
  const reply = toolReply(input.tool_response);
  let id: unknown;
  switch (String(input.tool_name).replace(/^mcp__.*__/, "")) {
    case "dispatch":
    case "followUp":
      // The caller already saw a job that failed at once.
      if (reply.state !== "failed") id = reply.jobId;
      break;
    case "message":
      if (reply.ok === true && RESTARTED.includes(reply.delivery)) id = input.tool_input?.jobId;
      break;
  }
  return typeof id === "string" && isValidJobId(id) ? id : undefined;
}

function repoWithJob(id: string, places: unknown[]): string | undefined {
  for (const place of places) {
    if (typeof place !== "string" || place === "") continue;
    try {
      const root = repoRootOf(place);
      if (existsSync(join(jobsDir(root), id, "job.json"))) return root;
    } catch { /* not a repository */ }
  }
  return undefined;
}

/**
 * Claude Code hook after `dispatch`, `followUp` and `message`: watch that job and return the text that
 * wakes the session, or undefined to end silently. It only reads: this process has the host's
 * environment, so it must never start queued jobs.
 */
export async function wakeHook(stdin: string, o: WakeHookOptions): Promise<string | undefined> {
  if (o.env.HARNESS_WORKTREE) return undefined;
  const input = parse(stdin);
  const id = startedJob(input);
  if (id === undefined) return undefined;
  const root = repoWithJob(id, [o.env.CLAUDE_PROJECT_DIR, input.cwd]);
  if (root === undefined) return undefined;
  const deadline = Date.now() + (o.maxMs ?? MAX_WATCH_MS);
  for (;;) {
    if (o.alive?.() === false) return undefined;
    let job;
    try { job = readJob(join(jobsDir(root), id)); } catch { return undefined; /* removed by clean */ }
    if (job.state !== "queued" && job.state !== "running") {
      return wakeText(job, waitingForMergeOf(id, new JobManager(root).listJobs()));
    }
    if (Date.now() >= deadline) {
      return `${WAKE_PREFIX}\nJob ${id} is still not finished and is no longer being watched. Next: call \`status\`.`;
    }
    await new Promise((r) => setTimeout(r, o.pollMs ?? 1000));
  }
}

function isEntry(): boolean {
  try {
    return !!process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntry()) {
  const parent = process.ppid;
  let text: string | undefined;
  try {
    text = await wakeHook(readFileSync(0, "utf8"), { env: process.env, alive: () => process.ppid === parent });
  } catch { /* a hook failure must never disturb the session */ }
  if (text !== undefined) {
    process.stderr.write(text + "\n");
    // Exit code 2 is what makes an `asyncRewake` hook wake the session.
    process.exitCode = 2;
  }
}
