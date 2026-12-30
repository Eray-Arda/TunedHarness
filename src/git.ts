import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { HarnessError } from "./errors.js";
import type { HarnessConfig } from "./config.js";

const MAX_GIT_OUTPUT = 256 * 1024 * 1024;

/** Checking out helper-made content must not run a hook from that content (see `hookArgs`). */
const NO_HOOKS = ["-c", "core.hooksPath=/dev/null"];

/** Git in the main tree. Runs no hooks, unless `hooks` is the result of `hookArgs`. */
function git(cwd: string, args: string[], hooks: string[] = NO_HOOKS): string {
  return execFileSync("git", [...hooks, ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    // Listings of a large repository exceed the 1 MB default.
    maxBuffer: MAX_GIT_OUTPUT,
  });
}

function gitFailMessage(e: unknown): string {
  const err = e as { stderr?: string | Buffer; message?: string };
  return (err.stderr?.toString().trim() || err.message || String(e)).trim();
}

/** True when `path` has the shape of a job (or verify) worktree: <repo>/.harness/worktrees/<name>. */
export function isJobWorktreePath(path: string): boolean {
  const dir = dirname(resolve(path));
  return basename(dir) === "worktrees" && basename(dirname(dir)) === ".harness";
}

function tampered(wtPath: string, why: string): HarnessError {
  return new HarnessError(
    "WORKTREE_TAMPERED",
    `WORKTREE_TAMPERED: the git metadata of worktree ${wtPath} is not what the harness created (${why}). ` +
      "The harness will not run git in it. Inspect it if you need its files, then remove it with `harness clean`.",
  );
}

/** Trimmed content of a small git metadata file; only a regular file (never a symlink) is accepted. */
function readMetaFile(file: string): string | undefined {
  try {
    const st = lstatSync(file);
    if (!st.isFile() || st.size > 8192) return undefined;
    return readFileSync(file, "utf8").replace(/[\r\n]+$/, "");
  } catch {
    return undefined;
  }
}

/** The main repository's common git dir, resolved from the files alone (git is not run). */
function mainCommonDir(repoRoot: string, wtPath: string): string {
  const dotGit = join(repoRoot, ".git");
  try {
    if (statIsDirectory(dotGit)) {
      // A main .git directory never has a `commondir` file; one would redirect every git command.
      if (existsSync(join(dotGit, "commondir"))) throw tampered(wtPath, `unexpected ${join(dotGit, "commondir")}`);
      return realpathSync(dotGit);
    }
    const link = /^gitdir: (.+)$/.exec(readMetaFile(dotGit) ?? "")?.[1];
    if (!link) throw tampered(wtPath, `cannot read ${dotGit}`);
    const gitDir = resolve(repoRoot, link);
    const common = readMetaFile(join(gitDir, "commondir"));
    return realpathSync(common === undefined ? gitDir : resolve(gitDir, common));
  } catch (e) {
    if (e instanceof HarnessError) throw e;
    throw tampered(wtPath, `cannot resolve the main git directory of ${repoRoot}`);
  }
}

function statIsDirectory(path: string): boolean {
  return statSync(path).isDirectory();
}

/**
 * Check, without running git, that the worktree's `.git` still points at its own admin directory under
 * the main repository and that the admin directory points back. Helpers can write some of these files,
 * and git would follow them to a config that runs arbitrary commands.
 */
export function assertWorktreeIntact(worktree: string): { adminDir: string; commonDir: string } {
  const wt = resolve(worktree);
  if (!isJobWorktreePath(wt)) throw tampered(wt, "not a harness worktree path");
  if (!existsSync(wt)) throw new Error(`worktree is missing: ${wt}`);
  if (!lstatSync(wt).isDirectory()) throw tampered(wt, "the worktree is not a directory");
  const commonDir = mainCommonDir(dirname(dirname(dirname(wt))), wt);
  const dotGit = join(wt, ".git");
  const link = /^gitdir: (.+)$/.exec(readMetaFile(dotGit) ?? "")?.[1];
  if (!link) throw tampered(wt, ".git is not a regular gitdir file");
  const real = (p: string): string | undefined => {
    try { return realpathSync(p); } catch { return undefined; }
  };
  const adminDir = real(resolve(wt, link));
  if (adminDir === undefined || dirname(adminDir) !== real(join(commonDir, "worktrees"))) {
    throw tampered(wt, ".git points outside the repository's worktrees directory");
  }
  const common = readMetaFile(join(adminDir, "commondir"));
  if (common === undefined || real(resolve(adminDir, common)) !== commonDir) {
    throw tampered(wt, "its commondir file does not name the main repository");
  }
  const back = readMetaFile(join(adminDir, "gitdir"));
  if (back === undefined || real(resolve(adminDir, back)) !== real(dotGit)) {
    throw tampered(wt, "its gitdir file does not point back at this worktree");
  }
  return { adminDir, commonDir };
}

