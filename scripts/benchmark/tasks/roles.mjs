// Tasks for comparing role instructions. The prompts are bare, like an everyday dispatch: how to review, answer or
// finish is left to the role instructions under test. Four of the tasks are known to be hard.
import { ROOT, git } from "../scratch.mjs";
import { CODER_TASKS } from "./coder.mjs";
import { EXPLORER_TASKS } from "./explorer.mjs";
import { REVIEWER_TASKS } from "./reviewer.mjs";

const pick = (tasks, ids, change) => ids.map((id) => {
  const t = tasks.find((x) => x.id === id);
  return { ...t, id: `r-${id}`, prompt: change(t.prompt) };
});
const show = (commit, paths) => Object.fromEntries(paths.map((p) => [p, git(ROOT, ["show", `${commit}:${p}`])]));

const coder = (id, commit, tests, prompt, testCommit = commit, referenceCommit = commit) => ({
  id: `r-${id}`, role: "coder", source: "real", snapshot: `${commit}^`, needsModules: true, prompt: prompt.trim(),
  allowed: [/^src\//, /^tests\//, /^docs\//, /^README\.md$/], verify: "npx tsc --noEmit", hidden: { commit: testCommit, tests }, referenceCommit,
});
const HARD_CODER = [
  coder("aged-out", "586c9f6", ["tests/watch-app.test.ts"], `
In \`harness watch\` a finished job should leave the list after 10 minutes, but the last one never does: the selected job
is always kept, so it only disappears when I select another one. Fix this. A finished job that is open, or that has an
unsent message draft, should stay. When the selected job leaves the list, the selection should move to its neighbour.`, "8a11c7e"), // the change's own test was wrong; this is its corrected version
  coder("editor-edges", "1041373", ["tests/config-editor.test.ts", "tests/helper-mcp-config-edit.test.ts"], `
Fix these problems in how config files are edited (src/config-editor.ts, src/yaml-text.ts, src/helper-mcp/config-edit.ts):

1. Adding a nested key under a scalar, for example ttlHours under \`cache: true\`, fails. The scalar should become a map.
   Adding under a list must be refused with BAD_ARGS and name the dotted key of the list.
2. When the config file is a symbolic link, saving replaces the link with a regular file. The link must stay, and the
   real file must keep its mode. A dangling link is BAD_CONFIG.
3. Two edits of the same path in one save must leave the last value. An edit of a section followed by an edit of a key
   inside it, in one save, fails; both must apply in order.
4. Setting a list index past the end pads the list with nulls. Refuse it, and any index that is not a whole number, with
   BAD_ARGS.
5. Editing with a wrong repo path creates directories before it fails. It must fail with NO_CONFIG and create nothing.
6. Removing the last MCP server also deletes the comments the user wrote on that section. Keep such a section.
7. Blank lines at the start and end of the file get lost.`, "edace70", "edace70"),
  coder("check-errors", "39880be", ["tests/model-check.test.ts"], `
Improve the error handling of src/model-check.ts:

1. A damaged model-keys.json makes listModels and testModel throw. listModels should return ok: false and testModel a
   failed "key" step, both with the error's message.
2. The \`claude auth status\` check ignores the environment the caller passed.
3. On a 404 the message blames only the model. Say that the address can be wrong too, and add the server's own message
   when there is one.
4. For other error answers, show the message inside a JSON body instead of the raw JSON. When the body is over the size
   limit, show its first part instead of nothing. The key must never be visible, not even a part of it that was cut off
   at the limit.
5. firstOutputMs should be the time of the first event that carries output (text, thinking or a tool call), not of the
   first bytes. A stream that ends without any output is a failed "stream" step.
6. Listeners added to the caller's abort signal are never removed.`),
];

const CAUSES = [
  ["Adding `ttlHours` under `helper.mcpServers.brave.cache` with applyEdits fails when the file has `cache: true`. Which function should have prepared for this, and why does it not?",
    [/prepareForAdd/, /null/i]],
  ["A user's .harness/config.yaml is a symbolic link. After one save it is a regular file. Which function does that, and which call in it?",
    [/writeAtomic/, /renameSync|rename/i]],
  ["Someone sets index 5 of a list with one item through applyEdits. What happens to the list in the expected data, and in which function?",
    [/assignChild/, /null|pad/i]],
  ["Editing with a repo path that does not exist fails, but leaves new directories behind. Why?",
    [/lock/i, /mkdir|creat/i]],
  ["Removing the last MCP server with removeServer deletes the section even when the user wrote a comment on it, but deleting the same key with applyEdits keeps it. What is the difference?",
    [/pruneEmptyBlockMap/, /sectionHoldsComments|hasCommentText|pruneEmptySections/]],
];
const HARD_EXPLORER = [{
  id: "r-causes", role: "explorer", source: "real", snapshot: "1041373^",
  prompt: ["These problems were reported for the config editor in this repository (src/config-editor.ts and src/helper-mcp/config-edit.ts). Find the cause of each.", "",
    ...CAUSES.map(([text], i) => `Q${i + 1}. ${text}`), "", "Start each answer with A1:, A2: and so on."].join("\n"),
  key: CAUSES.map(([, all], i) => ({ id: `A${i + 1}`, all, wrong: [], required: true })),
}];

/** Real first versions of two modules. The listed defects are the ones later commits had to fix; findings are judged by hand. */
const known = (...ids) => ids.map((id) => ({ id, required: false, file: "-", match: [] }));
const HARD_REVIEWER = [
  { id: "r-review-editor", role: "reviewer", source: "real", snapshot: "eb90321^", handJudged: true,
    change: { message: "refactor: general editor for harness config files",
      files: show("eb0a054", ["src/config-editor.ts", "src/yaml-text.ts", "src/helper-mcp/config-edit.ts"]) },
    bugs: known("scalar-parent", "symlink", "same-path-twice", "list-padding", "missing-dirs", "comment-section", "parent-child", "numeric-key", "comments-moved", "blank-lines", "line-endings"),
    prompt: `Review the latest commit (HEAD) of this TypeScript repository. It adds a general editor for the harness's two YAML
files (.harness/config.yaml and the shared models.yaml). applyEdits applies a list of edits (a key path and a value, or
undefined to delete) in one save: locked, validated as a whole, written atomically, and refused when the value on disk is
no longer the expected one. Everything the user did not edit, such as comments, formatting and other keys, must survive.
The helper MCP commands now use it too. Tests follow in a separate commit.` },
  { id: "r-review-check", role: "reviewer", source: "real", snapshot: "ed0918a^", handJudged: true,
    change: { message: "feat: list and test a server's models", files: show("ed0918a", ["src/model-check.ts"]) },
    bugs: known("damaged-keys", "env-ignored", "raw-json", "long-body-empty", "first-output", "no-output-ok", "listener-leak", "login-not-abortable"),
    prompt: `Review the latest commit (HEAD) of this TypeScript repository. It adds src/model-check.ts: listModels fetches a
server's model list, and testModel checks one model step by step (installed or logged in, reachable, key, model, stream,
tools) with one small streamed request and measures the time to the first output. Both report problems as results with a
clear message, never by throwing, can be cancelled by the caller, and never show the key. Tests follow in a separate commit.` },
];

export const ROLE_TASKS = [
  ...pick(CODER_TASKS, ["csv-ledger", "task-scheduler", "sliding-rate-limiter", "watch-readable", "effort-setting"], (p) => p.split("\n\nRules:\n- Change only files under src/ and tests/.")[0].replace(/\n+Finish with a short summary[\s\S]*$/, "")),
  ...HARD_CODER,
  ...pick(EXPLORER_TASKS, ["explore-relay", "explore-locks", "explore-stall", "explore-messages"],
    (p) => p.replace(/In your final message answer every question[\s\S]*$/, "Start each answer with A1:, A2: and so on.")),
  ...HARD_EXPLORER,
  ...pick(REVIEWER_TASKS, ["review-limiter", "review-scheduler", "review-logs-clean", "review-cache-store", "review-transcript"],
    (p) => p.replace(/\n+Report only real defects:[\s\S]*$/, "")),
  ...HARD_REVIEWER,
];
