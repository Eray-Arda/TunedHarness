#!/usr/bin/env node
import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { HarnessError } from "./errors.js";
import { repoRootOf } from "./git.js";
import { JobManager, type Job, type JobManagerOptions } from "./jobs.js";
import { getMode } from "./state.js";

type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };

const TASK_PREVIEW_CHARS = 80;

// Modules this long-running process holds in memory. runner.js is left out: each job loads it afresh.
const LOADED_MODULES = ["mcp.js", "jobs.js", "git.js", "config.js", "state.js", "lock.js", "profiles.js"];

/** Content hash, not mtime: a rebuild rewrites every file even when nothing changed. */
function codeFingerprint(dir: string): string {
  const hash = createHash("sha256");
  for (const name of LOADED_MODULES) {
    try { hash.update(name).update(readFileSync(join(dir, name))); } catch { /* absent */ }
  }
  return hash.digest("hex");
}

/** Compact job view for status/wait/cancel; full details live in `result`. */
function compactJob(job: Job, blockedBy: string[] = []) {
  return {
    id: job.id,
    role: job.role,
    state: job.state,
    branch: job.branch,
    createdAt: job.createdAt,
    endedAt: job.endedAt,
    lastActivity: job.lastActivity,
    lastActivityAt: job.lastActivityAt,
    error: job.error,
    permissionDenials: job.permissionDenials,
    dependsOn: job.dependsOn,
    blockedBy: blockedBy.length > 0 ? blockedBy : undefined,
    task: job.task.length > TASK_PREVIEW_CHARS ? job.task.slice(0, TASK_PREVIEW_CHARS) : job.task,
  };
}

/** Helpers inherit the project's .mcp.json; inside a helper worktree the server must stay silent. */
export function shouldRefuse(env: NodeJS.ProcessEnv): boolean {
  return !!env.HARNESS_WORKTREE;
}

