---
name: orchestrate
description: Use when planning coding work that can be split into independent tasks and parallelised across headless helper agents via the harness MCP tools (dispatch, status, wait, result, merge, cancel, get_mode).
---

# Orchestrating work with TunedHarness helpers

You coordinate; helpers run in isolated git worktrees on branches `harness/<jobId>`.

## Plan

- Break the work into tasks that are independent: no task needs another's output,
  and tasks touch different files where possible.
- Do small things yourself. Dispatch only work that is large enough to be worth a helper.
- Give each helper a self-contained task: goal, relevant files, constraints, how to verify.
  Helpers do not see this conversation.

## Roles

The roles below are the usual ones. Roles are whatever `.harness/config.yaml` defines; a dispatch error lists them.

- `explorer`: reading, searching, summarising code. Read-only questions.
- `coder`: making changes in a worktree.
- `reviewer`: a second look at a branch or diff.

Use `get_mode` to check the current mode.
In supervised mode, present your plan and wait for the user's go-ahead
before the first dispatch. In autonomous mode you may proceed directly.

## Run

1. `dispatch` every independent task first (they run in parallel, up to the configured limit).
2. Call `wait` on the job ids; use `status` to check progress.
3. Call `result` for each finished job. It gives a summary and a diff stat only, so read the
   actual changes with `git diff <baseRef>...harness/<jobId>` (baseRef is in the result's job
   object), or inspect the worktree.
4. Only then `merge`. Never merge a job whose diff you have not read.
5. If a result is weak, wrong or incomplete, do not patch around it:
   re-dispatch with sharper instructions that name what was missing.
6. Use `cancel` for jobs that are no longer needed.

## Rules

- Never edit anything under `.harness/`.
- Never edit host permission files (`.claude/settings*.json`, `.codex/config.toml`).
- The mode (supervised or autonomous) is changed only by the user with `harness mode`;
  you cannot change it.
- If a merge reports conflicts, resolve them yourself or re-dispatch against the updated base.
