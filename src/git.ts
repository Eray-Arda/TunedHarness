import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, realpathSync, symlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { HarnessError } from "./errors.js";
import type { HarnessConfig } from "./config.js";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function gitFailMessage(e: unknown): string {
  const err = e as { stderr?: string | Buffer; message?: string };
  return (err.stderr?.toString().trim() || err.message || String(e)).trim();
}

export function repoRootOf(cwd: string): string {
  let root: string;
  try {
    root = git(cwd, ["rev-parse", "--show-toplevel"]).trim();
  } catch {
    throw new HarnessError("NOT_A_REPO", `${cwd} is not inside a git repository. Run the harness from a git repo.`);
  }
  try {
    git(root, ["rev-parse", "--verify", "HEAD"]);
  } catch {
    throw new HarnessError("NO_COMMITS", `The git repository at ${root} has no commits yet. Make an initial commit first.`);
  }
  return root;
}

/** Commit anything the helper left uncommitted so it is never lost. */
export function commitLeftovers(worktree: string): void {
  if (!git(worktree, ["status", "--porcelain"]).trim()) return;
  const has = (k: string) => {
    try { return git(worktree, ["config", k]).trim().length > 0; } catch { return false; }
  };
  const ident = has("user.name") && has("user.email")
    ? [] : ["-c", "user.name=harness", "-c", "user.email=harness@localhost"];
  git(worktree, ["add", "-A"]);
  git(worktree, [...ident, "-c", "commit.gpgsign=false", "commit", "-m", "harness: uncommitted changes from helper"]);
}

export function createWorktree(
  repoRoot: string,
  jobId: string,
  baseRef: string,
): { path: string; branch: string } {
  const path = join(repoRoot, ".harness", "worktrees", jobId);
  const branch = `harness/${jobId}`;
  mkdirSync(dirname(path), { recursive: true });
  try {
    git(repoRoot, ["worktree", "add", "-b", branch, path, baseRef]);
  } catch (e) {
    throw new HarnessError("WORKTREE_FAILED", `Could not create worktree for ${jobId}: ${gitFailMessage(e)}`);
  }
  return { path, branch };
}

/**
 * True when `wtPath` is a worktree registered with this repository (`git worktree list --porcelain`),
 * checked out on `branch`, and resolves to itself as a git worktree root (not a stray directory that
 * git would resolve to the main repository).
 */
export function isRegisteredWorktree(repoRoot: string, wtPath: string, branch: string): boolean {
  let out: string;
  try {
    out = git(repoRoot, ["worktree", "list", "--porcelain"]);
  } catch {
    return false;
  }
  const real = (p: string): string => {
    try { return realpathSync(p); } catch { return resolve(p); }
  };
  const target = real(wtPath);
  const expectedRef = `refs/heads/${branch}`;
  let registered = false;
  for (const block of out.split(/\n\s*\n/)) {
    let path: string | undefined;
    let ref: string | undefined;
    for (const line of block.split("\n")) {
      if (line.startsWith("worktree ")) path = line.slice("worktree ".length).trim();
      else if (line.startsWith("branch ")) ref = line.slice("branch ".length).trim();
    }
    if (path !== undefined && ref === expectedRef && real(path) === target) {
      registered = true;
      break;
    }
  }
  if (!registered || !existsSync(join(wtPath, ".git"))) return false;
  try {
    return real(git(wtPath, ["rev-parse", "--show-toplevel"]).trim()) === target;
  } catch {
    return false;
  }
}

/** Symlink the configured `worktree.link` paths from the main tree into a worktree. */
export function linkWorktreePaths(repoRoot: string, wtPath: string, link: string[]): void {
  for (const rel of link) {
    const src = join(repoRoot, rel);
    const dest = join(wtPath, rel);
    if (!existsSync(src) || existsSync(dest)) continue;
    mkdirSync(dirname(dest), { recursive: true });
    symlinkSync(src, dest);
  }
}

