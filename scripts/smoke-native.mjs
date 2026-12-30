#!/usr/bin/env node
// Opt-in live smoke test for the native DeepSeek helper runtime.
// Run from a checkout after `npm run build`: `node scripts/smoke-native.mjs`.
// Needs a real OPENCODE_API_KEY and the pinned runtime through HARNESS_DSH_NODE / HARNESS_DSH_BIN
// or the managed installation under ${HARNESS_HOME:-$HOME/.harness}/native-runtime.
// To check a custom server instead: --backend custom --base-url URL --model ID [--thinking-format F],
// with its token in HARNESS_SMOKE_TOKEN (any value for a server that needs none).
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const DIST = join(ROOT, "dist");
const RUNNER = join(DIST, "runner.js");
const keep = process.argv.includes("--keep");
function option(name) {
  const at = process.argv.indexOf(`--${name}`);
  return at < 0 ? undefined : process.argv[at + 1];
}
const custom = option("backend") === "custom";
const tokenName = custom ? "HARNESS_SMOKE_TOKEN" : "OPENCODE_API_KEY";
const model = option("model") ?? "deepseek-v4.1-flash";
const thinkingFormat = option("thinking-format");
const profileYaml = custom
  ? `    backend: custom
    baseUrl: ${JSON.stringify(option("base-url") ?? "")}
    tokenEnv: ${tokenName}
    model: ${JSON.stringify(model)}
    native:
      contextWindow: 262144
      maxOutputTokens: 32768${thinkingFormat ? `\n      thinkingFormat: ${thinkingFormat}` : ""}`
  : `    backend: opencode-go
    model: ${JSON.stringify(model)}
    native:
      contextWindow: 1000000
      maxOutputTokens: 49152`;
const originalEnv = { ...process.env };
const secrets = [originalEnv.OPENCODE_API_KEY, originalEnv.DEEPSEEK_API_KEY]
  .filter((value) => typeof value === "string" && value.length > 0)
  .sort((a, b) => b.length - a.length);

function redact(value) {
  let text = String(value);
  for (const secret of secrets) text = text.split(secret).join("[REDACTED]");
  return text;
}

function out(message) {
  console.log(redact(message));
}

function err(message) {
  console.error(redact(message));
}

class SmokeError extends Error {}
function fail(message) {
  throw new SmokeError(redact(message));
}

const sleep = (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms));

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function readWorktreeFile(file, label) {
  try {
    return readFileSync(file, "utf8");
  } catch (e) {
    fail(`${label} is missing or unreadable: ${e instanceof Error ? e.message : String(e)}`);
  }
}

async function waitDone(manager, id, timeoutSec, label) {
  const waited = await manager.wait([id], timeoutSec);
  const job = waited.jobs[0];
  if (waited.timedOut) {
    try { manager.cancel(id); } catch { /* job may already be gone */ }
    fail(`${label} timed out after ${timeoutSec}s (job ${id}, state ${job.state})`);
  }
  if (job.state !== "done") {
    fail(`${label} failed: job ${id} ended ${job.state}${job.error ? `: ${job.error}` : ""}`);
  }
  return job;
}

async function cancelActiveJobs(manager) {
  if (!manager) return;
  let active = [];
  try {
    active = manager.status().filter((job) => job.state === "running" || job.state === "queued");
  } catch { /* manager or repo state unavailable */ }
  for (const job of active) {
    try { manager.cancel(job.id); } catch { /* best effort */ }
  }
  if (active.length === 0) return;
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    await sleep(100);
    try {
      if (!manager.status().some((job) => job.state === "running")) break;
    } catch { break; }
  }
}

/** Remove only our own mkdtemp scratch directory under the OS temp root. */
function removeScratch(dir) {
  try {
    const tempRoot = realpathSync(tmpdir());
    const target = resolve(dir);
    if (!target.startsWith(tempRoot + sep) || !basename(target).startsWith("harness-native-smoke-")) return;
    rmSync(target, { recursive: true, force: true });
  } catch { /* best effort cleanup; leave inspection path untouched */ }
}

