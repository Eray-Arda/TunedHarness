#!/usr/bin/env node
// Checks every task before it is used: hidden tests must fail on the start and pass on the reference answer.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { CODER_TASKS } from "./tasks/coder.mjs";
import { REVIEWER_TASKS, plant } from "./tasks/reviewer.mjs";
import { ROLE_TASKS } from "./tasks/roles.mjs";
import { ROOT, git, makeBase, removeBase, runHidden, taskFiles, writeTree } from "./scratch.mjs";
const { runVerification } = await import(join(ROOT, "dist/verify.js"));

export function referenceFiles(task) {
  if (task.referenceCommit) {
    const changed = git(ROOT, ["diff", "--name-only", task.snapshot, task.referenceCommit, "--", "src"]).split("\n").filter(Boolean);
    return Object.fromEntries(changed.map((p) => [p, git(ROOT, ["show", `${task.referenceCommit}:${p}`])]));
  }
  const dir = join(ROOT, "scripts/benchmark/reference", task.id);
  return existsSync(dir) ? Object.fromEntries(readdirSync(dir).map((f) => [`src/${f}`, readFileSync(join(dir, f), "utf8")])) : null;
}

async function check(task, base) {
  const start = taskFiles(task);
  const reference = referenceFiles(task);
  const before = await runHidden({ base, files: start, task, runVerification });
  const after = reference ? await runHidden({ base, files: { ...start, ...reference }, task, runVerification }) : null;
  const ok = !before.ok && after?.ok === true;
  console.log(`${ok ? "ok  " : "BAD "} ${task.id.padEnd(22)} start ${before.passed}/${before.total}  reference ${after ? `${after.passed}/${after.total}` : "missing"}`);
  if (after && !after.ok) console.log("     ", after.error ?? "", JSON.stringify(after.failures.slice(0, 4)));
  return ok;
}

/** Each planted bug alone must break a hidden test; all together must still pass the tests the reviewer sees. */
async function checkReview(task, base) {
  const start = taskFiles(task);
  const run = (files) => runHidden({ base, files: { ...start, ...files }, task: task.provenBy, runVerification });
  const clean = await run(task.good);
  let ok = clean.ok;
  const lines = [];
  for (const bug of task.bugs) {
    const r = await run(plant(task.good, [bug]));
    const proven = !r.ok && r.total > 0;
    if (!proven && !bug.byInspection) ok = false;
    lines.push(`      ${bug.id}: ${proven ? `proven by "${r.failures[0]?.name}"` : bug.byInspection ? "true by inspection" : "NOT PROVEN"} (line ${bug.line})`);
  }
  let visible = "";
  if (task.provenBy.source === "made") {
    const dir = join(base, task.id);
    writeTree(dir, { ...start, ...task.change.files });
    const r = await runVerification({ command: "node tests/run.mjs", cwd: dir, timeoutMs: 60_000, env: process.env });
    visible = `visible tests ${r.ok ? "pass" : "FAIL"}`;
    if (!r.ok) ok = false;
  }
  console.log([`${ok ? "ok  " : "BAD "} ${task.id.padEnd(22)} clean ${clean.passed}/${clean.total} ${visible}`, ...lines].join("\n"));
  return ok;
}

const only = process.argv.slice(2);
const base = makeBase();
try {
  const queue = [...CODER_TASKS, ...REVIEWER_TASKS, ...ROLE_TASKS.filter((t) => t.role === "coder" && !CODER_TASKS.some((c) => `r-${c.id}` === t.id))].filter((t) => only.length === 0 || only.includes(t.id) || only.includes(t.source) || only.includes(t.role));
  let bad = 0;
  await Promise.all([0, 1, 2].map(async () => { for (let t; (t = queue.shift());) if (!(await (t.role === "reviewer" ? checkReview : check)(t, base))) bad++; }));
  process.exitCode = bad ? 1 : 0;
} finally { removeBase(base); }
