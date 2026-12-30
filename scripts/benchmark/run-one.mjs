#!/usr/bin/env node
// Runs exactly one job in its own process and writes one record.
//   node scripts/benchmark/run-one.mjs --task ID --setup ID --rep N --out DIR [--context N] [--tag NAME] [--variant NAME]
// Needs BENCH_QWEN_URL (and BENCH_QWEN_TOKEN) for qwen4 setups, OPENCODE_API_KEY for DeepSeek ones.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { pathToFileURL } from "node:url";
import { LIMITS, configYaml, limitEnv, setupById } from "./setups.mjs";
import { roleInstructions } from "./instructions.mjs";
import { ROOT, branchFiles, createScratchRepo, makeBase, removeBase, runHidden } from "./scratch.mjs";

const FINAL = new Set(["done", "failed", "cancelled", "merged"]);
const dist = (name) => import(pathToFileURL(join(ROOT, "dist", name)).href);

export const runId = (r) => [r.task, r.setup, ...(r.tag ? [r.tag] : []), `r${r.rep}`].join("__");

export function redactor(env) {
  const secrets = ["OPENCODE_API_KEY", "DEEPSEEK_API_KEY", "BRAVE_API_KEY"].map((k) => env[k]).filter((v) => v && v.length >= 8);
  const host = env.BENCH_QWEN_URL ? new URL(env.BENCH_QWEN_URL).host : null;
  return (text) => {
    let out = String(text);
    for (const s of secrets) out = out.split(s).join("[REDACTED]");
    return host ? out.split(host).join("[QWEN-SERVER]") : out;
  };
}

/** Start from a clean environment: this process may itself run inside Claude Code. */
export function cleanEnv(env) {
  return Object.fromEntries(Object.entries(env).filter(([k]) => !/^(CLAUDE|ANTHROPIC|HARNESS_|DSH_|NODE_OPTIONS)/.test(k)));
}

