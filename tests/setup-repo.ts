import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { removeTree } from "./remove-tree.js";

/** A git repo and a separate harness home; `restore` puts the environment back and deletes both. */
export function setupRepo() {
  const saved = { ...process.env };
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "th-setup-")));
  const repo = join(dir, "my-app");
  const home = join(dir, "home");
  mkdirSync(repo);
  process.env.HARNESS_HOME = home;
  for (const name of ["OPENCODE_API_KEY", "OPENROUTER_API_KEY", "DEEPSEEK_API_KEY", "HARNESS_ALL_PROVIDERS", "HARNESS_SKIP_MODEL_PROBE"]) {
    delete process.env[name];
  }
  const git = (...args: string[]): string => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
  git("init", "-q", "-b", "main");
  git("config", "user.name", "T");
  git("config", "user.email", "t@example.com");
  git("commit", "-q", "--allow-empty", "-m", "init");
  const put = (file: string, text: string): void => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
  };
  return {
    dir, repo, home, git, put,
    config: join(repo, ".harness", "config.yaml"),
    models: (yaml: string): void => put(join(home, "models.yaml"), yaml),
    /** Every file under the repo and the home with its text, git's own files left out. */
    files(): Record<string, string> {
      const out: Record<string, string> = {};
      const walk = (at: string): void => {
        if (!existsSync(at)) return;
        for (const name of readdirSync(at)) {
          if (name === ".git") continue;
          const file = join(at, name);
          if (statSync(file).isDirectory()) walk(file);
          else out[file.slice(dir.length + 1)] = readFileSync(file, "utf8");
        }
      };
      walk(repo);
      walk(home);
      return out;
    },
    restore(): void {
      process.env = saved;
      removeTree(dir);
    },
  };
}
