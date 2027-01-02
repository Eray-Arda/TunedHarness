#!/usr/bin/env node
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { HarnessError } from "./errors.js";
import { loadConfig } from "./config.js";
import { stripFindingsBlock } from "./findings.js";
import { readCurrentActivity } from "./activity.js";
import { buildAddEntry } from "./helper-mcp/cli-commands.js";
import { listServers, removeServer, setServerRoles, upsertServer } from "./helper-mcp/config-edit.js";
import { keyStatus, launchEnv } from "./helper-mcp/keys.js";
import { probeServer } from "./helper-mcp/probe.js";
import { serverRows } from "./helper-mcp/view.js";
import { repoRootOf } from "./git.js";
import { JobManager, jobTotals, jobsDir, type Job, type JobManagerOptions, type JobState } from "./jobs.js";
import { listMessages, MESSAGE_PREVIEW_CHARS, messageLabel, type MessageFrom } from "./messages.js";
import { getMode } from "./state.js";
import { secondRunNote } from "./verify.js";
import { codexThread } from "./wake.js";
import { VERSION } from "./version.js";

type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };

const TASK_PREVIEW_CHARS = 80;

function taskPreview(task: string): string {
  return task.length > TASK_PREVIEW_CHARS ? task.slice(0, TASK_PREVIEW_CHARS) : task;
}

// Modules this long-running process holds in memory. runner.js is left out: each job loads it afresh.
const LOADED_MODULES = [
  "mcp.js", "jobs.js", "activity.js", "git.js", "config.js", "state.js", "lock.js", "profiles.js", "verify.js", "findings.js",
  "auto-verify.js", "test-detect.js", "providers.js",
  "messages.js", "transcript.js", "text.js", "notify.js", "wake.js",
  "runtime/binding.js", "runtime/native-launch.js",
  "helper-mcp/cli-commands.js", "helper-mcp/config-edit.js", "helper-mcp/keys.js", "helper-mcp/presets.js",
  "helper-mcp/probe.js", "helper-mcp/probe-transport.js", "helper-mcp/redact.js", "helper-mcp/view.js",
];

/** Content hash, not mtime: a rebuild rewrites every file even when nothing changed. */
function codeFingerprint(dir: string): string {
  const hash = createHash("sha256");
  for (const name of LOADED_MODULES) {
    try { hash.update(name).update(readFileSync(join(dir, name))); } catch { /* absent */ }
  }
  return hash.digest("hex");
}

/** Compact job view for status/wait/cancel; full details live in `result`. */
export function compactJob(
  job: Job,
  blockedBy: string[] = [],
  queuePosition?: number,
  currentActivity?: string[],
  messages?: { from: MessageFrom; label: string; text: string }[],
) {
  return {
    id: job.id,
    role: job.role,
    ...(job.runtime === "deepseek-harness" ? { runtime: job.runtime } : {}),
    state: job.state,
    branch: job.branch,
    createdAt: job.createdAt,
    endedAt: job.endedAt,
    lastActivity: job.lastActivity,
    lastActivityAt: job.lastActivityAt,
    ...(job.state === "running" && currentActivity !== undefined ? { currentActivity } : {}),
    error: job.error,
    ...(secondRunNote(job) !== undefined ? { gate: secondRunNote(job) } : {}),
    permissionDenials: job.permissionDenials,
    dependsOn: job.dependsOn,
    dependsOnMode: job.dependsOnMode,
    blockedBy: blockedBy.length > 0 ? blockedBy : undefined,
    queuePosition,
    reverted: job.revertedAt ? true : undefined,
    task: taskPreview(job.task),
    ...(job.goal !== undefined ? { goal: job.goal } : {}),
    ...(messages && messages.length > 0 ? { messages } : {}),
  };
}

/** Helpers inherit the project's .mcp.json; inside a helper worktree the server must stay silent. */
export function shouldRefuse(env: NodeJS.ProcessEnv): boolean {
  return !!env.HARNESS_WORKTREE;
}

