#!/usr/bin/env node
// Compares role instructions: node scripts/benchmark/roles-report.mjs --dir DIR [--sheet FILE] [--json FILE]
// --sheet writes what still needs a judgement, shuffled and without the group; put the verdicts in DIR/judgements.json:
//   { "<run id>": { "A3": true, "0": "<bug id>" | "real" | "trivial" | "false" } }  (the key of each sheet line is in FILE.key)
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { grade, splitAnswers } from "./grade.mjs";
import { VARIANTS } from "./instructions.mjs";
import { mean, median, random } from "./stats.mjs";
import { taskById } from "./tasks/index.mjs";

/** Hidden tests that already pass before any work, so that they do not count as an achievement. */
export const START_PASSED = { "r-aged-out": 28, "r-editor-edges": 73, "r-check-errors": 21, "r-effort-setting": 50 };

export function quality(record, task, judged = {}, startPassed = 0) {
  const g = grade(record, task, judged);
  const items = record.findings?.items ?? [];
  if (task.role === "coder") {
    const h = record.hidden ?? { passed: 0, total: 0 };
    return { ...g, score: record.state === "done" && h.total > startPassed ? Math.max(0, (h.passed - startPassed) / (h.total - startPassed)) : 0 };
  }
  if (task.role === "reviewer") {
    const verdicts = items.map((_, i) => judged[i]);
    // A clean change has no defects to find; it only counts for false and trivial findings.
    return { ...g, score: task.bugs.length ? g.score : NaN, noise: verdicts.filter((v) => v === "false" || v === "trivial").length, real: verdicts.filter((v) => v === "real").length, items: items.length };
  }
  return { ...g, items: items.length };
}

/** Mean per task first, then over tasks, so that slow or long tasks do not decide the result alone. */
export function perTask(rows, f, how = mean) {
  const by = new Map();
  for (const r of rows) { const v = f(r); if (Number.isFinite(v)) by.set(r.task, [...(by.get(r.task) ?? []), v]); }
  return new Map([...by].map(([t, v]) => [t, how(v)]));
}
/** Paired comparison with the control over tasks: a difference, or a ratio when `ratio` is set. */
export function versus(rows, control, f, { ratio = false, how = mean } = {}, rounds = 10_000) {
  const a = perTask(rows, f, how), b = perTask(control, f, how);
  const d = [...a.keys()].filter((t) => b.has(t)).map((t) => (ratio ? Math.log(a.get(t) / b.get(t)) : a.get(t) - b.get(t)));
  const rand = random(1), sims = Array.from({ length: rounds }, () => mean(d.map(() => d[Math.floor(rand() * d.length)]))).sort((x, y) => x - y);
  const out = [mean(d), sims[Math.floor(rounds * 0.025)], sims[Math.ceil(rounds * 0.975) - 1]];
  return ratio ? out.map(Math.exp) : out;
}

if (process.argv[1]?.endsWith("roles-report.mjs")) {
  const arg = (name) => { const i = process.argv.indexOf(`--${name}`); return i < 0 ? undefined : process.argv[i + 1]; };
  const dir = arg("dir"), jf = join(dir, "judgements.json");
  const judged = existsSync(jf) ? JSON.parse(readFileSync(jf, "utf8")) : {};
  const rows = readdirSync(dir).filter((f) => /__r\d+\.json$/.test(f)).sort().map((f) => {
    const id = f.slice(0, -5), record = JSON.parse(readFileSync(join(dir, f), "utf8")), task = taskById(record.task);
    return { id, record, def: task, task: record.task, role: record.role, variant: record.variant, ...quality(record, task, judged[id], START_PASSED[record.task]) };
  });
  const time = (r) => r.record.wallMs / 1000, out = (r) => r.record.tokens?.output, input = (r) => (r.record.tokens?.input ?? 0) + (r.record.tokens?.cacheRead ?? 0);
  const n = (x, d = 0) => (Number.isFinite(x) ? x.toFixed(d) : "–");
  for (const role of ["coder", "explorer", "reviewer"]) {
    console.log(`\n${role}: difference to none [95%]`);
    const control = rows.filter((r) => r.role === role && r.variant === "none");
    for (const v of Object.keys(VARIANTS)) {
      const mine = rows.filter((r) => r.role === role && r.variant === v);
      if (!mine.length) continue;
      const avg = (f, how) => mean([...perTask(mine, f, how).values()]);
      const q = versus(mine, control, (r) => r.score).map((x) => n(x * 100)), t = versus(mine, control, time, { ratio: true, how: median }).map((x) => n(x, 2)), o = versus(mine, control, out, { ratio: true, how: median }).map((x) => n(x, 2));
      console.log(`  ${v.padEnd(9)} n${mine.length} quality ${n(avg((r) => r.score) * 100)}% (${q[0]} [${q[1]}, ${q[2]}])  full pass ${mine.filter((r) => r.pass).length}  time ${n(avg(time, median))}s (x${t[0]} [${t[1]}, ${t[2]}])  output ${n(avg(out, median))} (x${o[0]} [${o[1]}, ${o[2]}])  input ${n(avg(input, median) / 1000)}k${role === "coder" ? `  out of scope ${mine.filter((r) => r.record.outOfScope?.length).length}` : `  findings ${n(avg((r) => r.items), 1)}`}${role === "reviewer" ? `  noise ${n(avg((r) => r.noise), 2)}  other real ${n(avg((r) => r.real), 2)}` : ""}  not done ${mine.filter((r) => r.record.state !== "done").length}  unclear ${mine.reduce((s, r) => s + r.unclear.length, 0)}`);
    }
  }
  if (process.argv.includes("--tasks")) for (const t of [...new Set(rows.map((r) => r.task))]) console.log(t.padEnd(26), Object.keys(VARIANTS).map((v) => { const m = rows.filter((r) => r.task === t && r.variant === v); return `${v} ${m.map((r) => n(r.score * 100)).join("/")} ${n(median(m.map(time)))}s`; }).join(" | "));
  if (arg("sheet")) {
    const list = rows.flatMap((r) => r.unclear.map((k) => {
      const f = r.record.findings?.items?.[k];
      const text = f ? `[${f.severity}] ${f.title} (${f.file ?? "?"}:${f.line ?? "?"}) ${f.detail}` : r.role === "explorer" ? splitAnswers(r.record.finalText)[k] : r.record.finalText;
      return { task: r.task, id: r.id, k, text: String(text).replace(/\s+/g, " ") };
    }));
    const rand = random(7); for (const x of list) x.o = rand();
    list.sort((a, b) => a.task.localeCompare(b.task) || (a.def ?? "").localeCompare?.(b.def ?? "") || a.o - b.o);
    writeFileSync(arg("sheet"), list.map((x, i) => `#${i} ${x.task} ${/^A/.test(x.k) ? x.k : ""} ${x.text}`).join("\n\n"));
    writeFileSync(`${arg("sheet")}.key`, JSON.stringify(list.map(({ id, k }) => [id, k])));
    console.log(`\n${list.length} to judge`);
  }
  if (arg("json")) writeFileSync(arg("json"), JSON.stringify(rows.map(({ record: r, def, ...x }) => ({ ...x, seconds: r.wallMs / 1000, tokens: r.tokens, state: r.state })), null, 1));
}
