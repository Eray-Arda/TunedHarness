#!/usr/bin/env node
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { Command } from "commander";
import { defaultConfigYaml, loadConfig, mcpEnvNames } from "./config.js";
import { modelsFile, readSharedProfiles } from "./shared-models.js";
import { resolveModelKey } from "./model-keys.js";
import { listModels } from "./model-check.js";
import { HarnessError } from "./errors.js";
import { assertNoShippedLinks, deleteBranch, dirtyFiles, gitignoreState, isTracked, removeWorktree, repoRootOf } from "./git.js";
import {
  type Job, JobManager, assertJobOwned, isValidJobId, jobTotals, jobsDir, protectedByDependentsOf, readJob, runTeardown,
} from "./jobs.js";
import {
  applyClaudePermissions, applyCodexPermissions, checkHostConfigs, readCodexConfig, readMcpJson, writeCodexConfig,
} from "./hostperms.js";
import { ALWAYS_ALLOWED, getMode, HARNESS_TOOLS, repoKey, setMode, type Mode } from "./state.js";
import { withLock } from "./lock.js";
import { cleanText, stripAnsi } from "./text.js";
import { doctorCmd } from "./doctor.js";
import { watchCmd } from "./watch.js";
import { cacheSummary, clearCache, readStats } from "./mcp-cache-store.js";
import { harnessHome } from "./paths.js";
import {
  mcpAddCmd,
  mcpKeySetCmd,
  mcpKeyUnsetCmd,
  mcpListCmd,
  mcpRemoveCmd,
  mcpRolesCmd,
  mcpTestCmd,
} from "./helper-mcp/cli-commands.js";
import { PRESETS } from "./helper-mcp/presets.js";
import { runSettings } from "./settings/app.js";
import { VERSION } from "./version.js";
export { doctorCmd } from "./doctor.js";

export type Out = (line: string) => void;

const START = "<!-- harness:start -->";
const END = "<!-- harness:end -->";

/** Sanitize untrusted text for one line of terminal output: drop escapes/control/bidi and collapse whitespace. */
function oneLine(value: unknown): string {
  return cleanText(stripAnsi(String(value ?? "")));
}

/** Mode changes for a repo are serialized so concurrent commands cannot interleave host/state writes. */
function modeLockPath(root: string): string {
  return join(harnessHome(), "locks", `${repoKey(root)}.mode.lock`);
}

function template(): string {
  return readFileSync(fileURLToPath(new URL("../templates/orchestrate.md", import.meta.url)), "utf8");
}

function writeIfChanged(file: string, content: string): void {
  mkdirSync(dirname(file), { recursive: true });
  if (existsSync(file) && readFileSync(file, "utf8") === content) return;
  writeFileSync(file, content);
}

/** Everything init creates, with a file that stands for each entry. */
const SETUP_IGNORES: [entry: string, path: string, probe: string][] = [
  ["/.mcp.json", ".mcp.json", ".mcp.json"],
  ["/AGENTS.md", "AGENTS.md", "AGENTS.md"],
  [".claude/skills/orchestrate/", ".claude/skills/orchestrate", ".claude/skills/orchestrate/SKILL.md"],
  [".claude/settings.local.json", ".claude/settings.local.json", ".claude/settings.local.json"],
  [".codex/config.toml", ".codex/config.toml", ".codex/config.toml"],
];

/**
 * Keep the setup files out of git. A tracked path, or one the user un-ignored with `!`, is left as it
 * is. Returns the entries added.
 */
function ensureGitignore(root: string): string[] {
  const wanted = (path: string, probe: string) => !isTracked(root, path) && gitignoreState(root, probe) === "unlisted";
  const missing: string[] = [];
  const config = ".harness/config.yaml";
  const jobs = ".harness/jobs/probe";
  const worktrees = ".harness/worktrees/probe";
  if (isTracked(root, ".harness") || gitignoreState(root, config) === "shared") {
    // The project shares files under .harness: ignore only what jobs write.
    if (wanted(".harness/jobs", jobs)) missing.push(".harness/jobs/");
    if (wanted(".harness/worktrees", worktrees)) missing.push(".harness/worktrees/");
  } else if ([config, jobs, worktrees].some((probe) => gitignoreState(root, probe) === "unlisted")) {
    missing.push("/.harness/");
  }
  missing.push(...SETUP_IGNORES.filter(([, path, probe]) => wanted(path, probe)).map(([entry]) => entry));
  if (missing.length === 0) return missing;
  const file = join(root, ".gitignore");
  const existing = existsSync(file) ? readFileSync(file, "utf8") : "";
  const eol = existing.includes("\r\n") ? "\r\n" : "\n";
  const sep = existing === "" || existing.endsWith("\n") ? "" : eol;
  appendFileSync(file, sep + missing.join(eol) + eol);
  return missing;
}

