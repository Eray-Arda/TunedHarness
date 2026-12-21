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

The native runtime uses a private, job-owned DeepSeek home that persists until cleanup. A job resumes only with its original runtime/model/provider and compatible role policy. Use a new job to switch runtimes, or restore the previous profile before following up on an existing job. Effort overrides remain available on follow-up.

## Capability boundary

Native helpers receive the task as a user message and role guidance as a system prompt. They use a restricted workspace tool server with read/search/edit and sandboxed shell capabilities. Read-only roles expose read/search and read-only shell. TunedHarness commits writable leftovers after a successful run. Role-scoped MCP servers and optional public web fetch are separately configured capabilities.

The native shell currently requires an empty `helper.allowedDomains` list and `helper.allowLocalBinding: false`. It refuses profiles that cannot be confined and rejects a configured `helper.maxBudgetUsd` because subscription spend is not available as a reliable monetary cap. Those configurations remain supported by the existing Claude runtime. Native max-turn limits are enforced before model steps. Native fetch only supports public IPv4 HTTP(S) on standard ports.

The native runtime uses the pinned SDK protocol over stdio, plus a private inherited IPC channel for cancellation, effort changes and live activity. No native team/subagent tools are mounted. The orchestrator continues using `harness-mcp` for dispatch, dependency scheduling, messages, diff, verification, merge, and revert.

## Validation scope

A live spike confirmed the pinned DeepSeek runtime can initialize, make text requests, execute a stdio MCP tool across multiple model steps, and report token/cache usage through OpenCode Go at high and max effort. The optional native runtime is deliberately profile-selected; the current production defaults are preserved until role-by-role benchmarks justify a switch.

Reference: [OpenCode Go session requirements](https://opencode.ai/docs/console/go/#where-can-i-use-it) and [DeepSeek Harness SDK protocol](https://github.com/deepseek-ai/deepseek-harness/tree/9e7a0955/packages/sdk/protocol).
