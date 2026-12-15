---
name: orchestrate
description: Use when planning coding work that can be split into independent tasks and parallelised across headless helper agents via the harness MCP tools (dispatch, followUp, status, wait, result, merge, cancel, get_mode).
---

# Orchestrating work with TunedHarness helpers

You coordinate; helpers run in isolated git worktrees on branches `harness/<jobId>`.

## Plan

- Break the work into tasks that are independent: no task needs another's output,
  and tasks touch different files where possible.
- If task B needs task A's output, dispatch B with `dependsOn: [<A's jobId>]` rather than
  waiting and re-dispatching with `baseRef`: B stays queued until A is done, then starts with A's
  commits merged in. Dependents run sequentially, so use it only where the output is needed.
  Merging B also merges A, so read A's diff too.
- Do small things yourself. Dispatch only work that is large enough to be worth a helper.
- Give each helper a self-contained task: goal, relevant files, constraints, how to verify.
  Helpers do not see this conversation.
- Helpers' shell commands have no network by default, so do not give them tasks that need it
  (installing dependencies, calling online services); do those yourself. They can read the web
  with WebFetch and WebSearch unless the config turns that off.

## Roles

The roles below are the usual ones. Roles are whatever `.harness/config.yaml` defines; a dispatch error lists them.

- `explorer`: reading, searching, summarising code. Read-only questions.
- `coder`: making changes in a worktree.
- `reviewer`: a second look at a branch or diff.
- A role with `readOnly: true` cannot edit files or write via Bash; it only reports findings.
- If a role has `instructions` in `.harness/config.yaml`, follow them; they are appended to the helper's brief.

Use `get_mode` to check the current mode.
In supervised mode, present your plan and wait for the user's go-ahead
before the first dispatch. In autonomous mode you may proceed directly.

## Run

1. `dispatch` every independent task first (they run in parallel, up to the configured limit).
2. Call `wait` on the job ids; use `status` to check progress (and `logs` via CLI if needed).
3. Call `result` for each finished job. It gives a summary, diff stat, commits, verification
   result and run telemetry only, so read the actual changes with
   `git diff <baseRef>...harness/<jobId>` (baseRef is in the result's job object), or inspect
   the worktree.
4. Only then `merge`. Never merge a job whose diff you have not read.
5. If a result is weak, wrong or incomplete, do not patch around it. If the job is `done` or
   `failed` and its worktree still exists, call `followUp` with the jobId and sharp
   instructions: it resumes the same helper session and worktree (faster, keeps context).
   If `followUp` is unavailable (job merged/cleaned, or no session id), dispatch a new coder
   with `baseRef: "harness/<jobId>"` and sharper instructions naming what was missing.
   A job failed by the configured `verify.command` includes the failing output in
   `result.error`; fix it with `followUp` on that job.
6. If `result` or `merge` reports `noChanges: true`, the helper committed nothing new;
   check the job's summary and do not expect a merge commit.
7. After merging, run the project's tests yourself and check they pass. If
   `.harness/config.yaml` sets `verify.command`, the runner already ran it in a
   sandbox after the helper committed and only `done` jobs can merge, but still
   check anything the diff touched.
8. Use `cancel` for jobs that are no longer needed.
9. A running job whose `lastActivityAt` (in `status`/`wait`) is far in the past is stalled, not
   thinking. Helpers are also killed automatically after `helper.stallMinutes` of silence, but do
   not wait for that: `cancel` it, then `followUp` the job (its leftovers are committed) or
   re-dispatch the task.

## Rules

- Never edit anything under `.harness/`.
- Never edit host permission files (`.claude/settings*.json`, `.codex/config.toml`).
- The mode (supervised or autonomous) is changed only by the user with `harness mode`;
  you cannot change it.
- If a merge reports CONFLICT, follow its `hint`: dispatch a coder with `baseRef` set to the
  conflicting job's branch (`harness/<jobId>`) and a task to run `git merge <current HEAD sha>`,
  resolve the conflicts so both changes work, run the tests, commit, and then merge that new job.