/** `-c` settings for every git command run in a job worktree: no hooks, no fsmonitor, no nested repos. */
const WORKTREE_GIT_CONFIG = [
  "-c", "core.hooksPath=/dev/null",
  "-c", "core.fsmonitor=false",
  "-c", "submodule.recurse=false",
  "-c", "diff.ignoreSubmodules=dirty",
];

function cleanGitEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out = { ...env };
  for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE"]) delete out[name];
  return out;
}

/**
 * The only way the harness runs git INSIDE a job worktree. Throws `WORKTREE_TAMPERED` before running
 * anything when the worktree's git metadata was changed.
 */
export function worktreeGit(
  worktree: string,
  args: string[],
  opts: { timeout?: number; maxBuffer?: number; env?: NodeJS.ProcessEnv } = {},
): string {
  const wt = resolve(worktree);
  const { adminDir } = assertWorktreeIntact(wt);
  return execFileSync("git", [`--git-dir=${adminDir}`, `--work-tree=${wt}`, ...WORKTREE_GIT_CONFIG, ...args], {
    cwd: wt,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: opts.maxBuffer ?? MAX_GIT_OUTPUT,
    ...(opts.timeout !== undefined ? { timeout: opts.timeout } : {}),
    env: cleanGitEnv(opts.env ?? process.env),
  });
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

/** Full ref HEAD points at in a job worktree, or undefined when detached. */
export function worktreeHeadRef(worktree: string): string | undefined {
  try {
    return worktreeGit(worktree, ["symbolic-ref", "-q", "HEAD"]).trim() || undefined;
  } catch (e) {
    if (e instanceof HarnessError) throw e;
    return undefined;
  }
}

/** Paths of gitlink (mode 160000) entries in `ls-files -s -z` or `ls-tree -r -z` output. */
function gitlinkPaths(out: string): string[] {
  return [...new Set(out.split("\0").filter((l) => l.startsWith("160000 ")).map((l) => l.slice(l.indexOf("\t") + 1)))];
}

/** True when the worktree's index holds any submodule or other gitlink. */
export function hasGitlinks(worktree: string): boolean {
  return gitlinkPaths(worktreeGit(worktree, ["ls-files", "-s", "-z"])).length > 0;
}

function isUnder(file: string, roots: string[]): boolean {
  return roots.some((r) => file === r || file.startsWith(`${r}/`));
}

/**
 * Commit anything the helper left uncommitted so it is never lost. Nested repositories that are not
 * already submodules at HEAD are left out (and returned), configured `link` paths are never committed,
 * and git never descends into a nested repository. With `branch`, nothing is committed unless HEAD is
 * on that branch.
 */
export function commitLeftovers(
  worktree: string,
  opts: { branch?: string; link?: string[] } = {},
): { nestedRepos: string[] } {
  const { adminDir } = assertWorktreeIntact(worktree);
  if (opts.branch !== undefined && worktreeHeadRef(worktree) !== `refs/heads/${opts.branch}`) {
    return { nestedRepos: [] };
  }
  const git = (args: string[]) => worktreeGit(worktree, args);
  const links = opts.link ?? [];
  const submodules = gitlinkPaths(git(["ls-tree", "-r", "-z", "HEAD"]));
  const staged = gitlinkPaths(git(["ls-files", "-s", "-z"])).filter((p) => !submodules.includes(p));
  for (const p of staged) git(["update-index", "--force-remove", "--", p]);
  // git lists an untracked nested repository as a directory entry and does not look inside it.
  const untracked = git(["ls-files", "--others", "--exclude-standard", "-z"]).split("\0")
    .filter((p) => p.endsWith("/")).map((p) => p.slice(0, -1));
  const nestedRepos = [...new Set([...staged, ...untracked])].filter((p) => !isUnder(p, links));
  const excluded = [...new Set([...submodules, ...nestedRepos, ...staged, ...untracked])];
  git(["add", "-A", "--", ".", ...excluded.map((p) => `:(exclude,literal)${p}`)]);
  // Submodule pointers: read each one's HEAD (which runs nothing) instead of letting `add` enter it.
  for (const p of submodules) {
    const dir = join(worktree, p);
    if (!existsSync(dir)) {
      git(["update-index", "--force-remove", "--", p]);
      continue;
    }
    if (!existsSync(join(dir, ".git"))) continue;
    let sha: string;
    try {
      sha = execFileSync("git", ["-c", "core.fsmonitor=false", "rev-parse", "--verify", "HEAD"], {
        cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env: cleanGitEnv(process.env),
      }).trim();
    } catch { continue; }
    if (git(["ls-files", "-s", "--", p]).startsWith("160000 ")) {
      git(["update-index", "--cacheinfo", `160000,${sha},${p}`]);
    }
  }
  if (links.length > 0) {
    const added = git(["diff", "--cached", "--name-only", "--diff-filter=A", "--no-renames", "-z", "HEAD"])
      .split("\0").filter((p) => p !== "" && isUnder(p, links));
    for (const p of added) git(["update-index", "--force-remove", "--", p]);
  }
  const changed = git(["diff", "--cached", "--name-only", "--ignore-submodules=none", "HEAD"]).trim() !== "";
  if (!changed && !existsSync(join(adminDir, "MERGE_HEAD"))) return { nestedRepos };
  const has = (k: string) => {
    try { return git(["config", k]).trim().length > 0; } catch { return false; }
  };
  const ident = has("user.name") && has("user.email")
    ? [] : ["-c", "user.name=harness", "-c", "user.email=harness@localhost"];
  git([...ident, "-c", "commit.gpgsign=false", "commit", "-m", "harness: uncommitted changes from helper"]);
  return { nestedRepos };
}

/**
 * One spelling for all names a case-insensitive file system may treat as the same: macOS opens
 * `.harness` for `.Harness` and for `.harne\u00df`.
 */
function foldPath(path: string): string {
  return path.toUpperCase().toLowerCase();
}

const trackedCache = new Map<string, { index: string; stamp: string; paths: Set<string> }>();

/** Everything in the index, folded. Read again only when the index file changed. */
function trackedPaths(repoRoot: string): Set<string> {
  let cached = trackedCache.get(repoRoot);
  try {
    const index = cached?.index ?? resolve(repoRoot, git(repoRoot, ["rev-parse", "--git-path", "index"]).trim());
    const st = statSync(index, { bigint: true, throwIfNoEntry: false });
    const stamp = st ? `${st.ino}:${st.size}:${st.mtimeNs}` : "none";
    if (cached?.stamp !== stamp) {
      cached = { index, stamp, paths: new Set(git(repoRoot, ["ls-files", "-z"]).split("\0").filter(Boolean).map(foldPath)) };
      trackedCache.set(repoRoot, cached);
    }
    return cached.paths;
  } catch (e) {
    // Outside a git repository nothing can have come with it. Any other failure must not pass for "not tracked".
    if (!existsSync(join(repoRoot, ".git"))) return new Set();
    throw e;
  }
}

/** True when `rel`, or a link or submodule on the way to it, is tracked: the repository supplies it, not the user. */
export function isShipped(repoRoot: string, rel: string): boolean {
  const tracked = trackedPaths(repoRoot);
  const parts = foldPath(rel).split("/");
  return parts.some((_, i) => tracked.has(parts.slice(0, i + 1).join("/")));
}

/**
 * True when a committed link makes `rel` lead out of the repository, into `.git`, or nowhere (writing
 * would create its target). Links the user made are the user's choice and do not count.
 */
export function shippedLinkEscapes(repoRoot: string, rel: string): boolean {
  if (!isShipped(repoRoot, rel)) return false;
  const root = realpathSync(repoRoot);
  let path = join(root, rel);
  while (lstatSync(path, { throwIfNoEntry: false }) === undefined) path = dirname(path);
  let real: string;
  try {
    real = realpathSync.native(path);
  } catch {
    return true;
  }
  if (real === root) return false;
  return !real.startsWith(root + sep) || isUnder(foldPath(real.slice(root.length + 1)), [".git"]);
}

/** Throws before the harness writes to any of `rels` through a committed link that leads out of the repository. */
export function assertNoShippedLinks(repoRoot: string, rels: string[]): void {
  const bad = rels.filter((rel) => shippedLinkEscapes(repoRoot, rel));
  if (bad.length === 0) return;
  throw new HarnessError(
    "UNSAFE_LINK",
    `This repository contains a link that makes ${bad.join(", ")} point outside it, so nothing was written there. `
      + "Do not trust a repository that ships such a link; if it is yours, replace the link with a real file or folder.",
  );
}

/** True when git tracks `path`, or anything under it (staged files count). */
export function isTracked(repoRoot: string, path: string): boolean {
  return git(repoRoot, ["ls-files", "-z", "--", `:(literal)${path}`]) !== "";
}

/**
 * What the repository's own `.gitignore` files say about the untracked file `path`: "ignored",
 * "shared" (a `!` pattern un-ignores it on purpose) or "unlisted". Global excludes and
 * `.git/info/exclude` do not count: they belong to one machine, and the entries init writes must not
 * depend on them.
 */
export function gitignoreState(repoRoot: string, path: string): "ignored" | "shared" | "unlisted" {
  const r = spawnSync("git", ["check-ignore", "--no-index", "--verbose", "-z", "--stdin"], {
    cwd: repoRoot,
    encoding: "utf8",
    input: `${path}\0`,
  });
  // Exit 1: no pattern matches. Exit 128: the path lies behind a symlink or in a submodule.
  if (r.status !== 0) return "unlisted";
  const [source, , pattern] = r.stdout.split("\0");
  if (isAbsolute(source) || basename(source) !== ".gitignore") return "unlisted";
  return pattern.startsWith("!") ? "shared" : "ignored";
}

function existsInTree(repoRoot: string, path: string): boolean {
  try {
    lstatSync(join(repoRoot, path));
    return true;
  } catch (e) {
    // ENOTDIR: a parent is a file, which the merge would replace with a directory.
    return (e as NodeJS.ErrnoException).code !== "ENOENT";
  }
}

/** Where `harness init` writes: local setup files that a helper branch must never replace. */
const SETUP_PATHS = [".harness", ".mcp.json", "agents.md", ".claude", ".codex"];

/**
 * Entries `ref` would bring into the main branch that a helper must not create: gitlinks to nested
 * repositories, and configured `link` paths (merging one would replace the main tree's real directory).
 * Such a path counts only when neither HEAD nor the merge base already has it.
 *
 * `setup` lists harness setup files that exist in the main tree without being in HEAD and that `ref`
 * adds or changes: git overwrites an ignored file without asking.
 */
export function unsafeMergeEntries(
  repoRoot: string,
  ref: string,
  link: string[] = [],
): { gitlinks: string[]; linked: string[]; setup: string[] } {
  const tree = (at: string) => git(repoRoot, ["ls-tree", "-r", "-z", at]);
  const base = mergeBase(repoRoot, "HEAD", ref);
  const known = [tree("HEAD"), ...(base ? [tree(base)] : [])];
  const links = new Set(known.flatMap(gitlinkPaths));
  const names = (out: string) => out.split("\0").filter(Boolean).map((l) => l.slice(l.indexOf("\t") + 1));
  const files = new Set(known.flatMap(names));
  const theirs = tree(ref);
  // Each `ls-tree` line is "<mode> <type> <object>\t<path>", so an equal line is an unchanged file.
  const lines = (out: string) => out.split("\0").filter(Boolean);
  const inHead = new Set(names(known[0]));
  const inBase = new Set(known[1] === undefined ? [] : lines(known[1]));
  const setup = lines(theirs)
    .filter((line) => {
      const p = line.slice(line.indexOf("\t") + 1);
      // Any spelling: on a case-insensitive file system `agents.md` replaces AGENTS.md.
      return !inHead.has(p) && !inBase.has(line) && isUnder(foldPath(p), SETUP_PATHS)
        && existsInTree(repoRoot, p);
    })
    .map((line) => line.slice(line.indexOf("\t") + 1));
  return {
    gitlinks: gitlinkPaths(theirs).filter((p) => !links.has(p)),
    linked: names(theirs).filter((p) => isUnder(p, link) && !files.has(p)),
    setup,
  };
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
    return real(worktreeGit(wtPath, ["rev-parse", "--show-toplevel"]).trim()) === target;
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

const execFileAsync = promisify(execFile);

/**
 * Copy `copy` paths from the main tree into a worktree, sharing disk blocks where the file system can
 * (APFS, Btrfs, XFS). An existing path is kept, unless `refresh` is set: then it is replaced, so that a
 * check never runs on dependencies a helper changed. Paths with tracked files are the project's own
 * content and are never replaced. A committed link cannot bring in files from outside the repository.
 */
export async function copyWorktreePaths(
  repoRoot: string,
  wtPath: string,
  copy: string[],
  opts: { refresh?: boolean } = {},
): Promise<void> {
  const root = realpathSync(wtPath);
  for (const rel of copy) {
    const src = join(repoRoot, rel);
    const dest = join(root, rel);
    // A helper may have swapped a parent directory for a link: never delete or write through it.
    let parent = dirname(dest);
    while (lstatSync(parent, { throwIfNoEntry: false }) === undefined) parent = dirname(parent);
    const real = realpathSync(parent);
    if (real !== root && !real.startsWith(root + sep)) {
      throw new HarnessError("COPY_FAILED", `worktree.copy path '${rel}' leads outside the worktree`);
    }
    if (lstatSync(dest, { throwIfNoEntry: false }) !== undefined) {
      if (!opts.refresh || worktreeGit(wtPath, ["ls-files", "-z", "--", `:(literal)${rel}`]) !== "") continue;
      rmSync(dest, { recursive: true, force: true });
    }
    if (!existsSync(src)) continue;
    if (shippedLinkEscapes(repoRoot, rel)) {
      throw new HarnessError("COPY_FAILED", `worktree.copy path '${rel}' goes through a committed link that leads outside the repository`);
    }
    mkdirSync(dirname(dest), { recursive: true });
    const flags = process.platform === "darwin" ? ["-Rc"] : ["-R", "--reflink=auto"];
    try {
      await execFileAsync("cp", [...flags, realpathSync(src), dest]);
    } catch (e) {
      throw new HarnessError("COPY_FAILED", `could not copy worktree.copy path '${rel}': ${gitFailMessage(e).slice(-1000)}`);
    }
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
  if (isJobWorktreePath(wtPath) && removeTamperedWorktree(repoRoot, wtPath)) return;
  git(repoRoot, ["worktree", "remove", "--force", wtPath]);
}

/**
 * Remove a registered job worktree whose git metadata was changed (git itself refuses to). Deletes the
 * directory and its admin entry by hand, never following symlinks. False when the worktree is intact,
 * missing, locked or not registered.
 */
function removeTamperedWorktree(repoRoot: string, wtPath: string): boolean {
  if (!existsSync(wtPath)) return false;
  try {
    assertWorktreeIntact(wtPath);
    return false;
  } catch (e) {
    if (!(e instanceof HarnessError)) return false;
  }
  const own = join(repoRoot, ".harness", "worktrees", basename(wtPath));
  if (resolve(wtPath) !== resolve(own)) return false;
  let adminRoot: string;
  try {
    adminRoot = join(resolve(repoRoot, git(repoRoot, ["rev-parse", "--git-common-dir"]).trim()), "worktrees");
  } catch {
    return false;
  }
  const dotGit = join(resolve(wtPath), ".git");
  let admins: string[];
  try {
    admins = readdirSync(adminRoot).filter((name) => name === basename(wtPath)
      || resolve(adminRoot, name, readMetaFile(join(adminRoot, name, "gitdir")) ?? ".") === dotGit);
  } catch {
    return false;
  }
  if (admins.length === 0 || admins.some((name) => existsSync(join(adminRoot, name, "locked")))) return false;
  rmSync(wtPath, { recursive: true, force: true });
  for (const name of admins) rmSync(join(adminRoot, name), { recursive: true, force: true });
  return true;
}

/** Forget worktrees whose directories are gone. */
export function pruneWorktrees(repoRoot: string): void {
  git(repoRoot, ["worktree", "prune"]);
}

/** Check out `commit` (detached) into a new worktree at `wtPath`. */
export function addDetachedWorktree(repoRoot: string, wtPath: string, commit: string): void {
  mkdirSync(dirname(wtPath), { recursive: true });
  try {
    git(repoRoot, [...NO_HOOKS, "worktree", "add", "--detach", wtPath, commit]);
  } catch (e) {
    throw new HarnessError("WORKTREE_FAILED", `Could not create worktree ${wtPath}: ${gitFailMessage(e)}`);
  }
}

export function diffStat(wtPath: string, baseRef: string): string {
  return worktreeGit(wtPath, ["diff", "--stat", "--ignore-submodules=dirty", `${baseRef}...HEAD`]);
}

/** Uncommitted paths, ignoring the harness's own job and worktree directories. */
export function dirtyFiles(repoRoot: string, opts: { untracked: boolean; paths?: string[] }): string[] {
  const args = [
    "status", "--porcelain", `--untracked-files=${!opts.untracked ? "no" : opts.paths ? "all" : "normal"}`,
    ...(isJobWorktreePath(repoRoot) ? ["--ignore-submodules=dirty"] : []),
    "--", ...(opts.paths ?? ["."]), ":(exclude).harness/jobs", ":(exclude).harness/worktrees",
  ];
  const out = isJobWorktreePath(repoRoot) ? worktreeGit(repoRoot, args) : git(repoRoot, args);
  return out.split("\n").filter(Boolean).map((l) => l.slice(3));
}

/**
 * Hook settings for a merge or revert in the main tree. Git runs hooks after it has checked out the
 * helper's content, so a hook that lives in the tree would be the helper's version, run outside the
 * sandbox. If any hook resolves to a file in the tree, none run; hooks kept in `.git/hooks` or outside
 * the repository are the user's own and run as usual.
 */
function hookArgs(repoRoot: string): string[] {
  // Also follows a link whose target does not exist yet: the merge may be what creates it.
  const real = (path: string, depth = 0): string => {
    try { return realpathSync(path); } catch { /* something on the way is missing */ }
    if (dirname(path) === path || depth > 40) return path;
    const at = join(real(dirname(path), depth + 1), basename(path));
    return lstatSync(at, { throwIfNoEntry: false })?.isSymbolicLink()
      ? real(resolve(dirname(at), readlinkSync(at)), depth + 1) : at;
  };
  const hooks = resolve(repoRoot, git(repoRoot, ["rev-parse", "--git-path", "hooks"], []).trim());
  const gitDir = real(resolve(repoRoot, git(repoRoot, ["rev-parse", "--git-common-dir"]).trim()));
  const root = real(repoRoot);
  let entries: string[] = [];
  try { entries = readdirSync(hooks); } catch { /* no hooks folder (yet) */ }
  const inTree = [hooks, ...entries.map((name) => join(hooks, name))].map((path) => real(path))
    .some((path) => (path === root || path.startsWith(root + sep)) && !path.startsWith(gitDir + sep));
  return inTree ? NO_HOOKS : [];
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
  const hooks = hookArgs(repoRoot);
  try {
    if (strategy === "merge") {
      git(repoRoot, ["merge", "--no-ff", "-m", `harness: merge ${branch}`, branch], hooks);
    } else {
      git(repoRoot, ["merge", "--squash", "--ff", branch], hooks);
      git(repoRoot, ["commit", "--allow-empty", "-m", `harness: squash ${branch}`], hooks);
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
    // --merge, not --hard: local edits git cannot see (assume-unchanged files) must survive.
    git(repoRoot, ["reset", "--merge", origHead]);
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
    try { return worktreeGit(wtPath, ["config", k]).trim().length > 0; } catch { return false; }
  };
  const ident = has("user.name") && has("user.email")
    ? [] : ["-c", "user.name=harness", "-c", "user.email=harness@localhost"];
  try {
    worktreeGit(wtPath, [...ident, "-c", "commit.gpgsign=false", "merge", "--no-edit", ref]);
  } catch (e) {
    let conflicts: string[] = [];
    try {
      conflicts = worktreeGit(wtPath, ["diff", "--name-only", "--diff-filter=U"])
        .split("\n").map((l) => l.trim()).filter(Boolean);
    } catch { /* ignore */ }
    try { worktreeGit(wtPath, ["merge", "--abort"]); } catch { /* no merge in progress */ }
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
      worktreeGit(wtPath, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}^{commit}`]);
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
    git(repoRoot, args, hookArgs(repoRoot));
  } catch (e) {
    let conflicts: string[] = [];
    try {
      conflicts = git(repoRoot, ["diff", "--name-only", "--diff-filter=U"])
        .split("\n").map((s) => s.trim()).filter(Boolean);
    } catch { /* ignore */ }
    try { git(repoRoot, ["revert", "--abort"]); } catch { /* no revert in progress */ }
    git(repoRoot, ["reset", "--merge", origHead]);
    if (conflicts.length === 0) {
      throw new HarnessError("REVERT_FAILED", `Revert of ${commit} failed: ${gitFailMessage(e)}`);
    }
    return { ok: false, conflicts };
  }
  return { ok: true, commit: git(repoRoot, ["rev-parse", "HEAD"]).trim() };
}
