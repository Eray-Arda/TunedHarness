import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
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

export function prepareWorktree(
  repoRoot: string,
  wtPath: string,
  wt: HarnessConfig["worktree"],
): void {
  for (const rel of wt.link) {
    const src = join(repoRoot, rel);
    const dest = join(wtPath, rel);
    if (!existsSync(src) || existsSync(dest)) continue;
    mkdirSync(dirname(dest), { recursive: true });
    symlinkSync(src, dest);
  }
  if (wt.setup) {
    const r = spawnSync("sh", ["-c", wt.setup], { cwd: wtPath, encoding: "utf8" });
    if (r.error || r.status !== 0) {
      const out = `${r.stdout ?? ""}${r.stderr ?? ""}${r.error ? String(r.error) : ""}`.trim();
      const tail = out.split("\n").slice(-20).join("\n");
      throw new HarnessError("SETUP_FAILED", `worktree.setup failed (exit ${r.status}):\n${tail}`);
    }
  }
}

export function removeWorktree(repoRoot: string, wtPath: string): void {
  git(repoRoot, ["worktree", "remove", "--force", wtPath]);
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

/**
 * Merge the branches `harness/<dep>` into the checked-out branch of `wtPath`, in order (the start of a
 * dependent job). A conflicting merge is aborted, leaving the worktree clean.
 */
export function mergeDependencyBranches(wtPath: string, deps: string[]): void {
  const has = (k: string) => {
    try { return git(wtPath, ["config", k]).trim().length > 0; } catch { return false; }
  };
  const ident = has("user.name") && has("user.email")
    ? [] : ["-c", "user.name=harness", "-c", "user.email=harness@localhost"];
  for (const dep of deps) {
    const branch = `harness/${dep}`;
    try {
      git(wtPath, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}^{commit}`]);
    } catch {
      throw new Error(`dependency ${dep}: branch ${branch} no longer exists (was it cleaned?)`);
    }
    try {
      git(wtPath, [...ident, "-c", "commit.gpgsign=false", "merge", "--no-edit", branch]);
    } catch (e) {
      let conflicts: string[] = [];
      try {
        conflicts = git(wtPath, ["diff", "--name-only", "--diff-filter=U"])
          .split("\n").map((l) => l.trim()).filter(Boolean);
      } catch { /* ignore */ }
      try { git(wtPath, ["merge", "--abort"]); } catch { /* no merge in progress */ }
      throw new Error(
        conflicts.length > 0
          ? `dependency ${dep}: merging ${branch} conflicts in ${conflicts.join(", ")}`
          : `dependency ${dep}: merging ${branch} failed: ${gitFailMessage(e)}`,
      );
    }
  }
}
