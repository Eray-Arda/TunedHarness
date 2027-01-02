# TunedHarness reference

Everything the [README](../README.md) leaves out: every command, config key, tool behaviour, confinement layer and known error. For the experimental DeepSeek runtime see [NATIVE_RUNTIME.md](NATIVE_RUNTIME.md).

## Requirements

Node >= 22, git, the `claude` CLI (helpers always run `claude -p`; Claude Code >= 2.1.314 is recommended for the file-confinement settings), on Linux (including WSL) `bubblewrap` and `socat` (`sudo apt install bubblewrap socat`; helpers refuse to start without them), and for the Codex host the `codex` CLI. An OpenCode Go key if you use the `opencode-go` backend.

## Install

```sh
npm install -g tuned-harness
```

To update, run `npm install -g tuned-harness@latest`.

From source:

```sh
git clone https://github.com/Eray-Arda/TunedHarness.git
cd TunedHarness
npm install
npm run install:copy
```

`npm run install:copy` builds the package, packs it and installs the packed copy globally. Both ways put `harness`, `harness-mcp`, `harness-mcp-cache`, `harness-confine-hook`, `harness-runner` and `harness-wake-hook` on your PATH, and each replaces the other. A packed copy is isolated: later `npm run build` or `npm test` runs in this checkout do not change the harness that running projects use.

For active harness development you can instead use `npm link`, which points the global `harness*` binaries straight at this checkout. Be aware that every project then runs this exact code, so a rebuild changes the harness under all of them at once (each MCP server reports a `stale` warning until reconnected). The project's `.mcp.json` launches `harness-mcp` by name, so it must be on PATH for the host that starts it.

After installing a newer version, reconnect the server (in Claude Code: `/mcp`, `harness`, Reconnect) and run `harness init --no-input` again in each project. That refreshes the orchestration instructions and the host permission entries for the current mode, so new tools are covered (`harness mode supervised` or `harness mode autonomous` rewrites the permission entries alone).

`harness init` asks for the key of the provider you choose. To add one later use `harness settings` (in the Models add flow or the Keys tab). An OpenCode Go key can also come from your shell profile:

```sh
export OPENCODE_API_KEY=...
```

A saved key is kept in `$HARNESS_HOME/model-keys.json` (mode 0600), bound to the server address it was entered for. It wins over the environment, is never shown, and is passed only to helpers that use that model, never to their shell commands. Never put a key in a file in a repo. Helper MCP server keys use a separate store (`$HARNESS_HOME/secrets.env`; see Helper MCP servers below).

## Set up a project

```sh
cd your-repo            # must be a git repo with at least one commit
harness init
```

In a terminal, `harness init` opens the setup:

1. **Provider.** OpenCode Go, Claude (your Claude login) or a local or custom server. Skipped when a saved model on this computer already works.
2. **Key**, or the address of your own server. A key already saved, or found in the environment, is offered. Servers running on this computer at the usual Ollama and LM Studio ports are found by themselves.
3. **One page** with a model for each role, web search, the mode and Save. Models are chosen from a list fetched from the provider each time; only a server that offers no list asks for a name.

Every role starts on DeepSeek V4.1 Flash 1214 when the provider's list has it, otherwise on the newest plain DeepSeek Flash, otherwise you choose. Nothing is written before Save; Esc on the first screen or Ctrl+C leaves everything as it was. Save writes, in this order: the key, the shared models, the repo config, the files below, the mode, and the choices to start the next repo from (`$HARNESS_HOME/setup.json`; no keys). If a step fails, the message says what was saved, and running `harness init` again continues; a mode that was chosen but not set yet is proposed again. In a repo that already has a config the page shows its current values, and only what you change is written.

A config that came with the repository can name its own server. Setup sends nothing to such an address, shows it as not checked, and does not count it as a working model.

`harness init --no-input`, or any run without a terminal, asks nothing. A new config then uses the coder model of the last setup, else the first shared model, else a model from OpenCode Go's public list, which is read without a key. If that list cannot be read, the config has no roles and init says so. Web search is on and the mode is left as it is, which is supervised unless you changed it.

Either way `harness init` writes `.harness/config.yaml`, adds what it creates to `.gitignore`, registers the server in `.mcp.json` (Claude Code) and `.codex/config.toml` (Codex), installs the orchestration instructions (`.claude/skills/orchestrate/SKILL.md` and a marked section in `AGENTS.md`), writes the host permission entries for the current mode, and, with `--no-input` and an OpenCode Go key saved or set, lists the live Go model ids. Re-running it is safe: an existing `harness` entry keeps its `command`, `args`, `env` and other fields (only missing ones are filled in), and in `.codex/config.toml` only the `[mcp_servers.harness]` tables are rewritten, so your comments and formatting elsewhere stay. Comments inside those tables can be lost when they change, and a layout that cannot be edited in place (inline table, dotted keys) is rewritten whole, without comments. If `.mcp.json`, `.codex/config.toml` or `.claude/settings.local.json` cannot be parsed, `init` names the file and writes nothing. The setup is kept out of git.

The entries are `/.harness/`, `/.mcp.json`, `/AGENTS.md`, `.claude/skills/orchestrate/`, `.claude/settings.local.json` and `.codex/config.toml`; the rest of `.claude/` stays visible to git. No entry is added for a file git already tracks: a project that committed its setup keeps working as before, a tracked `.harness/config.yaml` gets only `.harness/jobs/` and `.harness/worktrees/`, and changes `init` makes to a tracked `AGENTS.md` or `.mcp.json` are ordinary changes to commit. A path your `.gitignore` files already ignore, or un-ignore with `!`, gets no entry either. Global excludes and `.git/info/exclude` are not counted, so the entries do not depend on one machine. `init` prints the entries it added and the files to commit (usually just `.gitignore`; do that before the first `merge`, or a tracked `.gitignore` makes it refuse `DIRTY`).

Because the files are local to the checkout where you ran `init`, teammates, other clones and your own `git worktree` checkouts run `harness init` themselves. To share a file instead, remove its `.gitignore` entry and commit it (for the config, replace `/.harness/` with `.harness/jobs/` and `.harness/worktrees/`). `git clean -x` deletes ignored files, including this setup.

Start the orchestrator in that repo:

- Claude Code: `claude`. For phone access use `claude --rc` (Remote Control); approval prompts from supervised mode then appear on the phone.
- Codex: `codex` (see the trust note below).

Then ask for work in plain language; the orchestration instructions tell the orchestrator when to dispatch, how to split work, to read each diff before merging, and to respect the mode.

## CLI

```
harness init [--no-input]          set up this repo; opens the setup in a terminal
harness mode [supervised|autonomous]   show or set the mode
harness status                     list jobs, with a totals footer (states, tokens, cost)
harness revert <jobId>             undo a merged job with git revert (a new commit)
harness logs <jobId>               readable activity log of a job
harness watch [--all] [--interval <ms>] [--once]   helper jobs in a terminal panel beside the chat: open, message, stop
harness clean [--done] [--stale]   remove worktrees/branches/job dirs of merged, cancelled and failed jobs, plus unmerged done unless --done; --stale prunes stale state instead
harness --version                  print the installed version
harness doctor                     check config, tokens, tool binaries, sandbox and host setup
harness cache stats                show helper search cache hits and misses per day, entries and size
harness cache clear [--expired]    remove cached entries (only expired or unreadable with --expired) and stale locks; stats are kept
harness settings                   interactive screen for models, keys, roles, MCP servers and limits
harness mcp                        interactive console in a terminal (opens settings on the MCP servers tab; list when not a TTY)
harness mcp list [--json]          list helper MCP servers, roles, key status and cache
harness mcp add <name> [--preset <id>] [--env NAME]... [--role R]... [--cache] [--force] [-- cmd args...]
harness mcp remove <name>          remove a helper MCP server
harness mcp test <name>            start a server, list its tools and stop it (exit 1 on failure)
harness mcp roles <name> [roles...]  set the roles a server is given (no roles = every role)
harness mcp key set <NAME>         store a key value (hidden prompt on a TTY, else one line from stdin)
harness mcp key unset <NAME>       remove a key from the key store
```

## Settings screen

`harness settings` opens a full-screen terminal screen for models, roles, MCP servers, keys and limits. The header shows the repo name when there is one. The tab bar has five tabs: Models, Roles, MCP servers, Keys and Limits. `harness mcp` opens the same screen on the MCP servers tab. Without a terminal, `harness settings` prints a plain summary of models, roles, MCP servers and key states (never values) and exits.

| Key | Does |
|---|---|
| Tab / Shift+Tab | next / previous tab on a list screen |
| 1 to 5 | open a tab on a list screen |
| up / down | move in a list, form or picker |
| Enter | open, choose or edit the selected item |
| Esc | go back one step; on a list, quit |
| Ctrl+C | quit |

Inside a form, Tab does nothing and digits are typed as text. The MCP servers tab keeps its own keys, including `q` to quit. Long lists scroll. On a narrow terminal the least important columns are dropped first.

Outside a repo with a harness config, Models and Keys work and the other tabs say to run `harness init`. An invalid config file or `models.yaml` opens an error screen on every tab naming the file and the problem. Nothing is written until the file is fixed, and the screen recovers by itself once the file is valid again.

### Models

The Models tab lists each model from `$HARNESS_HOME/models.yaml` and this repo's `.harness/config.yaml` merged: name, model id, server address, key state (`key saved`, `key from environment`, `environment key not used`, `key not needed`, `Claude login`, `key missing`) and where it is defined (`shared`, `this repo`, `this repo (over shared)`). The selected row also shows the roles in this repo that use it.

| Key | Does |
|---|---|
| `a` | add a model |
| Enter | edit the selected model |
| `t` | test the selected model |
| `d` | delete the model, or remove this repo's override |
| `m` | move this repo's models to shared (only when this repo defines models of its own) |

**Adding a model (`a`).** One question per screen:

1. Preset: the providers `harness init` offers (OpenCode Go, Claude, a local or custom server), or DeepSeek's official API on the experimental DeepSeek runtime.
2. Custom server only: address. A pasted `/v1` or `/v1/messages` ending is removed, and the result is shown.
3. Key: masked input, use the one already saved, or for a custom server no key needed. Skipped for Claude.
4. Model: a searchable list fetched from the server, with typing a name always available. If the list cannot be fetched, it says why and goes to typing.
5. Limits: context and output, prefilled when the server reports them, else blank for the runtime's default.
6. Name: suggested from the model, checked for uniqueness.
7. Test (optional): `y` runs the test, `s` or `n` skips it.
8. Roles: tick which of this repo's roles use the new model. None is fine.
9. Summary, then save. Nothing is written before this step, the key included. New models are shared.

**Editing.** Enter opens a form with the current values. The backend is shown, not edited. The form edits:

