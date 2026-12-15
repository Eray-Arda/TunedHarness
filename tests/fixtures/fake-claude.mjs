#!/usr/bin/env node
// Fake `claude` for tests. Modes via FAKE_MODE:
// ok | unique (a file named after the job, so parallel jobs never collide) | fail | sleep | conflict | uncommitted | error-result | unknown-cost | fail-detail | fail-huge | sleep-dirty | ignore-term | stall | chatty | noop (commits nothing) | findings (commits nothing; result text carries a fenced json findings block; override with FAKE_RESULT_TEXT and/or FAKE_STRUCTURED_OUTPUT).
// stall: emit init then hang silently. chatty: keep emitting events for ~3 s, then behave like ok.
import { execFileSync, spawn } from "node:child_process";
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
writeFileSync(join(side, "argv.json"), JSON.stringify(argv));
const emit = (o) => process.stdout.write(JSON.stringify(o) + "\n");
const git = (...a) => execFileSync("git", a, { cwd, stdio: "ignore" });
const usage = { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 7 };

if (mode === "default-mode") {
  emit({ type: "system", subtype: "init", permissionMode: "default", session_id: `fake-session-${id}` });
  await new Promise((r) => setTimeout(r, 30_000));
}
emit({ type: "system", subtype: "init", permissionMode: "bypassPermissions", session_id: `fake-session-${id}` });

if (mode === "chatty") {
  for (let i = 0; i < 8; i++) {
    emit({ type: "assistant", message: { content: [{ type: "text", text: `still working ${i}` }] } });
    await new Promise((r) => setTimeout(r, 400));
  }
}

if (mode === "denied") {
  emit({
    type: "result", subtype: "success", result: "could not do it",
    permission_denials: [{ tool_name: "Edit" }, { tool_name: "Bash" }],
  });
  process.exit(0);
}

if (mode === "findings") {
  const defaultText = [
    "Reviewed the requested files.",
    "",
    "```json",
    JSON.stringify({
      verdict: "One issue worth fixing before merge.",
      findings: [{
        severity: "high",
        title: "Missing edge-case test",
        file: "src/a.ts",
        line: 12,
        detail: "The error path is untested.",
        suggestion: "Add a test.",
      }],
    }, null, 2),
    "```",
  ].join("\n");
  const text = process.env.FAKE_RESULT_TEXT ?? defaultText;
  const structured = process.env.FAKE_STRUCTURED_OUTPUT ? JSON.parse(process.env.FAKE_STRUCTURED_OUTPUT) : undefined;
  emit({ type: "assistant", message: { content: [{ type: "text", text: "reviewing" }] } });
  emit({
    type: "result", subtype: "success", result: text,
    ...(structured !== undefined ? { structured_output: structured } : {}),
    total_cost_usd: 0.01, usage, num_turns: 1, duration_ms: 10,
  });
  process.exit(0);
}
if (mode === "fail") {
  process.stderr.write("fake failure\n");
  process.exit(3);
}
if (mode === "fail-detail") {
  writeFileSync("partial.txt", `partial work by ${id}\n`);
  for (let i = 1; i <= 15; i++) process.stderr.write(`stderr line ${i}\n`);
  emit({
    type: "result", subtype: "error_max_turns", is_error: true,
    result: "ran out of turns halfway through", usage,
  });
  process.exit(3);
}
if (mode === "fail-huge") {
  process.stderr.write("x".repeat(5000) + "\n");
  emit({
    type: "result", subtype: "error_during_execution", is_error: true,
    result: "y".repeat(3000),
  });
  process.exit(1);
}
if (mode === "error-result") {
  writeFileSync("leftover.txt", `leftover work by ${id}\n`);
  process.stderr.write("error result stderr\n");
  emit({
    type: "result", subtype: "error_during_execution", is_error: true,
    result: "something broke after exit", usage,
  });
  process.exit(0);
}
if (mode === "grandchild") {
  writeFileSync("partial-grandchild.txt", `grandchild work by ${id}\n`);
  spawn(process.execPath, ["-e", "setTimeout(() => process.exit(0), 6000)"], { stdio: "inherit" });
  emit({ type: "assistant", message: { content: [{ type: "text", text: "spawned grandchild holding stdout" }] } });
  setTimeout(() => process.exit(0), 30_000);
} else if (mode === "sleep" || mode === "sleep-dirty") {
  if (mode === "sleep-dirty") writeFileSync("partial-timeout.txt", `timed out work by ${id}\n`);
  emit({ type: "assistant", message: { content: [{ type: "text", text: "sleeping" }] } });
  setTimeout(() => process.exit(0), Number(process.env.FAKE_SLEEP_SEC ?? 30) * 1000);
} else if (mode === "noop") {
  emit({ type: "result", subtype: "success", result: "Nothing to do", usage });
  process.exit(0);
} else if (mode === "stall") {
  writeFileSync("partial-stall.txt", `stalled work by ${id}\n`);
  setInterval(() => {}, 1000);
} else if (mode === "ignore-term") {
  writeFileSync("partial-kill.txt", `killed work by ${id}\n`);
  process.on("SIGTERM", () => { /* deliberately ignore */ });
  emit({ type: "assistant", message: { content: [{ type: "text", text: "ignoring SIGTERM" }] } });
  setInterval(() => {}, 1000);
} else if (mode === "model-usage") {
  const n = readdirSync(cwd).filter((f) => f.startsWith("out-")).length + 1;
  const file = `out-${n}.txt`;
  writeFileSync(file, `output of ${id}\n`);
  git("add", file);
  git("commit", "-q", "-m", `fake work ${id}`);
  emit({
    type: "result", subtype: "success", result: "done",
    total_cost_usd: 0.5, usage,
    modelUsage: { m1: { inputTokens: 999, outputTokens: 88, cacheReadInputTokens: 77 } },
  });
  process.exit(0);
} else if (mode === "unknown-cost") {
  const n = readdirSync(cwd).filter((f) => f.startsWith("out-")).length + 1;
  const file = `out-${n}.txt`;
  writeFileSync(file, `output of ${id}\n`);
  git("add", file);
  git("commit", "-q", "-m", `fake work ${id}`);
  emit({ type: "assistant", message: { content: [{ type: "text", text: "working" }] } });
  emit({
    type: "result", subtype: "success", result: `Finished ${file}`,
    total_cost_usd: 9.99, usage, num_turns: 2, duration_ms: 123,
    modelUsage: { m1: { costBasis: "unknown" } },
  });
  process.exit(0);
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
  } else if (mode === "unique") {
    file = `unique-${id}.txt`;
    writeFileSync(file, `output of ${id}\n`);
  } else {
    const n = readdirSync(cwd).filter((f) => f.startsWith("out-")).length + 1;
    file = `out-${n}.txt`;
    writeFileSync(file, `output of ${id}\n`);
  }
  git("add", file);
  git("commit", "-q", "-m", `fake work ${id}`);
  emit({ type: "assistant", message: { content: [{ type: "text", text: "working" }] } });
  emit({
    type: "result", subtype: "success", result: `Finished ${file}`,
    total_cost_usd: 0.0123, usage, num_turns: 2, duration_ms: 123,
  });
  process.exit(0);
}
