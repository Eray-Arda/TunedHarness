# Changelog

## 0.2.0

`harness init` now opens a guided setup, and helpers' work is checked with your project's own tests.

### Before you update

- **Your project's tests now run by themselves.** In a repo without a `verify` section, the first job finds the test command (`npm test`, `cargo test`, `go test`, `pytest` or `make test`) and tries it once on unchanged code, in the sandbox and without network. If it passes, it checks jobs and merges from then on, so both can take longer and a job that breaks the tests fails. Set `detectTests: false` in `.harness/config.yaml` to switch this off. A configured `verify` works as before.
- **`harness init` opens a screen in a terminal.** Use `harness init --no-input` for the old behavior. Runs without a terminal, such as scripts and CI, still ask nothing.
- **New repos set up in a terminal start in autonomous mode:** the orchestrator merges without asking you. Change it on the setup page or with `harness mode supervised`. Repos that already have a config keep their mode.
- **New repos get web search through Exa.** Helpers' searches go to Exa, without a key. Switch it off on the setup page. Existing configs are not changed.

After updating, reconnect the harness server (in Claude Code: `/mcp`, `harness`, Reconnect) and run `harness init --no-input` once in each project.

### New

- Guided setup: choose OpenCode Go, your Claude login, or a local or custom server, add a key, and check one page with a model for each role, web search and the mode. Nothing is written before Save. The next repo on the same computer starts from your last setup.
- Model lists come live from the provider, so new models appear without an update. Roles start on DeepSeek V4.1 Flash 1214 when the provider has it, otherwise on the newest DeepSeek Flash.
- Ollama and LM Studio running on this computer are found by themselves.
- When found tests already fail on the main branch, jobs and merges are not blamed: they go through unchecked and the result says so in `testNote`. Set `verify.command` if a broken main branch should stop them.
- `harness doctor` shows the test command that was found and whether it passes.
- `exa` is a built-in server preset in `harness mcp`.

### Fixed

- Helpers set to Claude's short model names (`sonnet`, `opus`, `haiku`) failed on every job.

### Known limits

- If you enter a new key for the same provider in the setup, every role goes back to DeepSeek Flash when the provider has it. Check the roles before you save.
- Cancelling a job while a very large `node_modules` folder is being copied can leave a `detect-*` folder in `.harness/worktrees`. The next start of the harness server removes it, or run `harness clean --stale`.

## 0.1.0

First public release.