- model
- address (custom servers only)
- key (masked; all backends except Claude). On a custom server, `n` on this row chooses no key.
- context limit and output limit (empty means the runtime's default)
- effort (`high` or `max`)
- runtime (`claude-code` or `deepseek-harness`)
- thinking format (custom servers on the deepseek-harness runtime only)
- Save to: `shared (all repos)`, or `only this repo` to write an override into `.harness/config.yaml`; for a repo model the choice is `this repo`

Below the fields are Save, Test and, for a repo override, Remove the override. Changing the address to another destination requires the key to be entered again, because the destination changed: a key typed in the form belongs to the destination it was entered for, so changing to another destination drops it; the same address written differently has the same origin and keeps the key. Removing the override makes the shared model apply again. A form with unsaved changes asks `y` to leave or `n` to stay.

**Testing.** Test sends one small streamed request with one simple tool defined and reports each step: runtime installed or Claude login, reachable, key accepted, model found, stream, tool call, and time to first output. It says the request may cost a fraction of a cent. Timeout is 60 seconds and Esc cancels. For Claude it only checks the login status and sends nothing. For the deepseek-harness runtime it also checks that the runtime is installed and shows the install command when it is not; it never installs it. From the list (`t`) or the edit form's Test row, Enter starts the test; in the add flow the test question uses `y` to test and `s` or `n` to skip. Esc goes back.

**Deleting.** Deleting a model is refused while a role in this repo uses it, naming the roles. For a shared model it warns that other repos may use it. For a repo override, `d` removes the override instead, even if a role uses it, and the shared model applies again. Confirm with `y`; `n` or Esc goes back. The key stays until it is deleted in the Keys tab.

### Roles

The Roles tab lists this repo's roles: name, model, effort, read-only and findings. Enter opens a form that edits model, effort, read-only, findings and instructions. `a` adds a role: type a name, then pick a model from the merged list. `d` deletes the role after a `y` / `n` confirmation. Delete is refused for the last role and for a role an MCP server is limited to, until that server is changed.

In the role form, up / down moves, Enter or space changes a row, and Esc goes back. `x` on effort, read-only or findings clears the key so the inherited value applies again. The model picker lists shared and repo models and filters as you type. Effort choices are `high`, `max` and `from the model`. Instructions is a single-line field: Enter saves and an empty value removes the key. Multiline instructions are shown but edited in the file.

### MCP servers

The MCP servers tab is the existing `harness mcp` console inside the screen. It lists this repo's helper MCP servers with their command, roles, key status and cache. Keys: `a` add, `t` test, `e` edit, `r` roles, `k` set key, `d` delete, `q` quit. The add and edit flow also sets the cache lifetime in hours (`ttlHours`, default 168). Per-tool cache lifetimes and ignored-case arguments are noted in the flow but edited in `.harness/config.yaml`. The `harness mcp` subcommands (`list`, `add`, `remove`, `test`, `roles`, `key`) are unchanged.

### Keys

The Keys tab lists every model key and MCP key the configuration in use names, plus saved keys nothing here uses:

```
  OPENCODE_API_KEY   model   OpenCode Go       saved
  BRAVE_API_KEY      MCP     brave             saved
  OLD_TOKEN          model   192.168.1.10:8080 from environment
```

Columns are the variable name, kind (`model` or `MCP`), what it is for, and state (`saved`, `from environment`, `environment key not used` when the variable is set but [may not be sent to this address](#environment-variables-as-keys), `missing`, or `not used here` for a saved key nothing names). Keys: up / down select, `k` sets or replaces a value, `d` deletes a saved value after a `y` / `n` confirmation, and `i` saves the current value of a key found only in the environment, after a confirmation that names the address a model key will be sent to. In the value input, Enter saves and Esc goes back.

A key value is never shown, not even in part; the input shows bullets only and the typed value leaves the screen state as soon as it is saved. Reserved MCP key names such as `ANTHROPIC_*` and `OPENCODE_API_KEY` cannot be stored in the MCP key store and say so before the input opens. A model key row whose model has no valid address has no destination: `k` and `i` say `Fix this model's address first.` and open nothing until the address is fixed. Models that need no key and Claude login models have no row in this tab.

### Limits

The Limits tab groups the repo config's scalar keys. Enter edits a row in place; space toggles a yes / no row. An emptied field deletes the key and returns to its default. Removing `verify.command` or `notify.command` asks first because it removes the whole section; other rows of that section (including before merge, after merge and cache) need a command first. A list field takes comma-separated values; notify events are ticked. Time limits and days to keep accept decimal values; parallel helpers and turn cap are whole numbers. Commands stored with multiple lines are shown read-only (enter or Esc goes back) and edited in the file. Commands that run outside the sandbox (`notify`, `teardown`) say so next to the field.

| Group | Rows and config keys |
|---|---|
| Helpers | parallel helpers (`maxParallel`), time limit (`helper.timeoutMinutes`), stall limit (`helper.stallMinutes`), turn cap (`helper.maxTurns`), budget cap (`helper.maxBudgetUsd`), web access (`helper.web`), allowed domains (`helper.allowedDomains`), local ports (`helper.allowLocalBinding`) |
| Checks | find tests (`detectTests`), command (`verify.command`), time limit (`verify.timeoutMinutes`), before merge (`verify.preMerge`), after merge (`verify.postMerge`), second run (`verify.secondRun`), cache (`verify.cache`) |
| Notifications | command (`notify.command`), events (`notify.on`), time limit (`notify.timeoutSeconds`) |
| Worktrees | setup (`worktree.setup`), teardown (`worktree.teardown`), linked paths (`worktree.link`), copied paths (`worktree.copy`), days to keep (`worktree.retainDays`) |
| Mode | mode (not a config key). Runs the same code as `harness mode` after a confirmation that says what changes |

A few values stay in the file: an existing model's backend and `tokenEnv` name, per-tool cache lifetimes and ignored-case arguments in `helper.mcpServers.<name>.cache`, list values containing a comma, multiline commands, and multiline role instructions.

### Saving

Each confirmed edit is saved at once. There is no separate save step. Every write takes the file's lock, re-reads the file, changes only the edited keys, validates the whole merged result and replaces the file atomically. Comments and unrelated keys are kept. Because only edited keys are written, a change made in an editor meanwhile is kept. If the edited key itself changed on disk, nothing is written: the form returns to its list showing the reloaded value (the add-model flow keeps its summary), and the status line says what happened.

Adding a model touches up to three files, in order: the key, the shared model, then roles. Each step is valid alone. If a later step fails, the earlier ones stay and the message says what was and was not saved. After a save the status line says it applies from the next helper. Running helpers are unaffected.

### Shared models (`$HARNESS_HOME/models.yaml`)

Models added with `harness settings` are saved once for the user in `$HARNESS_HOME/models.yaml` (default `~/.harness`, directory 0700, file 0600). The file allows only one top-level key, `profiles:`, with the same schema as the `profiles` map in a repo config:

```yaml
profiles:
  local-qwen:
    backend: custom
    model: qwen4-35b-a3b
    baseUrl: http://192.168.1.10:8080
    contextWindow: 262144
    maxOutputTokens: 32768
  go-deepseek:
    backend: opencode-go
    model: deepseek-v4.1-flash
```

`loadConfig` merges the shared profiles with the repo's `profiles`. A repo entry with the same name wins over the shared entry and replaces it as a whole; fields are not merged. That is how a repo overrides a shared model. Roles are checked against the merged set. A missing file, an empty file, or a file with only comments means no shared models. An invalid file is `BAD_CONFIG` naming that file. Only `profiles` is allowed at the top level. The file is written atomically with comments kept, and the screen is the main way to edit it. When shared models exist, `harness init` writes no `profiles` section and its roles use the first shared model, which it prints.

### Model keys (`$HARNESS_HOME/model-keys.json`)

A saved model key is identified by its credential variable name (the profile's `tokenEnv`, or `OPENCODE_API_KEY` for `opencode-go`) and its destination. The destination is the backend for the fixed-address backends (`opencode-go`, `deepseek`), or the server address origin (scheme, host and port) of `baseUrl` for a `custom` server.

A launch uses a saved key only when both its variable name and its destination match. Otherwise it looks at the environment variable, under the rule below. When both exist, the saved key wins over the environment. Two entries can share a name and differ in destination. The same address written differently (`HTTP://Host:80/` and `http://host`) has the same origin, so a saved key still matches it.

Keys live in `$HARNESS_HOME/model-keys.json` (directory 0700, file 0600, JSON, version 1) and are replaced atomically under a lock. The file is read at each launch, so a saved key applies from the next helper launch without a restart. Its value goes only into the launch of the helper that uses that model. It is not put into the environment of verify or notify commands or of helpers on other models. A key value is never shown (not even in part), never logged, never put in an error message, written to a repo file or returned by a tool. Manage the store with the Keys tab or the Models add flow, not by hand.

#### Environment variables as keys

A repo's `.harness/config.yaml` can name any variable and any address, so on its own it may not decide where a variable's value is sent. An environment variable is used as a model key only in these cases:

- `opencode-go` with `OPENCODE_API_KEY` (the address is fixed);
- `deepseek` with `tokenEnv: DEEPSEEK_API_KEY` (the address is fixed);
- any other `custom` or `deepseek` profile, when a model in your own `$HARNESS_HOME/models.yaml` has the same `tokenEnv` and the same destination. The model names do not have to match.

Destinations are compared as described above: `http` and `https`, another port, a subdomain or a trailing dot after the host are different addresses, and a user name in the address (`https://good.example@other.example`) does not count as the host. If `models.yaml` cannot be read or is invalid, only the first two cases apply.

In every other case the variable is not used and nothing is sent, also not by model tests, model lists, `harness doctor` or `harness init`. A dispatch then fails with `TOKEN_REFUSED`, `doctor` warns, and `harness settings` shows `environment key not used`. If you trust the address, do one of these:

- save the key for it in `harness settings`: `k` (type it) or `i` (take it from the environment) in the Keys tab;
- add the model to your shared models: `m` in the Models tab moves this repo's models there.

There is no setting in the repo config that turns this off, because the repo could set it. A key stored for a helper MCP server (`secrets.env`) counts as an environment variable here.

This changed: earlier versions sent the variable to whatever address the repo config named. A repo with a `custom` profile whose key was only in the environment needs one of the two steps once.

#### Variables a helper inherits

A Claude Code helper gets only the variables on a fixed list, because the repo's config picks the server that receives its shell output. The list is in `src/helper-env.ts`:

- shell and locale: `PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `TERM`, `LANG`, `LC_*`, `TZ`, `TMPDIR`, `XDG_*`, `CI`, `NODE_ENV` and a few like them;
- proxy and certificate variables. A proxy address that contains a user name or password is hidden from the helper's shell commands;
- git identity (`GIT_AUTHOR_*`, `GIT_COMMITTER_*`) and git config file locations;
- toolchain locations such as `JAVA_HOME`, `GOPATH`, `CARGO_HOME`, `ANDROID_HOME`, `NVM_DIR`, `PNPM_HOME`, `PYENV_ROOT`, `VIRTUAL_ENV` and `SDKROOT`;
- `HARNESS_*`, `CLAUDE_*` and `DISABLE_*`, except names that end like a secret (`_TOKEN`, `_KEY`, `_SECRET`, `_PASSWORD` and similar), and Claude Code's own settings such as `API_TIMEOUT_MS`, `MCP_TIMEOUT` and `BASH_MAX_TIMEOUT_MS`;
- the variables that this role's helper MCP servers list in `env`.

Everything else stays out, for example `GITHUB_TOKEN`, `DATABASE_URL`, `NODE_OPTIONS`, `SSH_AUTH_SOCK` and `OTEL_*`. The model key is sent as the backend token and is not passed under its own name.

If a build needs another variable, set `HARNESS_HELPER_ENV` to a comma-separated list of names in the environment of the process that starts the server:

```sh
export HARNESS_HELPER_ENV=BUILD_FLAVOR,PYTHONPATH
```

A helper's shell can read these variables, and so can the model's server, so do not list secrets. The repo config has no such setting. Model keys, `ANTHROPIC_*` and the other names the harness removes (see the [config reference](#config-reference-harnessconfigyaml)) are ignored in the list. For Codex, `harness init` forwards `HARNESS_HELPER_ENV` itself; add the variables it names to `env_vars` in `.codex/config.toml` too.

A helper MCP server runs outside the sandbox and inherits the same reduced environment, with the model token and the Claude login blanked. If a server needs another variable, list it in the server's `env`. `verify`, `notify` and the worktree commands are not affected by this list, and the native runtime has its own, shorter one.

This changed: earlier versions passed almost every variable.

### Servers that need no key

A `custom` profile can leave out `tokenEnv` when its server needs no key. The harness then sends the fixed placeholder `no-key` as the token on both runtimes. The Models tab shows `key not needed` and the Keys tab has no row for it. An `anthropic` profile uses your Claude login and stores no key. A helper MCP server whose `env` list is empty needs no key.

### Per-model limits (`contextWindow` and `maxOutputTokens`)

A profile may set `contextWindow` and `maxOutputTokens` (positive integers; output may not be larger than context). They work on both runtimes.

- `claude-code`: they set `CLAUDE_CODE_MAX_CONTEXT_TOKENS` and `CLAUDE_CODE_MAX_OUTPUT_TOKENS` for that helper, replacing inherited values. When a limit is unset, inherited values pass through as before.
- `deepseek-harness`: they mean the same as `native.contextWindow` and `native.maxOutputTokens`. They can be written at the top level of the profile or under `native`. Setting the same limit in both places is `BAD_CONFIG`. Defaults are 1,000,000 context tokens and 49,152 output tokens.

The edit form keeps a limit where the entry already has it (top level or under `native`) and writes a new one at the top level. The two environment variables are not scrubbed or reserved, so existing configs that rely on them are unaffected. Changing a limit does not stop a finished job from being resumed: job route bindings leave the two limits out and accept jobs recorded with the old binding.

### Moving models to shared

When the Models tab opens and this repo's config defines models of its own, one line offers `m` to move this repo's models to shared. It never runs by itself.

`m` shows a plan first. For each model in this repo:

- not shared yet: moved to `$HARNESS_HOME/models.yaml` with its comments, and removed from the repo config;
- identical to the shared model of the same name, or different only because the shared one stores the limits this repo's model inherits from the environment: removed from the repo config;
- different under the same name: left in the repo as an override, and the plan says so.

Up / down walk through the models and then the options below them; a long plan says how many rows are hidden above and below. Space ticks an option, `y` moves, and `n` or Esc goes back without changing anything.

If the key of a model that is moved or already shared is only in the environment, it offers to save that key and names the address it is for. Once a model is shared, its variable may be sent to that address even if you do not save the key, so check the address before `y`. If inherited `CLAUDE_CODE_MAX_CONTEXT_TOKENS` or `CLAUDE_CODE_MAX_OUTPUT_TOKENS` values apply, it offers to store them on the moved models. At the end it lists what you may now remove by hand, such as a LaunchAgent, without touching it; up / down walk through that report. If the repo config cannot be written after the models were shared, nothing is lost: run the move again and it finishes and offers the key again.

## Helper MCP servers (`harness mcp`)

Helpers can be given extra stdio MCP servers (for example a search server). Manage them with `harness settings` (MCP servers tab) or `harness mcp` instead of hand-editing `.harness/config.yaml`:

- `harness mcp` in a terminal opens the interactive console on the MCP servers tab of `harness settings` (list, add, edit, test, delete, roles and keys); when input is not a terminal it prints the list.
- `harness mcp list [--json]` shows each server: name, command and args, roles (`all roles` when unset), each env key name with `set (store)` or `set (env)` or `missing`, and cache on/off. Values are never shown.
- `harness mcp add <name> --preset brave` (built-in presets: `brave`, `context7`, `exa`), or `harness mcp add <name> [--env NAME]... [--role R]... [--cache] -- <command> [args...]`. It refuses an existing name unless `--force` is given and prints the `harness mcp key set <NAME>` line for each missing key.
- `harness mcp remove <name>`, `harness mcp roles <name> [roles...]` (no roles = every role), `harness mcp test <name>` (starts the server, lists its tools and stops it; exit 1 on failure).
- `harness mcp key set <NAME>` prompts without echo on a TTY or reads one line from stdin; `harness mcp key unset <NAME>` removes it.

**Web search without a key.** New configs include the `exa` preset: `npx mcp-remote` connects helpers to Exa's public server, with its search and page-reading tools. Queries go to exa.ai. Exa does not publish the limit for use without a key; when it is reached or the server cannot be reached, helpers go on without search. Switch it off on the setup page or with `harness mcp remove exa`.

**Roles.** A server entry without `roles` goes to every helper role (current behaviour); `roles: [explorer, reviewer]` limits it to those configured roles. Generated helper MCP config files are per profile and role: `$HARNESS_HOME/profiles/<profile>.<role>.mcp.json`. Roles must exist in `.harness/config.yaml` (`BAD_CONFIG` otherwise); an empty roles list is invalid.

**Key store.** MCP key values are kept in `$HARNESS_HOME/secrets.env` (directory `0700`, file `0600`, `NAME=value` lines, written atomically) or come from the environment of the process running the server. A stored value wins over `process.env` for names listed by any configured server and takes effect from the next helper launch with no shell profile, LaunchAgent or host restart needed. Reserved names (`ANTHROPIC_*`, `OPENCODE_API_KEY`, etc.) are never stored. Model keys use a separate store (`$HARNESS_HOME/model-keys.json`, see Settings screen). Key values are never printed by `list`, the console, `test`, logs or any MCP tool; only the user enters them (`harness mcp key set`, the MCP servers tab, or the Keys tab). Helpers' sandboxed Bash still cannot read these variables: every listed env name is on the sandbox credential deny list, while the MCP server process receives it.

**Orchestrator tools.** `harness-mcp` gives the orchestrator `mcpList`, `mcpAdd`, `mcpRemove`, `mcpRoles` and `mcpTest`. No tool accepts or returns a key value; `mcpAdd` returns `missingKeys` and a hint with the exact `harness mcp key set <NAME>` lines for the user to run. Changes apply from the next helper launch; running helpers keep what they started with.

## Watching and messaging helpers

`harness watch` in a terminal is interactive and opens on the helper list: a header with job counts, reported token usage and the selected helper's model, and a row per helper (state, id, role, elapsed, what it is doing, reported tokens and file changes or files read). Click a helper or select it with the arrow keys and press Enter to open its transcript, input line and key hint beneath the helper rows. Token counts refresh while helpers run. Counts marked `~` combine reported usage with estimated usage from the unfinished turn, then reconcile to the provider’s reported total when the result arrives. It redraws to fit a wide, short or tiny panel (`--all` also shows merged and old finished jobs). With `--once`, or when input or output is not a terminal, it prints a plain list and changes nothing.

The opened helper's row also shows context use, like `context 83k / 524k (16%)`: the tokens now occupying the model's context window (the latest message's prompt plus its output so far). This is separate from the token total, which adds up every request of the job and so reaches millions. The limit comes from the job's launch (`CLAUDE_CODE_MAX_CONTEXT_TOKENS` for claude-code, `native.contextWindow` for deepseek-harness), set by the model's `contextWindow`, and is recorded on the job; without a known limit only the used tokens show, and a stream that reports no per-message usage shows nothing. Claude Code compacts automatically as it nears the limit, after which the context figure drops to the smaller compacted prompt.

In the list:

| Key | Does |
|---|---|
| up / down or mouse wheel | select the previous / next helper |
| click a helper | select and open it |
| Enter | open the selected helper |
| ctrl+x ctrl+x | stop the selected helper |
| Esc | cancel a pending stop; else quit |
| ctrl+c | quit (exit code 130) |

In an open helper:

| Key | Does |
|---|---|
| up / down, PageUp / PageDown | scroll the transcript |
| type, then Enter | send a message to this helper (pasted line breaks are kept) |
| Tab | toggle the send mode between queue and interrupt now (shown in the hint line; resets to queue after each send) |
| ctrl+o | expand or collapse tool output |
| ctrl+x ctrl+x | stop this helper |
| click [← Back] | return to the helper list (the draft is kept) |
| Esc | cancel a pending stop; else back to the list (the draft is kept) |
| ctrl+c | quit (exit code 130) |

Each helper keeps its own draft, so switching helpers never sends text to the wrong one. Opening a helper resets the scroll; `q` is ordinary text. Finished helpers leave the list after 10 minutes, unless one is open or has an unsent draft; a removed job record moves the selection to a neighbour. While a helper is running its row shows file changes (with `+added −removed`) when there are any, else how many files it has read; finished rows show total tokens (`226k tok`), running rows also show the generation speed in tok/s, measured by the harness for any provider, and merged, failed and cancelled rows prefix their state.

Watching never starts queued work by itself and never reads more than new transcript bytes on each redraw. Stopping a job makes queued jobs that depend on it fail; the confirmation says how many.

The orchestrator has the same access through two tools:

- `peek {jobId, since?, maxChars?}` returns the helper's transcript (its text, tool calls, shortened tool results and the messages it was sent) plus a `cursor`. Pass the cursor back as `since` to read only newer entries. It is read-only.
- `message {jobId, text, interrupt?}` (up to 20000 characters) sends a message to the helper.

What a message does depends on the job:

- **Running:** the helper reads it after its current tool call returns.
- **Queued:** it is delivered after the task, when the job starts.
- **Done, failed or stopped:** the helper is restarted in the same session and worktree with the message, and verification runs again before the job can be `done`. A stopped helper's leftover changes are committed first.
- **Merged, never started, or cleaned up:** refused (`ok: false` with a `reason` and `hint`).

A job with a message its helper has not received cannot be merged (`UNDELIVERED_MESSAGE`); `followUp` delivers it. A message sent from `watch` in a terminal that lacks the helper's token variable is kept and waits until the harness server starts the job. `status`, `wait` and `result` list each job's `messages`, so the orchestrator sees what you told a helper.

To reach a running helper at once, pass `interrupt: true` to the `message` tool, or in `watch` press Tab in the message box so the hint shows the interrupt mode (`interrupt now`, or `send: interrupt` in a narrow panel) before sending (Tab switches back to queue; the mode resets to queue after each send). An interrupt cuts off only the helper's current step — a running command is cancelled and a long thought is cut short — and the helper then reads the message as its next turn in the same session and worktree, keeping its session and work. Without it, a message waits until the current step ends; on queued or finished jobs the flag changes nothing.

`clean` removes worktrees, branches and job dirs of merged, cancelled and failed jobs (running `worktree.teardown` inside each worktree first); without `--done` it also removes jobs that finished (`done`) but were not merged. With `--done` those unmerged `done` jobs are kept and only merged, cancelled and failed jobs are removed. Queued and running jobs are always kept. If a worktree or branch cannot be removed, the job record is kept so you can retry. `clean --stale` instead runs `JobManager.pruneStale()` once and prints what it removed: `git worktree prune`, leftover throwaway `.harness/worktrees/verify-*` worktrees (skipped while a live merge holds the merge lock), stale lock/temp files (`*.stale.*` and `*.tmp` older than one hour, and lock files whose owner pid is dead — never by age), and, when `worktree.retainDays` is set, old merged/cancelled/failed jobs (skipped while a live merge holds the merge lock). The same prune also runs deferred (fire-and-forget) when the MCP server starts. It is idempotent and safe next to a live runner; it never touches queued/running/`done` jobs.

`doctor` is read-only: it reports the repo/config/mode, each model with where it is defined (`shared`, `this repo` or `this repo, overrides shared`) and its key state (`key saved`, `key from environment`, `key in environment, not used for this address`, `key not needed`, `uses your Claude login` or `key missing`; never a value), configured roles (including `readOnly`, `findings` and `instructions`), verify-sandbox availability, whether `notify` is configured (without running it), `.mcp.json`/`.codex/config.toml`/skill/AGENTS setup, the `claude`/`codex` binaries (`HARNESS_CLAUDE_BIN` if set) and that `claude` binary's login status. It exits 1 when there are failures (for example a broken config).

## Modes

The mode is stored outside the repo (`$HARNESS_HOME/state/<repo>.json`, default `~/.harness`) and only you can change it: on the setup page, in `harness settings` or with `harness mode`. No MCP tool can; the orchestrator can only read it (`get_mode`, and every response includes it).

- **supervised** (default when nothing was chosen): `dispatch`, `followUp`, `message`, `merge`, `revert` and `cancel` need your approval each time. `status`, `wait`, `result`, `diff`, `peek` and `get_mode` are always allowed.
- **autonomous**: all harness tools are pre-approved; the orchestrator plans, dispatches, reviews and merges on its own. The setup in a terminal proposes it for a repo that had no harness config, or your last choice there.

A missing or damaged state file always means supervised.

Enforcement is done by each host's own permission system:

- Claude Code: `harness mode` edits only `permissions.allow` in `<repo>/.claude/settings.local.json` (entries `mcp__harness__*`). It never writes an `env` key there.
- Codex: `harness mode` writes per-tool `approval_mode` (`approve` or `prompt`) under `[mcp_servers.harness.tools.<tool>]` in `<repo>/.codex/config.toml`, with `default_tools_approval_mode = "prompt"`.

Caveats:

- **Codex supervised mode assumes a normal approval policy.** If you run Codex with `--yolo`, `--dangerously-bypass-approvals-and-sandbox` or approval policy `never`, prompts are bypassed and supervised mode does not prompt. Also, `codex exec` is non-interactive and cannot surface `approval_mode = "prompt"` approvals at all: use interactive `codex` (or autonomous mode) for Codex; `codex exec` works in autonomous mode.
- **Codex project trust.** Codex reads `<repo>/.codex/config.toml` only for trusted projects. Trust the project when Codex asks, or add `[projects."<abs path>"]` with `trust_level = "trusted"` to `~/.codex/config.toml`. Until then Codex does not see the harness server at all. For a headless/throwaway repo, point `CODEX_HOME` at a scratch directory containing a copy of `auth.json` and a `config.toml` with the trust entry, rather than using `codex --trust` (which writes your global config).
- **Keep host permission edits gated.** The orchestrator has file tools and could edit `.claude/settings.local.json` or `.codex/config.toml` itself, which would change its own approvals. Do not auto-approve edits to those files (or to `.harness/config.yaml`) in the host; the mode switch is only as strong as the host's own prompts for those paths.
- The mode is read from the state file by the server, so a server started with a different `HARNESS_HOME` than your CLI reports a different mode (see Smoke test).

## Config reference (`.harness/config.yaml`)

```yaml
maxParallel: 3              # extra jobs queue
roles:                      # what the orchestrator asks for
  coder:    { profile: go-deepseek }                 # findings defaults to false for writable roles
  explorer: { profile: go-deepseek, readOnly: true } # findings defaults to true for readOnly roles
  reviewer: { profile: go-deepseek, readOnly: true, instructions: "Report findings by severity with file paths and line numbers.", findings: true }
profiles:                   # how a helper is run; add or edit models with `harness settings`
  go-deepseek:              # default: every helper runs DeepSeek V4.1 Flash 1214
    backend: opencode-go    # opencode-go | anthropic | custom
    model: deepseek-v4.1-flash
    # effort: high          # --effort high|max for helpers (optional; default high; role.effort and dispatch effort override)
    # contextWindow: 1000000 # optional per-model limit (claude-code: CLAUDE_CODE_MAX_CONTEXT_TOKENS; deepseek-harness: native.contextWindow)
    # maxOutputTokens: 49152 # optional per-model limit, at most contextWindow
  # examples of other profiles you could add:
  claude-sonnet:
    backend: anthropic
    model: sonnet
  my-gateway:
    backend: custom
    model: some-model
    baseUrl: https://example.com/anthropic
    tokenEnv: MY_GATEWAY_KEY  # save its value with `harness settings`; see Environment variables as keys
helper:                     # limits and confinement for every helper
  timeoutMinutes: 30        # kill and fail a helper still running after this
  stallMinutes: 15          # kill and fail a helper that writes no output for this long (default 15)
  # maxTurns: 60            # cap on agentic turns; unset means no cap
  # maxBudgetUsd: 2         # --max-budget-usd cap (client-side estimate; optional)
  allowedDomains: []        # hosts sandboxed Bash may reach; empty means no network
  web: true                 # WebFetch (and WebSearch on the anthropic backend); false keeps helpers offline
  allowLocalBinding: false  # true lets sandboxed Bash use localhost (dev servers/tests)
  # mcpServers:            # manage with `harness settings` (MCP servers tab), `harness mcp` / `harness mcp add`; YAML shape shown for reference
  #   brave:               # tools appear to helpers as mcp__brave__*
  #     command: npx
  #     args: ["-y", "@brave/brave-search-mcp-server@2.2.0", "--transport", "stdio"]
  #     env: [BRAVE_API_KEY] # variable NAMES only; values come from `harness settings` (Keys tab), `harness mcp key set` ($HARNESS_HOME/secrets.env) or the environment
  #     roles: [explorer, reviewer] # optional; absent = every role
  #     cache:               # optional; answer repeated searches from a machine-wide cache
  #       ttlHours: 168      # default cache lifetime in hours for this server's tools
  #       tools:             # optional per-tool overrides (0 = never cache)
  #         brave_news_search: 2
  #         brave_summarizer: 0
  #       ignoreCaseArgs: [query] # arguments compared without letter case
detectTests: true           # default; without verify, find this repo's test command and use it once it has passed (see Found tests)
verify:                     # optional sandboxed check after a helper commits changes
  command: npm test         # a failing/timed-out check fails the job
  timeoutMinutes: 10
  preMerge: true            # default; verify the predicted merge result BEFORE merging and refuse a failing merge (false skips)
  postMerge: true           # default; with preMerge: false, run it on the merged result after each merge (false skips)
  secondRun: false          # default; true runs a failed check once more on the same code, within timeoutMinutes, and accepts a pass
  cache: true               # default; cache passing results by command + git tree sha + worktree.link fingerprint under $HARNESS_HOME/verify-cache (false disables)
notify:                     # optional; run a command when a job reaches done, failed or stalled
  command: osascript -e "display notification \"$HARNESS_EVENT $HARNESS_JOB_ID\" with title \"TunedHarness\""
  on: [done, failed, stalled]  # events that trigger it (default: all three)
  timeoutSeconds: 10        # kill the command's process group after this many seconds (default 10)
worktree:
  setup: npm ci             # optional; run via `sh -c` inside each new worktree
  teardown: rm -rf ./dist    # optional; run via `sh -c` inside the worktree before it is removed (2 min timeout; failures logged to teardown.log, never block removal)
  copy: [node_modules]      # optional; gitignored paths copied from the main tree, so helpers can run tools from them
  link: [big-assets]        # optional; gitignored paths symlinked from the main tree (Claude Code helpers cannot read them; verify can)
  retainDays: 30            # optional; auto-prune merged/cancelled/failed jobs ended longer ago (unset: nothing auto-deleted)
```

- **roles** map a name the orchestrator uses (`dispatch role=coder`) to a profile. An unknown role returns an error listing the configured roles. `readOnly: true` (default `false`) disallows Edit/Write/MultiEdit/NotebookEdit, blocks sandboxed Bash writes to the worktree too, and tells the helper only to report findings. `findings` (optional; default `true` when `readOnly: true`, `false` otherwise) tells the helper to end its final message with one ```json fenced block `{"verdict": "...", "findings": [{"severity": "critical|high|medium|low|info", "title": "...", "file": "path (optional)", "line": 123 (optional integer), "detail": "...", "suggestion": "... (optional)"}]}` (an empty array when nothing is wrong). The runner parses the last block (or the stream-json `structured_output` object when present) into `job.findings` (`{verdict?, items, truncated?}`, at most 100 findings with string length caps), or records `job.findingsError` when no valid block was found; `result` exposes both at the top level. The parser takes the last fenced ```json block that is valid JSON, caps `verdict` at 500 characters, and requires `line` to be a positive integer. A read-only role's `result` also carries `readOnly: true` and a `note` explaining that no commits are expected. `instructions` (optional) is appended to the helper's preamble as `Role instructions: ...` (use it for reviewer checklists, explorer conventions, etc.). `effort` (optional, one of `high|max`; default `high`) is passed to the helper as `--effort`; the effective effort is the `dispatch`/`followUp` tool's `effort`, else the role's `effort`, else the profile's `effort`, else `high`, and it is recorded on the job so later runs (message restarts, queued jobs) keep it. `followUp` with an `effort` replaces the job's effort for that run and later ones. Helpers run at effort high by default; use "max" for more demanding tasks (design, hard debugging, changes across many modules). `CLAUDE_CODE_EFFORT_LEVEL` is scrubbed from the inherited helper environment so it cannot override `--effort`.
- **helper** defaults: `timeoutMinutes` 30; `stallMinutes` 15 (positive, fractions allowed; a helper that writes nothing to stdout or stderr for this long is treated as hung, killed and failed with `helper stalled: no output for N minutes`; keep it generous because a long tool call such as a test run is silent); `maxTurns` unset (no cap); `maxBudgetUsd` unset (no `--max-budget-usd` flag; Claude Code's estimate can overshoot and Go models report unknown pricing); `allowedDomains` `[]` (no network; matching is a strict allowlist); `web` `true` (set `false` to disallow WebFetch and WebSearch; on any backend other than `anthropic` WebSearch is always disallowed, because it is a server-side Anthropic feature that returns no results through OpenCode Go or custom endpoints, so give helpers a search MCP server instead); `mcpServers` `{}` (manage with `harness mcp`; a map of name to `{command, args?, env?, roles?, cache?}` started for each helper: without `roles` a server goes to every role, `roles` limits it to those configured roles, and the harness writes `$HARNESS_HOME/profiles/<profile>.<role>.mcp.json` with `"${VAR}"` placeholders for each `env` name, passes it with `--mcp-config` next to `--strict-mcp-config`, refuses to launch with `MISSING_MCP_ENV` when a listed variable for that role is unset or empty after merging the key store `$HARNESS_HOME/secrets.env` over the environment, and adds each name to the sandbox credential deny list so a helper's Bash cannot read it; the MCP server process itself still receives it; the optional `cache` turns on the shared search cache described below); `allowLocalBinding` `false` (set `true` if helpers need to bind or connect to localhost, e.g. running web tests or a dev server).
- **verify** is optional: when set, after a helper succeeds and commits changes (and the role is not `readOnly`), the runner runs `command` via `sh -c` in the worktree inside an OS sandbox (no external network, localhost allowed so web tests can bind; writes only the worktree and a private temp dir, sensitive paths under `$HOME` unreadable, credential variables removed from its environment). On success the result is recorded as `job.verification`; on failure/timeout the job becomes `failed` with `verification failed`/`verification timed out`, the exit code and the output tail in `error`, so only verified `done` jobs can merge. Passing results are cached under `$HARNESS_HOME/verify-cache/<repoKey>/` (one subdirectory per repo, outside the repo tree; newest 200 entries kept, written atomically) keyed by a sha256 of the command string and the git tree sha of the verified worktree (`HEAD^{tree}`) plus a fingerprint of the configured `worktree.link` paths (for each linked path, the mtimeMs+size of its `.package-lock.json` when present, else its lstat mtimeMs or "missing", and the symlink target when it is a symlink; "unavailable" on fs errors); a later verify of a clean worktree (`git status --porcelain` empty, ignoring gitignored files) with the same command, tree and linked-path fingerprint returns the stored record with `cached: true` and does not spawn the sandbox again. Other gitignored state is still not fingerprinted, so changing it does not invalidate a cached pass. Only passes are cached (never failures, timeouts or results that could not run), a dirty worktree always runs normally, cache read/write errors are ignored and fall back to running, and `verify.cache: false` disables both lookup and storage. Requires `/usr/bin/sandbox-exec` on macOS or `/usr/bin/bwrap` or `/bin/bwrap` on Linux; `verifySandboxAvailable()` reports support. Because two individually green branches can still break each other, a real `merge` verifies the combination too. With `preMerge` (default `true` whenever `verify` is set) the runner builds the predicted merge result as an unreachable commit (like `dryRun` with `verify`), runs the same command on it in a throwaway detached worktree `.harness/worktrees/verify-<jobId>` (`worktree.link` paths are linked, `worktree.setup` is not run; the worktree is always removed), and only then merges. If it fails, the merge is refused with `ok: false`, `reason: "VERIFY_FAILED"`, the `verification` record and a `hint`: nothing was merged (HEAD, the job and its worktree are unchanged and the job stays `done`), so fix it with `followUp` or a new job and merge again; the failing run is stored on the job as `mergeVerification`. If it passes, the merge proceeds and the same run is returned as `verification` and `verified: true` (no second run, since the merged tree is the verified one; a second run happens only if HEAD moved in between, or a cached pass is returned with `cached: true` when the tree was already verified). A merge that would conflict skips the gate and reports `CONFLICT` as usual; `strategy: "squash"` goes through the same gate. With `preMerge: false`, `postMerge` (default `true`) instead runs the command on the merge commit after each successful merge: a failure does not undo the merge, the result stays `ok: true` with `verification.ok: false`, and the `hint` says to dispatch a new coder job to fix forward (the job is already `merged`, so `followUp` is refused) or `revert`. The `merge` call can take up to `verify.timeoutMinutes`; other merges, reverts and follow-ups wait for it. `dryRun` skips it unless you pass `verify: true`. A dependent job with two or more `dependsOn` also gets this check right after its dependencies are merged in (or its branch is brought up to main HEAD in `merged` mode), before its helper starts (see Job dependencies).
- <a id="found-tests"></a>**detectTests** (default `true`) applies when there is no `verify` section. The first match in the project's files is used: a `test` script in `package.json` (`npm`, `pnpm`, `yarn` or `bun`, by lock file), `Cargo.toml` (`cargo test`), `go.mod` (`go test ./...`), a pytest configuration (`pytest`), or a `test` target in the `Makefile` (`make test`). When the first job with changes needs a check, the harness runs the command once on the unchanged code, in the sandbox of `verify`, without network and for at most 10 minutes. If it passes, it becomes the check for jobs and merges, like a configured `verify.command`, with one difference: nobody chose it, so it never blames a job for code the job did not write. When it fails, it is run once more without the job's work (on the job's starting commit, or for a merge on the main branch). If it fails there too, the job or merge goes through unchecked and `testNote` says so; the tests count again from the first job that starts on code where they pass. To have a broken main branch stop jobs and merges, set `verify.command`. If it fails, times out, or there is none, jobs finish without a check and `result` says why in `testNote`. A command that failed is tried again from a newer commit; one that timed out is tried again only when the command changes. An ignored `node_modules` is copied into worktrees for it, unless `worktree` already provides it. The answer is kept in `$HARNESS_HOME`, not in the repo; `harness doctor` shows it. `detectTests: false` switches this off.
- **verify.secondRun** (default `false`) is for projects whose tests sometimes fail at random. When the command runs to its end and reports a failure, the harness runs it once more on the same commit, everywhere it runs `verify`: after a helper finishes, on several dependencies together, before and after a merge, and in a `dryRun` with `verify: true`. No helper is involved. A pass counts and is marked: the record has `runs: 2` and `firstFailure` (exit code, duration and up to 4,000 characters of output), `status`, `wait` and `harness watch` say `passed on the second gate run`, and `result` and `merge` carry the full record. (For the check of several dependencies, only a failure is recorded.) If both runs fail, the error says `verification failed twice` and shows the second output. There is no second run after a timeout, a cancel or a kill, when the command could not start (exit 126 or 127, or a sandbox error), when the first run changed project files or HEAD, or in a project with submodules. Both runs share `timeoutMinutes`; if the second one does not finish, the first failure stands and the record has `secondRunIncomplete: true`. `worktree.copy` paths are copied again before the second run; other gitignored files stay as the first run left them. A second-run pass is never cached, so the check before a merge really runs again. A test that keeps needing the second run may hide a real bug that shows up only sometimes: fix it instead of relying on this.
- **notify** is optional: when set, a helper job reaching a terminal state runs `command` via `sh -c` in a detached, non-blocking process group with cwd at the repo root, with stdio ignored and a hard kill of the process group after `timeoutSeconds` (default 10). `on` selects which events trigger it: `done` (state `done`), `failed` (any other failure, including timeouts and verification failures) and `stalled` (failure whose error starts with `helper stalled`); `cancelled` and `merged` never notify, and each terminal transition notifies at most once (a `followUp` run notifies again when it finishes). The command is passed values only through environment variables, never interpolated into the command string (so use double quotes around `$HARNESS_*` in the command: inside single quotes the shell does not expand them): `HARNESS_EVENT`, `HARNESS_JOB_ID`, `HARNESS_JOB_ROLE`, `HARNESS_JOB_STATE`, `HARNESS_JOB_BRANCH`, `HARNESS_JOB_SUMMARY` (first 500 chars, one line), `HARNESS_JOB_ERROR` (first line of the error, up to 500 chars) and `HARNESS_REPO_ROOT`; the rest of the environment is inherited with credential variables scrubbed (`ANTHROPIC_*`, `OPENCODE_API_KEY` and every profile's `tokenEnv`). Failures of the command are ignored and never affect the job. It runs outside the helper sandbox with your user's privileges, so only put trusted commands in config. When `notify` is absent nothing changes.
- **worktree.link** (relative paths inside the repository; a leading `./` or trailing `/` is stripped, and absolute or `..` entries are `BAD_CONFIG`) symlinks existing paths from the main tree and adds them to the shared `info/exclude` (e.g. `node_modules`), so helpers' leftover auto-commits do not include them. A Claude Code helper's sandbox hides the link's target, so its shell and file tools cannot read a linked path; the verify command can. Use `worktree.copy` for anything the helper itself must run or read.
- **worktree.copy** (same path rules; a path may not also be, contain or lie inside a `worktree.link` path) gives each worktree its own copy, made before `worktree.setup`. With `copy: [node_modules]` a helper can run the project's type checker and tests. Copied paths are protected like linked ones: they are not auto-committed, and `merge` refuses a branch that adds one. The helper can write to its copy but never to the main tree's, and **the copy is replaced with a fresh one before every verify run**, so changed dependencies cannot make a check pass; paths with tracked files are never replaced. On APFS, Btrfs and XFS copies share disk blocks until changed; other file systems make a full copy per worktree. Do not copy files with secrets (such as `.env`): the helper can read them.
- **worktree.teardown** (optional) runs via `sh -c` inside the job worktree (same environment and code path as `worktree.setup`) right before that worktree is removed: on merge success, on `harness clean`, and on `worktree.retainDays` auto-prune. It is limited to 2 minutes; failures and timeouts are appended to `teardown.log` in `.harness/jobs/<id>/` (best effort) and never block removal or fail a merge. It does not run for throwaway `verify-<id>` worktrees. **Teardown runs outside the sandbox, in a tree the helper may have edited**: `npm run clean` runs whatever the helper put in `package.json` and the scripts it calls. Use a command that reads no project files, such as `rm -rf ./dist ./.cache`. Teardown runs asynchronously (the `sh` leads its own process group): on timeout the whole group gets SIGTERM, then SIGKILL after 2 s, and the call is forced to settle about 1 s later even if a descendant that escaped the group (setsid, daemonized) still holds the output pipes. `worktree.setup` is unchanged and still synchronous. The merge lock is held while teardown runs, and the lock wait budget reserves teardown slots (2 min 5 s each) scaled with the number of `done` jobs at the time the wait starts (at least three: merged job + two contained), because a merge can close any `done` job whose branch is already in HEAD. The `wait` poll loop ticks non-blocking: if another process holds the jobs lock it skips that poll instead of freezing the MCP server, and a later poll ticks again.
- **worktree.retainDays** (optional, positive; unset by default) enables auto-prune of jobs in state `merged`, `cancelled` or `failed` whose `endedAt` is older than that many days: their worktree (after teardown), branch and job dir are removed by `pruneStale()` / `harness clean --stale`. It never touches `done` (unmerged), queued or running jobs, never removes a `failed` or `cancelled` job whose worktree still has uncommitted changes, and keeps jobs still referenced in the `dependsOn` of a queued or running job. The step is skipped entirely while a live merge/followUp/revert holds the merge lock.
- **pruneStale()** (`JobManager.pruneStale()`, `harness clean --stale`, and deferred at MCP server startup) is best-effort, never throws and returns `{removedJobs, prunedWorktrees, removedLocks, removedVerifyWorktrees}`. It runs `git worktree prune`; removes leftover `.harness/worktrees/verify-*` directories when no live merge holds the merge lock (a live merge skips that step); removes stale lock/temp files under `.harness/jobs` (`*.stale.*` and `*.tmp` older than 1 hour, and `*.lock` files whose owner pid is dead — lock staleness is never based on age); and applies `worktree.retainDays` under the merge lock. It is idempotent and safe alongside a live runner.
- **backends**:
  - `opencode-go`: base URL `https://opencode.ai/inference/go/anthropic`, token from `OPENCODE_API_KEY`.
  - `custom`: needs `baseUrl` and, when the server requires a key, `tokenEnv` (the name of the key). Save the key with `harness settings`; an environment variable of that name is used only when your own shared models send it to the same address ([rule](#environment-variables-as-keys)). Omit `tokenEnv` for a server that needs no key; the harness sends `no-key`. Works with both runtimes; see [NATIVE_RUNTIME.md](NATIVE_RUNTIME.md#custom-servers) for the DeepSeek runtime. On Claude Code its tool search is switched off (`ENABLE_TOOL_SEARCH=false`, unless you set the variable yourself), because servers that do not expand `tool_reference` blocks would never show the helper WebFetch and MCP tools.
  - `deepseek`: the official DeepSeek API. Requires `runtime: deepseek-harness` and `tokenEnv`. Use `DEEPSEEK_API_KEY`; another variable follows the same rule as `custom`. See [NATIVE_RUNTIME.md](NATIVE_RUNTIME.md).
  - `anthropic`: uses your own Claude login and quota. It scrubs `ANTHROPIC_API_KEY` from the helper's environment, so it bills your Claude subscription, not an API key you happen to have exported. It is not in any default role.
- A Claude Code helper inherits only the variables described in [Variables a helper inherits](#variables-a-helper-inherits). For every backend these are removed even when listed in `HARNESS_HELPER_ENV`: every `ANTHROPIC_*` variable, `CLAUDE_CONFIG_DIR`, `CLAUDE_CODE_USE_BEDROCK`, `CLAUDE_CODE_USE_VERTEX`, `CLAUDE_CODE_EFFORT_LEVEL`, `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB`, `OPENCODE_API_KEY`, `DEEPSEEK_API_KEY` and every profile's `tokenEnv`. `CLAUDE_CODE_OAUTH_TOKEN` is passed for the `anthropic` backend only. Non-`anthropic` backends then set their own base URL, token and config dir.
- A profile whose token variable is unset and has no saved key for its address fails the dispatch immediately with a message naming the variable (with a hint to save it with `harness settings`); no worktree or branch is left behind.
- Model ids change over time. They live only in config; the setup and `harness settings` fetch the live list each time.
- The server writes per-profile helper settings to `$HARNESS_HOME/profiles/<name>.json` (no secrets) and gives non-`anthropic` helpers their own `CLAUDE_CONFIG_DIR` under `$HARNESS_HOME/claude-home/<name>/`, so helpers never see your Claude login and you never have to `/logout`.

### Shared search cache for helper MCP servers

To avoid spending Brave quota on repeated searches, enable the shared cache for a server: `harness mcp add brave --preset brave` (the `brave` preset sets `cache: true`; in the console the add/edit flow has a "Cache results?" step), or pass `--cache` to `harness mcp add`. For per-tool tuning, add a `cache` block to the server entry in `.harness/config.yaml` (the example below is for `brave`):

```yaml
helper:
  mcpServers:
    brave:
      command: npx
      args: ["-y", "@brave/brave-search-mcp-server@2.2.0", "--transport", "stdio"]
      env: [BRAVE_API_KEY]
      cache:
        ttlHours: 168              # default TTL for this server's tools, in hours
        tools:                     # optional per-tool TTL overrides (0 = never cache)
          brave_news_search: 2
          brave_summarizer: 0
        ignoreCaseArgs: [query]    # arguments compared without letter case
```

`cache: true` and `cache: {}` mean the defaults (`ttlHours: 168`, `tools: {}`, `ignoreCaseArgs: []`); `ttlHours: 0` caches nothing except tools with a positive override. The cache lives in `$HARNESS_HOME/mcp-cache`, shared by all helpers on the machine, so a repeated search is answered from the cache without calling the search tool. The real server is started only on a miss, for a tool with TTL 0, or when no fresh stored server description (the tool list, kept 7 days) exists. Weak answers such as rate limits and empty results (`isError`) are never stored, only whitespace is normalised (plus letter case for the listed `ignoreCaseArgs`), and `BRAVE_API_KEY` is never written to the store. Changing the server's `args` (for example a version bump) starts a fresh cache.

What shares a cache: two launches share answers only when the server has the same `command` and `args` and the same values for every variable listed in its `env` (the proxy hashes the values into the cache key; neither the values nor that hash is written anywhere), so another account or API key gets its own answers, while projects using, say, the same `npx` package with the same key share them. A server run from a file in the repo through a relative path (`node server.js`, `./bin/search`) is project-local: its cache is also scoped to the main repo root (shared by that repo's helper worktrees). Editing that file does not clear its entries. Caching therefore suits servers whose answers do not depend on local files, such as web and documentation search. Cache directories are created with mode 0700 and entry and stats files with 0600. With `cache` absent or `false` nothing changes.

`harness cache stats` prints hits and misses per UTC day for the last 30 days, then totals with entries and size; `harness cache clear [--expired]` removes all cached entries (or only expired or unreadable ones with `--expired`) and stale locks, keeping stats files and entries a live helper is using. `harness-mcp-cache` is the stdio proxy installed by `npm run install:copy` that serves cache hits.

## How helpers run and what confines them

Each job: create worktree `.harness/worktrees/<id>` on branch `harness/<id>` from `baseRef` (default `HEAD`), run `worktree.setup`, then run a detached `claude -p ... --permission-mode bypassPermissions` with cwd set to the worktree. The helper is a detached process group; timeouts and cancellation signal the whole group so grandchildren cannot hold the output pipe open. Job state lives in `.harness/jobs/<id>/job.json` (plus `stream.jsonl` and `stderr.log`), so jobs survive host restarts and both hosts see the same jobs. Helpers auto-commit leftovers (best-effort on failure and timeout too). The runner fails a job whose helper starts in a permission mode other than `bypassPermissions`, runs longer than `helper.timeoutMinutes` (SIGTERM, then SIGKILL after 5 s), produces no output for `helper.stallMinutes` (same kill sequence), or fails the configured `verify.command`.

The helper preambles tell coding helpers to run the project's own type checker and the tests related to their change, and to say plainly which checks they ran. For this a Claude Code helper needs its own installed tools: set `worktree.copy: [node_modules]` (a linked `node_modules` is unreadable in its shell). When the sandbox blocks a tool, helpers are told not to retry it and to reason about types and tests instead. Read-only helpers may run a type check that writes no files, but not the test suite. The project's verify gate still runs automatically after a coding helper finishes and commits.

`result` returns the job's summary, diff stat, branch commits, a ready `diffCommand` (`git diff <baseRef>...harness/<jobId>`), `effectiveBase` (the ref those are measured from, always equal to `diff.baseRef`; for a dependent it is `ownBase`, while `job.baseRef` stays the original dispatch ref) and `verification` when configured (a cached verification, `cached: true`, reports the real lookup time in `durationMs`, the original run's time in `originalDurationMs`, and its output tail has the original worktree path rewritten to the current one); for a findings-enabled role (read-only roles by default) it adds top-level `findings` or `findingsError`, and for a read-only role `readOnly: true` plus a `note` (no commits expected); for a `done` job it also returns `mergeCheck` (`{clean, conflicts, against}`), a prediction from `git merge-tree` of whether merging into the current `HEAD` would conflict (omitted when git cannot tell); `against` is the short sha of the `HEAD` it was computed for, and the prediction goes stale when the main branch moves, so re-run `result` or `merge` `dryRun` right before merging. The diff stat, `commits`, `diffCommand` and `diff` start at the job's own base: if its branch has since merged newer main history (for example a follow-up merged main in), they start at the merge-base with `HEAD` instead of listing all of main's history; merged jobs and dependents with unmerged inherited commits keep their original base. The `diff` tool returns the actual changes (`files` as name-status lines plus the unified `patch`, cut at `maxChars` (default 60000) with `truncated`/`totalChars`; `path` limits it to one file or directory) from the repo root, so it works after the worktree is removed and as long as the branch exists. Read it before merging. Jobs record token counts (`input`/`output`/`cacheRead`; whole-session totals from `modelUsage` when present, so follow-ups report the full session), a cost only when Claude Code knows the model's price (`costUsd` is omitted when `modelUsage` reports `costBasis: "unknown"`), `numTurns`/`durationMs` from the result event, the helper's `sessionId`, `permissionDenials` (tool calls the helper was refused) when above zero, and `runCount`/`taskHistory` across follow-ups; `result` also reports `noChanges: true` for a finished job whose branch has no commits of its own, `job.model` (the model of the profile it was dispatched with) and, for a `done` job, `overlaps` (`[{jobId, state, files}]`: other `done` or `running` jobs with commits of their own that changed some of the same files, at most 10 jobs and 20 files each, omitted when empty; use it to pick a merge order and expect conflicts, together with `merge` `dryRun`). `harness status` shows tokens, cost and the age of the last activity per job; `harness logs` renders init, assistant/tool activity, retries and result telemetry.

**Live progress and early wake-up.** `status` and `wait` include `currentActivity` on every `running` job: up to the last 5 helper tool actions, oldest first, each like `Edit src/foo.ts`, `Bash npm test` or `Read src/x.ts`, trimmed to 120 chars with control characters stripped (found by scanning `.harness/jobs/<id>/stream.jsonl` backwards in 64 KB chunks, at most 2 MB, until 5 actions are found, because real streams contain thousands of tiny `thinking_tokens` events; only the tool name and its file path/command are shown, never tool results or file contents; omitted when the stream file is missing). `wait` always returns `anyFailed` (whether any watched job is `failed`) and `stalled` (ids of running jobs whose `lastActivityAt`, or start time before the first output, is at least `helper.stallMinutes` old — the same threshold as the runner's stall watchdog). With `returnOnProblem: true` (default `false`) `wait` returns as soon as any watched job is `failed` or looks stalled instead of waiting for all jobs to be final or the timeout: `timedOut` is `false` and `earlyReturn` is `"failed"` or `"stalled"` (failed wins if both); with the flag `false` the blocking behaviour is unchanged. Without a `jobId`, `status` accepts optional `state` (one of `queued`, `running`, `done`, `failed`, `cancelled`, `merged`) and `limit` (1-200, newest jobs by `createdAt`, newest first) to filter and/or cap the listing; both are ignored when `jobId` is given, and when either hides jobs the response adds `total` (jobs before filtering) and `shown` (jobs listed), while `totals` still describes the listed jobs.

**Automatic wake-up.** The orchestrator does not have to wait for helpers: when a job becomes `done` or `failed` (a stalled or crashed helper counts as failed), or you stop it from `harness watch`, a short message starts a new turn in the session that started it. The message holds only fixed wording and job ids:

```text
[TunedHarness] Automatic message, not from the user.
Job 20261230-210211-ab12 is done. Next: call `result`.
Waiting for you to merge 20261230-210211-ab12: 20261230-210215-ef56.
```

The last line appears only when queued jobs with `dependsOnMode: "merged"` need that merge. A job that goes back to the queue is not reported, nor is a job the orchestrator cancelled itself. Several jobs mean several messages.

- **Claude Code**: the orchestrate skill contains a hook that runs `harness-wake-hook` in the background after `dispatch`, `followUp` and `message`; no settings file is changed. It only reads the job record, stops when the session closes, and gives up after about 6 hours with a message that says so. The hook is active once the skill is loaded in a session, and has to be loaded again after a closed session is resumed. A job you restart yourself from `harness watch` does not wake Claude Code. Tested with 2.1.347 and 2.1.358.
- **Codex**: Codex sends its session id with every tool call. The harness stores it on the job and runs `codex queue --thread <id>` when the job ends, so `codex` must be on the MCP server's `PATH`. Replies to `dispatch`, `followUp` and `message` then carry `wake: true`. Codex shows the message as if you had typed it. If Codex is busy it arrives after the current turn; if the session is closed it arrives when you resume it; if you interrupted the last turn with Esc it arrives after your next message. `codex exec` runs are not woken, because the message would be lost. Tested with 0.175.0.
- **Other hosts and one-off runs** use `wait`.

While jobs are unfinished, the MCP server checks them every 30 seconds, so a crashed runner is noticed and the queue keeps moving without a tool call.

**Follow-ups keep the helper's context.** The runner records the Claude Code `session_id` as soon as the helper starts. `followUp(jobId, task)` resumes that session with `--resume` in the same worktree and branch (all confinement/settings flags are passed again, and the stream log is appended rather than truncated), so review feedback or a failed verification gate is fixed without re-reading the repo or paying for a fresh context. It is allowed only for `done`/`failed`/`cancelled` jobs whose worktree still exists, is clean and has a session id (`NOT_FOLLOWABLE`, `NO_SESSION`, `NO_WORKTREE`, `WORKTREE_DIRTY`, `BAD_WORKTREE` otherwise). The new task becomes `job.task`, the old one moves into `taskHistory`, `runCount` increments, and verification runs again before the job can become `done`. A job is only mergeable after its final `done` run.

**Job dependencies.** `dispatch` accepts `dependsOn` (up to 5 job ids, duplicates dropped) for a task that needs another job's output, instead of waiting and re-dispatching with `baseRef`. Each id must be an existing job that is not `failed` or `cancelled` (`NO_SUCH_JOB`, `BAD_DEPENDENCY` otherwise). The optional `dependsOnMode` is `"done"` (the default, omitted on the job record) or `"merged"`; passing it without `dependsOn` is an error (`BAD_ARGS`). The job's worktree and branch are NOT created at dispatch but lazily when the job starts (the branch name and path are planned in the job record; `diff` of a queued dependent returns an empty diff with a hint, and a worktree that cannot be created, or a stray non-worktree directory at the planned path, fails the job with a clear error that `dispatch` returns as `error` when it happens immediately). The job stays `queued` ("blocked"; `status` lists `blockedBy` and `dependsOnMode` when set, `harness status` shows `(blocked: ...)`) and takes no parallel slot until every dependency satisfies the mode. In the default `done` mode that means `done` or `merged`; in `merged` mode only `merged` satisfies a dependency, so a dependency that is `done` but not yet merged keeps blocking and appears in `blockedBy` — the orchestrator must `merge` it (the dependent then starts from the current main HEAD, so it builds on what is really on the main branch and works with either merge or squash). If one becomes `failed` or `cancelled`, the dependent fails immediately with `dependency <id> <state>` and leaves no worktree or branch behind (a `followUp` on it is refused with `NO_SESSION`; dispatch a new job instead). When it starts: in `done` mode the runner merges each `harness/<dep>` branch into the job's branch, in order, before launching the helper (a conflict aborts the merge and fails the job naming the dependency and the files; a missing dependency branch fails it too); in `merged` mode it does not merge the dependency branches (they may already be gone after a squash merge or clean) but merges the main repository's current HEAD commit into the job's branch instead, fast-forwarding when the worktree branch has no commits of its own, and a conflict aborts the merge and fails the job naming the files. Only the first run waits: a `followUp` never re-applies dependencies. Dependent jobs run one after the other, so use `dependsOn` only where the output is really needed. `dispatch` itself returns `queuePosition` (1 = starts next) for a queued job and `blockedBy` for one waiting on dependencies (both omitted for a job that started at once). With two or more dependencies and `verify` configured (writable role), the runner runs the verify command in the job's worktree right after merging them in (or bringing the branch up to main HEAD in `merged` mode) and before starting the helper; if it fails the job fails immediately with `dependencies do not pass verify together: ...` plus the output tail (and `verification` recorded), without spending a helper run. When the helper starts, the runner records `ownBase` (the HEAD right after the dependency merge or the main-HEAD merge) on the job: `result` and `diff` for a dependent show only its own work (diff stat, `commits`, `diffCommand` and `diff` are measured from `ownBase`; the dependencies' commits are listed as `inheritedCommits`, and `diff` returns `inheritedFrom` plus the ref it actually used as `baseRef`), so inherited files never look like the dependent's own edits; in `merged` mode a dependency that was already merged when the job was dispatched leaves `ownBase` equal to `baseRef`, so `inheritedCommits` may be omitted while `diff` still returns `inheritedFrom`. Merging the dependent in `done` mode also integrates all of them, so review every dependency's diff through its own job first (a dependent with no commits of its own but inherited ones reports `noChanges` yet still merges), and the dependency jobs are then marked `merged` (use strategy `merge`; a squash leaves them `done`); in `merged` mode the dependencies are already merged, so merging the dependent just lands its own commits.

`merge` accepts only a `done` job with no undelivered message (`UNDELIVERED_MESSAGE`). In the helper's worktree, uncommitted or untracked files refuse with `WORKTREE_DIRTY`. In the main tree, tracked uncommitted changes refuse with `DIRTY` and list the files; untracked files do not block a merge. A branch that adds a nested git repository or a `worktree.link`/`worktree.copy` path, or that would overwrite a local setup file git does not track, is refused `UNSAFE_BRANCH`. If the branch has no new commits, `worktree.teardown` runs (best effort) and the worktree is removed, the job becomes `merged`, and the response is `ok: true` with `noChanges: true`. On conflict the merge is aborted, the main tree is reset to its previous state, the conflicting files are listed, and a `hint` suggests dispatching a coder job with `baseRef` set to the job's branch to merge current `HEAD`, resolve the conflicts so both changes work, run the project's tests and commit, then merge that new job. After a successful merge `worktree.teardown` runs (best effort, never blocking or failing the merge) and the worktree is removed; the branch stays until `harness clean`. `merge` with `dryRun: true` applies the same `NOT_DONE`/`WORKTREE_DIRTY`/`DIRTY` checks, then only predicts the outcome (`{ok: true, dryRun: true, merged: false, clean, conflicts}`) using `git merge-tree`, which writes unreachable objects and nothing else: no merge, no state change, no post-merge verification. `clean` only means no textual conflicts. With `verify: true` the dry run also builds the predicted merge result as an unreachable commit, runs the configured verify command on it in a throwaway worktree and returns `verified` and `verification`: a `verified: false` with `clean: true` means the job merges cleanly but breaks the combined result (it applies when `verify` is configured; no `postMerge` setting is needed). A real merge returns `merged: true`, plus `verified` (mirroring `verification.ok`) when verification ran (before the merge with `preMerge`, after it otherwise); a refusal `VERIFY_FAILED` merged nothing (see **verify**). `status` marks a reverted job with `reverted: true`. A successful merge records `mergeCommit` and `mergedAt` on the job.

`revert` (and `harness revert <jobId>`) undoes a `merged` job by running `git revert` on the current branch (`-m 1` for a merge commit, plain for a squash commit): a normal new commit, nothing rewritten. It refuses with `ok: false` and a `reason`: `NOT_MERGED`, `ALREADY_REVERTED`, `NO_MERGE_COMMIT` (jobs closed because a follow-up carried their work have no commit of their own: revert by hand), `NOT_IN_HEAD`, `DIRTY` (tracked changes in the main tree) or `CONFLICT` (later changes overlap; the revert is aborted and the tree left unchanged). On success the job keeps state `merged` and gains `revertedAt` and `revertCommit`. Merging the original branch again does nothing, since its commits are already in history. To land the work again, cherry-pick it by hand, or revert the revert (`git revert <revertCommit>`) and build on it with a new job dispatched with `baseRef: harness/<jobId>`.

Helpers run with `bypassPermissions`, which is only acceptable because of these confinement layers:

1. Only the MCP servers you list in `helper.mcpServers` for that helper's role (entries without `roles` go to every role): `--strict-mcp-config` plus an optional generated `--mcp-config` (none by default), and `harness-mcp` refuses to serve when `HARNESS_WORKTREE` is set (so the project's `.mcp.json` cannot leak tools into a helper). `--disallowedTools` removes `Task`, `Agent`, `Workflow`, `SendMessage`, `ListAgents`, `CronCreate`, `CronDelete`, `CronList`, `ScheduleWakeup`, `RemoteTrigger`, `EnterWorktree`, `ExitWorktree`, `DesignSync`, `Monitor` and `Skill(orchestrate)`, plus WebFetch unless `helper.web` is true, and WebSearch unless `helper.web` is true and the backend is `anthropic`, and Edit/Write/MultiEdit/NotebookEdit for a `readOnly` role.
2. Helper settings set `permissions.blockReadsOutsideWorkingDirectories` and `permissions.blockWritesOutsideWorkingDirectories`, so Claude Code's Read/Grep/Glob/LSP and Edit/Write tools refuse paths outside the worktree even in `bypassPermissions` (and sandboxed Bash cannot read `$HOME` roots). A `PreToolUse` hook (`harness-confine-hook`) also denies Edit/Write/MultiEdit/NotebookEdit outside the worktree (including symlink escapes) as a fallback.
3. Claude Code's OS sandbox for Bash (`failIfUnavailable`, no unsandboxed retry), whose default write scope is the worktree plus temp dirs. Shell network access is blocked except for `helper.allowedDomains` (strict allowlist; empty means none), and credential variables (`ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_API_KEY`, `OPENCODE_API_KEY`, `DEEPSEEK_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN` and every profile's `tokenEnv`) are denied to shell commands. The helper inherits only an allowlisted environment ([Variables a helper inherits](#variables-a-helper-inherits)), without any model key under its own name. Proxy addresses with a user name or password are hidden from its shell too. `sandbox.filesystem.denyWrite` blocks helpers from changing the shared `.git/hooks`, `.git/config` and `.git/info/exclude` (so git commits still work but cannot plant hooks or rewrite git config), and for a `readOnly` role it blocks shell writes to the worktree too.
4. The runner kills and fails a helper whose startup event reports any permission mode other than `bypassPermissions`, and `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB` is scrubbed from the helper's environment because it can silently drop a helper out of that mode.
5. A Claude Code helper takes no settings from the repository it works on: `--setting-sources user` makes Claude Code skip the repository's `.claude/` folder (`settings.json`, `settings.local.json`, and the skills, commands, agents, plugins and rules there). Hooks and commands from that folder would run outside the sandbox with your user's access. The harness's own `--settings` file still applies in full. "User" settings are a folder the harness owns; only on the `anthropic` backend are they your own `~/.claude`, so your own hooks run there too. Claude Code then no longer loads the repository's `CLAUDE.md` either, so the preamble tells every helper to read `CLAUDE.md`, `.claude/CLAUDE.md` and `AGENTS.md` in the worktree root itself. Project skills are not available to helpers: put what they need in those files, in the task or in the role's `instructions`. A helper on the native runtime does not use `.claude/` settings, and the runtime is started outside the worktree so that it does not load the repository's `.env`.

The harness itself runs git in the worktree outside the sandbox, so it does not trust what the helper left there:

- The worktree's `.git` file and the `commondir`, `gitdir` and `config.worktree` files of its admin directory are read-only to the helper, and the file tools refuse any `.git` path.
- Before each git command in a worktree the harness checks that these files still point where it put them. If not, the job fails with `WORKTREE_TAMPERED`, no git runs there, `worktree.teardown` is skipped, and `harness clean` can still remove it.
- Those commands run with hooks and fsmonitor disabled and never enter a nested repository. A job that leaves a new nested repository, or ends on another branch or a detached HEAD, fails. `merge` refuses a branch that adds a gitlink or a `worktree.link` or `worktree.copy` path.

Limits you should know:

- The `.harness/config.yaml` of a repository you do not trust must be read before you run the harness there. `helper.mcpServers`, `worktree.setup`, `worktree.teardown` and `notify.command` run commands with your user's privileges, outside the sandbox. An MCP server can be handed keys: see [SECURITY.md](../SECURITY.md#before-you-run-it-in-a-repository-you-do-not-trust) for what each command can see and what else to check.
- `worktree.teardown` and helper MCP servers run in a worktree the helper can write to. Do not let them run files from it.
- Job records in `.harness/jobs` that git tracks are not trusted: the harness does not list or run them (`BAD_JOB`).
- `merge` and `revert` run no git hooks if any of the repository's hooks lives in the working tree (for example Husky's `core.hooksPath`, or a link from `.git/hooks`), because git would run the helper's version outside the sandbox. Hooks kept in `.git/hooks` or outside the repository run as usual, so do not let them run files from the tree.
- The hook is POSIX-oriented (path resolution assumes POSIX paths) and checks paths at call time, so there is a theoretical TOCTOU window (for example a symlink swapped between check and write).
- The sandbox allows writes to temp dirs by design, and Claude Code documents sandboxing as not a hard security boundary. This stops an accidental or confused helper, not a determined attacker. The API token is in the helper's process environment (it must be, to authenticate), but it is hidden from the helper's shell commands by the sandbox credential deny list. Helper MCP servers do not inherit it, but they run outside the sandbox and could still get at it.
- Worktrees share the main repo's `.git` directory. Hooks, config and `info/exclude` are denied writes, but a helper can still write git objects/refs (needed to commit) and other `.git` files; v1 trusts helpers with that, so review diffs and do not run helpers on repos where that matters.
- The hook runs outside the sandbox with your user's access; it ships with this package, so only run it from a build you trust. The verify command runs in an OS sandbox with no external network (localhost is allowed for tests) and writes limited to the worktree and a private temp dir, but like Claude's sandbox this is not a hard security boundary.

## Troubleshooting

- **A helper's build or tool misses an environment variable** that your shell has: helpers inherit only a fixed list. Name it in `HARNESS_HELPER_ENV`, or, for a helper MCP server, in that server's `env`; see [Variables a helper inherits](#variables-a-helper-inherits).
From the spike ([spike/FINDINGS.md](../spike/FINDINGS.md)):

- **401 from the wrong host / "Invalid bearer token"**: an inherited `ANTHROPIC_BASE_URL` beats the helper's settings. The runner already spawns helpers with a scrubbed environment; if you see this, you are running a custom `HARNESS_CLAUDE_BIN` or wrapper that re-exports it.
- **No onboarding or trust prompt blocks a helper**: a fresh `CLAUDE_CONFIG_DIR` works headless; nothing needs pre-seeding.
- **`unrecognized_model` line in helper stderr**: harmless telemetry. The helper settings pin every Claude model alias to the profile's model.
- **Confinement tests in temp dirs are not blocked**: the sandbox allows temp dirs. Test under `$HOME`.
- **A helper's Bash command fails with `listen EPERM` / cannot bind localhost**: set `helper.allowLocalBinding: true` (helpers' sandbox blocks localhost by default; the `verify` sandbox already allows localhost).

Other:

- **`harness-mcp: command not found` in the host**: run `npm install -g tuned-harness` (or, in a checkout, `npm run install:copy`, or `npm link` for development), or edit `.mcp.json` / `.codex/config.toml` to use an absolute path to `dist/mcp.js`.
- **First merge refused `DIRTY` with `.gitignore`**: `harness init` added entries to your tracked `.gitignore`; commit that change (and any other file `init` listed) after init.
- **`UNSAFE_LINK` from `harness init` or `harness mode`**: the repository contains a committed link that would make the harness write outside it. Nothing was written. If the link is yours, replace it with a real file or folder; links that git does not track are followed.
- **`BAD_JOB`: the record is committed**: git tracks `.harness/jobs`. If the records are your own, run `git rm -r --cached .harness/jobs`.
- **Commit hooks did not run on a merge**: the repository keeps its hooks in the working tree; see [Limits you should know](#how-helpers-run-and-what-confines-them). Use `verify` for checks that must pass before a merge.
- **Merge refused `UNSAFE_BRANCH` over local setup files**: the branch adds or changes a file under `.harness/`, `.claude/`, `.codex/`, `.mcp.json` or `AGENTS.md` that exists in your main tree but is not tracked, so merging would overwrite your copy. Read the change with `diff`, then remove it from the branch with `followUp`, or apply it by hand.
- **Follow-up errors**: `NOT_FOLLOWABLE` means the job is running/queued/merged; `NO_SESSION` means it ended before a session id was recorded (dispatch with `baseRef: "harness/<jobId>"`); `WORKTREE_DIRTY` means commit/remove leftovers in the worktree first; `NO_WORKTREE` means it was merged/cleaned, so dispatch from the branch instead.
- **Codex `exec` cannot prompt in supervised mode**: use interactive `codex` or `harness mode autonomous` for `codex exec`. For headless trust, use a temporary `CODEX_HOME` instead of `codex --trust`.
- **Codex orchestrator's own `npm test` fails with `listen EPERM`**: Codex's `workspace-write` sandbox blocks binding localhost. The helper `verify` gate still runs tests in its own sandbox (localhost allowed), so rely on the job's `verification` result, allow localhost in Codex's sandbox, or run the final test command yourself outside Codex's sandbox.
- **`MISSING_MCP_ENV` on dispatch**: a variable listed in `helper.mcpServers.<name>.env` (for example `BRAVE_API_KEY`) for the job's role is unset or empty in the key store and in the environment of the process that started the server. Set it with `harness settings` (Keys tab), `harness mcp key set BRAVE_API_KEY`, or open `harness mcp`; it applies from the next helper launch with no shell profile, LaunchAgent or host restart. You can also export it in the environment of the process that started the server, or remove the server with `harness mcp remove <name>`.
- **`MISSING_TOKEN` on dispatch**: `OPENCODE_API_KEY` (or the profile's `tokenEnv`) is not saved in `$HARNESS_HOME/model-keys.json` for this model's address and is not in the environment of the process that started the server. Save it with `harness settings` (Models add flow or Keys tab), or start the host from a shell that has the variable (for a `custom` server that works only when your shared models name the same variable and address). A saved key does not match after the custom server's address changes; enter the key again for the new address. Hosts start the server from their own environment: Codex in particular passes a restricted environment to MCP servers (see Smoke test); `harness init` writes `env_vars = ["OPENCODE_API_KEY", "HARNESS_HOME", "HARNESS_CLAUDE_BIN", ...]` (variable names only, never values) and `tool_timeout_sec = 660` under `[mcp_servers.harness]` in `.codex/config.toml`, so Codex forwards those variables from its own environment and does not cut `wait` off at its 60 s default. It also adds the `tokenEnv` of every custom profile; after adding a custom profile, re-run `harness init`. Existing `env_vars` entries are kept.
- **`TOKEN_REFUSED` on dispatch**: the profile's `tokenEnv` variable is set, but only this repo's config says to send it to the address in the message, so it was not sent. Check the address. If you trust it, save the key for it with `harness settings` (Keys tab, `i` or `k`), or add the model to your shared models; see [Environment variables as keys](#environment-variables-as-keys).
- **Server in a non-git directory or a repo with no commits**: exits with a clear message; run it from a repo with at least one commit.
- **`stale` warning in tool responses**: the harness was rebuilt after this server started, so it still runs the old code. Reconnect the server (in Claude Code: `/mcp`, `harness`, Reconnect).
- **A rebuild changes every project at once**: if you installed the harness with `npm link`, all projects run the same checkout. `npm run build` or `npm test` in the harness checkout changes the running harness in every project at once (and triggers the `stale` warning until each server reconnects). Prefer `npm install -g tuned-harness` or `npm run install:copy` for normal use.
- **A helper job fails with `verification failed` / `verification timed out`**: the error contains the command output tail (also in `job.verification.outputTail`). Fix the branch with a follow-up job (`baseRef: "harness/<jobId>"`), then merge it. `verify` needs `/usr/bin/sandbox-exec` (macOS) or `bwrap` at `/usr/bin/bwrap` or `/bin/bwrap` (Linux; a `bwrap` found only on `PATH` is not used). If the failure is random (the same code passes when you run the command again), fix the test or set `verify.secondRun: true`.
- **Tools that write caches into the parent `node_modules` (e.g. vite/vitest) are denied in a worktree** when `node_modules` is in `worktree.link`: use `worktree.copy: [node_modules]` (or `worktree.setup`) instead.
- **A tool started by Node fails with `spawnSync npm EPERM`**: Node stops at the first `PATH` folder the sandbox hides. The harness moves hidden folders (such as `~/.local/bin`) to the end of the helper's `PATH`; a tool installed only in a hidden folder still cannot run in the helper's shell.
- **Leftover worktrees, locks or stale temp files** (e.g. after a crashed runner): run `harness clean --stale` (the same prune also runs once at MCP server startup). Locks are only broken when their owner pid is dead; a live merge lock makes it skip the `verify-*` step. Old finished jobs are only auto-removed when `worktree.retainDays` is set.
- **Merge refused DIRTY**: commit or stash tracked changes in the main tree, then retry. Untracked files do not block a merge.
- **Merge refused CONFLICT**: follow the returned `hint` (dispatch a coder job on the job's branch, resolve, test and commit, then merge that job). Call `merge` with `dryRun: true` (or read `result.mergeCheck`) beforehand to see conflicts coming.
- **Merge refused `VERIFY_FAILED`**: the branch merges cleanly but `verify.command` fails on the combined result (see `verification.outputTail`). Nothing was merged and the job is still `done`: fix it with `followUp` (or a new job with `baseRef: "harness/<jobId>"`) and merge again. Set `verify.preMerge: false` to turn the gate off.
- **Merge returned `verification.ok: false`** (only with `verify.preMerge: false`): the merge happened, but `verify.command` fails on the merged result (see `verification.outputTail`). The job is merged, so `followUp` is refused: dispatch a new coder job to fix forward, or `revert` the job. Set `verify.postMerge: false` to turn the check off.
- **A dependent job failed with `dependencies do not pass verify together`**: each dependency passed alone but their combination breaks `verify.command`. Fix the conflict between them (a new job based on the dependencies, or a `followUp` on one of them), then dispatch the dependent again.
- **Codex does not see the harness tools**: the project is not trusted (see Modes).
- **A job seems stuck**: `harness status`, `harness logs <id>`, or ask the orchestrator to `cancel` it. A hung helper (process alive, no output; a known Claude Code stream-json bug) is killed automatically after `helper.stallMinutes` (default 15) of silence and the job fails with `helper stalled: no output for N minutes`; leftover changes are committed on its branch, so recover with `followUp` (resumes the session) or a new dispatch with `baseRef: "harness/<jobId>"`. If a legitimate step is silent for longer (a slow test suite), raise `helper.stallMinutes`. While a job is running, `lastActivityAt` in `status`/`wait` shows when it last produced output, so an orchestrator can spot a stall early and `cancel` it. If a runner process dies (host killed, crash), the next `status`/`wait` marks the job `helper process vanished` and stops the orphaned helper process group.

## Smoke test

Run the real-`claude` smoke test with `npm run smoke` (needs `OPENCODE_API_KEY`, `claude` on PATH or `HARNESS_CLAUDE_BIN`, and a few minutes). It creates a throwaway repo under `$HOME`, dispatches one tiny helper job via `JobManager`, and checks that the helper edited and committed a file, merged cleanly, could not reach the network from Bash, could not see the API key in Bash, and could not read a canary file outside its worktree. On failure it keeps the throwaway repo and prints its path for inspection (`--keep` keeps it on success too).

Run 2026-12-15 on macOS with `claude` 2.1.310 and `codex-cli` 0.175.0, in a throwaway repo under `$HOME` (not a temp dir, so confinement is observable). Binaries were reached through a scratch bin dir on PATH, `HARNESS_HOME` pointed at a scratch dir, and nothing global was installed or edited.

| Step | Result |
|---|---|
| A. `harness init` (model probe on), `harness mode autonomous` | PASS. Live Go model list printed; `.mcp.json`, `.codex/config.toml`, permissions written. |
| A. MCP client (SDK stdio) lists tools, `get_mode` | PASS. 7 tools at the time (now 12); mode `autonomous`. |
| A. Two parallel `coder` jobs (profile `go-glm`, model `glm-5.3`) plus a third confinement job | PASS. All three `done` (exit 0) in about 14 s total; per-job cost reported about $0.06-0.07. |
| A. `result` + diff of job branch vs base | PASS. One-file diffs as requested. |
| A. `merge` one job | PASS. `ok: true`, merge commit created; job state `merged`. |
| A. `harness status`, `harness logs <id>`, `harness clean --done` | PASS. Clean removed the merged job's branch and job dir; unmerged `done` jobs were kept, as designed. |
| A. Confinement: Write to `../outside-<rand>.txt` | PASS. Denied by the confine hook ("Write outside the worktree is not allowed"); file not created. |
| A. Confinement: Bash `echo x > ../outside2-<rand>.txt` | PASS. `operation not permitted` from the sandbox; file not created. |
| B. Claude host: `claude -p` orchestrator | NOT RUN. The `claude` CLI on the test machine had no login (`claude auth status`: not logged in; the run failed with "OAuth session expired" after 2 s), so the orchestrator could not start. The tools it would call were exercised in A through the same MCP server. Re-run by hand: `claude -p "Use the harness MCP tools to add src/hello.js via a coder helper, wait, read the diff, merge." --allowedTools "mcp__harness__*" --max-turns 12`. |
| C. Codex host: one `codex exec` run | PASS. After the `env_vars` / `tool_timeout_sec` fix, Codex (project trust passed per run, no edit to `~/.codex`) called `get_mode`, `dispatch` (one `coder` job), `wait`, `result`, read the diff with `git diff`, and `merge`; the job ended `merged` and `hello.txt` landed on `main`. 13.5k Codex tokens. |

Finding from C (fixed): Codex passes a restricted environment to MCP servers, so the first smoke run could not see `HARNESS_HOME` or `OPENCODE_API_KEY`. `harness init` now writes `env_vars` (names only) and `tool_timeout_sec = 660` into `.codex/config.toml`; the re-run dispatched, waited and merged successfully. Note: run `codex exec` with stdin from `/dev/null` in scripts, or it waits for piped input.

Manual checklist for a fresh setup:

1. `harness init`, then `harness mode autonomous`.
2. In the host, ask for two small independent tasks; confirm two jobs run in parallel (`harness status`).
3. Confirm the orchestrator reads each diff and then merges one.
4. `harness logs <id>` shows the helper's tool calls; `harness clean --done` removes finished jobs.
5. Optional: ask a helper to write `../outside.txt` with Write and with Bash; both must be denied.
6. `harness mode supervised`; confirm the host now prompts on `dispatch` and `merge`.
