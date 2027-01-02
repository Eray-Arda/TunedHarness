#!/usr/bin/env node
// Opt-in live check: one tiny helper job per provider. Run with `npm run check:providers [id ...]`.
// It uses the keys you already saved (or OPENCODE_API_KEY and the like), writes jobs and state only to
// a throwaway folder, and never prints a key. Set `verified: true` in src/providers.ts for a provider
// only after it printed PASS here.
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { stringify } from "yaml";
import { JobManager } from "../dist/jobs.js";
import { listModels } from "../dist/model-check.js";
import { resolveModelKey } from "../dist/model-keys.js";
import { CLAUDE_ALIASES, offeredModels, pickDefaultModel, profileFor, PROVIDERS } from "../dist/providers.js";

const RUNNER = join(resolve(fileURLToPath(new URL("..", import.meta.url))), "dist", "runner.js");
const args = process.argv.slice(2);
const keep = args.includes("--keep");
// `--model=<id>` tries one model instead of the default, for a single provider.
const wantedModel = args.find((a) => a.startsWith("--model="))?.slice("--model=".length);
const wanted = args.filter((a) => !a.startsWith("--"));
const unknown = wanted.filter((id) => !PROVIDERS.some((p) => p.id === id));
if (unknown.length > 0) {
  console.error(`Unknown provider: ${unknown.join(", ")}. Known: ${PROVIDERS.map((p) => p.id).join(", ")}`);
  process.exit(1);
}

const userEnv = { ...process.env };
const git = (cwd, ...a) => execFileSync("git", a, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

/** The key the user has for a provider: saved for its address, else its own environment variable. */
function keyFor(provider, profile) {
  return resolveModelKey(profile, userEnv) ?? (provider.tokenEnv ? userEnv[provider.tokenEnv] : undefined);
}

async function modelFor(provider, profile, key) {
  if (wantedModel) return { id: wantedModel };
  if (provider.id === "claude") return { id: CLAUDE_ALIASES[2] };
  const list = await listModels({ profile, key }, { env: userEnv, ...(provider.listUrl ? { listUrl: provider.listUrl } : {}) });
  if (!list.ok) throw new Error(`model list: ${list.message}`);
  const offered = offeredModels(provider, list.models);
  const model = pickDefaultModel(offered) ?? offered[0];
  if (!model) throw new Error("the model list is empty");
  return model;
}

async function check(provider) {
  const draft = profileFor(provider, { id: "unset" });
  const key = provider.id === "claude" ? undefined : keyFor(provider, draft);
  if (provider.id !== "claude" && !key) return { status: "SKIPPED", detail: "no key", model: "-" };
  const clean = (text) => (key ? String(text).split(key).join("***") : String(text));
  const started = Date.now();
  let model = { id: "-" };
  const base = mkdtempSync(join(homedir(), "harness-provider-check-"));
  let ok = false;
  try {
    model = await modelFor(provider, draft, key);
    const repo = join(base, "repo");
    const home = join(base, "harness-home");
    mkdirSync(join(repo, ".harness"), { recursive: true });
    mkdirSync(home);
    git(repo, "init", "-q", "-b", "main");
    git(repo, "config", "user.name", "check");
    git(repo, "config", "user.email", "check@example.com");
    git(repo, "config", "commit.gpgsign", "false");
    writeFileSync(join(repo, ".gitignore"), ".harness/jobs/\n.harness/worktrees/\n");
    writeFileSync(join(repo, ".harness", "config.yaml"),
      "roles:\n  coder: { profile: checked }\nhelper:\n  timeoutMinutes: 5\n  maxTurns: 25\n");
    // The pairing of variable and address stands in the user's own models file, as envKeyAllowed asks.
    writeFileSync(join(home, "models.yaml"), stringify({ profiles: { checked: profileFor(provider, model) } }));
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "init");

    process.env.HARNESS_HOME = home;
    if (provider.tokenEnv) process.env[provider.tokenEnv] = key;
    const manager = new JobManager(repo, { runnerPath: RUNNER, pollMs: 500 });
    const { jobId } = await manager.dispatch({
      role: "coder",
      task: "Create the file hello.txt containing exactly `hi` followed by a newline, and commit it. Then finish with one sentence.",
    });
    const waited = await manager.wait([jobId], 330);
    const job = waited.jobs[0];
    if (waited.timedOut) {
      manager.cancel(jobId);
      throw new Error("the job did not finish in time");
    }
    if (job.state !== "done") throw new Error(`the job ended ${job.state}${job.error ? `: ${job.error}` : ""}`);
    const text = git(repo, "show", `harness/${jobId}:hello.txt`).trim();
    if (text !== "hi") throw new Error(`hello.txt holds ${JSON.stringify(text.slice(0, 40))}`);
    const stream = join(repo, ".harness", "jobs", jobId, "stream.jsonl");
    if (!existsSync(stream) || !readFileSync(stream, "utf8").includes('"tool_use"')) throw new Error("the helper used no tools");
    ok = true;
    return { status: "PASS", detail: `${Math.round((Date.now() - started) / 1000)}s`, model: model.id };
  } catch (e) {
    return { status: "FAIL", detail: clean(e instanceof Error ? e.message : e).slice(0, 400), model: model.id };
  } finally {
    process.env = { ...userEnv };
    if (ok || !keep) rmSync(base, { recursive: true, force: true });
    else console.log(`kept: ${base}`);
  }
}

const chosen = PROVIDERS.filter((p) => p.id !== "custom" && (wanted.length === 0 || wanted.includes(p.id)));
if (chosen.length === 1) {
  const r = await check(chosen[0]);
  console.log(`${chosen[0].id.padEnd(13)} ${r.model.padEnd(36)} ${r.status}  ${r.detail}`);
  process.exit(r.status === "FAIL" ? 1 : 0);
}
// Each check sets its own environment, so every provider gets its own process, all at the same time.
const codes = await Promise.all(chosen.map((p) => new Promise((done) => {
  const flags = args.filter((a) => a.startsWith("--"));
  spawn(process.execPath, [fileURLToPath(import.meta.url), p.id, ...flags], { stdio: "inherit" }).on("close", done);
})));
process.exit(codes.some((c) => c !== 0) ? 1 : 0);
