# Native DeepSeek helpers

TunedHarness selects the agent runtime independently of its inference provider. The default remains Claude Code, and existing profiles continue using their current backend. An opt-in native profile uses DeepSeek Harness's agent loop, prompt assembly, and durable sessions with TunedHarness's worktree, scheduler, message, verification, and merge workflow.

## Installing the optional runtime

Install the pinned runtime alongside your existing TunedHarness installation. It has a separate Node requirement; Claude-only installations still use the existing Node version.

```sh
runtime_dir="${HARNESS_HOME:-$HOME/.harness}/native-runtime"
npm install --prefix "$runtime_dir" --no-audit --no-fund node@24.22.3 @deepseek-ai/dsh@0.3.0-rc.4
```

TunedHarness resolves the installed Node binary and the DeepSeek CLI module under that directory. If you installed them elsewhere, set `HARNESS_DSH_NODE` and `HARNESS_DSH_BIN` to their absolute file paths before starting the orchestrator. The latter points to the DSH package's `lib/bin.js`. The package version is checked before launch.

Run `harness doctor` to check runtime prerequisites and configured credential names.

## Example

Use the existing OpenCode Go key and add a separate profile in project configuration.

```yaml
roles:
  coder: { profile: go-deepseek }
  explorer: { profile: go-native, readOnly: true }
  reviewer: { profile: go-native, readOnly: true, findings: true }
profiles:
  go-deepseek:
    runtime: claude-code
    backend: opencode-go
    model: deepseek-v4.1-flash
  go-native:
    runtime: deepseek-harness
    backend: opencode-go
    model: deepseek-v4.1-flash
    native:
      contextWindow: 1000000
      maxOutputTokens: 49152
```

A native Go job uses the OpenAI-compatible Go route with the same `OPENCODE_API_KEY` as the Claude runtime. It sends a stable per-session `x-opencode-session` header and TunedHarness user agent. An optional direct DeepSeek route uses `backend: deepseek` with an explicit `tokenEnv: DEEPSEEK_API_KEY`; the model ID must exist on that provider.