/** Tool use, errors and suspicious reads, taken from the helper's event stream. */
export function readStream(file) {
  const out = { tools: {}, toolErrors: 0, finalText: "", outside: [], permissionDenials: 0, modelCalls: 0, peakContext: 0, compactions: 0 };
  const calls = new Set();
  if (!existsSync(file)) return out;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    let ev;
    try { ev = JSON.parse(line); } catch { continue; }
    if (ev?.type === "result") {
      if (typeof ev.result === "string") out.finalText = ev.result;
      out.permissionDenials += ev.permission_denials?.length ?? 0;
    }
    if (ev?.type === "system" && /compact/.test(ev.subtype ?? "")) out.compactions++;
    if (ev?.type === "assistant" && ev.message) {
      if (ev.message.id) calls.add(ev.message.id);
      const u = ev.message.usage ?? {};
      out.peakContext = Math.max(out.peakContext, (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0));
    }
    const content = Array.isArray(ev?.message?.content) ? ev.message.content : [];
    for (const block of content) {
      if (block.type === "tool_use") {
        const name = String(block.name).replace(/^mcp__tuned_workspace__/, "");
        out.tools[name] = (out.tools[name] ?? 0) + 1;
        const input = JSON.stringify(block.input ?? {}).split(join(ROOT, "node_modules")).join("");
        if (input.includes(ROOT) || /\.harness\/benchmarks|harness-qwen-bench-[^/"]+\/(hidden|home)|scripts\/benchmark/.test(input)) out.outside.push(input.slice(0, 300));
      }
      if (block.type === "tool_result" && block.is_error) out.toolErrors++;
    }
  }
  out.modelCalls = calls.size;
  return out;
}

export async function waitFinal(manager, id, seconds) {
  const deadline = Date.now() + seconds * 1000;
  for (;;) {
    const job = manager.status(id)[0];
    if (job && FINAL.has(job.state)) return job;
    if (Date.now() > deadline) { try { manager.cancel(id); } catch { /* already gone */ } return manager.status(id)[0] ?? job; }
    await manager.wait([id], 20);
  }
}

/** Everything worth keeping about one job. */
export function describeJob(manager, repo, job, task) {
  const stream = readStream(join(repo, ".harness", "jobs", job.id, "stream.jsonl"));
  let files = [], patch = "", result = {};
  try { const d = manager.diff(job.id, { maxChars: 400_000 }); files = d.files; patch = d.patch; } catch { /* no branch */ }
  try { result = manager.result(job.id); } catch { /* unreadable job */ }
  const paths = files.flatMap((line) => String(line).split("\t").slice(1));
  return {
    jobId: job.id, state: job.state, error: job.error ?? null, runCount: job.runCount, model: job.model, runtime: job.runtime,
    effort: job.effort, tokens: job.tokens ?? null, numTurns: job.numTurns ?? null, helperMs: job.durationMs ?? null,
    wallMs: job.startedAt && job.endedAt ? Date.parse(job.endedAt) - Date.parse(job.startedAt) : null,
    verification: job.verification ? { ok: job.verification.ok, exitCode: job.verification.exitCode } : null,
    finalText: stream.finalText || job.summary || "", findings: result.findings ?? null, findingsError: result.findingsError ?? null,
    paths, outOfScope: task.allowed ? paths.filter((p) => !task.allowed.some((re) => re.test(p))) : paths,
    commits: (result.commits ?? []).length, patch, ...stream,
  };
}

async function main() {
  const arg = (name) => { const i = process.argv.indexOf(`--${name}`); return i < 0 ? undefined : process.argv[i + 1]; };
  const { taskById } = await import("./tasks/index.mjs");
  const task = taskById(arg("task"));
  const setup = setupById(arg("setup"));
  const context = Number(arg("context") ?? LIMITS.qwenContext);
  const outDir = arg("out");
  const record = { task: task.id, role: task.role, source: task.source, setup: setup.id, rep: Number(arg("rep") ?? 1), tag: arg("tag") ?? null, variant: arg("variant") ?? null,
    context: setup.lane === "qwen" ? context : null, benchCommit: process.env.BENCH_COMMIT ?? null, startedAt: new Date().toISOString() };
  const redact = redactor(process.env);
  const base = makeBase();
  mkdirSync(outDir, { recursive: true });
  const home = join(base, "home");
  const native = join(process.env.HARNESS_HOME ?? join(homedir(), ".harness"), "native-runtime", "node_modules");
  const env = { ...cleanEnv(process.env), ...limitEnv(setup, context), BENCH_QWEN_TOKEN: process.env.BENCH_QWEN_TOKEN ?? "local",
    HARNESS_HOME: home, HARNESS_DSH_NODE: join(native, ".bin", "node"), HARNESS_DSH_BIN: join(native, "@deepseek-ai", "dsh", "lib", "bin.js") };
  for (const k of Object.keys(process.env)) delete process.env[k];
  Object.assign(process.env, env);
  let manager;
  try {
    const { JobManager } = await dist("jobs.js");
    const { runVerification } = await dist("verify.js");
    const config = configYaml(setup, {
      qwenUrl: env.BENCH_QWEN_URL, verify: task.verify, web: task.web, contextWindow: context,
      maxParallel: 2, link: task.needsModules ? ["node_modules"] : [], mcpServers: task.mcpServers,
      instructions: roleInstructions(arg("variant") ?? "none"),
    });
    // A token from the environment is only sent where the shared models of this run's home say so.
    mkdirSync(home, { recursive: true, mode: 0o700 });
    writeFileSync(join(home, "models.yaml"), JSON.stringify({ profiles: JSON.parse(config).profiles }), { mode: 0o600 });
    const { repo } = createScratchRepo(base, task, config);
    manager = new JobManager(repo, { runnerPath: join(ROOT, "dist", "runner.js"), pollMs: 250 });
    const limit = LIMITS.timeoutMinutes * 60 + 420;
    if (task.script) {
      const checks = await task.script({ manager, repo, base, runVerification, limit, waitFinal, describe: (job) => describeJob(manager, repo, job, task),
        hidden: (files, source) => runHidden({ base, files, task: { hidden: { source } }, runVerification }) });
      Object.assign(record, checks);
    } else {
      const { jobId } = await manager.dispatch({ role: task.role, task: task.prompt, effort: LIMITS.effort });
      const job = await waitFinal(manager, jobId, limit);
      Object.assign(record, describeJob(manager, repo, job, task));
      if (task.hidden) record.hidden = await runHidden({ base, files: branchFiles(repo, job.branch, task), task, runVerification });
    }
    for (const job of manager.status()) {
      const from = join(repo, ".harness", "jobs", job.id);
      for (const name of ["stream.jsonl", "stderr.log"]) {
        if (!existsSync(join(from, name))) continue;
        // Word-by-word copies of a message are left out; the whole message follows them anyway.
        const kept = readFileSync(join(from, name), "utf8").split("\n").filter((l) => !/^\{"type":"(?:stream_event|system","subtype":"thinking_tokens)"/.test(l)).join("\n");
        writeFileSync(join(outDir, `${runId(record)}.${job.id}.${name}.gz`), gzipSync(redact(kept)));
      }
    }
  } catch (e) {
    record.scriptError = e instanceof Error ? e.stack : String(e);
  } finally {
    for (const job of manager?.status() ?? []) if (!FINAL.has(job.state)) { try { manager.cancel(job.id); } catch { /* gone */ } }
  }
  record.endedAt = new Date().toISOString();
  const file = join(outDir, `${runId(record)}.json`);
  writeFileSync(`${file}.tmp`, redact(JSON.stringify(record, null, 1)));
  renameSync(`${file}.tmp`, file);
  if (!record.scriptError) removeBase(base); else console.error(record.scriptError);
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