/** Adds the harness server, keeping anything the user set on an existing entry. */
function mergeMcpJson(root: string): string {
  const cfg = readMcpJson(root);
  cfg.mcpServers ??= {};
  const server = (cfg.mcpServers.harness ??= {});
  if (server.command === undefined && server.url === undefined) server.command = "harness-mcp";
  writeIfChanged(join(root, ".mcp.json"), JSON.stringify(cfg, null, 2) + "\n");
  return oneLine(server.command ?? server.url);
}

function writeCodexServer(root: string): void {
  const cfg = readCodexConfig(root);
  cfg.mcp_servers ??= {};
  cfg.mcp_servers.harness ??= {};
  const server = cfg.mcp_servers.harness;
  if (server.command === undefined && server.url === undefined) server.command = "harness-mcp";
  // Codex gives MCP servers a restricted env; forward these by NAME (never values).
  let tokenEnvs: string[] = [];
  // The default 60 s tool timeout is shorter than `wait` (default 300 s, max 600 s). A `merge` also runs the
  // verify command on the merged result (up to verify.timeoutMinutes), so leave room for it.
  let timeoutSec = 660;
  try {
    const cfg = loadConfig(root);
    tokenEnvs = [
      ...Object.values(cfg.profiles)
        .map((p) => p.tokenEnv)
        .filter((x): x is string => typeof x === "string"),
      ...mcpEnvNames(cfg.helper),
    ];
    if (cfg.verify) timeoutSec = Math.max(timeoutSec, Math.ceil(cfg.verify.timeoutMinutes * 60) + 120);
  } catch { /* config missing or invalid: forward the defaults only */ }
  const existing: unknown[] = Array.isArray(server.env_vars) ? server.env_vars : [];
  const nameOf = (e: any): string | undefined => (typeof e === "string" ? e : typeof e?.name === "string" ? e.name : undefined);
  const seen = new Set(existing.map(nameOf).filter((n): n is string => !!n));
  const merged = [...existing];
  for (const n of ["OPENCODE_API_KEY", "HARNESS_HOME", "HARNESS_CLAUDE_BIN", "HARNESS_DSH_NODE", "HARNESS_DSH_BIN", "HARNESS_HELPER_ENV", ...tokenEnvs]) {
    if (!seen.has(n)) { seen.add(n); merged.push(n); }
  }
  server.env_vars = merged;
  // A longer timeout set by the user is kept; a shorter one would cut off `wait` or a verified `merge`.
  server.tool_timeout_sec = Math.max(timeoutSec, Number(server.tool_timeout_sec) || 0);
  server.required ??= true;
  server.supports_parallel_tool_calls ??= true;
  writeCodexConfig(root, cfg);
}

function writeAgentsSection(root: string, body: string): void {
  const file = join(root, "AGENTS.md");
  const section = `${START}\n${body.trim()}\n${END}`;
  let text = existsSync(file) ? readFileSync(file, "utf8") : "";
  const s = text.indexOf(START);
  const e = text.indexOf(END);
  if (s !== -1 && e > s) {
    text = text.slice(0, s) + section + text.slice(e + END.length);
  } else {
    text = text === "" ? section + "\n" : text.replace(/\n*$/, "\n\n") + section + "\n";
  }
  writeIfChanged(file, text);
}