`contextWindow` and `maxOutputTokens` can also be written at the top level of a profile instead of under `native`; they mean the same. Setting the same limit in both places is rejected by validation. See [Per-model limits](REFERENCE.md#per-model-limits-contextwindow-and-maxoutputtokens) for both runtimes.

The native runtime uses a private, job-owned DeepSeek home that persists until cleanup. A job resumes only with its original runtime/model/provider and compatible role policy. Use a new job to switch runtimes, or restore the previous profile before following up on an existing job. Effort overrides remain available on follow-up.

## Custom servers

A `custom` profile can use this runtime too, for example with a model served on your own network:

```yaml
profiles:
  local-native:
    runtime: deepseek-harness
    backend: custom
    baseUrl: http://192.168.1.10:8080   # server root, as on Claude Code; /v1 is added when missing
    # tokenEnv: LOCAL_LLM_TOKEN         # optional; omit for a server that needs no key (the harness sends "no-key")
    model: my-model
    native:
      contextWindow: 262144          # set this to what the server really accepts
      maxOutputTokens: 32768
      thinkingFormat: qwen           # optional; how to switch thinking on
```

The server must offer streaming OpenAI chat completions with tool calls. The defaults above (1,000,000 context tokens) suit DeepSeek, so set `contextWindow` for any other model. `contextWindow` and `maxOutputTokens` may be set at the top level of the profile instead of under `native`; they mean the same, and setting the same limit in both places is rejected. `tokenEnv` is optional for a custom server that needs no key; otherwise save the key with `harness settings`, because a variable that only a repo config names is [not sent](REFERENCE.md#environment-variables-as-keys). `thinkingFormat` accepts `openai`, `deepseek`, `openrouter`, `together`, `baseten`, `zai`, `qwen`, `chat-template`, `qwen-chat-template`, `string-thinking` or `ant-ling`; when it is unset no thinking switch is sent and the server's default applies. Claude Code uses the Anthropic format on the same `baseUrl`, so one server needs both formats to serve both runtimes.

## Live smoke test

`scripts/smoke-native.mjs` is an opt-in live check against OpenCode Go that drives the built `dist/` modules through `JobManager`. Build first, set a real `OPENCODE_API_KEY`, and provide the pinned runtime either through `HARNESS_DSH_NODE`/`HARNESS_DSH_BIN` or through the managed installation under `${HARNESS_HOME:-$HOME/.harness}/native-runtime`:

```sh
# Using the managed installation
npm run build
OPENCODE_API_KEY=... node scripts/smoke-native.mjs

# Or explicit runtime paths
npm run build
OPENCODE_API_KEY=... \
HARNESS_DSH_NODE=/absolute/path/node \
HARNESS_DSH_BIN=/absolute/path/node_modules/@deepseek-ai/dsh/lib/bin.js \
  node scripts/smoke-native.mjs
```

The script creates a throwaway git repository and an isolated `HARNESS_HOME` under the OS temporary directory and then checks:

1. A **read-only** native helper answers with the random `READ_TOKEN` printed in the scratch `README.md`, records `readOnly: true`, and produces no commits. The scratch read-only role sets `findings: false` so the answer is plain prose.
2. A **writable** native helper creates `smoke-native.txt`, and the runner commits it on the job branch. The same job is resumed with `followUp(..., "max")`: the same session id is kept, `effort` becomes `max`, a second file and `FOLLOWUP_OK <token>` reply are produced, the branch has both commits, and `merge()` places both files on `main`.
3. A separate writable native helper starts a real long sandboxed Bash command (`sleep 180`) that writes a marker file. Once the marker appears, the script sends a live `message(..., { interrupt: true })`; the job ends `done` in the same session with the requested `INTERRUPT_OK <token>` reply, the message is recorded `delivered`, and the command's completion marker is absent.

Scratch output is removed on success only after checking the path is a `harness-native-smoke-*` directory under the OS temp root. Pass `--keep` to keep the scratch directory for inspection; failures also keep its path and print it. Credential values are redacted from all script output and are never written to the scratch config.

Smoke-test limits: it makes live model requests and can take several minutes; it is not part of `npm test` or a package script. It currently covers only the `opencode-go` backend with model `deepseek-v4.1-flash`, `helper.web: false`, no MCP servers, no `verify` command, and a read-only role without findings. It does not test the direct `deepseek` backend, web fetch, MCP tools, findings parsing, benchmark quality, or cost reporting.

## Current limits

- **Runtime pin and platform.** The native runtime is pinned to DeepSeek Harness `0.3.0-rc.4` and requires Node `24.22.3` or `26.13.1+`. It is available on macOS (with `/usr/bin/sandbox-exec`) and Linux (with `bwrap`); other platforms fail before launch. Claude-only installations do not need the runtime or Node version.
- **Providers.** Native profiles support `opencode-go` (using `OPENCODE_API_KEY`), direct `deepseek` (with an explicit `tokenEnv`) and `custom` OpenAI-compatible servers (with `baseUrl`; leave out `tokenEnv` when the server needs no key). The `anthropic` backend is rejected by configuration validation.
- **Policy.** The native shell requires an empty `helper.allowedDomains` list and `helper.allowLocalBinding: false`; profiles that cannot be confined are refused. A configured `helper.maxBudgetUsd` is rejected because subscription spend is not available as a reliable monetary cap. `helper.maxTurns` limits model steps before they run.
- **Tools and confinement.** Native helpers get a restricted workspace tool server: read/glob/grep and sandboxed Bash, plus write/edit only for writable roles. Read-only roles cannot expose write/edit and Bash rejects Git mutations. The shell has no network, can read/write only its worktree (read-only for read-only roles) and a private temp directory, and the sandbox denies it the files holding credentials, the primary checkout and the job runtime config. On Linux it also cannot see other processes; on macOS it can read their environment (see the next item). Approval and host requests from the runtime are rejected. No native team/subagent, background-job, worktree-switch, or arbitrary plugin tools are mounted.
- **macOS: API keys are readable from the shell.** A helper's shell can read the environment of other processes belonging to the same user, including API keys (the native runtime itself, the harness, your own terminals). The sandbox profile cannot prevent this, and the command filter is not a security boundary. Do not use the native runtime on macOS with untrusted code or prompts. This applies to read-only roles too. Linux runs the shell in its own PID namespace and is not affected.
- **macOS: other sandbox gaps.** The profile allows `mach-lookup` without restriction. What this exposes (for example the clipboard or other system services) has not been tested.
- **Tool calls and leftover processes.** Workspace tool calls run one at a time, so a long command delays reads and writes; a queued `bash` call gives up if it has not started within its own timeout. When a call ends, times out or is cancelled, only the command's own process group is killed. On macOS a process that detaches itself (`setsid`) can therefore outlive the call, the timeout, the cancel and the job. It stays sandboxed, but can still write to the worktree until it exits. The one-at-a-time queue does not exclude such a process from racing a file tool: `write_file` and `edit_file` check that the file they opened is the one inside the worktree before writing content, which narrows the race without closing it (an empty file or directory can still be created outside), and `read_file` and `grep` have no such check. Linux ends every process when the command's PID namespace exits.
- **Search.** `grep` matches only the first 10,000 characters of each line and stops with an error after 5 seconds of regular expression execution.
- **Network capabilities.** Role-scoped MCP servers are mounted with explicit credential references and optional caching; TunedHarness's own orchestration MCP server is never mounted in helpers. Optional native public web fetch supports only public IPv4 HTTP(S) URLs on standard ports and is off when `helper.web: false`.
- **Usage and billing.** Native results report provider-supplied input, output, and cache-read tokens when available, with session binding and per-run telemetry reset on resume. Actual Go subscription cost is not inferred, so `costUsd` is omitted. Do not treat list-price dollar estimates as actual spend, and do not configure `maxBudgetUsd` for native profiles.
- **Sessions and resume.** Native sessions are bound to the profile's runtime, provider, model, and read-only policy. Changing any of those makes follow-up fail with a binding mismatch; restore the original binding or dispatch a new job. Changing `contextWindow` or `maxOutputTokens` does not block a resume. Effort `high`/`max` overrides are allowed on follow-up. Native and Claude sessions are not interchangeable, and a new runtime does not inherit the previous session's conversation memory. Native session state lives in a private per-job directory and remains until job cleanup.
- **Prompt and workflow.** Native helpers receive the task as a user message and role guidance as a system prompt. The runner still owns leftover commits for writable roles, verifies read-only integrity, enforces timeouts/stalls/cancellation, parses findings when enabled, and gates merges. Native-specific guidance covers `read_file`, `write_file`, `edit_file`, and `bash` rather than Claude tool names.

## Usage and mixed-runtime comparisons

Runtimes are selected per role in `.harness/config.yaml`, so a single project can mix them—for example a Claude coder with a native read-only explorer/reviewer, or a native coder reviewed by a Claude role. Dispatch, dependencies (both `done` and `merged` modes), diffs, inherited commits, verification, merge, squash, revert, messages, and cleanup keep the same contracts across mixed jobs. Job records carry `runtime` and `effort` as additive metadata; existing Claude jobs and configuration need no migration. A dependent job inherits its dependencies' commits regardless of which runtime produced them, and the merge gate still refuses unexpected changes from read-only jobs.

For a meaningful runtime comparison, pair roles rather than comparing unrelated tasks:

- Give both runtimes the same starting Git revision, model ID, Go account, effort, task text, MCP tools, and verify command. Alternate their order and limit concurrency so shared rate limits do not bias one side.
- Record wall time, turns, input/output/cache-read tokens, verification success, structured findings validity, diff quality (ideally reviewed blind to runtime), and message/resume/interrupt behavior. Native `costUsd` is absent; use OpenCode Go usage/billing or token counts separately and never infer subscription savings from list prices.
- Start with native read-only roles in a scratch or opt-in project, keep Claude profiles as a deliberate fallback, and promote coder roles only after safety/orchestration parity and benchmark results justify the switch. No role default changes automatically.
- When switching an existing job to another runtime or backend, dispatch a new job with a self-contained brief; to continue an old session, restore its original profile binding first. Run `harness doctor` after enabling native profiles to check both runtime installation and credential names without printing values.

## Capability boundary

Native helpers receive the task as a user message and role guidance as a system prompt. They use a restricted workspace tool server with read/search/edit and sandboxed shell capabilities. Read-only roles expose read/search and read-only shell. TunedHarness commits writable leftovers after a successful run. Role-scoped MCP servers and optional public web fetch are separately configured capabilities.

The native runtime uses the pinned SDK protocol over stdio, plus a private inherited IPC channel for cancellation, effort changes and live activity. No native team/subagent tools are mounted. The orchestrator continues using `harness-mcp` for dispatch, dependency scheduling, messages, diff, verification, merge, and revert.

## Validation scope

A live spike confirmed the pinned DeepSeek runtime can initialize, make text requests, execute a stdio MCP tool across multiple model steps, and report token/cache usage through OpenCode Go at high and max effort. The optional native runtime is deliberately profile-selected; the current production defaults are preserved until role-by-role benchmarks justify a switch. `scripts/smoke-native.mjs` provides the reproducible live check described above; run it before enabling native roles in a project, and run the full test suite for orchestration parity.

Reference: [OpenCode Go session requirements](https://opencode.ai/docs/console/go/#where-can-i-use-it) and [DeepSeek Harness SDK protocol](https://github.com/deepseek-ai/deepseek-harness/tree/9e7a0955/packages/sdk/protocol).