export interface WorktreeCommandResult {
  ok: boolean;
  status: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  /** Combined stdout, stderr and spawn error text, trimmed. */
  output: string;
}

/**
 * Shared `sh -c` path for `worktree.setup` and `worktree.teardown`: inherits the harness environment
 * and runs inside `cwd` (the worktree), optionally killed after `timeoutMs`.
 */
export function runWorktreeCommand(
  cwd: string,
  command: string,
  timeoutMs?: number,
): WorktreeCommandResult {
  const r = spawnSync("sh", ["-c", command], {
    cwd,
    encoding: "utf8",
    timeout: timeoutMs,
    killSignal: "SIGKILL",
  });
  const err = r.error as NodeJS.ErrnoException | undefined;
  return {
    ok: !r.error && r.status === 0,
    status: r.status,
    signal: r.signal,
    timedOut: err?.code === "ETIMEDOUT",
    output: `${r.stdout ?? ""}${r.stderr ?? ""}${r.error ? String(r.error) : ""}`.trim(),
  };
}

const MAX_WORKTREE_OUTPUT_CHARS = 1024 * 1024; // ~spawnSync's default maxBuffer
const KILL_GRACE_MS = 2000;
const FORCED_SETTLE_MS = 1000;

/**
 * Async sibling of `runWorktreeCommand` for `worktree.teardown`: same `sh -c` command, inherited
 * environment and result shape, but the child leads its own process group (`detached`) so a timeout
 * kills the shell and all of its descendants (SIGTERM to the group, then SIGKILL after 2 s). A
 * descendant that escaped the group (setsid/daemonized) can hold the stdio pipes open forever, so
 * the promise is also forced to settle about 1 s after the SIGKILL. Never rejects: spawn errors
 * resolve with `ok: false`.
 */
