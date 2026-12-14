#!/usr/bin/env node
import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { loadConfig, resolveRole } from "./config.js";
import { prepareWorktree } from "./git.js";
import { JobManager, patchJob, readJob, type Job } from "./jobs.js";
import { buildHelperLaunch } from "./profiles.js";

function describeEvent(ev: any): string | undefined {
  if (ev?.type === "assistant" && Array.isArray(ev.message?.content)) {
    for (const block of ev.message.content) {
      if (block.type === "tool_use") return `tool: ${block.name}`;
      if (block.type === "text" && block.text) return String(block.text).slice(0, 200);
    }
  }
  if (ev?.type === "result") return "finished";
  return undefined;
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

/** Commit anything the helper left uncommitted so it is never lost. */
function commitLeftovers(worktree: string): void {
  if (!git(worktree, ["status", "--porcelain"]).trim()) return;
  const has = (k: string) => {
    try { return git(worktree, ["config", k]).trim().length > 0; } catch { return false; }
  };
  const ident = has("user.name") && has("user.email")
    ? [] : ["-c", "user.name=harness", "-c", "user.email=harness@localhost"];
  git(worktree, ["add", "-A"]);
  git(worktree, [...ident, "-c", "commit.gpgsign=false", "commit", "-m", "harness: uncommitted changes from helper"]);
}

async function main(): Promise<void> {
  const jobDir = process.argv[2];
  if (!jobDir) throw new Error("usage: harness-runner <jobDir>");
  const finish = (patch: Partial<Job>) =>
    patchJob(jobDir, (j) =>
      j.state === "running" ? { ...patch, endedAt: new Date().toISOString() } : null);

  try {
    const job = readJob(jobDir);
    // <repo>/.harness/jobs/<id>
    const repoRoot = dirname(dirname(dirname(jobDir)));
    const cfg = loadConfig(repoRoot);
    const { profileName, profile } = resolveRole(cfg, job.role);
    prepareWorktree(repoRoot, job.worktree, cfg.worktree);
    // Linked paths (e.g. node_modules) are symlinks into the main tree; never auto-commit them.
    if (cfg.worktree.link.length > 0) {
      const p = git(job.worktree, ["rev-parse", "--git-path", "info/exclude"]).trim();
      const file = isAbsolute(p) ? p : resolve(job.worktree, p);
      mkdirSync(dirname(file), { recursive: true });
      // The exclude file is shared by all worktrees: only append lines that are missing.
      const have = new Set((existsSync(file) ? readFileSync(file, "utf8") : "").split("\n"));
      const missing = [...new Set(cfg.worktree.link.map((l) => `/${l.replace(/^\/+/, "")}`))].filter((l) => !have.has(l));
      if (missing.length > 0) {
        const cur = existsSync(file) ? readFileSync(file, "utf8") : "";
        appendFileSync(file, (cur === "" || cur.endsWith("\n") ? "" : "\n") + missing.join("\n") + "\n");
      }
    }
    // The token comes from our inherited environment only; nothing is persisted.
    const launch = buildHelperLaunch({
      profileName, profile, worktree: job.worktree, prompt: job.task, env: process.env,
      helper: cfg.helper, readOnly: cfg.roles[job.role].readOnly,
    });

    const streamFile = join(jobDir, "stream.jsonl");
    const stderrFile = join(jobDir, "stderr.log");
    writeFileSync(streamFile, "");
    writeFileSync(stderrFile, "");

    const child = spawn(launch.bin, launch.args, {
      cwd: job.worktree,
      env: launch.env,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let summary: string | undefined;
    let costUsd: number | undefined;
    let lastActivity: string | undefined;
    let flushedActivity: string | undefined;
    let lastFlush = 0;
    let buf = "";

    const handleLine = (line: string) => {
      if (!line.trim()) return;
      let ev: any;
      try { ev = JSON.parse(line); } catch { return; }
      const act = describeEvent(ev);
      if (act) lastActivity = act;
      if (ev.type === "result") {
        if (typeof ev.result === "string") summary = ev.result;
        if (typeof ev.total_cost_usd === "number") costUsd = ev.total_cost_usd;
      }
      if (lastActivity !== flushedActivity && Date.now() - lastFlush > 500) {
        flushedActivity = lastActivity;
        lastFlush = Date.now();
        patchJob(jobDir, (j) => (j.state === "running" ? { lastActivity } : null));
      }
    };

    child.stdout.on("data", (chunk: Buffer) => {
      appendFileSync(streamFile, chunk);
      buf += chunk.toString("utf8");
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        handleLine(buf.slice(0, nl));
        buf = buf.slice(nl + 1);
      }
    });
    child.stderr.on("data", (chunk: Buffer) => appendFileSync(stderrFile, chunk));

    const { code, signal } = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
      child.on("error", reject);
      child.on("close", (code, signal) => resolve({ code, signal }));
    });
    handleLine(buf);

    const base: Partial<Job> = {
      ...(summary !== undefined ? { summary } : {}),
      ...(costUsd !== undefined ? { costUsd } : {}),
      ...(lastActivity !== undefined ? { lastActivity } : {}),
    };
    if (code === 0) {
      try {
        commitLeftovers(job.worktree);
      } catch (e) {
        finish({ ...base, state: "failed", exitCode: 0, error: `could not commit leftover changes: ${(e as Error).message}` });
        return;
      }
      finish({ ...base, state: "done", exitCode: 0 });
    } else {
      finish({
        ...base,
        state: "failed",
        ...(code !== null ? { exitCode: code } : {}),
        error: code !== null ? `helper exited with code ${code}` : `helper killed by ${signal}`,
      });
    }
  } catch (e) {
    finish({ state: "failed", error: (e as Error).message });
  }
}

/** Start queued jobs now that a slot is free; never let this fail the runner. */
function tickQueue(jobDir: string): void {
  try {
    new JobManager(dirname(dirname(dirname(jobDir)))).tick();
  } catch { /* the next tool call will tick */ }
}

main().then(
  () => { tickQueue(process.argv[2] ?? ""); process.exit(0); },
  () => { tickQueue(process.argv[2] ?? ""); process.exit(1); },
);
