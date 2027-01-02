# Security policy

## Reporting a vulnerability

Please do not open a public issue. Use **Report a vulnerability** on this repository's [Security tab](https://github.com/Eray-Arda/TunedHarness/security/advisories/new). Include the version (`harness --version`) or commit, your operating system, and steps to reproduce.

This is a small project maintained in spare time, so there is no guaranteed response time. Only the latest commit on `main` gets fixes.

## Before you run it in a repository you do not trust

Read its `.harness/config.yaml` first. These keys run commands with your user's privileges, outside the sandbox:

| Key | Runs | Model and server keys |
|---|---|---|
| `helper.mcpServers` | each time a helper that gets the server starts, and when you test the server | see below |
| `worktree.setup` | before a job's first run | gets the harness's whole environment |
| `worktree.teardown` | before a worktree is removed: on merge, `harness clean` and automatic cleanup (`worktree.retainDays`) | gets the harness's whole environment |
| `notify.command` | when a job is done, failed or stalled | key variables are removed, but it can read your files |

An MCP server can be handed keys. Listing a variable name in its `env` gives it that variable, or the key saved under that name in `$HARNESS_HOME/secrets.env`. So a config can hand any variable you have set to a command it chooses. Other variables are limited to [a fixed list](docs/REFERENCE.md#variables-a-helper-inherits) and the model key is blanked, but do not count on that to stop a hostile server: as an unsandboxed program it can read your saved key files and other processes.

`verify.command` comes from the same file. It runs in a sandbox with key variables removed, but it sees the rest of your environment. Without a `verify` section the first job looks for the project's own test command (`npm test`, `cargo test` and so on) and runs it in that same sandbox, without network. `detectTests: false` stops that.

Also check:

- `worktree.copy` and `worktree.link`: they bring paths from your checkout to helpers and checks. A link committed in the repository cannot make `worktree.copy` bring in files from outside it; links you made yourself are followed.
- `.harness/jobs`, only if you unpacked the project from an archive instead of cloning it: delete it. The harness ignores job records that git tracks, but it cannot tell where untracked ones came from.
- `.mcp.json`, `.claude/` and `.codex/config.toml`: your own host session (Claude Code or Codex) reads them under its own trust rules. `harness init` keeps an existing `harness` server entry, so check its command.

## What the setup chooses for you

- `harness init` in a terminal proposes **autonomous** mode for a repo that had no harness config: the orchestrator then dispatches and merges without asking. It is a row on the page; choose supervised to approve each step. Without a terminal the mode is never changed, and a repo whose mode was never set is supervised.
- New configs give helpers web search through Exa's public server, without a key. Search queries and the addresses of pages helpers read go to exa.ai. It runs `mcp-remote` through `npx`, outside the sandbox like every MCP server. Switch it off on the setup page or with `harness mcp remove exa`.
- If a repository comes with a config that names its own model server, setup sends it no key and no request.

## What counts

Useful reports include:

- a helper writing outside its worktree, or reading files it should not
- a credential reaching a helper's shell, a log or a file in the repo
- shell network access that the config does not allow
- a repository's contents running code on your machine outside the sandbox, other than through the config keys above
- a helper's branch running code outside the sandbox when it is merged or reverted, for example through a hook kept in the repository
- a committed job record or link making the harness start a helper, or read or write files outside the repository
- a Claude Code helper loading the repository's own Claude settings (`.claude/settings.json` or `settings.local.json`), for example running a hook committed there
- a variable outside [the helper's fixed list](docs/REFERENCE.md#variables-a-helper-inherits) reaching a helper, unless you or the config's MCP servers named it
- an environment variable being used as a model key for a server you did not choose. It may go only to OpenCode Go (`OPENCODE_API_KEY`), DeepSeek (`DEEPSEEK_API_KEY`), or a model in your own `$HARNESS_HOME/models.yaml` with the same variable and address

## Known limits

These are documented in the [reference](docs/REFERENCE.md#how-helpers-run-and-what-confines-them):

- The sandbox is a guard against mistakes, not a hard security boundary.
- Helpers can write git objects and refs, because worktrees share the main `.git` directory.
- `worktree.teardown` runs outside the sandbox in a worktree the helper has edited. Do not let it call scripts from that worktree.
- Merges and reverts skip git hooks kept in the repository, but your own hooks in `.git/hooks` still run. If one of them calls a script or tool config from the repository, it runs the helper's version. The same is true of your next commit after a merge, so review the diff first.
- MCP servers start in the helper's worktree, outside the sandbox. On a follow-up that worktree holds the helper's edits, so do not let a server run files from it.
- The experimental native runtime is weaker on macOS: a helper's shell can read API keys from the environment of your other processes, and a process that detaches itself can outlive the job. See its [current limits](docs/NATIVE_RUNTIME.md#current-limits).