async function probeModels(out: Out, root: string): Promise<void> {
  // The OpenCode Go hint only matters when the resulting config actually uses an opencode-go model.
  let usesOpencodeGo = false;
  try {
    usesOpencodeGo = Object.values(loadConfig(root).profiles).some((p) => p.backend === "opencode-go");
  } catch { /* config unreadable: keep the hint off */ }
  // The saved OpenCode Go key wins over the environment; a damaged key store must not fail init.
  let key: string | undefined;
  try {
    key = resolveModelKey({ backend: "opencode-go", model: "probe" });
  } catch (e) {
    out(`Could not read saved model keys (${e instanceof Error ? e.message : String(e)}); model probe skipped.`);
    return;
  }
  if (!key) {
    if (usesOpencodeGo) {
      out("Hint: set OPENCODE_API_KEY (your OpenCode Go key) in your shell environment, or save it with `harness settings`, so helpers can authenticate.");
    }
    return;
  }
  if (process.env.HARNESS_SKIP_MODEL_PROBE === "1") return;
  const result = await listModels(
    { profile: { backend: "opencode-go", model: "probe" } },
    { signal: AbortSignal.timeout(5000) },
  );
  if (result.ok) {
    const ids = result.models.map((m) => m.id);
    out(ids.length ? `OpenCode Go models: ${ids.join(", ")}` : "OpenCode Go models endpoint returned no models.");
  } else {
    out(`Could not list OpenCode Go models (${result.message}). Check OPENCODE_API_KEY and your network; model ids in .harness/config.yaml are used as written.`);
  }
}

export async function initCmd(cwd: string, out: Out = console.log): Promise<void> {
  const root = repoRootOf(cwd);
  const tpl = template();
  const body = tpl.replace(/^---\n[\s\S]*?\n---\n/, "").trim();
  assertNoShippedLinks(root, [".gitignore", ".harness/config.yaml", ...SETUP_IGNORES.map(([, , file]) => file)]);
  checkHostConfigs(root);

  const cfg = join(root, ".harness", "config.yaml");
  if (!existsSync(cfg)) {
    // Read shared models only now: an invalid models.yaml must stop init before anything is written.
    const shared = readSharedProfiles();
    const first = Object.keys(shared)[0];
    mkdirSync(dirname(cfg), { recursive: true });
    writeFileSync(cfg, defaultConfigYaml(first));
    out("Wrote .harness/config.yaml");
    if (first !== undefined) {
      out(`Roles use the shared model '${first}' (${modelsFile()}); change models and keys with \`harness settings\`.`);
    }
  }
  const ignored = ensureGitignore(root);
  const claudeCommand = mergeMcpJson(root);
  writeCodexServer(root);
  writeIfChanged(join(root, ".claude", "skills", "orchestrate", "SKILL.md"), tpl);
  writeAgentsSection(root, body);

  const mode = await withLock(modeLockPath(root), () => {
    const current = getMode(root);
    applyClaudePermissions(root, current);
    applyCodexPermissions(root, current);
    return current;
  });

  out(`Initialised TunedHarness in ${root} (mode: ${mode}).`);
  out(`Claude Code: registered in .mcp.json (command '${claudeCommand}'${claudeCommand === "harness-mcp" ? "; if your host cannot find it, run \`npm install -g tuned-harness\`" : ""}).`);
  out("Codex: registered in .codex/config.toml. Codex loads project config only for trusted projects: trust this project when Codex prompts, or add it under [projects.\"<path>\"] trust_level = \"trusted\" in ~/.codex/config.toml. For headless/throwaway use a temp CODEX_HOME rather than `codex --trust`, which writes your global config.");
  if (ignored.length > 0) out(`Added to .gitignore: ${ignored.join(", ")}`);
  out("The setup is local to this checkout: teammates, other clones and other git worktrees run `harness init` themselves. To share a file instead, remove its .gitignore entry and commit it.");
  // Ignored files never show up here, so this lists .gitignore and any tracked or shared file init changed.
  const pending = dirtyFiles(root, {
    untracked: true,
    paths: [".gitignore", ".harness/config.yaml", ...SETUP_IGNORES.map(([, , probe]) => probe)],
  });
  out(pending.length > 0 ? `Next: commit ${pending.join(", ")} before merging helper jobs.` : "Nothing new to commit.");
  await probeModels(out, root);
}