export function createServer(
  repoRoot: string,
  opts: JobManagerOptions & {
    /** Where the compiled modules live. */ codeDir?: string;
    /** How often to check unfinished jobs without a tool call; defaults to 30 s. */ heartbeatMs?: number;
  } = {},
): McpServer {
  const jobs = new JobManager(repoRoot, opts);
  // Best-effort stale cleanup once per server startup, deferred so creating/connecting the server is not
  // blocked; errors are swallowed (the deferred callback is fire-and-forget).
  try {
    setImmediate(() => {
      try { void jobs.pruneStale().catch(() => {}); } catch { /* best effort */ }
    });
  } catch { /* scheduling failed: ignore */ }
  const codeDir = opts.codeDir ?? dirname(fileURLToPath(import.meta.url));
  const startedWith = codeFingerprint(codeDir);
  const staleNote = () => codeFingerprint(codeDir) === startedWith ? {} : {
    stale: "The harness was rebuilt after this server started, so it still runs the old code. "
      + "Ask the user to reconnect it (in Claude Code: /mcp, harness, Reconnect).",
  };
  const server = new McpServer({ name: "harness", version: VERSION });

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
  const messageViews = (job: Job) =>
    listMessages(join(jobsDir(repoRoot), job.id)).map((m) => ({
      from: m.from,
      label: messageLabel(m, job.state),
      text: m.text.length > MESSAGE_PREVIEW_CHARS ? m.text.slice(0, MESSAGE_PREVIEW_CHARS) : m.text,
    }));
  const view = (job: Job, queue?: Map<string, number>, withActivity = false, withMessages = false) => {
    const currentActivity = withActivity && job.state === "running"
      ? readCurrentActivity(join(jobsDir(repoRoot), job.id), job.streamStartOffset)
      : undefined;
    return compactJob(
      job, jobs.blockedBy(job), queue?.get(job.id), currentActivity,
      withMessages ? messageViews(job) : undefined,
    );
  };
  const runWith = <A>(fn: (a: A, meta?: unknown) => object | Promise<object>) =>
    (a: A, extra?: { _meta?: unknown }) => run(() => fn(a, extra?._meta))();

  // The orchestrator no longer polls, so nothing else would notice a crashed runner or restart a stuck queue.
  let heartbeat: NodeJS.Timeout | undefined;
  const watchUnfinished = () => {
    if (heartbeat !== undefined) return;
    heartbeat = setInterval(() => {
      let unfinished = false;
      try {
        if (existsSync(jobsDir(repoRoot))) {
          jobs.tickIfFree();
          unfinished = jobs.listJobs().some((j) => j.state === "queued" || j.state === "running");
        }
      } catch { unfinished = true; /* try again next time */ }
      if (!unfinished) {
        clearInterval(heartbeat);
        heartbeat = undefined;
      }
    }, opts.heartbeatMs ?? 30_000);
    heartbeat.unref();
  };
  /** Remember who to wake when the job ends. `wake: true` tells a Codex caller that it will be woken. */
  const wakeCaller = (jobId: string, meta: unknown): { wake?: true } => {
    const thread = codexThread(meta);
    watchUnfinished();
    // The job is already started: failing to note its session must not look like a failed call.
    try {
      const { state } = jobs.setCodexThread(jobId, thread);
      return thread !== undefined && (state === "queued" || state === "running") ? { wake: true } : {};
    } catch {
      return {};
    }
  };

  server.registerTool(
    "dispatch",
    {
      description:
        "Start a helper on a task. Returns IMMEDIATELY with a jobId; the helper (a headless Claude Code on the role's " +
        "configured model) runs in the background in its own isolated git worktree and branch, so it never touches your " +
        "working tree. Dispatch several independent tasks to run them in parallel (extra jobs queue past maxParallel). " +
        "Next: end your turn if you will be woken when the job ends (in Codex the reply then has `wake: true`; in Claude Code the " +
        "orchestrate skill must be loaded), otherwise call `wait`. Then call `result`, and READ the changes with `diff` before calling `merge`. " +
        "Give the helper a self-contained task; it cannot see this conversation. " +
        "`goal` is an optional one-sentence reason the helper is started (what it is for); it is stored with the job and shown on `harness watch`. " +
        "`role` must be one of the roles in .harness/config.yaml; `baseRef` defaults to HEAD. " +
        "Use `dependsOn` when task B needs task A's output (e.g. B writes tests against the API A is building): " +
        "B stays queued until A is done, then starts with A's commits merged into its branch; `result` and `diff` for B show only B's own work, so review A through A's own job. " +
        "Set `dependsOnMode: 'merged'` when the dependent must build on what is really on the main branch: you must `merge` the dependencies yourself, the dependent stays queued (and listed in `blockedBy`) meanwhile, and it then starts from the current main HEAD. " +
        "Dependent jobs run sequentially, so leave `dependsOn` out for independent work. " +
        "The reply carries `queuePosition` (1 = starts next) when the job is queued, or `blockedBy` (the dependencies it waits on). " +
        "Helpers run at effort high by default; use \"max\" for more demanding tasks (design, hard debugging, changes across many modules).",
      inputSchema: {
        role: z.string().describe("Role name from .harness/config.yaml, e.g. 'coder'."),
        task: z.string().describe("Complete, self-contained instructions for the helper."),
        goal: z.string().optional().describe(
          "One sentence: why this helper is started / what the overall goal is. Shown on `harness watch`.",
        ),
        baseRef: z.string().optional().describe("Git ref to branch the worktree from. Default HEAD."),
        effort: z.enum(["high", "max"]).optional().describe(
          "Helper reasoning effort: 'high' or 'max'. Omit to use the role's effort, else the profile's, else 'high'.",
        ),
        dependsOn: z.array(z.string()).max(5).optional().describe(
          "Up to 5 job ids (not failed or cancelled) whose work this job needs. It waits for them to be done, " +
          "then their branches are merged into its own before it starts; if one fails or is cancelled, this job fails.",
        ),
        dependsOnMode: z.enum(["done", "merged"]).optional().describe(
          "When the job may start relative to `dependsOn` (default 'done'; requires dependsOn): " +
          "'done' waits until each dependency is done or merged and merges their branches into its own; " +
          "'merged' waits until each dependency is merged into the main branch, then brings the job's branch up to the current main HEAD. " +
          "Use 'merged' when the dependent must build on what is really on the main branch; you must merge the dependencies yourself, the dependent stays queued meanwhile.",
        ),
      },
    },
    runWith(async (a: {
      role: string; task: string; baseRef?: string; dependsOn?: string[]; dependsOnMode?: "done" | "merged";
      effort?: "high" | "max"; goal?: string;
    }, meta) => {
      const r = await jobs.dispatch(a);
      return { ...r, ...wakeCaller(r.jobId, meta) };
    }),
  );

  server.registerTool(
    "followUp",
    {
      description:
        "Continue a done or failed job by resuming (--resume) its helper session in the same worktree and branch; faster and cheaper " +
        "than a fresh helper because the model keeps its context. Use this to fix review feedback or a failed verification gate. " +
        "Only works when the job recorded a session id and its worktree still exists (not merged/cleaned). " +
        "Next: as after `dispatch`, end your turn if you will be woken, otherwise call `wait`; then `result`. Merge only after reading the updated diff. " +
        "Helpers run at effort high by default; use \"max\" for more demanding tasks (design, hard debugging, changes across many modules).",
      inputSchema: {
        jobId: z.string().describe("Job id of a done or failed job to resume."),
        task: z.string().describe("Follow-up instructions for the same helper session."),
        effort: z.enum(["high", "max"]).optional().describe(
          "Optional reasoning effort ('high' or 'max') for this and later runs; omit to keep the job's recorded effort.",
        ),
      },
    },
    runWith(async (a: { jobId: string; task: string; effort?: "high" | "max" }, meta) => {
      const r = await jobs.followUp(a.jobId, a.task, a.effort);
      return { ...r, ...wakeCaller(r.jobId, meta) };
    }),
  );

  server.registerTool(
    "peek",
    {
      description:
        "Read inside a helper's transcript, read-only: its text, tool calls, shortened tool results and the messages it " +
        "was sent, oldest first, with a `cursor` marker. Does not start, tick or change any job. " +
        "Returns `text`, `cursor` and `pending` (messages not yet read by the helper; each text cut to 200 chars). " +
        "Without `since` it returns the newest page that fits and `earlier` (how many older entries were left out); " +
        "pass the returned `cursor` back as `since`: when `since` is passed back, peek returns only new entries without " +
        "skipping any, and `remaining` says how many newer entries did not fit. Use it to check a long or quiet helper " +
        "before cancelling it; `message` redirects it without losing the work in progress.",
      inputSchema: {
        jobId: z.string().describe("Job id."),
        since: z.string().optional().describe(
          "Cursor returned by a previous `peek`; returns only entries after it (non-negative integer string).",
        ),
        maxChars: z.number().int().min(1).optional().describe("Maximum characters returned. Default 8000."),
      },
    },
    runWith(async (a: { jobId: string; since?: string; maxChars?: number }) =>
      jobs.peek(a.jobId, { since: a.since, maxChars: a.maxChars })),
  );

  server.registerTool(
    "message",
    {
      description:
        "Send a message from the orchestrator to a helper. It is saved in the job's inbox and delivered to the helper's " +
        "input: a running helper reads it after its current tool call returns; a queued helper receives it after its task " +
        "starts; a finished (done/failed) or stopped helper is restarted in the same session and worktree with the message. " +
        "Returns `ok:true` with the `messageId`, the job `state` and `delivery` (queued, interrupting, restarted, waiting_for_slot, " +
        "waiting_for_keys, with_task). A refusal (e.g. merged, cleaned up, never started, wrong worktree) is a normal result " +
        "with `ok:false` and a `reason`/`hint`, not a tool error. Blank or oversized text fails with code BAD_MESSAGE. " +
        "Set `interrupt: true` to cut off the helper's current step (a running command is cancelled, a long thought is cut short) " +
        "while keeping its session and work, so the message is read at once; it applies only to a running helper. " +
        "Recipients can be any job; the user can also message helpers from `harness watch`.",
      inputSchema: {
        jobId: z.string().describe("Job id."),
        text: z.string().describe("Message text for the helper (non-blank, at most 20000 characters)."),
        interrupt: z.boolean().optional().describe(
          "For a running helper: cut off its current step (a running command is cancelled, a long thought is cut short) " +
          "so the message is read at once, while keeping its session and work. Queued or finished jobs ignore it.",
        ),
      },
    },
    runWith(async (a: { jobId: string; text: string; interrupt?: boolean }, meta) => {
      const r = await jobs.message(a.jobId, "orchestrator", a.text, { interrupt: a.interrupt === true });
      if (!r.ok) return r;
      // A message to an unfinished job from another host leaves the session that started it in charge.
      return r.restarted === true || codexThread(meta) !== undefined ? { ...r, ...wakeCaller(a.jobId, meta) } : r;
    }),
  );

  server.registerTool(
    "status",
    {
      description:
        "Show the state (queued, running, done, failed, cancelled, merged) of one job, or of all jobs when jobId is omitted. " +
        "Queued jobs carry a `queuePosition` (1 = starts next). `totals` sums job states, tokens and known cost over the listed jobs. " +
        "Each running job carries `currentActivity`: the last up to 5 helper tool actions, oldest first (e.g. 'Edit src/foo.ts', " +
        "'Bash npm test'), omitted when its stream log is unavailable. " +
        "Without jobId, optionally filter by `state` (one of queued, running, done, failed, cancelled, merged) " +
        "and/or limit to the `limit` newest jobs by createdAt, newest first (1-200). " +
        "When filtering or limiting hides jobs the response also carries `total` (jobs before filtering) and `shown` (jobs listed). " +
        "Both are ignored when jobId is given. " +
        "Each job also carries `messages` ([{from, label, text}], text cut to 200 chars) when messages were sent to it. " +
        "Returns immediately. Do not call it in a loop to wait for jobs (see `dispatch`).",
      inputSchema: {
        jobId: z.string().optional().describe("A single job id; omit for all jobs."),
        state: z.enum(["queued", "running", "done", "failed", "cancelled", "merged"]).optional().describe(
          "Only list jobs in this state. Ignored when jobId is given.",
        ),
        limit: z.number().int().min(1).max(200).optional().describe(
          "Only list the newest N jobs by createdAt, newest first (1-200). Ignored when jobId is given.",
        ),
      },
    },
    runWith(async (a: { jobId?: string; state?: JobState; limit?: number }) => {
      const all = jobs.status(a.jobId);
      let list = all;
      if (a.jobId === undefined) {
        if (a.state !== undefined) list = list.filter((j) => j.state === a.state);
        if (a.limit !== undefined) {
          list = [...list]
            .sort((x, y) => Date.parse(y.createdAt) - Date.parse(x.createdAt) || y.id.localeCompare(x.id))
            .slice(0, a.limit);
        }
      }
      const queue = jobs.queuePositions();
      const hidden = a.jobId === undefined && list.length < all.length;
      return {
        jobs: list.map((j) => view(j, queue, true, true)),
        totals: jobTotals(list),
        ...(hidden ? { total: all.length, shown: list.length } : {}),
      };
    }),
  );

  server.registerTool(
    "wait",
    {
      description:
        "Block until all the given jobs reach a final state or timeoutSec elapses (default 300, max 600). " +
        "Not needed when you are woken as jobs end (see `dispatch`). " +
        "Returns the jobs, `timedOut`, `anyFailed` (whether any watched job is in state failed) and `stalled` " +
        "(ids of running jobs with lastActivityAt older than helper.stallMinutes); if timedOut is true the jobs are still running, so call `wait` again. " +
        "Set `returnOnProblem: true` to return as soon as any watched job has failed or looks stalled instead of waiting for all jobs: " +
        "the response then carries `earlyReturn` ('failed' or 'stalled', also 'failed' when every watched job is already final and one failed) and timedOut is false; with the default false the wait blocks until all jobs are final or timeout. " +
        "Each running job also carries `currentActivity` (last up to 5 helper tool actions, oldest first; omitted when unavailable). " +
        "Each job also carries `messages` ([{from, label, text}], text cut to 200 chars) when messages were sent to it. " +
        "Each job carries `lastActivityAt`; on a running job that is far in the past, the helper is probably stalled: `cancel` it and `followUp` or re-dispatch. " +
        "After they finish, call `result` for each job.",
      inputSchema: {
        jobIds: z.array(z.string()).min(1).describe("Job ids returned by dispatch."),
        timeoutSec: z.number().int().min(1).max(600).default(300).describe("Seconds to wait, 1-600."),
        returnOnProblem: z.boolean().default(false).describe(
          "Return as soon as any watched job has failed or looks stalled (running with lastActivityAt older than helper.stallMinutes). Default false.",
        ),
      },
    },
    runWith(async (a: { jobIds: string[]; timeoutSec: number; returnOnProblem?: boolean }) => {
      const r = await jobs.wait(a.jobIds, a.timeoutSec, { returnOnProblem: a.returnOnProblem === true });
      const queue = jobs.queuePositions();
      return {
        jobs: r.jobs.map((j) => view(j, queue, true, true)),
        timedOut: r.timedOut,
        anyFailed: r.anyFailed,
        stalled: r.stalled,
        ...(r.earlyReturn !== undefined ? { earlyReturn: r.earlyReturn } : {}),
      };
    }),
  );

  server.registerTool(
    "result",
    {
      description:
        "Get a finished job's summary, cost, verification result (from the configured `verify`, or from the repo's own test command, which the harness finds and tries by itself: `job.testNote` says what that gave, and a state other than `passes` means the job was not checked by tests; `verification.runs: 2` with `ok: true` means it passed only on a second run, with the first failure in `verification.firstFailure`), a diff stat, the commits and a ready `diffCommand`. " +
        "For a done job it also returns `mergeCheck` ({clean, conflicts, against}): a prediction of whether merging it into the current tree would conflict textually (clean does NOT mean the tests still pass; see `merge` dryRun with verify). " +
        "`against` is the short sha of the HEAD it was computed for: it goes stale when the main branch moves, so re-run `result` or `merge` dryRun right before merging. " +
        "and `overlaps` ([{jobId, state, files}]): other done or running jobs that changed some of the same files; use it to choose the merge order and expect conflicts, together with `merge` dryRun. " +
        "For a job with `dependsOn`, diffStat/commits/diffCommand cover only its own work and the dependencies' commits are listed as `inheritedCommits`; a branch that has since merged newer main history is measured from the merge-base, so it shows only its own work. " +
        "For a findings-enabled role (read-only roles by default) it also returns top-level `findings` ({verdict, items: [{severity, title, file?, line?, detail, suggestion?}], truncated?}) or `findingsError` when the helper's final message had no parseable findings block; a read-only role returns `readOnly: true` and a `note` (no commits expected). " +
        "`job.task` is cut to the same short preview as `status`/`wait`, and when `findings` are returned `job.summary` omits the duplicated fenced json findings block. " +
        "READ the actual changes with `diff` before calling `merge`; never merge on the summary alone. A failed job reports its error here. " +
        "When messages were sent to the job, `job.messages` lists them ([{from, label, text}], text cut to 200 chars).",
      inputSchema: { jobId: z.string().describe("Job id.") },
    },
    runWith(async (a: { jobId: string }) => {
      const r = jobs.result(a.jobId);
      const messages = messageViews(r.job);
      const summary = r.findings !== undefined && r.job.summary !== undefined
        ? stripFindingsBlock(r.job.summary)
        : r.job.summary;
      return {
        ...r,
        job: {
          ...r.job,
          task: taskPreview(r.job.task),
          ...(r.job.goal !== undefined ? { goal: r.job.goal } : {}),
          ...(summary !== undefined ? { summary } : {}),
          ...(messages.length > 0 ? { messages } : {}),
        },
      };
    }),
  );

  server.registerTool(
    "diff",
    {
      description:
        "Read a job's changes: the name-status file list and the unified patch of `<baseRef>...harness/<jobId>`. " +
        "For a job with `dependsOn` this is only its own work (`baseRef` is the point after its dependencies were merged in, and `inheritedFrom` lists them): review each dependency through its own job. " +
        "Works for any job whose branch still exists, including merged jobs whose worktree is gone. " +
        "A dependent job that has not started yet returns an empty diff with a hint, because its worktree and branch are created when it starts. " +
        "The patch is cut at maxChars (default 60000) with `truncated` and `totalChars` set; use `path` to read one file or directory at a time. " +
        "Read this before `merge`.",
      inputSchema: {
        jobId: z.string().describe("Job id."),
        maxChars: z.number().int().min(1).optional().describe("Maximum patch characters returned. Default 60000."),
        path: z.string().optional().describe("Limit the diff to this path (file or directory) relative to the repo root."),
      },
    },
    runWith(async (a: { jobId: string; maxChars?: number; path?: string }) =>
      jobs.diff(a.jobId, { maxChars: a.maxChars, path: a.path })),
  );

  server.registerTool(
    "merge",
    {
      description:
        "Merge a reviewed, done job's branch into the main working tree (strategy 'merge' or 'squash'). " +
        "Only call after reading the changes with `diff`. Merging a job that has `dependsOn` also integrates its dependencies' commits (their jobs are then marked merged), so review ALL of their diffs first (each through its own job: the dependent's diff shows only its own work), and prefer strategy 'merge' for it (a squash leaves the dependency jobs unmerged). " +
        "Pass dryRun=true to only predict the outcome: it applies the same NOT_DONE/DIRTY checks, " +
        "merges nothing and returns {ok:true, dryRun:true, merged:false, clean, conflicts}; `clean` only means no textual conflicts, it is not a test result. " +
        "Add verify=true to a dryRun to also run the project's verify command on the predicted merge result in a throwaway worktree (nothing is merged): " +
        "`verified:false` then means these changes break each other even though they merge cleanly, so do not merge them as they are. This takes up to verify.timeoutMinutes. " +
        "The merge may be REFUSED; a refusal is a normal result with ok=false, not an error: " +
        "reason DIRTY means the main working tree has uncommitted changes (commit or stash them, then retry); " +
        "WORKTREE_DIRTY means the helper left uncommitted changes in its worktree; " +
        "CONFLICT means the branch conflicts with the current tree (the conflicting files are listed; the tree is left clean, so resolve by dispatching a follow-up task or merging by hand); " +
        "NOT_DONE means the job has not finished successfully; " +
        "UNDELIVERED_MESSAGE means the job has a waiting message the helper has not received yet (followUp delivers it). " +
        "On success returns `merged:true` and the merge commit. When `verify` is configured (verify.preMerge, default true) a real merge first runs the verify command on the predicted merge result in a throwaway worktree, so the call can take up to verify.timeoutMinutes. " +
        "If it fails the merge is REFUSED with reason VERIFY_FAILED (plus `verification` and a `hint`): nothing was merged, the job stays done, fix it with followUp. If it passes the merge proceeds and `verified:true`. " +
        "With verify.preMerge false the command runs on the merged result after merging instead (verify.postMerge); `verified:false` then means the merge is still in place (ok stays true): the job is merged, so followUp is unavailable; dispatch a new job to fix forward or call `revert`. " +
        "`verified` mirrors `verification.ok` (absent when no verification ran). " +
        "`testNote` means the tests the harness found already fail on the main branch without this job, so they did not decide: tell the user to repair the main branch. " +
        "`verification.runs: 2` with `ok: true` (only with verify.secondRun) means the command failed once and then passed on the same code: tell the user which test is unreliable (see `verification.firstFailure`).",
      inputSchema: {
        jobId: z.string().describe("Job id."),
        strategy: z.enum(["merge", "squash"]).default("merge").describe("How to integrate the branch."),
        dryRun: z.boolean().optional().describe("Predict conflicts only; change nothing."),
        verify: z.boolean().optional().describe("With dryRun: also run the verify command on the predicted merge result."),
      },
    },
    runWith(async (a: { jobId: string; strategy: "merge" | "squash"; dryRun?: boolean; verify?: boolean }) =>
      jobs.merge(a.jobId, a.strategy, { dryRun: a.dryRun, verify: a.verify })),
  );

  server.registerTool(
    "revert",
    {
      description:
        "Undo a merged job with `git revert` on the current branch. This is a normal new commit; nothing is rewritten. " +
        "Refusals are normal results with ok=false and a reason: NOT_MERGED, ALREADY_REVERTED, " +
        "NO_MERGE_COMMIT (the job was closed without its own merge commit: revert by hand), NOT_IN_HEAD (the merge commit is not in the current branch), " +
        "DIRTY (commit or stash tracked changes first), CONFLICT (later changes overlap; the tree is left unchanged). " +
        "To re-land the work later, dispatch a new job with `baseRef: harness/<jobId>` after reverting the revert (`git revert <revertCommit>`), or cherry-pick by hand.",
      inputSchema: { jobId: z.string().describe("Job id of a merged job.") },
    },
    runWith(async (a: { jobId: string }) => jobs.revert(a.jobId)),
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
    "mcpList",
    {
      description:
        "List helper MCP servers configured in .harness/config.yaml: name, command and args, roles (all roles when unscoped), " +
        "each env key name with set/missing and source (store or env; values are never returned), and whether the shared search cache is on. " +
        "Read-only. Changes made with the other mcp tools apply from the next helper launch.",
      inputSchema: {},
    },
    run(() => ({ servers: serverRows(repoRoot, process.env) })),
  );

  server.registerTool(
    "mcpAdd",
    {
      description:
        "Add a helper MCP server to .harness/config.yaml, or replace one with `replace: true`. Pass either a built-in preset " +
        "(`brave`, `context7`) or a custom `command` and `args`. `roles` limits the server to those roles (omit for every role). " +
        "`env` lists environment variable NAMES the server needs (never values). Returns the saved `entry`, `missingKeys` and a `hint`: " +
        "the user must enter missing keys themselves with `harness mcp key set <NAME>` or `harness mcp` (this tool never accepts or " +
        "returns a key value). Add a server only when the user asked for it or the task needs it, and tell the user what was added and " +
        "which keys to set. Changes apply from the next helper launch; running helpers keep what they started with.",
      inputSchema: {
        name: z.string().describe("Server name: lowercase letters, digits, '-' and '_' (not 'harness')."),
        preset: z.string().optional().describe("Built-in preset id: brave or context7."),
        command: z.string().optional().describe("Executable to run (stdio MCP server). Cannot be combined with preset."),
        args: z.array(z.string()).optional().describe("Command arguments (only with command)."),
        env: z.array(z.string()).optional().describe("Environment variable NAMES the server needs; values are never passed here."),
        roles: z.array(z.string()).optional().describe("Roles that get this server; omit for every role."),
        cache: z.boolean().optional().describe("Enable the shared search cache for this server."),
        replace: z.boolean().optional().describe("Overwrite an existing server with this name."),
      },
    },
    runWith(async (a: {
      name: string; preset?: string; command?: string; args?: string[]; env?: string[];
      roles?: string[]; cache?: boolean; replace?: boolean;
    }) => {
      if (a.command === undefined && a.preset === undefined && a.args !== undefined) {
        throw new HarnessError("BAD_ARGS", "Pass a preset or a command with args.");
      }
      const { entry } = buildAddEntry({
        preset: a.preset,
        command: a.command,
        args: a.args,
        env: a.env,
        roles: a.roles,
        cache: a.cache,
      });
      upsertServer(repoRoot, a.name, entry, { replace: a.replace === true });
      const missingKeys = keyStatus(entry.env ?? [], process.env)
        .filter((k) => !k.set)
        .map((k) => k.name);
      const hint =
        missingKeys.length === 0
          ? "Saved. Changes apply from the next helper launch."
          : `Saved. The user must enter the missing key value${missingKeys.length === 1 ? "" : "s"} themselves by running ` +
            `${missingKeys.map((k) => `\`harness mcp key set ${k}\``).join(", ")} (or open \`harness mcp\`); ` +
            "no tool can set or read a key value. Changes apply from the next helper launch.";
      return { entry, missingKeys, hint };
    }),
  );

  server.registerTool(
    "mcpRemove",
    {
      description:
        "Remove a helper MCP server from .harness/config.yaml. Stored keys stay in the harness key store (other servers may use them). " +
        "Changes apply from the next helper launch; running helpers keep what they started with.",
      inputSchema: { name: z.string().describe("MCP server name.") },
    },
    runWith(async (a: { name: string }) => {
      removeServer(repoRoot, a.name);
      return { removed: a.name, hint: "Changes apply from the next helper launch." };
    }),
  );

  server.registerTool(
    "mcpRoles",
    {
      description:
        "Set which roles get a helper MCP server. Omit `roles` (or pass an empty list) for every role; roles must be configured in " +
        ".harness/config.yaml. Changes apply from the next helper launch; running helpers keep what they started with.",
      inputSchema: {
        name: z.string().describe("MCP server name."),
        roles: z.array(z.string()).optional().describe("Roles that get this server; omit for every role."),
      },
    },
    runWith(async (a: { name: string; roles?: string[] }) => {
      const roles = a.roles === undefined || a.roles.length === 0 ? undefined : [...a.roles];
      setServerRoles(repoRoot, a.name, roles);
      return {
        name: a.name,
        roles: roles ?? null,
        rolesText: roles && roles.length > 0 ? roles.join(", ") : "all roles",
        hint: "Changes apply from the next helper launch.",
      };
    }),
  );

  server.registerTool(
    "mcpTest",
    {
      description:
        "Test a configured helper MCP server: start it with the stored keys, initialize, list its tools and stop it (up to 60 s; npx may " +
        "download first). Returns {ok:true, tools, ms} or {ok:false, stage, message, stderrTail, missing?}. Read-only; never returns key values.",
      inputSchema: { name: z.string().describe("MCP server name.") },
    },
    runWith(async (a: { name: string }) => {
      const found = listServers(repoRoot).find((s) => s.name === a.name);
      if (!found) throw new HarnessError("NOT_FOUND", `MCP server '${a.name}' not found.`);
      const cfg = loadConfig(repoRoot);
      const baseEnv = launchEnv(cfg.helper, process.env);
      const result = await probeServer(found.entry, baseEnv, { cwd: repoRoot });
      return result;
    }),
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
