---
name: orchestrate
description: Use when planning coding work that can be split into independent tasks and parallelised across headless helper agents via the harness MCP tools (dispatch, followUp, status, wait, result, diff, merge, revert, cancel, peek, message, get_mode, mcpList, mcpAdd, mcpRemove, mcpRoles, mcpTest).
hooks:
  PostToolUse:
    - matcher: "mcp__harness__(dispatch|followUp|message)"
      hooks:
        - type: command
          command: "exec harness-wake-hook"
          asyncRewake: true
          timeout: 21600
---

# Orchestrating work with TunedHarness helpers

You coordinate; helpers run in isolated git worktrees on branches `harness/<jobId>`.

## Plan

- Break the work into tasks that are independent: no task needs another's output,
  and tasks touch different files where possible.
- If task B needs task A's output, dispatch B with `dependsOn: [<A's jobId>]` rather than
  waiting and re-dispatching with `baseRef`: B stays queued until A is done, then starts with A's
  commits merged in. Dependents run sequentially, so use it only where the output is needed.
  `result` and `diff` for B show only B's own work (A's commits appear as `inheritedCommits`),
  but merging B also merges A, so review A's diff through A's own job. With two or more
  dependencies and `verify` configured, B fails fast (`dependencies do not pass verify together`)
  if A and the others break each other, before a helper is started; fix that, then re-dispatch B.
  `dispatch` returns `queuePosition` or `blockedBy` when the job could not start at once.
  Prefer `dependsOnMode: "merged"` when B must build on what is really on the main branch (for
  example A may still be revised, superseded or squash-merged): B then stays queued and listed in
  `blockedBy` until you have merged A yourself, and starts from the current main HEAD instead of
  merging A's branch.
- Do small things yourself. Dispatch only work that is large enough to be worth a helper.
- Helpers run at effort high by default; use "max" for more demanding tasks (design, hard debugging, changes across many modules).
- Give each helper a self-contained task: goal, relevant files, constraints, how to verify.
  Helpers do not see this conversation.
- Helpers' shell commands have no network by default, so do not give them tasks that need it
  (installing dependencies, calling online services); do those yourself. They can read the web
  with WebFetch unless the config turns that off, and search it with the search tools of any
  `helper.mcpServers` entry (for example `mcp__brave__*`); the built-in WebSearch does not work
  on non-Anthropic backends and is disallowed there.

## Roles

The roles below are the usual ones. Roles are whatever `.harness/config.yaml` defines; a dispatch error lists them.

- `explorer`: reading, searching, summarising code. Read-only questions.
- `coder`: making changes in a worktree.
- `reviewer`: a second look at a branch or diff.
- A role with `readOnly: true` cannot edit files or write via Bash; it only reports findings.
  For a read-only (or `findings: true`) role, `result` carries structured `findings`
  (`{verdict, items: [{severity, title, file?, line?, detail, suggestion?}]}`) and for a
  read-only role `readOnly: true` with a `note` explaining that no commits are expected.
  Read `findings`, rank them by severity, and act on `critical` and `high` first;
  `findingsError` means the helper's final message had no parseable findings block (fall back
  to its prose `summary`).
- If a role has `instructions` in `.harness/config.yaml`, follow them; they are appended to the helper's brief.

Use `get_mode` to check the current mode.
In supervised mode, present your plan and wait for the user's go-ahead
before the first dispatch. In autonomous mode you may proceed directly.

## Run

If the harness tools are not loaded (only listed as deferred tools), load them with the host's tool search first, e.g. in Claude Code `ToolSearch` with `select:mcp__harness__dispatch,mcp__harness__followUp,mcp__harness__status,mcp__harness__wait,mcp__harness__result,mcp__harness__diff,mcp__harness__merge,mcp__harness__revert,mcp__harness__cancel,mcp__harness__peek,mcp__harness__message,mcp__harness__get_mode,mcp__harness__mcpList,mcp__harness__mcpAdd,mcp__harness__mcpRemove,mcp__harness__mcpRoles,mcp__harness__mcpTest`.

1. `dispatch` every independent task first (they run in parallel, up to the configured limit). After the first dispatch, mention to the user that `harness watch` in a terminal panel beside the chat shows live helper activity.
2. Then stop: tell the user in one sentence what is running and end your turn. Do not call `wait` and do
   not poll `status`. When a job is done, failed or stopped by the user, a message starting with
   `[TunedHarness]` wakes you; it names the job. Handle that job (step 3), then end your turn again if
   others are still running: each job wakes you separately. If `wait` or `status` already showed you
   that job's result, do not repeat the work.
   - Claude Code: this works while this skill is loaded. Load this skill before the first `dispatch`.
     After a closed session is reopened, load it again and call `status` once: jobs that were running
     when it closed do not wake you, so use `wait` for those.
   - Codex: it works when the reply to `dispatch`, `followUp` or `message` has `wake: true`.
   - Anywhere else, and in one-off runs (`claude -p`, `codex exec`), call `wait` with `timeoutSec: 600`
     and `returnOnProblem: true`, and again with the unfinished ids while `timedOut` is true.
   You can look at any time: `status` shows every job (queued jobs show `queuePosition`; `totals` sums
   states, tokens and cost; running jobs carry `currentActivity`, the last up to 5 helper tool actions,
   oldest first), and `peek` shows one helper's transcript.
3. Call `result` for each finished job: summary, diff stat, commits, verification result, run
   telemetry, structured `findings`/`findingsError` for read-only or findings-enabled roles and,
   for a `done` job, `mergeCheck` (`{clean, conflicts}`: would it conflict with the
   current tree) and `overlaps` (other done or running jobs that changed the same files, with the
   shared files: use it to choose the merge order and expect conflicts, and combine it with
   `merge` `dryRun`). `mergeCheck.against` is the HEAD it was computed for and goes stale when
   main moves: re-run `result` or `merge` `dryRun` right before merging. Read the actual changes with `diff` (`path` and `maxChars` narrow it; it also works
   after the worktree is gone), not just the summary. When a reviewer/explorer returns `findings`,
   rank them by severity and act on `critical` and `high` first; a read-only job's `noChanges` and
   empty `diffStat` are expected (see its `note`).
4. Only then `merge`. Never merge a job whose diff you have not read. `merge` with `dryRun: true`
   predicts textual conflicts and changes nothing; `clean` is not a test result. Add `verify: true` to
   the dry run to also run the project's verify command on the predicted merge result, which catches
   jobs that merge cleanly but break each other (`verified: false`: do not merge them as they are).
   A real `merge` returns `merged: true` and, when verification ran, `verified`. With `verify`
   configured it first verifies the predicted merge result: a `VERIFY_FAILED` refusal merged
   nothing and the job is still `done`, so fix it with `followUp` and merge again.
5. If a result is weak, wrong or incomplete, do not patch around it. If the job is `done` or
   `failed` and its worktree still exists, call `followUp` with the jobId and sharp
   instructions: it resumes the same helper session and worktree (faster, keeps context).
   If `followUp` is unavailable (job merged/cleaned, or no session id), dispatch a new coder
   with `baseRef: "harness/<jobId>"` and sharper instructions naming what was missing.
   A job failed by the configured `verify.command` includes the failing output in
   `result.error`; fix it with `followUp` on that job.
6. If `result` or `merge` reports `noChanges: true`, the helper committed nothing new;
   check the job's summary and do not expect a merge commit. (A dependent with `noChanges` but
   `inheritedCommits` still merges its dependencies' work.)
7. With `verify.command` configured, each branch was verified before it could be `done`, and `merge`
   runs the command again on the predicted merge result before merging (it can take up to
   `verify.timeoutMinutes`); a failure is refused as `VERIFY_FAILED` and nothing lands. Passing
   results are cached by command + git tree, so a clean tree already verified (e.g. by the helper
   job or a dry run) returns `cached: true` without re-running (`verify.cache: false` disables
   this). (With `verify.preMerge: false` it runs after the merge instead: if `verification.ok` is
   false the merge is in place and the job is merged, so `followUp` is unavailable; dispatch a new
   coder job to fix forward, or call `revert`.) After merging, run the project's tests yourself and
   check they pass. With `verify.secondRun: true` a failed check is run once more on the same code: a job
   whose `status`/`wait` shows `gate: "passed on the second gate run"` is usable, but tell the user which
   test failed first (`verification.firstFailure` in `result`), since that test is unreliable.
8. `revert` undoes a merged job with a new `git revert` commit; it refuses with a `reason` when it
   cannot (not merged, already reverted, no merge commit, not in HEAD, dirty tree, conflict).
   To land that work again, dispatch from `baseRef: "harness/<jobId>"` after reverting the revert.
9. Use `cancel` for jobs that are no longer needed.
10. A running job whose `lastActivityAt` (in `status`/`wait`) is far in the past may be stalled.
    You do not need to watch for this: a stalled job fails by itself and wakes you. If you notice one, `peek` it first: a long test run or a slow model also looks quiet. Helpers are also
    killed automatically after `helper.stallMinutes` of silence. If it is clearly
    stuck, `cancel` it, then `followUp` the job (its leftovers are committed) or re-dispatch the task.
11. If `.harness/config.yaml` sets `notify.command`, the user gets an external notification when a
    job reaches `done`, `failed` or `stalled`; that does not replace reporting the result here.

## Looking inside and messaging

- `peek {jobId}` shows a helper's text, tool calls and shortened results; pass the returned `cursor`
  back as `since` to read only what is new. Use it on a long or quiet job before cancelling, and
  when a result surprises you. It costs you context, so do not poll it for every job.
- When a helper drifts or misses something, `message` it instead of cancelling and re-dispatching:
  it keeps its context and work, and reads the message after its current tool call (pass
  `interrupt: true` to a running helper to cut off its current step so it reads the message at once). A message to a
  `done`, `failed` or `cancelled` job restarts it in the same session and worktree. A refusal is a
  normal result (`ok: false`, `reason`, `hint`).
- The user can message and stop helpers from `harness watch`. `status`, `wait` and `result` list a
  job's `messages`; check them when reviewing, because the user may have changed what was asked.
- `merge` refuses `UNDELIVERED_MESSAGE` while a message is still waiting; `followUp` delivers it.

## Giving helpers MCP servers

- Manage helper MCP servers only with the `mcpList`, `mcpAdd`, `mcpRemove`, `mcpRoles` and `mcpTest` tools. Never edit `.harness/` (including `.harness/config.yaml`) or key files yourself.
- Add a server only when the user asked for it or the task clearly needs one. Prefer a built-in preset (`brave`, `context7`) or the user's exact command; use `mcpRoles` when only some roles need it, and `mcpTest` to check it lists its tools before helpers use it.
- Changes apply from the next helper launch; running helpers keep what they started with.
- You cannot set or read key values, and no tool accepts one. `mcpAdd` returns `missingKeys` and a `hint`: tell the user what you added and exactly which keys they must set themselves with `harness mcp key set <NAME>` (or by opening `harness mcp`). Never ask the user to paste a key into chat and never put a key in a config file.

## Rules

- Never edit anything under `.harness/`.
- Never edit host permission files (`.claude/settings*.json`, `.codex/config.toml`).
- The mode (supervised or autonomous) is changed only by the user with `harness mode`;
  you cannot change it.
- If a merge reports CONFLICT, follow its `hint`: dispatch a coder with `baseRef` set to the
  conflicting job's branch (`harness/<jobId>`) and a task to run `git merge <current HEAD sha>`,
  resolve the conflicts so both changes work, run the tests, commit, and then merge that new job.