/** The committed project settings can open the harness tools regardless of mode. */
function warnProjectAllows(root: string, out: Out): void {
  const file = join(root, ".claude", "settings.json");
  let allow: unknown[] = [];
  try {
    const a = JSON.parse(readFileSync(file, "utf8"))?.permissions?.allow;
    if (Array.isArray(a)) allow = a;
  } catch { return; }
  const alwaysAllowed = new Set<string>(ALWAYS_ALLOWED);
  const gated = HARNESS_TOOLS.filter((tool) => !alwaysAllowed.has(tool));
  const serverName = "mcp__harness";
  const fullName = (tool: string): string => `mcp__harness__${tool}`;
  const globToRegExp = (rule: string): RegExp =>
    new RegExp(`^${rule.split("*").map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`);
  const opensGatedTool = (entry: string): boolean => {
    if (!entry.includes("*")) {
      if (entry === serverName) return true;
      return gated.some((tool) => entry === fullName(tool));
    }
    const re = globToRegExp(entry);
    return re.test(serverName) || gated.some((tool) => re.test(fullName(tool)));
  };
  const open: string[] = [];
  for (const entry of allow) {
    if (typeof entry !== "string") continue;
    const rule = entry.trim();
    if (rule === "" || open.includes(rule) || !opensGatedTool(rule)) continue;
    open.push(rule);
  }
  if (open.length > 0) {
    out(`Warning: ${file} allows ${open.join(", ")}. Project settings apply in every mode, so supervised mode will not prompt for these. Remove them there.`);
  }
}

export async function modeCmd(cwd: string, arg: string | undefined, out: Out = console.log): Promise<void> {
  const root = repoRootOf(cwd);
  if (arg === undefined) {
    out(getMode(root));
    return;
  }
  if (arg !== "supervised" && arg !== "autonomous") {
    throw new HarnessError("BAD_MODE", `Unknown mode '${arg}'. Use 'supervised' or 'autonomous'.`);
  }
  const mode: Mode = arg;
  const perTool = await withLock(modeLockPath(root), () => {
    const previous = getMode(root);
    let claudeChanged = false;
    let codexChanged = false;
    try {
      applyClaudePermissions(root, mode);
      claudeChanged = true;
      const { perTool: codexPerTool } = applyCodexPermissions(root, mode);
      codexChanged = true;
      // Commit state last: if any host write or the state write fails, roll back every host file
      // already changed so mode state and permissions never disagree.
      setMode(root, mode);
      return codexPerTool;
    } catch (e) {
      const rollbackErrors: string[] = [];
      if (codexChanged) {
        try { applyCodexPermissions(root, previous); } catch (err) {
          rollbackErrors.push(`Codex: ${errText(err)}`);
        }
      }
      if (claudeChanged) {
        try { applyClaudePermissions(root, previous); } catch (err) {
          rollbackErrors.push(`Claude: ${errText(err)}`);
        }
      }
      if (rollbackErrors.length > 0) {
        const code = e instanceof HarnessError ? e.code : "MODE_UPDATE_FAILED";
        const detail = e instanceof Error ? e.message : String(e);
        throw new HarnessError(
          code,
          `${detail}; rollback to ${previous} incomplete (${rollbackErrors.join("; ")})`,
        );
      }
      throw e;
    }
  });
  out(`Mode set to ${mode}.`);
  warnProjectAllows(root, out);
  if (!perTool) {
    out("Caveat: this Codex version has no per-tool MCP approval; Codex will prompt for every harness tool regardless of mode.");
  }
}

function age(iso: string): string {
  const s = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));
  if (s < 90) return `${s}s`;
  if (s < 5400) return `${Math.round(s / 60)}m`;
  if (s < 129600) return `${Math.round(s / 3600)}h`;
  return `${Math.round(s / 86400)}d`;
}

function tokenCell(t: Job["tokens"]): string {
  return t ? `${t.input}/${t.output}/${t.cacheRead}` : "";
}

function costCell(costUsd: number | undefined): string {
  return typeof costUsd === "number" ? `$${costUsd.toFixed(4)}` : "";
}

export async function statusCmd(cwd: string, out: Out = console.log): Promise<void> {
  const root = repoRootOf(cwd);
  const mgr = new JobManager(root);
  const jobs = mgr.status();
  if (jobs.length === 0) {
    out("No jobs.");
    return;
  }
  const rows = [["ID", "ROLE", "STATE", "AGE", "TOKENS", "COST", "LAST ACTIVITY"]];
  for (const j of jobs) {
    const blocked = mgr.blockedBy(j);
    const activity = (j.lastActivity
      ? `${j.lastActivityAt ? `${age(j.lastActivityAt)} ` : ""}${j.lastActivity}`
      : "") + (blocked.length > 0 ? `${j.lastActivity ? " " : ""}(blocked: ${blocked.join(", ")})` : "");
    rows.push([
      j.id, j.role, j.state, age(j.createdAt), tokenCell(j.tokens), costCell(j.costUsd), activity,
    ].map(oneLine));
  }
  const w = rows[0].map((_, i) => Math.max(...rows.map((r) => r[i].length)));
  for (const r of rows) out(r.map((c, i) => c.padEnd(w[i])).join("  ").trimEnd());
  const t = jobTotals(jobs);
  const states = Object.entries(t.byState).filter(([, n]) => n > 0).map(([state, n]) => `${n} ${state}`).join(", ");
  out(oneLine(
    `${jobs.length} ${jobs.length === 1 ? "job" : "jobs"} (${states}) | tokens in/out/cache ` +
    `${t.tokens.input}/${t.tokens.output}/${t.tokens.cacheRead}` +
    (t.costUsd !== undefined ? ` | cost ${costCell(t.costUsd)}` : ""),
  ));
}

