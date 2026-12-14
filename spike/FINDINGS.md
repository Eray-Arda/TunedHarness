# Task 0 spike findings (claude 2.1.310, OpenCode Go, 2026-12-15)

Verdict: PASS. Headless `claude -p` helpers work on OpenCode Go with an isolated `CLAUDE_CONFIG_DIR`.

## Models tried (each: exit 0, hello.txt committed, task done)
- `glm-5.3` OK (`glm-5.3` is in the live `/inference/go/v1/models` list)
- `kimi-k3` OK
- `minimax-m3` OK
Every stream-json `model` field and `result.modelUsage` key was the Go model id. No request to any `claude-*` model was seen. The stderr line `[claude-code:unrecognized_model] {"model":"glm-5.3"...}` is only a harmless telemetry log.

## Working command
```
ANTHROPIC_AUTH_TOKEN=$OPENCODE_API_KEY CLAUDE_CONFIG_DIR=<fresh empty dir> \
claude -p "<task>" --settings <file> --model <id> --output-format stream-json --verbose \
  --permission-mode bypassPermissions      # stdin </dev/null
```
Settings file (minimum):
```json
{"env":{"ANTHROPIC_BASE_URL":"https://opencode.ai/inference/go/anthropic",
 "ANTHROPIC_DEFAULT_OPUS_MODEL":"<id>","ANTHROPIC_DEFAULT_SONNET_MODEL":"<id>",
 "ANTHROPIC_DEFAULT_HAIKU_MODEL":"<id>","ANTHROPIC_SMALL_FAST_MODEL":"<id>"}}
```

## Surprises (important for the runner)
1. **Inherited env beats settings `env`.** If the parent process has `ANTHROPIC_BASE_URL` set (it was `https://api.anthropic.com` in this host), the helper ignores the settings value, goes to api.anthropic.com and fails with `401 Invalid bearer token`. Unsetting only that variable fixed it. The runner must not rely on settings `env` alone: spawn with a scrubbed environment (PATH, HOME, TERM, TMPDIR plus the helper vars) or at minimum set/override `ANTHROPIC_BASE_URL` in the child's process env. `CLAUDE_CODE_*` host vars did not matter.
2. **No pre-seed needed.** A brand-new empty `CLAUDE_CONFIG_DIR` with `-p --permission-mode bypassPermissions` did not hang on onboarding or trust. Claude Code writes its own `.claude.json` there. So pre-seed JSON is: none (`{}`/nothing). Candidates `hasCompletedOnboarding` and `hasTrustDialogAccepted` were not required.
3. Direct curl to `/inference/go/anthropic/v1/messages` without an `x-opencode-session` header returns 400 `MissingSessionID`; Claude Code requests worked anyway (it sends what is needed).
4. Auth: `Authorization: Bearer` (what `ANTHROPIC_AUTH_TOKEN` produces) is accepted.

## Hook (verified)
```json
{"hooks":{"PreToolUse":[{"matcher":"Write|Edit|NotebookEdit",
  "hooks":[{"type":"command","command":"/abs/path/deny.sh"}]}]}}
```
`deny.sh` reads stdin and prints to stderr then `exit 2` for `*/blocked.txt`. Result under `bypassPermissions`: Write blocked, file not created, the model saw tool_result error `PreToolUse:Write hook error: [<script>]: DENIED by spike hook: blocked.txt is not writable`.
Stdin JSON fields: `session_id, transcript_path, cwd, prompt_id, permission_mode, effort, hook_event_name:"PreToolUse", tool_name, tool_input{file_path,content}, tool_use_id`. `tool_input.file_path` is absolute. (Alternative per docs: exit 0 with JSON `{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"..."}}`.)
Note: hooks run outside the sandbox with full user access, and the Write/Edit tools are not covered by the Bash sandbox, hence the hook is required for them.

## Sandbox (verified, headless works on macOS)
```json
{"sandbox":{"enabled":true,"failIfUnavailable":true,"allowUnsandboxedCommands":false,"autoAllowBashIfSandboxed":true}}
```
Default writes: cwd plus temp dirs (`$TMPDIR`, `/tmp/claude*`). Test with cwd under `$HOME`: `echo x > ../outside.txt` via Bash failed (`operation not permitted: ../outside.txt`, file not created); `echo y > inside.txt` succeeded.
Caveats:
- Test repos under `/private/tmp/claude-*` are inside the sandbox's temp allowance, so `../outside.txt` there was NOT blocked. Confinement tests must use a dir outside temp (e.g. under `$HOME`).
- `git add` and `git commit` inside a `git worktree` (cwd = `<repo>/.harness/worktrees/<id>`) worked under the sandbox, so shared `.git` writes are handled.
- `allowUnsandboxedCommands:false` stops the model retrying outside the sandbox; `failIfUnavailable:true` makes startup fail rather than silently run unsandboxed. Docs state sandboxing is not a hard security boundary.
- Docs: https://code.claude.com/docs/en/sandbox-setup.md and settings-reference.md (`sandbox.*` keys).
