#!/usr/bin/env node
// Runs one part of the benchmark: pilot, main, duties, parallel, context or roles. Can be stopped and started again.
// Part roles compares role instructions on DeepSeek and needs no qwen4 server; --jobs sets how many run at once.
//   BENCH_QWEN_URL=http://host:port node scripts/benchmark/run.mjs --part pilot --out DIR [--reps N] [--widths 1,4] [--tasks N] [--until EPOCH] [--dry]
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { runId } from "./run-one.mjs";
import { ROOT, git } from "./scratch.mjs";
import { SETUPS } from "./setups.mjs";
import { VARIANTS } from "./instructions.mjs";
import { CONTEXT_TASKS, DUTY_TASKS, MAIN_TASKS, ROLE_TASKS } from "./tasks/index.mjs";
import { PARALLEL_TASKS } from "./tasks/stress.mjs";

export const MAX_REPEATS = 2;
const QWEN = SETUPS.filter((s) => s.lane === "qwen");
const PILOT = ["pricing-engine", "explore-parcel", "review-limiter"];

/** Every task for every setup; the order of the setups rotates so that none is always first. */
function grid(tasks, setups, reps, extra = {}) {
  const out = [];
  for (let rep = 1; rep <= reps; rep++) tasks.forEach((task, i) => {
    for (let k = 0; k < setups.length; k++) { const s = setups[(k + i + rep) % setups.length]; out.push({ task, setup: s.id, lane: s.lane, rep, ...extra }); }
  });
  return out;
}
/** Batches run one after another; `width` is the number of jobs at once in each lane. */
export function planRuns(part, { reps, widths = [1, 2, 4], tasks = CONTEXT_TASKS.length, jobs = 6, only } = {}) {
  const ids = (list) => list.map((t) => t.id);
  if (part === "pilot") return [{ width: 1, runs: grid(PILOT, SETUPS, 1, { tag: "pilot" }) }];
  if (part === "main") return [{ width: 1, runs: grid(ids(MAIN_TASKS), SETUPS, reps ?? 3) }];
  if (part === "duties") return [{ width: 1, runs: grid(ids(DUTY_TASKS), SETUPS, reps ?? 2) }];
  if (part === "parallel") return widths.flatMap((n) => QWEN.map((s) => ({ width: n, runs: grid(PARALLEL_TASKS, [s], reps ?? 2, { tag: `p${n}` }) })));
  if (part === "context") return [{ width: 1, runs: [65536, 262144].flatMap((c) => grid(ids(CONTEXT_TASKS).slice(0, tasks), QWEN, reps ?? 2, { tag: `c${c / 1024}k`, context: c })) }];
  if (part === "roles") {
    const names = Object.keys(VARIANTS);
    const list = ids(ROLE_TASKS).filter((id) => !only || only.includes(id));
    // The order of the variants rotates, so that all of them meet the same server load.
    const runs = Array.from({ length: reps ?? 3 }, (_, r) => list.flatMap((task, i) => names.map((_n, k) => {
      const variant = names[(k + i + r) % names.length];
      return { task, setup: "ds-cc", lane: "deepseek", rep: r + 1, tag: variant, variant };
    }))).flat();
    return [{ width: jobs, runs }];
  }
  throw new Error(`unknown part '${part}'`);
}

/** Faults of the servers, the network or this benchmark, not of the model. Only these are repeated. */
export function isInfraFault(record) {
  if (record.scriptError) return true;
  if (record.state !== "failed") return false;
  if (record.serverDown) return true;
  // The DeepSeek runtime reports an unreachable server as a bare error, before the model has said or done anything.
  if (/^helper reported an error\s*(?:result \[error\]\s*)?$/.test(record.error ?? "") && !record.tokens && !record.finalText && !Object.keys(record.tools ?? {}).length) return true;
  return /\b(?:502|503|504|529)\b|overloaded|rate.?limit|\b429\b|ECONNREFUSED|ECONNRESET|ENOTFOUND|EHOSTUNREACH|ETIMEDOUT|fetch failed|socket hang up|connection error|unable to connect|MISSING_TOKEN|quota|insufficient/i.test(record.error ?? "");
}

/** A half-written or unreadable record counts as not run. */
export function readRecord(file) {
  try { const r = JSON.parse(readFileSync(file, "utf8")); return r.endedAt ? r : null; } catch { return null; }
}

async function qwenAnswers() {
  try { return (await fetch(`${process.env.BENCH_QWEN_URL}/v1/models`, { signal: AbortSignal.timeout(10_000) })).status < 500; } catch { return false; }
}

/** Counts faults per lane, so that one server's successes do not hide the other's outage. */
export function faultCounter(limit = 6) {
  const inRow = {};
  return { note(lane, fault) { inRow[lane] = fault ? (inRow[lane] ?? 0) + 1 : 0; }, stop: (lane) => (inRow[lane] ?? 0) >= limit };
}

