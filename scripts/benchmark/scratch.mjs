// Throwaway repositories for one run, and hidden checks on the branch a helper leaves behind.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const PREFIX = "harness-qwen-bench-";
/** Notes that describe or contain the answers, and files that only matter to the user's own setup. */
const NEVER_IN_SNAPSHOT = [/^docs\/superpowers\//, /^docs\/HANDOFF\.md$/, /^docs\/benchmarks\//, /^scripts\/benchmark\//,
  /^tests\/benchmark-/, /^\.harness\//, /^\.claude\//, /^\.mcp\.json$/, /^AGENTS\.md$/, /^CLAUDE\.md$/];

export function git(cwd, args, opts = {}) {
  return execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"], ...opts });
}

export function makeBase() {
  return realpathSync(mkdtempSync(join(tmpdir(), PREFIX)));
}

/** Remove only a directory this benchmark created under the OS temp root. */
export function removeBase(dir) {
  const target = resolve(dir);
  if (!target.startsWith(realpathSync(tmpdir()) + sep) || !basename(target).startsWith(PREFIX)) return false;
  rmSync(target, { recursive: true, force: true });
  return true;
}

export function safeJoin(root, rel) {
  const target = resolve(root, rel);
  if (!target.startsWith(resolve(root) + sep)) throw new Error(`unsafe path ${rel}`);
  return target;
}

export function writeTree(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const target = safeJoin(root, rel);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
}

/** Files of a past commit of this repository, without anything that gives answers away. */
export function snapshotFiles(ref, extraExclude = []) {
  const names = git(ROOT, ["ls-tree", "-r", "-z", "--name-only", ref]).split("\0").filter(Boolean);
  const out = {};
  for (const name of names) {
    if ([...NEVER_IN_SNAPSHOT, ...extraExclude].some((re) => re.test(name))) continue;
    out[name] = execFileSync("git", ["show", `${ref}:${name}`], { cwd: ROOT, maxBuffer: 64 * 1024 * 1024 });
  }
  return out;
}

export const taskFiles = (task) => ({ ...(task.snapshot ? snapshotFiles(task.snapshot, task.exclude) : {}), ...(task.files ?? {}) });

function commitAll(repo, message) {
  const when = "2026-01-01T00:00:00Z";
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-q", "--allow-empty", "-m", message], { env: { ...process.env, GIT_AUTHOR_DATE: when, GIT_COMMITTER_DATE: when } });
}

/** One commit with the starting files; review tasks get their change as a second commit. */
export function createScratchRepo(base, task, yaml) {
  const repo = join(base, "repo");
  const home = join(base, "home");
  mkdirSync(repo);
  mkdirSync(home, { mode: 0o700 });
  git(repo, ["init", "-q", "-b", "main"]);
  for (const [k, v] of [["user.name", "bench"], ["user.email", "bench@example.com"], ["commit.gpgsign", "false"]]) git(repo, ["config", k, v]);
  writeTree(repo, taskFiles(task));
  writeFileSync(join(repo, ".git", "info", "exclude"), ".harness/\nnode_modules\n");
  commitAll(repo, "Initial import");
  if (task.change) {
    writeTree(repo, task.change.files);
    commitAll(repo, task.change.message);
  }
  if (task.needsModules) symlinkSync(join(ROOT, "node_modules"), join(repo, "node_modules"));
  mkdirSync(join(repo, ".harness"));
  writeFileSync(join(repo, ".harness", "config.yaml"), yaml);
  return { repo, home };
}

const isTestPath = (p) => /(^|\/)(tests?|__tests__|spec)\//.test(p) || /\.(test|spec)\.[cm]?[jt]sx?$/.test(p) || /^hidden-/.test(p);

/** Files of a branch. Tests a helper touched never count: the starting tests are put back. */
export function branchFiles(repo, branch, task) {
  const names = git(repo, ["ls-tree", "-r", "-z", "--name-only", branch]).split("\0").filter(Boolean);
  const out = {};
  for (const name of names) {
    if (isTestPath(name) || name.startsWith(".harness/") || name.startsWith("node_modules")) continue;
    out[name] = execFileSync("git", ["show", `${branch}:${name}`], { cwd: repo, maxBuffer: 64 * 1024 * 1024 });
  }
  for (const [name, content] of Object.entries(taskFiles(task))) if (isTestPath(name)) out[name] = content;
  return out;
}

/** Hidden tests of a real task come from the commit that made the change. */
export function hiddenFiles(task) {
  if (task.hidden.source) return { "hidden-check.mjs": task.hidden.source };
  return Object.fromEntries(task.hidden.tests.map((t) => [t, git(ROOT, ["show", `${task.hidden.commit}:${t}`])]));
}

/** Run a task's hidden tests against a set of files, inside the harness's verify sandbox. */
export async function runHidden({ base, files, task, runVerification }) {
  const dir = mkdtempSync(join(base, "hidden-"));
  const result = { ok: false, passed: 0, total: 0, failures: [], error: null };
  try {
    writeTree(dir, files);
    writeTree(dir, hiddenFiles(task));
    if (task.needsModules) symlinkSync(join(ROOT, "node_modules"), join(dir, "node_modules"));
    const made = Boolean(task.hidden.source);
    const command = made ? "node hidden-check.mjs"
      : `npx vitest run --configLoader runner ${task.hidden.tests.join(" ")} --reporter=json --outputFile=hidden-result.json`;
    const run = await runVerification({ command, cwd: dir, timeoutMs: 180_000, env: process.env });
    const file = join(dir, "hidden-result.json");
    if (!existsSync(file)) {
      result.error = `no result written: ${String(run.output ?? "").slice(-600)}`;
      return result;
    }
    const raw = JSON.parse(readFileSync(file, "utf8"));
    if (made) {
      Object.assign(result, { passed: raw.passed, total: raw.total, failures: raw.failures });
    } else {
      const all = raw.testResults.flatMap((f) => f.assertionResults);
      const skipped = all.filter((t) => t.status === "skipped" || t.status === "pending").length;
      result.passed = all.filter((t) => t.status === "passed").length;
      result.total = all.length - skipped;
      result.failures = all.filter((t) => t.status === "failed").map((t) => ({ name: t.fullName, error: String(t.failureMessages?.[0] ?? "").slice(0, 400) }));
      const broken = raw.testResults.filter((f) => f.status === "failed" && f.assertionResults.length === 0);
      for (const f of broken) result.failures.push({ name: basename(f.name), error: String(f.message).slice(0, 400) });
    }
    result.ok = run.ok === true && result.total > 0 && result.passed === result.total && result.failures.length === 0;
    if (!result.ok && result.failures.length === 0) result.error = `exit ${run.exitCode}${run.timedOut ? " (timed out)" : ""}`;
    return result;
  } catch (e) {
    result.error = e instanceof Error ? e.message : String(e);
    return result;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