export function createServer(
  repoRoot: string,
  opts: JobManagerOptions & { /** Where the compiled modules live. */ codeDir?: string } = {},
): McpServer {
  const jobs = new JobManager(repoRoot, opts);
  const codeDir = opts.codeDir ?? dirname(fileURLToPath(import.meta.url));
  const startedWith = codeFingerprint(codeDir);
  const staleNote = () => codeFingerprint(codeDir) === startedWith ? {} : {
    stale: "The harness was rebuilt after this server started, so it still runs the old code. "
      + "Ask the user to reconnect it (in Claude Code: /mcp, harness, Reconnect).",
  };
  const server = new McpServer({ name: "harness", version: "0.1.0" });

  const reply = (body: object, isError = false): ToolResult => ({
    content: [{ type: "text", text: JSON.stringify({ ...body, mode: getMode(repoRoot), ...staleNote() }, null, 2) }],
    ...(isError ? { isError: true } : {}),
  });
  const run = (fn: () => object | Promise<object>) => async (): Promise<ToolResult> => {
    try {
      return reply(await fn());
    } catch (e) {
      if (e instanceof HarnessError) return reply({ code: e.code, message: e.message }, true);
      return reply({ message: e instanceof Error ? e.message : String(e) }, true);
    }
  };
  const view = (job: Job) => compactJob(job, jobs.blockedBy(job));
  const runWith = <A>(fn: (a: A) => object | Promise<object>) => (a: A) => run(() => fn(a))();

  server.registerTool(
    "dispatch",
    {
      description:
        "Start a helper on a task. Returns IMMEDIATELY with a jobId; the helper (a headless Claude Code on the role's " +
        "configured model) runs in the background in its own isolated git worktree and branch, so it never touches your " +
        "working tree. Dispatch several independent tasks to run them in parallel (extra jobs queue past maxParallel). " +
        "Next: call `wait` with the jobId(s), then `result`, and READ the diff before calling `merge`. " +
        "Give the helper a self-contained task; it cannot see this conversation. " +
        "`role` must be one of the roles in .harness/config.yaml; `baseRef` defaults to HEAD. " +
        "Use `dependsOn` when task B needs task A's output (e.g. B writes tests against the API A is building): " +
        "B stays queued until A is done, then starts with A's commits merged into its branch. " +
        "Dependent jobs run sequentially, so leave `dependsOn` out for independent work.",
      inputSchema: {
        role: z.string().describe("Role name from .harness/config.yaml, e.g. 'coder'."),
        task: z.string().describe("Complete, self-contained instructions for the helper."),
        baseRef: z.string().optional().describe("Git ref to branch the worktree from. Default HEAD."),
        dependsOn: z.array(z.string()).max(5).optional().describe(
          "Up to 5 job ids (not failed or cancelled) whose work this job needs. It waits for them to be done, " +
          "then their branches are merged into its own before it starts; if one fails or is cancelled, this job fails.",
        ),
      },
    },
    runWith(async (a: { role: string; task: string; baseRef?: string; dependsOn?: string[] }) => jobs.dispatch(a)),
  );

  server.registerTool(
    "followUp",
    {
      description:
        "Continue a done or failed job by resuming (--resume) its helper session in the same worktree and branch; faster and cheaper " +
        "than a fresh helper because the model keeps its context. Use this to fix review feedback or a failed verification gate. " +
        "Only works when the job recorded a session id and its worktree still exists (not merged/cleaned). " +
        "Next: call `wait`, then `result`; merge only after reading the updated diff.",
      inputSchema: {
        jobId: z.string().describe("Job id of a done or failed job to resume."),
        task: z.string().describe("Follow-up instructions for the same helper session."),
      },
    },
    runWith(async (a: { jobId: string; task: string }) => jobs.followUp(a.jobId, a.task)),
  );

  server.registerTool(
    "status",
    {
      description:
        "Show the state (queued, running, done, failed, cancelled, merged) of one job, or of all jobs when jobId is omitted. " +
        "Returns immediately; use `wait` to block until jobs finish.",
      inputSchema: { jobId: z.string().optional().describe("A single job id; omit for all jobs.") },
    },
    runWith(async (a: { jobId?: string }) => ({ jobs: jobs.status(a.jobId).map(view) })),
  );

  server.registerTool(
    "wait",
    {
      description:
        "Block until all the given jobs reach a final state or timeoutSec elapses (default 300, max 600). " +
        "Returns the jobs and `timedOut`; if timedOut is true the jobs are still running, so call `wait` again. " +
        "Each job carries `lastActivityAt`; on a running job that is far in the past, the helper is probably stalled: `cancel` it and `followUp` or re-dispatch. " +
        "After they finish, call `result` for each job.",
      inputSchema: {
        jobIds: z.array(z.string()).min(1).describe("Job ids returned by dispatch."),
        timeoutSec: z.number().int().min(1).max(600).default(300).describe("Seconds to wait, 1-600."),
      },
    },
    runWith(async (a: { jobIds: string[]; timeoutSec: number }) => {
      const r = await jobs.wait(a.jobIds, a.timeoutSec);
      return { jobs: r.jobs.map(view), timedOut: r.timedOut };
    }),
  );

  server.registerTool(
    "result",
    {
      description:
        "Get a finished job's summary, cost, verification result (when configured) and a diff stat of what it changed on its branch. " +
        "READ and review the actual changes (inspect the branch `harness/<jobId>` or its worktree) before calling `merge`; " +
        "never merge on the summary alone. A failed job reports its error here.",
      inputSchema: { jobId: z.string().describe("Job id.") },
    },
    runWith(async (a: { jobId: string }) => jobs.result(a.jobId)),
  );

  server.registerTool(
    "merge",
    {
      description:
        "Merge a reviewed, done job's branch into the main working tree (strategy 'merge' or 'squash'). " +
        "Only call after reading the diff from `result`. Merging a job that has `dependsOn` also integrates its dependencies' commits (their jobs are then marked merged), so review ALL of their diffs first, and prefer strategy 'merge' for it (a squash leaves the dependency jobs unmerged). The merge may be REFUSED; a refusal is a normal result with ok=false, not an error: " +
        "reason DIRTY means the main working tree has uncommitted changes (commit or stash them, then retry); " +
        "WORKTREE_DIRTY means the helper left uncommitted changes in its worktree; " +
        "CONFLICT means the branch conflicts with the current tree (the conflicting files are listed; the tree is left clean, so resolve by dispatching a follow-up task or merging by hand); " +
        "NOT_DONE means the job has not finished successfully. On success returns the merge commit.",
      inputSchema: {
        jobId: z.string().describe("Job id."),
        strategy: z.enum(["merge", "squash"]).default("merge").describe("How to integrate the branch."),
      },
    },
    runWith(async (a: { jobId: string; strategy: "merge" | "squash" }) => jobs.merge(a.jobId, a.strategy)),
  );

  server.registerTool(
    "cancel",
    {
      description:
        "Stop a queued or running job (kills the helper). Has no effect on jobs that already finished. Returns the job.",
      inputSchema: { jobId: z.string().describe("Job id.") },
    },
    runWith(async (a: { jobId: string }) => ({ job: view(jobs.cancel(a.jobId)) })),
  );

  server.registerTool(
    "get_mode",
    {
      description:
        "Report the current mode, 'supervised' or 'autonomous'. The mode is decided by the user outside this conversation " +
        "and cannot be changed by any tool; every tool response also includes it. It governs how much the host asks the user to approve before harness tools run.",
      inputSchema: {},
    },
    run(() => ({})),
  );

  return server;
}

async function main(): Promise<void> {
  if (shouldRefuse(process.env)) {
    process.stderr.write("harness-mcp: running inside a helper worktree (HARNESS_WORKTREE set); serving no tools.\n");
    return;
  }
  let root: string;
  try {
    root = repoRootOf(process.cwd());
  } catch (e) {
    process.stderr.write(`harness-mcp: ${e instanceof Error ? e.message : String(e)}\n`);
    process.exit(1);
  }
  await createServer(root).connect(new StdioServerTransport());
}

function isEntry(): boolean {
  try {
    return !!process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntry()) {
  main().catch((e) => {
    process.stderr.write(`harness-mcp: ${e instanceof Error ? e.message : String(e)}\n`);
    process.exit(1);
  });
}
