# TunedHarness

[![CI](https://github.com/Eray-Arda/TunedHarness/actions/workflows/ci.yml/badge.svg)](https://github.com/Eray-Arda/TunedHarness/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**Let a strong model plan and review. Let cheap models do the typing, in parallel.**

TunedHarness connects your Claude Code or Codex session to a set of background helpers. Your session splits up the work, sends each piece to a helper running a cheaper model, reads the diffs and merges the good ones. Every helper works on its own git branch in its own worktree, so your working tree stays untouched until a merge.

![harness watch showing three helpers running, one queued and one done](docs/assets/watch.svg)

## How it works

```mermaid
flowchart LR
    You --> O["Orchestrator<br/>Claude Code or Codex"]
    O -- dispatch --> H["harness-mcp"]
    H --> A["Helper 1<br/>own worktree + branch"]
    H --> B["Helper 2<br/>own worktree + branch"]
    H --> C["Helper 3<br/>own worktree + branch"]
    A & B & C --> V["Verify<br/>your test command, sandboxed"]
    V -- diff --> O
    O -- merge --> M["Your branch"]
```

- **The orchestrator** is the Claude Code or Codex CLI you already use, on your own subscription.
- **Helpers** are headless Claude Code processes (`claude -p`) pointed at a cheaper backend. The default is [OpenCode Go](https://opencode.ai); any Anthropic-compatible endpoint works.
- **`harness-mcp`** is a local MCP server that gives the orchestrator tools such as `dispatch`, `wait`, `diff`, `message` and `merge`.
- **`harness`** is the command line for you: set up a repo, watch helpers, stop them, choose how much needs your approval.

## What you get

- Parallel jobs with a queue, and dependencies between jobs.
- A finished helper wakes your Claude Code or Codex session, so it does not sit polling for results.
- An optional test gate: a job that fails your test command cannot merge, and the combined result is tested again before it lands.
- Follow-ups that resume the same helper with its context, and messages that reach it while it is working.
- Supervised mode, where the host asks you before each dispatch and merge, or autonomous mode. Only you can switch.
- Extra MCP servers for helpers (search, docs) with their keys kept out of the repo and out of the helpers' shell.

## Requirements

- Node.js 22 or newer, and git
- The [`claude` CLI](https://code.claude.com/docs), 2.1.314 or newer recommended. Helpers need it even if you orchestrate with Codex.
- A key for the provider your helpers use, or a Claude login. `harness init` asks for it
- macOS, or Linux/WSL with `bubblewrap` and `socat`. Development happens on macOS; Linux has had much less testing. Native Windows is not supported.

## Quick start

Install:

```sh
npm install -g tuned-harness
```

To install from source instead, see [Install](docs/REFERENCE.md#install).

Set up a project (it needs at least one commit):

```sh
cd your-repo
harness init
git add .gitignore
git commit -m "Set up TunedHarness"
```

In a terminal, `harness init` opens a short setup:

```
Select your provider

▸ OpenCode Go              open models, subscription
  Claude                   your Claude login, no key
  Local or custom server   Ollama, LM Studio, your own address
```

Choose a provider and paste its key. The model list is fetched from the provider each time, and DeepSeek V4.1 Flash 1214 is chosen for every role when the provider has it. The last page shows everything filled in: a model for each role, web search through Exa without a key, and the mode. Change what you like and press Save. Nothing is written before that, the key included.

New repos set up this way start in **autonomous** mode: the orchestrator dispatches and merges without asking you. Choose **supervised** on the page, or later with `harness mode supervised`, to approve each step.

The next repo on the same computer opens on the filled-in page, so Enter is enough. `harness settings` changes models, keys and limits later, and `harness doctor` checks the setup.

Models and keys are shared by every repo. A new model is saved once in `$HARNESS_HOME/models.yaml` and its key in `$HARNESS_HOME/model-keys.json`. A saved key is used only for the server address it was entered for, wins over the environment, and is never shown. A key that is only in an environment variable [works for OpenCode Go, DeepSeek and your shared models](docs/REFERENCE.md#environment-variables-as-keys), so a repo's config cannot send it elsewhere. A repo can still override a model by name in its own `.harness/config.yaml`.

If you prefer files, keep `profiles` in `.harness/config.yaml` and export `OPENCODE_API_KEY` in your shell profile. See the [config reference](docs/REFERENCE.md#config-reference-harnessconfigyaml) for the YAML keys and the [settings screen](docs/REFERENCE.md#settings-screen) for the terminal screen.

Start `claude` or `codex` in that repo and ask in plain language:

> Add rate limiting to the public API and document the webhook payloads. Use helpers.

Run `harness watch` in a second terminal to follow along.

## Configuration

`harness init` writes a commented `.harness/config.yaml`. You can edit these settings with `harness settings`, or edit the file directly. The parts you are most likely to change:

```yaml
maxParallel: 3
roles:
  coder:    { profile: go-deepseek }
  reviewer: { profile: go-deepseek, readOnly: true }
profiles:
  go-deepseek:
    backend: opencode-go        # opencode-go | anthropic | custom
    model: deepseek-v4.1-flash
verify:
  command: npm test             # a job must pass this before it can merge
```

You can leave `verify` out. The first job then looks for your project's test command, tries it once on unchanged code, and uses it as the check if it passes. See [found tests](docs/REFERENCE.md#found-tests).

## Commands

| Command | What it does |
|---|---|
| `harness init` | Set up the current repo (`--no-input` asks nothing) |
| `harness doctor` | Check the setup and explain what is missing |
| `harness settings` | Change models, keys, roles, MCP servers and limits in a terminal screen |
| `harness mode [supervised\|autonomous]` | Show or change how much needs your approval |
| `harness watch` | Follow, message and stop helpers |
| `harness status` / `harness logs <jobId>` | List jobs / read one job's log |
| `harness revert <jobId>` | Undo a merged job with a new commit |
| `harness clean` | Remove finished jobs, including finished ones you have not merged (`--done` keeps those) |
| `harness mcp` | Manage the helpers' MCP servers and keys |

## Security

Helpers run without permission prompts, so they are confined instead: file tools are limited to the worktree, shell commands run in an OS sandbox with no network by default, and Claude Code helpers have credentials hidden from their shell commands. The experimental native runtime [does not give that last guarantee on macOS](docs/NATIVE_RUNTIME.md#current-limits). This is built to stop mistakes, **not a determined attacker**. Some commands in `.harness/config.yaml`, including helper MCP servers, run outside the sandbox with your privileges and can get at your keys, so [read that file first](SECURITY.md#before-you-run-it-in-a-repository-you-do-not-trust) in a repo you do not trust. Your code is sent to whichever model provider you configure, and helpers' web searches go to Exa unless you switch search off. Read [what confines helpers and the known limits](docs/REFERENCE.md#how-helpers-run-and-what-confines-them) before using it on a sensitive repo, and report vulnerabilities as described in [SECURITY.md](SECURITY.md).

## Documentation

- [Reference](docs/REFERENCE.md): every command, config key and tool behaviour
- [Troubleshooting](docs/REFERENCE.md#troubleshooting): errors and what to do about them
- [Native DeepSeek runtime](docs/NATIVE_RUNTIME.md): an experimental, opt-in alternative to Claude Code helpers. Its confinement is weaker on macOS; read its limits first
- [Changelog](CHANGELOG.md): what changed in each version
- [Contributing](CONTRIBUTING.md)

## Status

Version 0.2.0, an early release. Config keys and tools may still change. It is [on npm](https://www.npmjs.com/package/tuned-harness).

TunedHarness is an independent project, not affiliated with Anthropic, OpenAI, OpenCode or DeepSeek.

## License

[MIT](LICENSE)
