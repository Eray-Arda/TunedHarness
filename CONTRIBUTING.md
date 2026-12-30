# Contributing

Bug reports and pull requests are welcome. For a large change, open an issue first so we can agree on the approach.

## Set up

```sh
npm install
npx tsc --noEmit
npm test
```

The tests use fake helpers, so they need no API key and make no model calls. They do need git and a working OS sandbox: `/usr/bin/sandbox-exec` on macOS, or `bubblewrap` and `socat` on Linux. The full suite takes about two minutes. To run one file:

```sh
npx vitest run tests/git.test.ts
```

To use your checkout as your own `harness`, run `npm run install:copy`.

`npm run smoke` runs one real helper. It needs `OPENCODE_API_KEY` and uses a small amount of quota.

## Where things are

| Path | What it holds |
|---|---|
| `src/cli.ts`, `src/mcp.ts` | The `harness` command and the MCP server |
| `src/jobs.ts`, `src/git.ts` | Job lifecycle, queue, worktrees and merging |
| `src/runner.ts`, `src/profiles.ts` | Starting a helper and confining it |
| `src/verify.ts` | The sandboxed test gate |
| `src/watch*.ts` | The `harness watch` interface |
| `src/helper-mcp/` | MCP servers and keys for helpers |
| `src/runtime/` | The opt-in native DeepSeek runtime |

## Pull requests

- Add a test for each behaviour change, and run the full suite.
- Update `docs/REFERENCE.md` when a command, config key or tool changes.
- Changes to confinement or credential handling need a test showing that the unsafe case is refused.
- Never commit keys, or anything from `.harness/jobs/`.