export async function revertCmd(cwd: string, jobId: string, out: Out = console.log): Promise<void> {
  const root = repoRootOf(cwd);
  const r = await new JobManager(root).revert(jobId);
  if (!r.ok) {
    const detail = [
      r.hint,
      r.files?.length ? `Files: ${r.files.join(", ")}` : undefined,
      r.conflicts?.length ? `Conflicts: ${r.conflicts.join(", ")}` : undefined,
    ].filter(Boolean).join(" ");
    throw new HarnessError(r.reason, `Revert of ${jobId} refused (${r.reason})${detail ? `: ${detail}` : "."}`);
  }
  out(`Reverted ${jobId} as ${r.commit}. This is a new commit on the current branch.`);
}

function short(v: unknown, n = 80): string {
  const s = typeof v === "string" ? v : JSON.stringify(v);
  const one = oneLine(s ?? "");
  return one.length > n ? one.slice(0, n - 1) + "…" : one;
}

function toolInput(input: any): string {
  if (!input || typeof input !== "object") return short(input);
  const k = ["file_path", "path", "command", "pattern", "url", "description"].find((x) => typeof input[x] === "string");
  return k ? short(input[k]) : short(input);
}

export function renderEvent(ev: any): string[] {
  if (!ev || typeof ev !== "object") return [];
  if (ev.type === "system" && ev.subtype === "init") {
    const tools = Array.isArray(ev.tools) ? ` tools=${ev.tools.length}` : "";
    const session = typeof ev.session_id === "string"
      ? ` session=${oneLine(ev.session_id).slice(0, 8)}` : "";
    const mode = typeof ev.permissionMode === "string" ? ` mode=${oneLine(ev.permissionMode)}` : "";
    return [`init: model=${oneLine(String(ev.model ?? "?"))}${session}${tools}${mode}`];
  }
  if (ev.type === "system" && ev.subtype === "api_retry") {
    const status = ev.error_status ? ` HTTP ${oneLine(String(ev.error_status))}` : "";
    return [`api retry ${oneLine(String(ev.attempt ?? "?"))}${status}`];
  }
  if (ev.type === "assistant" && Array.isArray(ev.message?.content)) {
    const lines: string[] = [];
    for (const c of ev.message.content) {
      if (c?.type === "text" && typeof c.text === "string") {
        // Multi-line assistant text keeps its newlines (stripping escapes/control/bidi), preserving readability.
        const text = stripAnsi(c.text).trim();
        if (text) lines.push(`assistant: ${text}`);
      } else if (c?.type === "tool_use") {
        lines.push(`tool: ${oneLine(String(c.name ?? ""))} ${toolInput(c.input)}`);
      }
    }
    return lines;
  }
  if (ev.type === "result") {
    let tokens = "";
    if (ev.usage && typeof ev.usage === "object") {
      const n = (v: unknown) => (typeof v === "number" ? v : 0);
      tokens = ` (tokens: ${n(ev.usage.input_tokens)} in, ${n(ev.usage.output_tokens)} out, ${n(ev.usage.cache_read_input_tokens)} cache)`;
    }
    const mu = ev.modelUsage;
    const unknownCost = !!mu && typeof mu === "object"
      && Object.values(mu).some((entry: any) => entry?.costBasis === "unknown");
    const cost = !unknownCost && typeof ev.total_cost_usd === "number"
      ? ` (cost $${ev.total_cost_usd.toFixed(4)})` : "";
    const turns = typeof ev.num_turns === "number" ? `${ev.num_turns} turns` : "";
    const dur = typeof ev.duration_ms === "number" ? `${(ev.duration_ms / 1000).toFixed(1)}s` : "";
    const telemetry = turns || dur ? ` (${[turns, dur].filter(Boolean).join(", ")})` : "";
    return [`result [${oneLine(String(ev.subtype ?? "?"))}]: ${short(ev.result ?? "", 300)}${tokens}${cost}${telemetry}`];
  }
  return [];
}

