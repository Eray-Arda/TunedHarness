#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export type ConfineDecision = { allow: true } | { allow: false; reason: string };

const FILE_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);

/** realpath of the nearest existing ancestor, with the non-existing tail re-appended. */
function realResolve(p: string): string {
  let cur = resolve(p);
  const tail: string[] = [];
  for (;;) {
    try {
      return join(realpathSync(cur), ...tail.reverse());
    } catch {
      const parent = dirname(cur);
      if (parent === cur) return resolve(p);
      tail.push(cur.slice(parent.length).replace(/^[\\/]+/, ""));
      cur = parent;
    }
  }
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
  const root = realResolve(input.worktree);
  const target = realResolve(isAbsolute(raw) ? raw : join(root, raw));
  const rel = relative(root, target);
  if (rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel)) {
    return { allow: false, reason: `Write outside the worktree is not allowed: ${raw} (confined to ${input.worktree})` };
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

if (process.argv[1] && realResolve(process.argv[1]) === realResolve(fileURLToPath(import.meta.url))) {
  void main();
}