/** The version of the harness under test, for the records. Outside a git checkout (a ZIP download) it is "unknown". */
export function benchCommit(root = ROOT) {
  try {
    const [top, commit] = git(root, ["rev-parse", "--show-toplevel", "--short", "HEAD"]).trim().split("\n");
    // A copy inside some other repository must not be given that repository's commit.
    return realpathSync(top) === realpathSync(root) && commit ? commit : "unknown";
  } catch { return "unknown"; }
}

function runChild(run, out, commit) {
  const args = [join(ROOT, "scripts/benchmark/run-one.mjs"), "--task", run.task, "--setup", run.setup, "--rep", String(run.rep), "--out", out,
    ...(run.tag ? ["--tag", run.tag] : []), ...(run.context ? ["--context", String(run.context)] : []), ...(run.variant ? ["--variant", run.variant] : [])];
  return new Promise((done) => {
    const child = spawn(process.execPath, args, { stdio: ["ignore", "ignore", "inherit"], env: { ...process.env, BENCH_COMMIT: commit } });
    child.on("close", done);
  });
}

async function main() {
  const arg = (name) => { const i = process.argv.indexOf(`--${name}`); return i < 0 ? undefined : process.argv[i + 1]; };
  const batches = planRuns(arg("part"), {
    reps: arg("reps") && Number(arg("reps")), widths: arg("widths")?.split(",").map(Number), tasks: arg("tasks") && Number(arg("tasks")),
    jobs: arg("jobs") && Number(arg("jobs")), only: arg("only")?.split(",") });
  // No run starts after this time (seconds since 1970); one already started is finished, so that slow runs are not dropped.
  const until = Number(arg("until") ?? Infinity) * 1000;
  const out = arg("out");
  const total = batches.reduce((n, b) => n + b.runs.length, 0);
  if (process.argv.includes("--dry")) { console.log(total); return; }
  const needsQwen = batches.some((b) => b.runs.some((r) => r.lane === "qwen"));
  if ((needsQwen && !process.env.BENCH_QWEN_URL) || !process.env.OPENCODE_API_KEY) throw new Error("BENCH_QWEN_URL and OPENCODE_API_KEY must be set");
  mkdirSync(out, { recursive: true });
  const commit = benchCommit();
  const log = (line) => { const l = `${new Date().toISOString().slice(11, 19)} ${line}`; console.log(l); appendFileSync(join(out, "progress.log"), l + "\n"); };
  let done = 0;
  const faults = faultCounter();
  let waiting = null;
  const untilQwenAnswers = () => waiting ??= (async () => {
    if (!(await qwenAnswers())) {
      log("WAITING: the qwen4 server does not answer");
      while (!(await qwenAnswers())) await new Promise((r) => setTimeout(r, 60_000));
      log("the qwen4 server answers again");
    }
    waiting = null;
  })();
  const one = async (run) => {
    const file = join(out, `${runId(run)}.json`);
    let record = readRecord(file);
    for (let i = 1; !(record && !isInfraFault(record)); i++) {
      if (record) {
        while (existsSync(file.replace(/json$/, `infra${i}.json`))) i++;
        if (i > MAX_REPEATS) break;
        renameSync(file, file.replace(/json$/, `infra${i}.json`));
        await new Promise((r) => setTimeout(r, 30_000));
      }
      if (run.lane === "qwen") await untilQwenAnswers();
      await runChild(run, out, commit);
      record = readRecord(file);
      if (run.lane === "qwen" && record?.state === "failed" && !(await qwenAnswers())) {
        record.serverDown = true;
        writeFileSync(file, JSON.stringify(record));
      }
      if (!record) { log(`NO RECORD ${runId(run)}`); break; }
      faults.note(run.lane, isInfraFault(record));
    }
    done++;
    const secs = record?.wallMs ? Math.round(record.wallMs / 1000) : "?";
    log(`${done}/${total} ${runId(run)} ${record?.state ?? "none"} ${secs}s${record?.hidden ? ` hidden ${record.hidden.passed}/${record.hidden.total}` : ""}${record?.scriptError ? " SCRIPT ERROR" : ""}`);
  };
  for (const { width, runs } of batches) {
    await Promise.all(["qwen", "deepseek"].flatMap((lane) => {
      const queue = runs.filter((r) => r.lane === lane);
      return Array.from({ length: width }, async () => {
        for (let run; (run = queue.shift());) {
          if (Date.now() >= until) { log(`TIME UP: ${queue.length + 1} ${lane} runs not started`); queue.length = 0; return; }
          if (faults.stop(lane)) { log(`STOPPED ${lane}: six infrastructure faults in a row`); process.exitCode = 3; return; }
          await one(run);
        }
      });
    }));
  }
  log("PART FINISHED");
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
