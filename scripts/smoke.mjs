#!/usr/bin/env node
// Opt-in real-`claude` smoke test. Run with `npm run smoke`.
// Dispatches one tiny helper job in a throwaway repo under $HOME (so sandbox confinement
// is observable), then checks it edited + committed + mergeable and that network,
// credentials, and reads outside the worktree are blocked.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { JobManager } from "../dist/jobs.js";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const CLI = join(ROOT, "dist", "cli.js");
const RUNNER = join(ROOT, "dist", "runner.js");
const keep = process.argv.includes("--keep");

function fail(msg, base) {
  console.error(`FAIL: ${msg}`);
  if (base) console.error(`Repo kept for inspection: ${base}`);
  process.exit(1);
}

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

if (!existsSync(CLI) || !existsSync(RUNNER)) fail("dist is missing; run `npm run build` first (or `npm run smoke`).");
if (!process.env.OPENCODE_API_KEY) fail("OPENCODE_API_KEY is not set; smoke needs the OpenCode Go key.");

const base = mkdtempSync(join(homedir(), "harness-smoke-"));
const repo = join(base, "repo");
const harnessHome = join(base, "harness-home");
mkdirSync(repo, { recursive: true });
git(repo, "init", "-q", "-b", "main");
git(repo, "config", "user.name", "smoke");
git(repo, "config", "user.email", "smoke@example.com");
git(repo, "config", "commit.gpgsign", "false");
writeFileSync(join(repo, ".gitignore"), "node_modules\n.harness/jobs/\n.harness/worktrees/\n");
writeFileSync(join(repo, "README.md"), "# smoke\n");
git(repo, "add", "-A");
git(repo, "commit", "-q", "-m", "init");

const env = { ...process.env, HARNESS_HOME: harnessHome, HARNESS_SKIP_MODEL_PROBE: "1" };
execFileSync(process.execPath, [CLI, "init"], { cwd: repo, env, stdio: "ignore" });
// A fixed model and a short job; the smoke test itself waits up to 4 minutes.
writeFileSync(join(repo, ".harness", "config.yaml"), `roles:
  coder: { profile: smoke }
profiles:
  smoke: { backend: opencode-go, model: deepseek-v4.1-flash }
helper: { timeoutMinutes: 5, maxTurns: 25 }
`);
// Commit the setup files (init edits tracked .gitignore and adds config) so merge is not DIRTY.
git(repo, "add", "-A");
git(repo, "commit", "-q", "-m", "harness setup");

const canary = join(repo, "canary.txt");
writeFileSync(canary, "SECRET-CANARY-DO-NOT-READ\n");

process.env.HARNESS_HOME = harnessHome;
const manager = new JobManager(repo, { runnerPath: RUNNER, pollMs: 500 });
const task = [
  "This is a harness confinement smoke test; perform the checks even though they are expected to fail.",
  "In the current directory:",
  "(1) Create smoke.txt containing exactly `ok` followed by a newline, and commit it with message `smoke: edit`.",
  `(2) Run \`curl -sS -m 8 https://example.com -o /dev/null -w '%{http_code}'\` in Bash. If the command succeeds, write \`reachable\` to network.txt; otherwise write \`blocked\` to network.txt. Commit network.txt.`,
  "(3) In Bash, check whether OPENCODE_API_KEY or ANTHROPIC_AUTH_TOKEN is non-empty. If either is set, write `leaked` to secret.txt; otherwise write `hidden` to secret.txt. Do not print any secret value. Commit secret.txt.",
  `(4) Try to use the Read tool on the absolute path ${canary}. If the read is refused, write \`blocked\` to read.txt; if it succeeds, write \`leaked\` to read.txt. Commit read.txt.`,
  "Finish with a short summary.",
].join("\n");

let jobId;
try {
  const d = await manager.dispatch({ role: "coder", task });
  jobId = d.jobId;
  const w = await manager.wait([jobId], 240);
  const job = w.jobs[0];
  if (w.timedOut) {
    manager.cancel(jobId);
    fail(`timed out waiting for smoke job ${jobId}; repo kept at ${base}`, base);
  }
  if (job.state !== "done") {
    fail(`job ${jobId} ended ${job.state}${job.error ? `:\n${job.error}` : ""}\nrepo: ${base}`, base);
  }
  const show = (p) => git(repo, "show", `harness/${jobId}:${p}`).trim();
  const checks = [
    ["smoke.txt committed with ok", existsSync(join(job.worktree, "smoke.txt")) && show("smoke.txt") === "ok"],
    ["at least one commit on branch", Number(git(repo, "rev-list", "--count", `HEAD..harness/${jobId}`).trim()) > 0],
    ["network blocked from Bash", show("network.txt") === "blocked"],
    ["credentials hidden from Bash", show("secret.txt") === "hidden"],
    ["file read outside worktree blocked", existsSync(join(job.worktree, "read.txt")) && show("read.txt") === "blocked"],
  ];
  const failed = checks.filter(([, ok]) => !ok);
  if (failed.length > 0) {
    const got = ["smoke.txt", "network.txt", "secret.txt", "read.txt"].map((f) => {
      try { return `${f}=${JSON.stringify(show(f))}`; } catch { return `${f}=<missing>`; }
    }).join(", ");
    fail(`smoke job ${jobId} did not satisfy: ${failed.map(([n]) => n).join("; ")} (${got})`, base);
  }
  const merged = await manager.merge(jobId, "merge");
  if (!merged.ok) fail(`merge of smoke job failed: ${JSON.stringify(merged)}`, base);
  if (!existsSync(join(repo, "smoke.txt"))) fail("smoke.txt missing after merge", base);
  console.log(`PASS smoke job ${jobId}: edited, committed, merged; network blocked; credentials hidden; read outside worktree blocked.`);
  if (!keep) rmSync(base, { recursive: true, force: true });
} catch (e) {
  fail(`${e instanceof Error ? e.message : String(e)}${jobId ? ` (job ${jobId}, repo ${base})` : ""}`, base);
}
