# Security policy

## Reporting a vulnerability

Please do not open a public issue. Use **Report a vulnerability** on this repository's [Security tab](https://github.com/Eray-Arda/TunedHarness/security/advisories/new). Include the version or commit, your operating system, and steps to reproduce.

This is a small project maintained in spare time, so there is no guaranteed response time. Only the latest commit on `main` gets fixes.

## What counts

Useful reports include:

- a helper writing outside its worktree, or reading files it should not
- a credential reaching a helper's shell, a log or a file in the repo
- shell network access that the config does not allow
- a repository's contents running code on your machine outside the sandbox

These limits are known and documented in the [reference](docs/REFERENCE.md#how-helpers-run-and-what-confines-them):

- The sandbox is a guard against mistakes, not a hard security boundary.
- Helpers can write git objects and refs, because worktrees share the main `.git` directory.
- `worktree.setup`, `worktree.teardown` and `notify.command` from `.harness/config.yaml` run with your user's privileges. Read that file before using the harness in a repo you do not trust.
- `worktree.teardown` runs outside the sandbox in a worktree the helper has edited. Do not let it call scripts from that worktree.
- The experimental native runtime is weaker on macOS: a helper's shell can read API keys from the environment of your other processes, and a process that detaches itself can outlive the job. See its [current limits](docs/NATIVE_RUNTIME.md#current-limits).
