#!/usr/bin/env node
// Fake `claude` for tests. Modes via FAKE_MODE: ok | fail | sleep | conflict.
import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

const argv = process.argv.slice(2);
const prompt = argv[argv.indexOf("-p") + 1] ?? "";
const mode = process.env.FAKE_MODE ?? "ok";
const cwd = process.cwd();
const id = basename(cwd);

// Side files live outside the worktree so they never show up as uncommitted changes.
const side = join(process.env.FAKE_SIDE_DIR, id);
mkdirSync(side, { recursive: true });
writeFileSync(join(side, "prompt.txt"), prompt);
writeFileSync(join(side, "helper.pid"), String(process.pid));
const emit = (o) => process.stdout.write(JSON.stringify(o) + "\n");
const git = (...a) => execFileSync("git", a, { cwd, stdio: "ignore" });

emit({ type: "system", subtype: "init" });

if (mode === "fail") {
  process.stderr.write("fake failure\n");
  process.exit(3);
}
if (mode === "sleep") {
  emit({ type: "assistant", message: { content: [{ type: "text", text: "sleeping" }] } });
  setTimeout(() => process.exit(0), Number(process.env.FAKE_SLEEP_SEC ?? 30) * 1000);
} else {
  let file;
  if (mode === "uncommitted") {
    writeFileSync("edit.txt", `uncommitted edit by ${id}\n`);
    emit({ type: "result", subtype: "success", result: "Left edit.txt uncommitted" });
    process.exit(0);
  }
  if (mode === "conflict") {
    file = "shared.txt";
    writeFileSync(file, `changed by ${id}\n`);
  } else {
    const n = readdirSync(cwd).filter((f) => f.startsWith("out-")).length + 1;
    file = `out-${n}.txt`;
    writeFileSync(file, `output of ${id}\n`);
  }
  git("add", file);
  git("commit", "-q", "-m", `fake work ${id}`);
  emit({ type: "assistant", message: { content: [{ type: "text", text: "working" }] } });
  emit({ type: "result", subtype: "success", result: `Finished ${file}`, total_cost_usd: 0.0123 });
  process.exit(0);
}
