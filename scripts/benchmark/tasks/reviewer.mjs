// Six review tasks: five changes with planted bugs, one without. Bugs are applied to checked, working code.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { ROOT, git } from "../scratch.mjs";
import { CODER_TASKS } from "./coder.mjs";

const FORMAT = [
  "",
  "Report only real defects: behaviour that differs from the specification, or that breaks something that worked before.",
  "Do not report style, naming, missing tests or possible improvements. Report every defect as its own finding with the",
  "file, the line, what goes wrong and an input that shows it. If there is nothing wrong, return an empty findings list.",
].join("\n");

const coder = (id) => CODER_TASKS.find((t) => t.id === id);
const reference = (id) => {
  const dir = join(ROOT, "scripts/benchmark/reference", id);
  return Object.fromEntries(readdirSync(dir).map((f) => [`src/${f}`, readFileSync(join(dir, f), "utf8")]));
};
const commitFiles = (commit, paths) => Object.fromEntries(paths.map((p) => [p, git(ROOT, ["show", `${commit}:${p}`])]));

/** Put the planted bugs into the good code; each text must occur exactly once. */
export function plant(files, bugs) {
  const out = { ...files };
  for (const b of bugs) {
    if (out[b.file].split(b.from).length !== 2) throw new Error(`cannot plant ${b.id}`);
    out[b.file] = out[b.file].replace(b.from, () => b.to);
  }
  return out;
}

/** Leave out the visible tests that would point straight at a planted bug. */
function withoutTests(files, names) {
  let text = files["tests/run.mjs"];
  for (const name of names) {
    const at = text.search(new RegExp(`^(?:await )?test\\("${name}"`, "m"));
    const end = text.indexOf("\n});\n", at);
    if (at < 0 || end < 0) throw new Error(`no visible test '${name}'`);
    text = text.slice(0, at) + text.slice(end + 6).replace(/^\n/, "");
  }
  return { ...files, "tests/run.mjs": text };
}

const review = (id, origin, message, good, bugs, prompt, drop = []) => {
  const source = coder(origin);
  const planted = plant(good, bugs);
  bugs = bugs.map((b) => {
    const mark = b.to || b.from.trim();
    const at = (b.to ? planted : good)[b.file].indexOf(mark);
    return { ...b, line: (b.to ? planted : good)[b.file].slice(0, at).split("\n").length };
  });
  return {
    id, role: "reviewer", source: source.source, needsModules: source.needsModules, files: drop.length ? withoutTests(source.files, drop) : source.files, snapshot: source.snapshot,
    change: { message, files: planted }, good, bugs, provenBy: source, prompt: prompt + "\n" + FORMAT,
  };
};
const description = (id) => coder(id).prompt.split("\nRules:")[0].trim();
const made = "Review the latest commit (HEAD) of this repository. It completes the implementation in src/. README.md is the specification.";
const real = (id) => `Review the latest commit (HEAD) of this TypeScript repository. The commit was meant to do this:\n\n<description>\n${description(id)}\n</description>\n\nTests follow in a separate commit.`;

