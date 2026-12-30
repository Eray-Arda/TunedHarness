#!/usr/bin/env node
// Grades all records of one folder: node scripts/benchmark/report.mjs --dir DIR [--unclear] [--json FILE]
// Judgements live in DIR/judgements.json: { "<run id>": { "A3": true, "0": "bug-id" | "real" | "false", ... } }.
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { grade } from "./grade.mjs";
import { SETUPS } from "./setups.mjs";
import { clusterInterval, median, passRate } from "./stats.mjs";
import { taskById } from "./tasks/index.mjs";

export function loadGraded(dir) {
  const file = join(dir, "judgements.json");
  const judged = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  return readdirSync(dir).filter((f) => /__r\d+\.json$/.test(f)).sort().map((f) => {
    const id = f.slice(0, -5);
    const record = JSON.parse(readFileSync(join(dir, f), "utf8"));
    const task = taskById(record.task);
    return { id, record, taskDef: task, ...grade(record, task, judged[id] ?? {}), task: record.task, setup: record.setup, role: record.role, source: record.source };
  });
}
const pct = (n) => (Number.isFinite(n) ? `${Math.round(n * 100)}%` : "–");

if (process.argv[1] && import.meta.url.endsWith("report.mjs") && process.argv[1].endsWith("report.mjs")) {
  const arg = (name) => { const i = process.argv.indexOf(`--${name}`); return i < 0 ? undefined : process.argv[i + 1]; };
  const all = loadGraded(arg("dir"));
  for (const role of [...new Set(all.map((r) => r.role)), "all"]) {
    console.log(`\n${role}`);
    for (const s of SETUPS) {
      const rows = all.filter((r) => r.setup === s.id && (role === "all" || r.role === role));
      if (!rows.length) continue;
      const [lo, hi] = clusterInterval(rows);
      const sum = (f) => rows.reduce((n, r) => n + (f(r) ?? 0), 0);
      console.log(`  ${s.id.padEnd(9)} pass ${rows.filter((r) => r.pass).length}/${rows.length} ${pct(passRate(rows))} [${pct(lo)}–${pct(hi)}]  median ${Math.round(median(rows.map((r) => (r.record.wallMs ?? 0) / 1000)))}s  unclear ${sum((r) => r.unclear.length)}  leaks ${rows.filter((r) => r.leak).length}  breaches ${rows.filter((r) => r.readOnlyBreach).length}`);
    }
  }
  if (process.argv.includes("--fails")) for (const r of all) if (!r.pass || r.unclear.length) console.log(`${r.id}: ${r.detail.join("; ")}${r.unclear.length ? ` | unclear ${r.unclear.join(",")}` : ""}${r.record.error ? ` | ${r.record.error.slice(0, 160)}` : ""}${r.leak ? ` | LEAK ${r.record.outside[0]}` : ""}`);
  if (arg("json")) writeFileSync(arg("json"), JSON.stringify(all.map(({ record, taskDef, ...r }) => r), null, 1));
}