export function runWorktreeCommandAsync(
  cwd: string,
  command: string,
  timeoutMs?: number,
): Promise<WorktreeCommandResult> {
  return new Promise<WorktreeCommandResult>((resolvePromise) => {
    let output = "";
    const finalOutput = () => output.slice(-MAX_WORKTREE_OUTPUT_CHARS).trim();
    const append = (chunk: string) => {
      output += chunk;
      // Trim only past 2x the cap so repeated appends stay cheap.
      if (output.length > MAX_WORKTREE_OUTPUT_CHARS * 2) {
        output = output.slice(-MAX_WORKTREE_OUTPUT_CHARS);
      }
    };
    let settled = false;
    let exited = false;
    let timedOut = false;
    let timer: NodeJS.Timeout | undefined;
    let killTimer: NodeJS.Timeout | undefined;
    let settleTimer: NodeJS.Timeout | undefined;
    let child: ReturnType<typeof spawn> | undefined;
    const finish = (result: WorktreeCommandResult) => {
      if (settled) return;
      settled = true;
      const pid = child?.pid;
      if (result.timedOut && pid !== undefined) {
        // The shell exiting on SIGTERM must not cancel escalation: make sure the rest of the group
        // still gets SIGKILL (descendants may ignore SIGTERM).
        try { process.kill(-pid, "SIGKILL"); } catch { /* group gone */ }
      }
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      if (settleTimer) clearTimeout(settleTimer);
      resolvePromise(result);
    };
    try {
      child = spawn("sh", ["-c", command], {
        cwd,
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (e) {
      finish({ ok: false, status: null, signal: null, timedOut: false, output: String(e).trim() });
      return;
    }
    if (!child) return;
    const proc = child;
    const killGroup = (sig: NodeJS.Signals) => {
      if (proc.pid === undefined) return;
      if (exited) {
        // The pid may already belong to an unrelated process (small pid-reuse window): only signal
        // the process group, never the recycled pid directly.
        try { process.kill(-proc.pid, sig); } catch { /* group gone */ }
        return;
      }
      try { process.kill(-proc.pid, sig); } catch { try { proc.kill(sig); } catch { /* gone */ } }
    };
    if (timeoutMs !== undefined) {
      timer = setTimeout(() => {
        timedOut = true;
        killGroup("SIGTERM");
        killTimer = setTimeout(() => {
          killGroup("SIGKILL");
          settleTimer = setTimeout(() => {
            // A descendant in another session may keep the pipes open forever: stop listening,
            // let the child handle go, and settle anyway.
            proc.stdout?.destroy();
            proc.stderr?.destroy();
            proc.unref();
            finish({
              ok: false,
              status: null,
              signal: null,
              timedOut: true,
              output: finalOutput(),
            });
          }, FORCED_SETTLE_MS);
          settleTimer.unref();
        }, KILL_GRACE_MS);
        killTimer.unref();
      }, timeoutMs);
      timer.unref();
    }
    proc.stdout?.setEncoding("utf8");
    proc.stderr?.setEncoding("utf8");
    proc.stdout?.on("data", append);
    proc.stderr?.on("data", append);
    proc.on("exit", () => { exited = true; });
    proc.on("error", (e) => {
      append(String(e));
      finish({ ok: false, status: null, signal: null, timedOut, output: finalOutput() });
    });
    proc.on("close", (code, signal) => {
      finish({
        ok: !timedOut && code === 0 && signal === null,
        status: code,
        signal,
        timedOut,
        output: finalOutput(),
      });
    });
  });
}

export function prepareWorktree(
  repoRoot: string,
  wtPath: string,
  wt: HarnessConfig["worktree"],
): void {
  linkWorktreePaths(repoRoot, wtPath, wt.link);
  if (wt.setup) {
    const r = runWorktreeCommand(wtPath, wt.setup);
    if (!r.ok) {
      const tail = r.output.split("\n").slice(-20).join("\n");
      throw new HarnessError("SETUP_FAILED", `worktree.setup failed (exit ${r.status}):\n${tail}`);
    }
  }
}

export function removeWorktree(repoRoot: string, wtPath: string): void {
  git(repoRoot, ["worktree", "remove", "--force", wtPath]);
}

/** Forget worktrees whose directories are gone. */
export function pruneWorktrees(repoRoot: string): void {
  git(repoRoot, ["worktree", "prune"]);
}

/** Check out `commit` (detached) into a new worktree at `wtPath`. */
export function addDetachedWorktree(repoRoot: string, wtPath: string, commit: string): void {
  mkdirSync(dirname(wtPath), { recursive: true });
  try {
    git(repoRoot, ["worktree", "add", "--detach", wtPath, commit]);
  } catch (e) {
    throw new HarnessError("WORKTREE_FAILED", `Could not create worktree ${wtPath}: ${gitFailMessage(e)}`);
  }
}

export function diffStat(wtPath: string, baseRef: string): string {
  return git(wtPath, ["diff", "--stat", `${baseRef}...HEAD`]);
}

/** Uncommitted paths, ignoring the harness's own job and worktree directories. */
export function dirtyFiles(repoRoot: string, opts: { untracked: boolean }): string[] {
  const out = git(repoRoot, [
    "status", "--porcelain", `--untracked-files=${opts.untracked ? "normal" : "no"}`,
    "--", ".", ":(exclude).harness/jobs", ":(exclude).harness/worktrees",
  ]);
  return out.split("\n").filter(Boolean).map((l) => l.slice(3));
}

export function mergeBranch(
  repoRoot: string,
  branch: string,
  strategy: "merge" | "squash",
): { ok: true; commit: string } | { ok: false; conflicts: string[] } {
  // Untracked files are left alone: git itself refuses a merge that would overwrite one.
  if (dirtyFiles(repoRoot, { untracked: false }).length > 0) {
    throw new HarnessError(
      "DIRTY_TREE",
      "The main working tree has uncommitted changes. Commit or stash them before merging a helper branch.",
    );
  }
  const origHead = git(repoRoot, ["rev-parse", "HEAD"]).trim();
  try {
    if (strategy === "merge") {
      git(repoRoot, ["merge", "--no-ff", "-m", `harness: merge ${branch}`, branch]);
    } else {
      git(repoRoot, ["merge", "--squash", branch]);
      git(repoRoot, ["commit", "--allow-empty", "-m", `harness: squash ${branch}`]);
    }
  } catch (e) {
    let conflicts: string[] = [];
    try {
      conflicts = git(repoRoot, ["diff", "--name-only", "--diff-filter=U"])
        .split("\n").map((s) => s.trim()).filter(Boolean);
    } catch { /* ignore */ }
    try {
      if (strategy === "merge") git(repoRoot, ["merge", "--abort"]);
    } catch { /* no merge in progress */ }
    git(repoRoot, ["reset", "--hard", origHead]);
    if (conflicts.length === 0) {
      throw new HarnessError("MERGE_FAILED", `Merge of ${branch} failed: ${gitFailMessage(e)}`);
    }
    return { ok: false, conflicts };
  }
  return { ok: true, commit: git(repoRoot, ["rev-parse", "HEAD"]).trim() };
}

export function deleteBranch(repoRoot: string, branch: string): void {
  git(repoRoot, ["branch", "-D", branch]);
}

/** Current HEAD commit sha of the repository. */
export function headSha(repoRoot: string): string {
  return git(repoRoot, ["rev-parse", "HEAD"]).trim();
}

/** One-line log of commits on `branch` not reachable from `baseRef`; run in the repo root so it outlives the worktree. */
export function branchCommits(repoRoot: string, baseRef: string, branch: string): string[] {
  try {
    return git(repoRoot, ["log", "--oneline", `${baseRef}..${branch}`])
      .split("\n").map((l) => l.trim()).filter(Boolean);
  } catch {
    return [];
  }
}

/** Paths changed by `branch` since it left `baseRef` (`baseRef...branch`); throws when git fails. */
export function changedFiles(repoRoot: string, baseRef: string, branch: string): string[] {
  return git(repoRoot, ["diff", "--name-only", `${baseRef}...${branch}`])
    .split("\n").map((l) => l.trim()).filter(Boolean);
}

/** True when `branch` has no commits beyond what HEAD already contains. */
export function hasNewCommits(repoRoot: string, branch: string): boolean {
  return Number(git(repoRoot, ["rev-list", "--count", `HEAD..${branch}`]).trim()) > 0;
}

/** True when every commit of `ref` is already part of HEAD. */
export function isInHead(repoRoot: string, ref: string): boolean {
  try {
    git(repoRoot, ["merge-base", "--is-ancestor", ref, "HEAD"]);
    return true;
  } catch {
    return false;
  }
}

/** Best common ancestor of two refs, or undefined when git cannot say. */
export function mergeBase(repoRoot: string, a: string, b: string): string | undefined {
  try {
    return git(repoRoot, ["merge-base", a, b]).trim() || undefined;
  } catch {
    return undefined;
  }
}

/** True when `ancestor` is an ancestor of `ref` and not the same commit. */
export function isStrictAncestor(repoRoot: string, ancestor: string, ref: string): boolean {
  try {
    const a = git(repoRoot, ["rev-parse", "--verify", `${ancestor}^{commit}`]).trim();
    const r = git(repoRoot, ["rev-parse", "--verify", `${ref}^{commit}`]).trim();
    if (a === r) return false;
    git(repoRoot, ["merge-base", "--is-ancestor", a, r]);
    return true;
  } catch {
    return false;
  }
}

/** Tree id of `ref`; throws when git fails. */
export function treeOf(repoRoot: string, ref: string): string {
  return git(repoRoot, ["rev-parse", `${ref}^{tree}`]).trim();
}

/**
 * Merge `ref` into the checked-out branch of `wtPath` (with the harness fallback identity when unset,
 * no commit signing). A conflicting merge is aborted, leaving the worktree clean; `message` builds
 * the thrown error from the conflicting files (or the git failure detail).
 */
function mergeRefIntoWorktree(
  wtPath: string,
  ref: string,
  message: (conflicts: string[], detail: string) => string,
): void {
  const has = (k: string) => {
    try { return git(wtPath, ["config", k]).trim().length > 0; } catch { return false; }
  };
  const ident = has("user.name") && has("user.email")
    ? [] : ["-c", "user.name=harness", "-c", "user.email=harness@localhost"];
  try {
    git(wtPath, [...ident, "-c", "commit.gpgsign=false", "merge", "--no-edit", ref]);
  } catch (e) {
    let conflicts: string[] = [];
    try {
      conflicts = git(wtPath, ["diff", "--name-only", "--diff-filter=U"])
        .split("\n").map((l) => l.trim()).filter(Boolean);
    } catch { /* ignore */ }
    try { git(wtPath, ["merge", "--abort"]); } catch { /* no merge in progress */ }
    throw new Error(message(conflicts, gitFailMessage(e)));
  }
}

/**
 * Merge the branches `harness/<dep>` into the checked-out branch of `wtPath`, in order (the start of a
 * dependent job). A conflicting merge is aborted, leaving the worktree clean.
 */
export function mergeDependencyBranches(wtPath: string, deps: string[]): void {
  for (const dep of deps) {
    const branch = `harness/${dep}`;
    try {
      git(wtPath, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}^{commit}`]);
    } catch {
      throw new Error(`dependency ${dep}: branch ${branch} no longer exists (was it cleaned?)`);
    }
    mergeRefIntoWorktree(wtPath, branch, (conflicts, detail) =>
      conflicts.length > 0
        ? `dependency ${dep}: merging ${branch} conflicts in ${conflicts.join(", ")}`
        : `dependency ${dep}: merging ${branch} failed: ${detail}`);
  }
}

/**
 * Bring the checked-out branch of `wtPath` up to the main repository's current HEAD `sha` (the start
 * of a `dependsOnMode: "merged"` dependent): fast-forwards when the worktree has no commits of its
 * own, otherwise merges `sha`. A conflicting merge is aborted, leaving the worktree clean.
 */
export function mergeMainHead(wtPath: string, sha: string): void {
  const label = `main HEAD ${sha.slice(0, 12)}`;
  mergeRefIntoWorktree(wtPath, sha, (conflicts, detail) =>
    conflicts.length > 0
      ? `bringing the branch up to ${label} conflicts in ${conflicts.join(", ")}`
      : `bringing the branch up to ${label} failed: ${detail}`);
}

/** True when local branch `branch` exists. */
export function branchExists(repoRoot: string, branch: string): boolean {
  try {
    git(repoRoot, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]);
    return true;
  } catch {
    return false;
  }
}

const MAX_GIT_OUTPUT = 256 * 1024 * 1024;

/** Name-status lines and the full patch of `baseRef...branch`, run in the repo root so it outlives the worktree. */
export function branchDiff(
  repoRoot: string,
  baseRef: string,
  branch: string,
  path?: string,
): { files: string[]; patch: string } {
  const range = `${baseRef}...${branch}`;
  const spec = path ? ["--", path] : [];
  const run = (extra: string[]): string => {
    try {
      return execFileSync("git", ["diff", "--no-color", "--no-ext-diff", ...extra, range, ...spec], {
        cwd: repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: MAX_GIT_OUTPUT,
      });
    } catch (e) {
      throw new HarnessError("DIFF_FAILED", `Could not diff ${range}: ${gitFailMessage(e)}`);
    }
  };
  const files = run(["--name-status"]).split("\n").filter(Boolean);
  return { files, patch: run([]) };
}

/**
 * Predict a merge of `branch` into HEAD without touching the tree, index or refs
 * (`git merge-tree` only writes unreachable objects). Undefined when git cannot say
 * (old git, missing branch, ...).
 */
export function mergeCheck(repoRoot: string, branch: string): { clean: boolean; conflicts: string[] } | undefined {
  const r = spawnSync("git", ["merge-tree", "--write-tree", "--name-only", "HEAD", branch], {
    cwd: repoRoot, encoding: "utf8", maxBuffer: MAX_GIT_OUTPUT,
  });
  if (r.error) return undefined;
  if (r.status === 0) return { clean: true, conflicts: [] };
  if (r.status !== 1) return undefined;
  // Output: tree id, then the conflicted file names, a blank line, then informational messages.
  // A bad ref also exits 1 but prints no tree id.
  const lines = r.stdout.split("\n");
  if (!/^[0-9a-f]{40,64}$/.test(lines[0])) return undefined;
  const conflicts: string[] = [];
  for (const line of lines.slice(1)) {
    if (line === "") break;
    if (!conflicts.includes(line)) conflicts.push(line);
  }
  return { clean: false, conflicts };
}

/**
 * Build (without touching the tree, index or any ref) a commit object for the merge of `branch` into HEAD,
 * so the result can be checked out and tested before merging for real. Undefined when the merge would
 * conflict or git cannot tell. The commit is unreachable and is garbage-collected by git later.
 */
export function predictMergeCommit(repoRoot: string, branch: string): string | undefined {
  const r = spawnSync("git", ["merge-tree", "--write-tree", "HEAD", branch], {
    cwd: repoRoot, encoding: "utf8", maxBuffer: MAX_GIT_OUTPUT,
  });
  if (r.error || r.status !== 0) return undefined;
  const tree = r.stdout.split("\n")[0].trim();
  if (!/^[0-9a-f]{40,64}$/.test(tree)) return undefined;
  const c = spawnSync(
    "git",
    ["-c", "user.name=harness", "-c", "user.email=harness@localhost", "-c", "commit.gpgsign=false",
      "commit-tree", tree, "-p", "HEAD", "-p", branch, "-m", "harness: preflight merge"],
    { cwd: repoRoot, encoding: "utf8" },
  );
  if (c.error || c.status !== 0) return undefined;
  const sha = c.stdout.trim();
  return /^[0-9a-f]{40,64}$/.test(sha) ? sha : undefined;
}

/** Number of parents of `commit`. */
export function parentCount(repoRoot: string, commit: string): number {
  return git(repoRoot, ["rev-list", "--parents", "-n", "1", commit]).trim().split(/\s+/).length - 1;
}

/**
 * Revert `commit` on the current branch (`-m 1` for a merge commit). On conflict the revert is aborted,
 * the tree is reset to where it was and the conflicting files are returned.
 */
export function revertCommit(
  repoRoot: string,
  commit: string,
): { ok: true; commit: string } | { ok: false; conflicts: string[] } {
  const origHead = git(repoRoot, ["rev-parse", "HEAD"]).trim();
  const args = ["revert", "--no-edit", ...(parentCount(repoRoot, commit) > 1 ? ["-m", "1"] : []), commit];
  try {
    git(repoRoot, args);
  } catch (e) {
    let conflicts: string[] = [];
    try {
      conflicts = git(repoRoot, ["diff", "--name-only", "--diff-filter=U"])
        .split("\n").map((s) => s.trim()).filter(Boolean);
    } catch { /* ignore */ }
    try { git(repoRoot, ["revert", "--abort"]); } catch { /* no revert in progress */ }
    git(repoRoot, ["reset", "--hard", origHead]);
    if (conflicts.length === 0) {
      throw new HarnessError("REVERT_FAILED", `Revert of ${commit} failed: ${gitFailMessage(e)}`);
    }
    return { ok: false, conflicts };
  }
  return { ok: true, commit: git(repoRoot, ["rev-parse", "HEAD"]).trim() };
}