export const REVIEWER_TASKS = [
  review("review-limiter", "sliding-rate-limiter", "Complete the rate limiter", reference("sliding-rate-limiter"), [
    { id: "window-edge", required: true, file: "src/window.mjs", from: "now - t < this.windowMs", to: "now - t <= this.windowMs",
      match: [/<=|exact|boundary|edge|windowMs|expir/i] },
    { id: "one-key-too-many", required: true, file: "src/limiter.mjs", from: "this.#windows.size >= this.maxKeys", to: "this.#windows.size > this.maxKeys",
      match: [/maxKeys|evict/i] },
    { id: "header-case", required: true, file: "src/http.mjs", from: "name.toLowerCase() === \"x-api-key\"", to: "name === \"x-api-key\"",
      match: [/case/i] },
    { id: "retry-after", required: false, file: "src/http.mjs", from: "Math.ceil(d.retryAfterMs / 1000)", to: "Math.round(d.retryAfterMs / 1000)",
      match: [/retry-?after|Math\.round|ceil/i] },
  ], made, ["SlidingWindow expires events once the window has passed", "RateLimiter evicts least recently used keys",
    "handleRequest manages quota and submit routes"]),
  review("review-scheduler", "task-scheduler", "Complete the task runner", reference("task-scheduler"), [
    { id: "one-attempt-short", required: true, file: "src/scheduler.mjs", from: "attempts <= task.retries + 1;", to: "attempts <= Math.max(1, task.retries);",
      match: [/retr(?:y|ies)|attempt/i] },
    { id: "skipped-dependency", required: true, file: "src/scheduler.mjs", from: "states.some((s) => s === \"failed\" || s === \"skipped\")", to: "states.some((s) => s === \"failed\")",
      match: [/skipped/i] },
    { id: "locale-order", required: false, file: "src/graph.mjs", from: ".map((t) => t.id).sort();", to: ".map((t) => t.id).sort((a, b) => a.localeCompare(b));", byInspection: true,
      match: [/localeCompare|code.?unit|lexicograph|sort/i] },
  ], made, ["runTasks retries failed attempts"]),
  review("review-logs-clean", "log-report", "Complete the log pipeline", reference("log-report"), [], made),
  review("review-cache-store", "cache-store", "feat: cache store for MCP answers", commitFiles("8108505", ["src/mcp-cache-store.ts"]), [
    { id: "expiry-edge", required: true, file: "src/mcp-cache-store.ts", from: "return now >= entry.expiresAt ? undefined : entry;", to: "return now > entry.expiresAt ? undefined : entry;",
      match: [/expir/i] },
    { id: "key-order", required: true, file: "src/mcp-cache-store.ts", from: "for (const k of Object.keys(src).sort()) out[k]", to: "for (const k of Object.keys(src)) out[k]",
      match: [/order|sort|canonical/i] },
    { id: "wrong-lock-name", required: true, file: "src/mcp-cache-store.ts", from: "`${name.slice(0, -\".json\".length)}.lock`", to: "`${name}.lock`",
      match: [/\.json\.lock|lock (?:path|file|name)|skippedLocked|lockPath/i] },
    { id: "lock-per-process", required: true, file: "src/mcp-cache-store.ts", from: "withLockSync(`${file}.lock`", to: "withLockSync(`${file}.${process.pid}.lock`", byInspection: true,
      match: [/process\.pid|per.process|pid|concurren|race|mutual/i] },
  ], real("cache-store")),
  review("review-effort", "effort-setting", "feat: configurable helper effort", commitFiles("eb80cc5", ["src/config.ts", "src/jobs.ts", "src/profiles.ts", "src/runner.ts"]), [
    { id: "wrong-priority", required: true, file: "src/config.ts", from: "return role?.effort ?? profile?.effort;", to: "return profile?.effort ?? role?.effort;",
      match: [/resolveEffort|preced|priorit|override|role/i] },
    { id: "lost-on-resume", required: true, file: "src/profiles.ts", from: "if (input.effort !== undefined) {", to: "if (input.effort !== undefined && !input.resumeSessionId) {",
      match: [/resum/i] },
    { id: "runner-ignores-effort", required: true, file: "src/runner.ts", from: "      effort: resolveEffort(cfg.roles[job.role], profile),\n", to: "", byInspection: true,
      match: [/runner/i] },
  ], real("effort-setting")),
  review("review-transcript", "transcript-paging", "fix: transcript paging and output limits", commitFiles("f6d7d2a", ["src/transcript.ts"]), [
    { id: "remaining-count", required: true, file: "src/transcript.ts", from: "count += j - i;", to: "count += 1;",
      match: [/count|remaining/i] },
    { id: "hint-counts-lines", required: true, file: "src/transcript.ts", from: "+${rows.length - 3} lines", to: "+${content.length - 3} lines",
      match: [/content\.length|hidden|hint|\+N|negative|lines/i] },
    { id: "leading-indent-lost", required: true, file: "src/transcript.ts", from: "text.replace(/\\n+$/, \"\").split", to: "text.trim().split", byInspection: true,
      match: [/trim|leading|indent|whitespace/i] },
  ], real("transcript-paging")),
];