let base;
let manager;
let failure;
let passMessage;
const savedEnv = {
  HARNESS_HOME: process.env.HARNESS_HOME,
  HARNESS_DSH_NODE: process.env.HARNESS_DSH_NODE,
  HARNESS_DSH_BIN: process.env.HARNESS_DSH_BIN,
};

try {
  const requiredDist = [
    "jobs.js",
    "messages.js",
    "runner.js",
    "runtime/native-launch.js",
    "runtime/native-bridge.js",
    "runtime/native-tool-server.js",
    "runtime/native-control.js",
    "runtime/native-mcp-wrapper.js",
  ];
  for (const rel of requiredDist) {
    if (!existsSync(join(DIST, rel))) fail(`dist/${rel} is missing; run \`npm run build\` first.`);
  }
  if (!originalEnv[tokenName]) fail(`${tokenName} is not set; the live native smoke needs it.`);
  if (custom && !option("base-url")) fail("--backend custom needs --base-url.");

  const { JobManager } = await import(pathToFileURL(join(DIST, "jobs.js")).href);
  const { listMessages } = await import(pathToFileURL(join(DIST, "messages.js")).href);
  const { resolveNativeInstallation } = await import(pathToFileURL(join(DIST, "runtime/native-launch.js")).href);

  let installation;
  try {
    installation = resolveNativeInstallation(originalEnv);
  } catch (e) {
    fail(e instanceof Error ? e.message : String(e));
  }

  const readToken = randomBytes(8).toString("hex");
  const writeToken = randomBytes(6).toString("hex");
  const followupToken = randomBytes(6).toString("hex");
  const interruptToken = randomBytes(6).toString("hex");

  base = realpathSync(mkdtempSync(join(tmpdir(), "harness-native-smoke-")));
  const repo = join(base, "repo");
  const harnessHomeDir = join(base, "harness-home");
  mkdirSync(repo, { recursive: true });
  mkdirSync(harnessHomeDir, { recursive: true, mode: 0o700 });
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.name", "smoke");
  git(repo, "config", "user.email", "smoke@example.com");
  git(repo, "config", "commit.gpgsign", "false");
  writeFileSync(join(repo, ".gitignore"), ".harness/\n.smoke-*\n");
  writeFileSync(join(repo, "README.md"), `# native smoke\n\nREAD_TOKEN=${readToken}\n`);
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "smoke setup");

  mkdirSync(join(repo, ".harness"), { recursive: true });
  writeFileSync(join(repo, ".harness", "config.yaml"), `maxParallel: 1
roles:
  native-reader: { profile: go-native, readOnly: true, findings: false }
  native-coder: { profile: go-native }
profiles:
  go-native:
    runtime: deepseek-harness
${profileYaml}
helper:
  web: false
  timeoutMinutes: 5
  stallMinutes: 5
  maxTurns: 40
`);

  // A token from the environment is only sent where the user's shared models say so.
  if (custom) {
    writeFileSync(join(harnessHomeDir, "models.yaml"), `profiles:\n  go-native:\n    runtime: deepseek-harness\n${profileYaml}\n`, { mode: 0o600 });
  }

  // Keep the scratch harness home isolated, but point the runner at the already-resolved
  // installation so a managed runtime under the user's real HARNESS_HOME is still found.
  process.env.HARNESS_HOME = harnessHomeDir;
  process.env.HARNESS_DSH_NODE = installation.node;
  process.env.HARNESS_DSH_BIN = installation.dshBin;
  manager = new JobManager(repo, { runnerPath: RUNNER, pollMs: 500 });

  out("1/4 read-only native helper");
  const readDispatch = await manager.dispatch({
    role: "native-reader",
    task: [
      "Read README.md in the current directory with the read_file tool.",
      "Reply with a short answer that includes the exact value after `READ_TOKEN=` on its line.",
      "Do not modify or create any files.",
    ].join("\n"),
  });
  const readJob = await waitDone(manager, readDispatch.jobId, 240, "read-only native helper");
  if (readJob.runtime !== "deepseek-harness") fail(`read-only job ${readJob.id} did not run on deepseek-harness`);
  if (!readJob.sessionId) fail(`read-only job ${readJob.id} did not report a native session id`);
  if (!readJob.summary || !readJob.summary.includes(readToken)) {
    fail(`read-only job ${readJob.id} did not return the README token`);
  }
  const readResult = manager.result(readJob.id);
  if (readResult.readOnly !== true) fail(`read-only job ${readJob.id} was not recorded read-only`);
  if (readResult.commits.length !== 0) fail(`read-only job ${readJob.id} produced commits`);

  out("2/4 writable native helper: write file and commit");
  const writeDispatch = await manager.dispatch({
    role: "native-coder",
    task: [
      "Use the write_file tool to create `smoke-native.txt` in the current worktree with exactly this content (including the trailing newline):",
      `ok ${writeToken}`,
      "",
      "Do not modify any other file. Leave the file in the worktree and finish with a short summary.",
    ].join("\n"),
  });
  const first = await waitDone(manager, writeDispatch.jobId, 240, "writable native helper");
  if (first.runtime !== "deepseek-harness") fail(`writable job ${first.id} did not run on deepseek-harness`);
  if (!first.sessionId) fail(`writable job ${first.id} did not report a native session id`);
  if (first.effort !== "high") fail(`writable job ${first.id} started at effort ${String(first.effort)}, expected high`);
  const firstFile = readWorktreeFile(join(first.worktree, "smoke-native.txt"), "smoke-native.txt");
  if (firstFile.trim() !== `ok ${writeToken}`) {
    fail(`smoke-native.txt in job ${first.id} did not match the requested content`);
  }
  const firstResult = manager.result(first.id);
  if (firstResult.commits.length < 1) fail(`writable job ${first.id} did not produce a commit`);
  const committedFirst = git(repo, "show", `${first.branch}:smoke-native.txt`).trim();
  if (committedFirst !== `ok ${writeToken}`) fail(`smoke-native.txt was not committed on branch ${first.branch}`);

  out("3/4 resume same session with effort=max, write second file, merge");
  await manager.followUp(
    first.id,
    [
      "Using the existing session, use write_file to create `smoke-native-followup.txt` with exactly this content (including the trailing newline):",
      `followup ${followupToken}`,
      "",
      `Then finish with a short summary that includes the exact text: FOLLOWUP_OK ${followupToken}`,
    ].join("\n"),
    "max",
  );
  const resumed = await waitDone(manager, first.id, 240, "native follow-up");
  if (resumed.runtime !== "deepseek-harness") fail(`follow-up job ${resumed.id} did not run on deepseek-harness`);
  if (resumed.sessionId !== first.sessionId) fail(`follow-up job ${resumed.id} did not reuse its native session`);
  if (resumed.effort !== "max") fail(`follow-up job ${resumed.id} recorded effort ${String(resumed.effort)}, expected max`);
  if (!resumed.summary || !resumed.summary.includes("FOLLOWUP_OK") || !resumed.summary.includes(followupToken)) {
    fail(`follow-up job ${resumed.id} did not answer with the expected token`);
  }
  const secondFile = readWorktreeFile(join(resumed.worktree, "smoke-native-followup.txt"), "smoke-native-followup.txt");
  if (secondFile.trim() !== `followup ${followupToken}`) {
    fail(`smoke-native-followup.txt in job ${resumed.id} did not match the requested content`);
  }
  const afterFollowUp = manager.result(resumed.id);
  if (afterFollowUp.commits.length < 2) {
    fail(`follow-up job ${resumed.id} did not add its own commit (${afterFollowUp.commits.length} total)`);
  }
  const merged = await manager.merge(first.id, "merge");
  if (!merged.ok || !merged.merged) fail(`merge of job ${first.id} failed: ${JSON.stringify(merged)}`);
  if (!merged.commit) fail(`merge of job ${first.id} did not report a merge commit`);
  if (git(repo, "rev-parse", "HEAD").trim() !== merged.commit) {
    fail(`main HEAD does not match the merge commit for job ${first.id}`);
  }
  if (readWorktreeFile(join(repo, "smoke-native.txt"), "merged smoke-native.txt").trim() !== `ok ${writeToken}`) {
    fail("smoke-native.txt missing or changed on main after merge");
  }
  if (readWorktreeFile(join(repo, "smoke-native-followup.txt"), "merged smoke-native-followup.txt").trim() !== `followup ${followupToken}`) {
    fail("smoke-native-followup.txt missing or changed on main after merge");
  }
  if (manager.status(first.id)[0].state !== "merged") fail(`job ${first.id} is not marked merged`);

  out("4/4 interrupt a long Bash command and deliver a response");
  const interruptDispatch = await manager.dispatch({
    role: "native-coder",
    task: [
      "Use the bash tool exactly once with this command and set timeoutMs to 400000:",
      "printf 'started\\n' > .smoke-interrupt-started && sleep 180 && printf 'finished\\n' > .smoke-interrupt-finished",
      "",
      "Do not modify any tracked files and do not run any other command.",
      "Wait for my next message. When it arrives, reply with the exact text requested in that message and do not rerun the command.",
    ].join("\n"),
  });
  const interruptId = interruptDispatch.jobId;
  const startDeadline = Date.now() + 120_000;
  let started = false;
  while (Date.now() < startDeadline) {
    const job = manager.status(interruptId)[0];
    if (job.state === "failed" || job.state === "cancelled" || job.state === "done") {
      fail(`interrupt job ${interruptId} ended ${job.state} before its long Bash command started${job.error ? `: ${job.error}` : ""}`);
    }
    if (existsSync(join(job.worktree, ".smoke-interrupt-started"))) {
      started = true;
      break;
    }
    await sleep(250);
  }
  if (!started) {
    try { manager.cancel(interruptId); } catch { /* already gone */ }
    fail(`interrupt job ${interruptId} did not start the long Bash command in time`);
  }
  await sleep(300);
  const beforeInterrupt = manager.status(interruptId)[0];
  if (beforeInterrupt.state !== "running") {
    fail(`interrupt job ${interruptId} is ${beforeInterrupt.state}, not running, after its Bash command started`);
  }
  const interruptSession = beforeInterrupt.sessionId;
  if (!interruptSession) fail(`interrupt job ${interruptId} has no native session id`);
  const interruptSentAt = Date.now();
  const sent = await manager.message(
    interruptId,
    "orchestrator",
    `The long Bash command is being interrupted on purpose. Do not rerun it. Reply with exactly: INTERRUPT_OK ${interruptToken}`,
    { interrupt: true },
  );
  if (!sent.ok) fail(`interrupt message to job ${interruptId} was refused (${sent.reason}): ${sent.hint}`);
  if (sent.delivery !== "interrupting") {
    fail(`interrupt message to job ${interruptId} was not a live interrupt (delivery=${sent.delivery})`);
  }
  const interrupted = await waitDone(manager, interruptId, 90, "interrupt job");
  const interruptSummary = interrupted.summary ?? "";
  if (!interruptSummary.includes("INTERRUPT_OK") || !interruptSummary.includes(interruptToken)) {
    fail(`interrupt job ${interruptId} did not answer with the delivered message token`);
  }
  if (interrupted.sessionId !== interruptSession) {
    fail(`interrupt job ${interruptId} answered in a different native session`);
  }
  if (existsSync(join(interrupted.worktree, ".smoke-interrupt-finished"))) {
    fail(`interrupt job ${interruptId} let its long Bash command run to completion`);
  }
  const messages = listMessages(join(repo, ".harness", "jobs", interruptId));
  const delivered = messages.find((message) => message.id === sent.messageId);
  if (!delivered || delivered.state !== "delivered") {
    fail(`interrupt message ${sent.messageId} was not confirmed delivered (state ${delivered?.state ?? "missing"})`);
  }
  const answerMs = Date.now() - interruptSentAt;
  passMessage =
    `PASS native smoke: read-only answer; writable file committed, resumed in the same session at max effort, merged; ` +
    `long Bash interrupted and response delivered in ${(answerMs / 1000).toFixed(1)}s (job ${interruptId}).`;
} catch (e) {
  failure = e instanceof Error ? e : new Error(String(e));
} finally {
  await cancelActiveJobs(manager);
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  if (base) {
    if (!failure && !keep) removeScratch(base);
  }
}

if (failure) {
  err(`FAIL: ${failure.message}`);
  if (base) err(`Scratch kept for inspection: ${base}`);
  process.exitCode = 1;
} else {
  out(passMessage ?? "PASS native smoke");
  if (base && keep) out(`Kept scratch for inspection: ${base}`);
}
