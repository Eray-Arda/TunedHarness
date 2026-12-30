// Twelve coding tasks: six made-up projects and six past changes to this repository, replayed.
import application from "../fixtures/application.mjs";
import backend from "../fixtures/backend.mjs";

const made = [...application, ...backend].map((f) => ({
  id: f.id, role: "coder", source: "made", prompt: f.task, files: f.files,
  allowed: f.expectedFiles.map((p) => new RegExp(`^${p.replace(/[.]/g, "\\.")}$`)),
  verify: "node tests/run.mjs",
  hidden: { source: f.hiddenTest },
}));

const RULES = [
  "",
  "Rules:",
  "- Change only files under src/ and tests/. Do not touch package.json or other files.",
  "- Keep existing behaviour and exports unless the description says otherwise.",
  "- Add or update tests for what you change.",
  "- Do not add dependencies and do not use the network.",
  "",
  "Finish with a short summary of what you changed.",
].join("\n");

/** The change's own files come from the snapshots `ID/start`, `ID/hidden` and `ID/reference`. */
const real = (id, tests, prompt) => ({
  id, role: "coder", source: "real", snapshot: `${id}/start`, needsModules: true, prompt: prompt.trim() + "\n" + RULES,
  allowed: [/^src\//, /^tests\//],
  verify: "npx tsc --noEmit",
  hidden: { snapshot: `${id}/hidden`, tests },
  reference: `${id}/reference`,
});

export const CODER_TASKS = [
  ...made,
  real("watch-narrow-rows", ["tests/watch-list.test.ts"], `
Fix two display bugs in the \`harness watch\` job list of this TypeScript repository.

1. When a job row does not fit on one line it is wrapped, and on narrow terminals (for example 20 columns) the elapsed
   time on the first wrapped line is cut off. The elapsed time must stay visible there. On that wrapped first line show
   the elapsed time in place of the state word (show the state word only when there is no elapsed time), and leave out
   the role when the line would still be too wide. No line may be wider than the terminal. Rows that fit on one line
   must not change.
2. \`stripAnsi\` lets tab characters through, which breaks column widths. Each tab must become two spaces. Newlines are
   still kept.`),
  real("transcript-paging", ["tests/transcript.test.ts"], `
Fix three bugs in how helper transcripts are read and shown (src/transcript.ts) in this TypeScript repository.

1. \`peekPage\` with \`since\` can lose entries. One log line can produce several entries, and they all share that line's
   \`end\` offset. If the page limit falls between them, the returned cursor already points past the ones that were left
   out, so they are never shown. Entries that share an \`end\` offset must be returned together or not at all. The first
   group of a page is always returned, even when it is larger than the limit.
2. In \`formatEntry\`, tool output that is not expanded is limited to 3 source lines, but one very long line can still
   wrap into dozens of rows. Limit it to 3 displayed rows after wrapping. The hint keeps its wording,
   \`… +N lines (ctrl+o to expand)\`, and N now counts the hidden rows.
3. Tool results that end in newlines show empty extra lines. Drop trailing newlines from the tool result text before
   splitting it into lines.`), // the change's own test was wrong; the hidden one is its corrected version
  real("watch-readable", ["tests/watch-format-edges.test.ts", "tests/watch-format.test.ts"], `
Fix four problems in how \`harness watch\` renders a helper's transcript (src/watch-format.ts) in this TypeScript repository.

1. A Bash call that only waits is collapsed to "◌ waiting 45s…" or "◌ waited 45s". Today any \`node -e\` command that
   contains a setTimeout is treated as a wait, so commands that do real work are hidden. Collapse a \`node -e\` /
   \`node --eval\` command only when the whole script is a single setTimeout with an empty callback, for example
   \`node -e 'setTimeout(()=>{},45000)'\`. \`sleep N\` keeps working as it does now.
2. When the job is no longer running, a tool call without a result must not look active: show the summary "no result"
   instead of "running…" or "reading…", with the glyph ◌ in dim style. A pure wait without a result then reads
   "◌ wait interrupted".
3. Text inside fenced code blocks (three backticks) loses characters because markdown is applied to it. Show code
   exactly as written, indented by four spaces, and do not show the fence lines themselves.
4. \`relPath\` shortens paths inside the worktree but not the worktree path itself. A bare worktree path must become ".",
   for example "cd /w/job && git status" becomes "cd . && git status". A longer path that merely starts with the same
   text, such as /w/job-other, must not change.`),
  real("cache-config", ["tests/mcp-cache-config.test.ts", "tests/config.test.ts"], `
Add a cache option for helper MCP servers to the configuration of this TypeScript repository (src/config.ts). This task
covers only the configuration, not a cache.

Each entry of \`helper.mcpServers\` accepts an optional \`cache\`:
- absent or \`false\`: the loaded entry's \`cache\` is undefined.
- \`true\` or \`{}\`: defaults, which are \`{ ttlHours: 168, tools: {}, ignoreCaseArgs: [] }\`.
- an object with any of \`ttlHours\` (number, 0 or more), \`tools\` (tool name to hours, 0 or more) and \`ignoreCaseArgs\`
  (list of strings). Omitted fields get the defaults.
- Negative hours are a configuration error, reported like the other ones (code BAD_CONFIG).

Export from src/config.ts:
- \`interface McpCacheConfig { ttlHours: number; tools: Record<string, number>; ignoreCaseArgs: string[] }\`
- \`const DEFAULT_CACHE_TTL_HOURS = 168\`
- \`function toolTtlHours(cache: McpCacheConfig, tool: string): number\`: the tool's own hours when set (0 counts as
  set), otherwise the server's \`ttlHours\`.

Show the option in the commented example inside \`DEFAULT_CONFIG_YAML\`, as comments only.`),
  real("effort-setting", ["tests/config.test.ts", "tests/profiles.test.ts"], `
Make the reasoning effort of helpers configurable in this TypeScript repository. Helpers are headless Claude Code
processes, and Claude Code takes the setting as the command line option \`--effort <level>\`.

- Levels are low, medium, high, xhigh and max. Export them from src/config.ts as \`EFFORT_LEVELS\` (in that order) with a
  type \`Effort\`.
- Both a profile and a role in the configuration accept an optional \`effort\`. Any other value is a configuration error
  (code BAD_CONFIG).
- Export \`resolveEffort(role, profile)\` from src/config.ts: the role's effort, else the profile's, else undefined.
  Both arguments may be undefined.
- \`buildHelperLaunch\` in src/profiles.ts accepts an optional \`effort\` and then passes \`--effort <level>\` to the helper,
  also when it resumes a session. Without it the option is left out.
- Every place that launches a helper must use the resolved effort: dispatch, follow-up and the runner. Record the
  effective effort on the job (\`effort\`) when a job is dispatched, and leave the field out when it is unset.
- Mention the setting in comments of \`DEFAULT_CONFIG_YAML\`, without changing its existing settings.`),
  real("cache-store", ["tests/mcp-cache-store.test.ts"], `
Create the module src/mcp-cache-store.ts in this TypeScript repository: a cache on disk for the answers of MCP tools.
Reuse the helpers in src/lock.ts for locks. No other source file needs to change.

Files: an entry with key K lives at \`<cacheDir>/<first two characters of K>/<K>.json\`, its lock file next to it as
\`<K>.lock\`, and daily statistics in \`<cacheDir>/stats/<YYYY-MM-DD>.json\` as \`{"hits":n,"misses":n}\`.

Export:
- \`DESCRIPTION_TTL_HOURS = 168\`.
- \`interface ResultEntry { kind: "result"; server: string; tool: string; args: Record<string, unknown>; storedAt: number;
  expiresAt: number; result: unknown }\` and \`interface DescriptionEntry { kind: "description"; server: string;
  storedAt: number; expiresAt: number; serverInfo: { name: string; version: string }; instructions?: string; tools: unknown[] }\`.
- \`normaliseArgs(args, ignoreCaseArgs: string[])\`: a copy in which every string at any depth is trimmed and has each run
  of whitespace replaced by one space. Top-level strings whose key is in \`ignoreCaseArgs\` are also lowercased.
- \`resultKey(upstream: { command: string; args: string[] }, tool, normalisedArgs)\` and \`descriptionKey(upstream)\`:
  SHA-256 hex strings. They depend on command, args, tool and arguments, but not on the order of object keys at any
  depth. The two functions never give the same key.
- \`entryPath(cacheDir, key)\` and \`lockPath(cacheDir, key)\`.
- \`readFresh<T extends { expiresAt: number }>(cacheDir, key, now = Date.now()): T | undefined\`: undefined when the entry
  is missing, unreadable or \`now >= expiresAt\`. It never throws for a damaged file.
- \`writeEntry(cacheDir, key, entry)\`: atomic, and leaves no temporary files behind.
- \`recordStat(cacheDir, kind: "hit" | "miss", now = Date.now())\`: adds one to the counter of that UTC day, safely when
  several processes do it.
- \`readStats(cacheDir, days, now = Date.now()): { date: string; hits: number; misses: number }[]\`: the last \`days\` UTC
  days, newest first, without days that have no file.
- \`cacheSummary(cacheDir): { entries: number; bytes: number }\`: number and total size of entry files, without locks and
  statistics; zeros when the directory does not exist.
- \`clearCache(cacheDir, { expiredOnly: boolean, now?: number }): { removed: number; skippedLocked: number }\`: removes entry
  files, or with \`expiredOnly\` only expired and unreadable ones. An entry whose lock belongs to a live process is kept,
  with its lock, and counted in \`skippedLocked\`. Locks of dead processes are removed. Statistics are never touched.`),
];