export async function logsCmd(cwd: string, jobId: string, out: Out = console.log): Promise<void> {
  const root = repoRootOf(cwd);
  if (!isValidJobId(jobId)) throw new HarnessError("NO_SUCH_JOB", `No job '${jobId}'.`);
  const dir = join(jobsDir(root), jobId);
  if (!existsSync(join(dir, "job.json"))) throw new HarnessError("NO_SUCH_JOB", `No job '${jobId}'.`);
  assertJobOwned(root, readJob(dir), jobId);
  const file = join(dir, "stream.jsonl");
  if (!existsSync(file)) {
    out(`No stream log for ${jobId} (job has not produced output yet).`);
    return;
  }
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    let ev: unknown;
    try { ev = JSON.parse(line); } catch { continue; }
    for (const l of renderEvent(ev)) out(l);
  }
}

function errText(e: unknown): string {
  const x = e as { stderr?: Buffer | string; message?: string };
  return (x.stderr?.toString().trim() || x.message || String(e)).split("\n")[0];
}

function branchExists(root: string, branch: string): boolean {
  try {
    execFileSync("git", ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], { cwd: root, stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

export async function cleanCmd(cwd: string, opts: { done?: boolean; stale?: boolean }, out: Out = console.log): Promise<void> {
  const root = repoRootOf(cwd);
  if (opts.stale) {
    const summary = await new JobManager(root).pruneStale();
    const parts: string[] = [];
    if (summary.prunedWorktrees > 0) parts.push(`${summary.prunedWorktrees} stale worktree record(s)`);
    if (summary.removedVerifyWorktrees.length > 0) parts.push(`verify worktrees: ${summary.removedVerifyWorktrees.join(", ")}`);
    if (summary.removedLocks.length > 0) parts.push(`lock/temp files: ${summary.removedLocks.join(", ")}`);
    if (summary.removedJobs.length > 0) parts.push(`jobs: ${summary.removedJobs.join(", ")}`);
    out(parts.length === 0 ? "Nothing stale to clean." : `Pruned stale state: ${parts.join("; ")}.`);
    return;
  }
  const states = opts.done ? ["merged", "cancelled", "failed"] : ["merged", "cancelled", "failed", "done"];
  const base = jobsDir(root);
  if (!existsSync(base)) {
    out("Nothing to clean.");
    return;
  }
  let removed = 0;
  const mgr = new JobManager(root);
  const jobsLock = join(base, ".lock");
  await mgr.exclusive(async () => {
    for (const e of readdirSync(base, { withFileTypes: true })) {
      if (!e.isDirectory() || e.name.startsWith(".")) continue;
      const dir = join(base, e.name);
      let job: Job;
      try { job = readJob(dir); } catch { continue; }
      try {
        assertJobOwned(root, job, e.name);
      } catch (error) {
        out(`Kept ${e.name}: ${(error as Error).message}`);
        continue;
      }
      if (!states.includes(job.state)) continue;
      if (protectedByDependentsOf(mgr.listJobs()).has(job.id)) {
        out(`Kept ${job.id} (${job.state}): still referenced by a queued or running dependent`);
        continue;
      }
      if (existsSync(job.worktree)) await runTeardown(root, dir, job.worktree);
      // Recheck and remove under the jobs lock: a dependent dispatched during teardown must protect
      // this job, and dispatch writes dependent records under the same lock.
      const outcome = await withLock(
        jobsLock,
        (): { kept: string } | { error: string } | { job: Job; what: string[] } => {
          if (protectedByDependentsOf(mgr.listJobs()).has(job.id)) {
            return { kept: "still referenced by a queued or running dependent" };
          }
          let fresh: Job;
          try {
            fresh = readJob(dir);
            assertJobOwned(root, fresh, e.name);
          } catch {
            return { kept: "job record changed during cleanup" };
          }
          if (!states.includes(fresh.state)) return { kept: `job is now ${fresh.state}` };
          const what: string[] = [];
          if (existsSync(fresh.worktree)) {
            try {
              removeWorktree(root, fresh.worktree);
              what.push("worktree");
            } catch (error) {
              return { error: `could not remove worktree: ${errText(error)}` };
            }
          }
          if (branchExists(root, fresh.branch)) {
            try {
              deleteBranch(root, fresh.branch);
              what.push("branch");
            } catch (error) {
              return { error: `could not delete branch ${fresh.branch}: ${errText(error)}` };
            }
          }
          rmSync(dir, { recursive: true, force: true });
          what.push("job dir");
          return { job: fresh, what };
        },
      );
      if ("kept" in outcome) {
        out(`Kept ${job.id} (${job.state}): ${outcome.kept}`);
        continue;
      }
      if ("error" in outcome) {
        out(`Kept ${job.id} (${job.state}): ${outcome.error}`);
        continue;
      }
      const { job: removedJob, what } = outcome;
      out(`Removed ${removedJob.id} (${removedJob.state}): ${what.join(", ")}`);
      removed++;
    }
  });
  if (removed === 0) out("Nothing to clean.");
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

export async function cacheStatsCmd(out: Out = console.log): Promise<void> {
  const dir = join(harnessHome(), "mcp-cache");
  if (!existsSync(dir)) {
    out("No cache yet.");
    return;
  }
  const days = readStats(dir);
  let hits = 0;
  let misses = 0;
  for (const d of days) {
    hits += d.hits;
    misses += d.misses;
    out(`${d.date}  ${plural(d.hits, "hit", "hits")}  ${plural(d.misses, "miss", "misses")}`);
  }
  const { entries, bytes } = cacheSummary(dir);
  out(
    `Totals: ${plural(hits, "hit", "hits")}, ${plural(misses, "miss", "misses")}, ` +
    `${plural(entries, "entry", "entries")}, ${formatBytes(bytes)}`,
  );
}

export async function cacheClearCmd(expiredOnly: boolean, out: Out = console.log): Promise<void> {
  const { removed, skippedLocked } = clearCache(join(harnessHome(), "mcp-cache"), { expiredOnly });
  const removedText = `Removed ${removed} entries`;
  out(skippedLocked > 0 ? `${removedText}; kept ${skippedLocked} in use` : removedText);
}

/** Bare `harness mcp`: the settings screen on the MCP servers tab in a terminal, otherwise the plain list. */
export async function mcpConsoleOrList(): Promise<void> {
  if (process.stdin.isTTY && process.stdout.isTTY) {
    await runSettings({ cwd: process.cwd(), tab: "mcp" });
    return;
  }
  await mcpListCmd(process.cwd(), {}, console.log);
}

function collect(value: string, previous: string[]): string[] {
  return [...previous, value];
}

export function buildProgram(): Command {
  const p = new Command("harness").description("TunedHarness: dispatch headless helpers into git worktrees")
    .version(VERSION, "-V, --version", "print the version");
  const run = (fn: () => Promise<void>) => fn().catch((e) => {
    console.error(e instanceof HarnessError ? `Error: ${e.message} (${e.code})` : e);
    process.exitCode = 1;
  });
  p.command("init").description("set up TunedHarness in this repo").action(() => run(() => initCmd(process.cwd())));
  p.command("mode").argument("[mode]", "supervised | autonomous").description("show or set the mode")
    .action((m?: string) => run(() => modeCmd(process.cwd(), m)));
  p.command("status").description("list jobs").action(() => run(() => statusCmd(process.cwd())));
  p.command("revert").argument("<jobId>").description("undo a merged job with git revert (a new commit)")
    .action((id: string) => run(() => revertCmd(process.cwd(), id)));
  p.command("logs").argument("<jobId>").description("show a job's activity log")
    .action((id: string) => run(() => logsCmd(process.cwd(), id)));
  p.command("clean").option("--done", "keep unmerged done jobs: remove only merged, cancelled and failed jobs")
    .option("--stale", "instead prune stale worktrees, locks and old jobs (worktree.retainDays); never touches queued, running or done jobs")
    .description("remove worktrees, branches and job dirs of finished jobs (merged, cancelled, failed); also unmerged done jobs unless --done is given. Queued and running jobs are kept.")
    .action((o: { done?: boolean; stale?: boolean }) => run(() => cleanCmd(process.cwd(), o)));
  p.command("watch").description("view helper jobs in a terminal panel beside the chat: open one to read it, message it or stop it")
    .option("--all", "show every job, including merged, cancelled and old finished jobs")
    .option("--interval <ms>", "refresh interval in milliseconds", "1000")
    .option("--once", "print one plain frame and exit")
    .action((o: { all?: boolean; interval?: string; once?: boolean }) => run(() => watchCmd(process.cwd(), {
      all: o.all === true,
      interval: o.interval !== undefined ? Number(o.interval) : undefined,
      once: o.once === true,
    })));
  p.command("doctor").description("check config, tokens, tools, sandbox and host setup")
    .action(() => run(async () => {
      const r = doctorCmd(process.cwd(), console.log);
      if (r.failures > 0) process.exitCode = 1;
    }));
  p.command("settings").description("change models, keys, roles, MCP servers and limits (interactive in a terminal)")
    .action(() => run(() => runSettings({ cwd: process.cwd() })));
  const cache = p.command("cache").description("inspect or clear the shared helper MCP search cache");
  cache.command("stats").description("show hits and misses per day (last 30 days), entries and size")
    .action(() => run(() => cacheStatsCmd(console.log)));
  cache.command("clear").description("remove cached entries and stale locks (stats are kept)")
    .option("--expired", "remove only expired or unreadable entries")
    .action((o: { expired?: boolean }) => run(() => cacheClearCmd(o.expired === true, console.log)));

  const mcp = p.command("mcp").description("manage helper MCP servers and their keys (interactive console in a terminal; otherwise list)")
    .action(() => run(() => mcpConsoleOrList()));
  mcp.command("list").description("list helper MCP servers with roles, key status and cache")
    .option("--json", "print the list as JSON")
    .action((o: { json?: boolean }) => run(async () => {
      await mcpListCmd(process.cwd(), { json: o.json === true }, console.log);
    }));
  mcp.command("add <name>")
    .description("add a helper MCP server from a built-in preset or a command after --")
    .option("--preset <id>", `use a built-in preset (${PRESETS.map((x) => x.id).join(", ")})`)
    .option("--env <name>", "environment variable NAME the server needs (repeatable; never pass values)", collect, [] as string[])
    .option("--role <role>", "limit the server to this role (repeatable; default every role)", collect, [] as string[])
    .option("--cache", "enable the shared search cache for this server")
    .option("--force", "replace an existing server with this name")
    .argument("[command...]", "command to run and its arguments (after --)")
    .action((
      name: string,
      command: string[],
      o: { preset?: string; env: string[]; role: string[]; cache?: boolean; force?: boolean },
      cmd: Command,
    ) => run(async () => {
      // Tokens after `--` are literal operands; use the parsed command args as a fallback if the
      // optional variadic argument did not receive them.
      const rawArgs = Array.isArray(cmd.args) ? (cmd.args as string[]) : [];
      const tokens =
        Array.isArray(command) && command.length > 0
          ? command
          : rawArgs[0] === name
            ? rawArgs.slice(1)
            : [];
      await mcpAddCmd(process.cwd(), name, {
        preset: o.preset,
        command: tokens,
        env: o.env,
        roles: o.role,
        cache: o.cache === true ? true : undefined,
        force: o.force === true,
      }, console.log);
    }));
  mcp.command("remove <name>").description("remove a helper MCP server")
    .action((name: string) => run(async () => {
      mcpRemoveCmd(process.cwd(), name, console.log);
    }));
  mcp.command("test <name>").description("start a helper MCP server, list its tools and stop it (exit 1 on failure)")
    .action((name: string) => run(async () => {
      const result = await mcpTestCmd(process.cwd(), name, console.log);
      if (!result.ok) process.exitCode = 1;
    }));
  mcp.command("roles <name> [roles...]").description("set the roles a helper MCP server is given (no roles = every role)")
    .action((name: string, roles: string[] | undefined) => run(async () => {
      mcpRolesCmd(process.cwd(), name, roles, console.log);
    }));
  const mcpKey = mcp.command("key").description("manage keys for helper MCP servers in the harness key store");
  mcpKey.command("set <NAME>").description("store a key value (hidden prompt on a TTY, else one line from stdin)")
    .action((name: string) => run(() => mcpKeySetCmd(name, console.log)));
  mcpKey.command("unset <NAME>").description("remove a key from the harness key store")
    .action((name: string) => run(async () => {
      mcpKeyUnsetCmd(name, console.log);
    }));
  return p;
}

function isMain(): boolean {
  try {
    return !!process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) await buildProgram().parseAsync(process.argv);
