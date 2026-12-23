#!/usr/bin/env node
import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export type ConfineDecision = { allow: true } | { allow: false; reason: string };

const FILE_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);

const MAX_HOPS = 40;

/**
 * Resolve a path component by component (lstat each), following symlinks and
 * applying ".." after symlink resolution. Returns null (=> deny) on a symlink
 * loop, hop overflow, or any error other than "does not exist".
 */
function resolveStrict(p: string): string | null {
  const stack = (isAbsolute(p) ? p : resolve(p)).split(sep).reverse();
  let cur: string = sep;
  let hops = 0;
  while (stack.length) {
    const c = stack.pop()!;
    if (c === "" || c === ".") continue;
    if (c === "..") {
      cur = dirname(cur);
      continue;
    }
    const next = join(cur, c);
    try {
      if (lstatSync(next).isSymbolicLink()) {
        if (++hops > MAX_HOPS) return null;
        const target = readlinkSync(next);
        if (isAbsolute(target)) cur = sep;
        stack.push(...target.split(sep).reverse());
        continue;
      }
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") return null;
    }
    cur = next;
  }
  return cur;
}

export function confineDecision(input: {
  toolName: string;
  toolInput: Record<string, unknown>;
  worktree: string;
}): ConfineDecision {
  if (!FILE_TOOLS.has(input.toolName)) return { allow: true };
  const raw = input.toolInput.file_path ?? input.toolInput.notebook_path;
  if (typeof raw !== "string" || raw === "") {
    return { allow: false, reason: `${input.toolName} has no file path; refusing (confined to ${input.worktree})` };
  }
  // Host file tools may expand "~"; we would otherwise treat it as a relative name.
  if (raw.startsWith("~")) {
    return { allow: false, reason: `Paths starting with ~ are not allowed: ${raw} (confined to ${input.worktree})` };
  }
  const root = resolveStrict(input.worktree);
  // Do not normalise lexically: ".." must be applied after symlink resolution.
  const target = root === null ? null : resolveStrict(isAbsolute(raw) ? raw : root + sep + raw);
  if (root === null || target === null) {
    return { allow: false, reason: `Cannot resolve path safely: ${raw} (confined to ${input.worktree})` };
  }
  const rel = relative(root, target);
  if (rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel)) {
    return { allow: false, reason: `Write outside the worktree is not allowed: ${raw} (confined to ${input.worktree})` };
  }
  // Git metadata decides what the unsandboxed harness runs; case-insensitive filesystems alias `.GIT`.
  if (rel.split(sep).some((segment) => segment.toLowerCase() === ".git")) {
    return { allow: false, reason: `Writing git metadata is not allowed: ${raw}` };
  }
  return { allow: true };
}

export async function main(): Promise<void> {
  let text = "";
  for await (const chunk of process.stdin) text += chunk;
  const worktree = process.env.HARNESS_WORKTREE;
  if (!worktree) {
    process.stderr.write("HARNESS_WORKTREE is not set; refusing file write\n");
    process.exit(2);
  }
  let payload: { tool_name?: string; tool_input?: Record<string, unknown> };
  try {
    payload = JSON.parse(text);
  } catch {
    process.stderr.write("confine hook: unreadable hook input; refusing\n");
    process.exit(2);
  }
  const d = confineDecision({
    toolName: payload.tool_name ?? "",
    toolInput: payload.tool_input ?? {},
    worktree,
  });
  if (!d.allow) {
    process.stderr.write(d.reason + "\n");
    process.exit(2);
  }
  process.exit(0);
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  void main();
}
