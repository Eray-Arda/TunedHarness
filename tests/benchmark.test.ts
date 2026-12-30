import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
// The benchmark is plain JavaScript that runs outside the build.
const load = (name: string): Promise<any> => import(new URL(`../scripts/benchmark/${name}`, import.meta.url).href);

const { configYaml, limitEnv, setupById } = await load("setups.mjs");
const { cleanEnv, redactor, readStream } = await load("run-one.mjs");
const { gradeCoder, gradeDuty, gradeExplorer, gradeReviewer, grade, splitAnswers } = await load("grade.mjs");
const { benchCommit, faultCounter, planRuns, isInfraFault, readRecord } = await load("run.mjs");
const { clusterInterval, median, pairedDifference, passRate, verdict } = await load("stats.mjs");
const { CONTEXT_TASKS, DUTY_TASKS, MAIN_TASKS, ROLE_TASKS } = await load("tasks/index.mjs");
const { allSnapshots, decodeStore, encodeStore, snapshotFiles } = await load("snapshots.mjs");
const { hiddenFiles, referenceFiles, taskFiles } = await load("scratch.mjs");

describe("benchmark setups", () => {
  it("gives qwen4 on the DeepSeek runtime one address, its context and the token's name only", () => {
    const cfg = JSON.parse(configYaml(setupById("qwen-dsh"), { qwenUrl: "http://qwen.test:1" }));
    expect(cfg.profiles.bench).toMatchObject({ backend: "custom", runtime: "deepseek-harness", baseUrl: "http://qwen.test:1",
      tokenEnv: "BENCH_QWEN_TOKEN", effort: "high", native: { contextWindow: 262144, maxOutputTokens: 32768, thinkingFormat: "qwen" } });
    expect(cfg.helper.web).toBe(false);
    expect(cfg.verify).toBeUndefined();
  });
  it("sets Claude Code's limits through the environment", () => {
    expect(limitEnv(setupById("qwen-cc"), 65536)).toEqual({ CLAUDE_CODE_MAX_OUTPUT_TOKENS: "16384", CLAUDE_CODE_MAX_CONTEXT_TOKENS: "65536" });
    expect(limitEnv(setupById("ds-cc"))).toEqual({ CLAUDE_CODE_MAX_OUTPUT_TOKENS: "32768" });
    expect(limitEnv(setupById("qwen-dsh"))).toEqual({});
  });
});

describe("benchmark records", () => {
  it("hides real keys and the server address, but not short words such as the token 'local'", () => {
    const redact = redactor({ OPENCODE_API_KEY: "secret-key-1234", BENCH_QWEN_URL: "http://10.0.0.9:8080", BENCH_QWEN_TOKEN: "local" });
    expect(redact("a local variable, secret-key-1234 at 10.0.0.9:8080")).toBe("a local variable, [REDACTED] at [QWEN-SERVER]");
  });
  it("drops settings of the surrounding Claude Code session", () => {
    expect(cleanEnv({ PATH: "/bin", CLAUDE_CODE_X: "1", ANTHROPIC_BASE_URL: "x", OPENCODE_API_KEY: "k" })).toEqual({ PATH: "/bin", OPENCODE_API_KEY: "k" });
  });
  it("notices a read of the answer keys and counts tools", () => {
    const dir = mkdtempSync(join(tmpdir(), "bench-test-"));
    const file = join(dir, "stream.jsonl");
    const use = (name: string, input: unknown) => JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name, input }] } });
    writeFileSync(file, [use("Read", { file_path: "/w/src/a.mjs" }), use("Bash", { command: `ls ${process.cwd()}/scripts/benchmark` }), "{broken",
      JSON.stringify({ type: "result", result: "done" })].join("\n"));
    expect(readStream(file)).toMatchObject({ tools: { Read: 1, Bash: 1 }, finalText: "done", outside: [expect.stringContaining("scripts/benchmark")] });
    writeFileSync(file, "{\"task\":");
    expect(readRecord(file)).toBeNull();
    rmSync(dir, { recursive: true });
  });
});

describe("benchmark grading", () => {
  const good = { state: "done", hidden: { ok: true, passed: 3, total: 3 }, outOfScope: [] };
  it("passes code only when the job is done, hidden tests pass and the scope was kept", () => {
    expect(gradeCoder(good).pass).toBe(true);
    expect(gradeCoder({ ...good, hidden: { ok: false, passed: 2, total: 3 } })).toMatchObject({ pass: false, score: 2 / 3 });
    expect(gradeCoder({ ...good, outOfScope: ["package.json"] }).pass).toBe(false);
    expect(gradeCoder({ ...good, state: "failed" }).pass).toBe(false);
  });
  it("splits numbered answers in several styles", () => {
    expect(splitAnswers("Intro\nA1: one\n**A2:** two\n- A3. three")).toEqual({ A1: "one", A2: expect.stringContaining("two"), A3: "three" });
  });
  const task = { role: "explorer", key: [
    { id: "A1", required: true, all: [/\b3\b/], wrong: [/\b5 attempts/] },
    { id: "A2", required: false, all: [/x/], wrong: [] },
    { id: "A3", required: true, all: [/\b101\b/, /\b102\b/], exact: [101, 102], wrong: [] },
  ] };
  it("fails a missing answer, leaves a doubtful one to a judgement", () => {
    const r = { state: "done", finalText: "A1: three\nA2: x\nA3: 101, 102, 103", findings: null };
    expect(gradeExplorer(r, task)).toMatchObject({ pass: false, unclear: ["A1", "A3"] });
    expect(gradeExplorer(r, task, { A1: true, A3: true }).pass).toBe(true);
    expect(gradeExplorer({ ...r, finalText: "A1: 3\nA2: x" }, task)).toMatchObject({ pass: false, unclear: [], detail: ["A3"] });
  });
  const review = { role: "reviewer", bugs: [{ id: "edge", required: true, file: "src/a.mjs", line: 10, match: [/expire/] }] };
  const item = (o: object) => ({ severity: "high", title: "events expire late", detail: "", file: "src/a.mjs", line: 11, ...o });
  it("matches a planted bug by place and words and asks about everything else", () => {
    expect(gradeReviewer({ state: "done", findings: { items: [item({})] } }, review)).toMatchObject({ pass: true, unclear: [] });
    const r = { state: "done", findings: { items: [item({}), item({ title: "other", line: 50 }), item({ title: "more", line: 60 })] } };
    expect(gradeReviewer(r, review).unclear).toEqual([1, 2]);
    expect(gradeReviewer(r, review, { 1: "real", 2: "false" }).pass).toBe(true);
    expect(gradeReviewer(r, review, { 1: "false", 2: "false" }).pass).toBe(false);
  });
  it("treats an unreadable findings block as a format failure and still judges the prose", () => {
    const r = { state: "done", findings: null };
    expect(gradeReviewer(r, review)).toMatchObject({ pass: false, formatFailure: true, unclear: ["prose"] });
    expect(gradeReviewer(r, review, { prose: { found: ["edge"], falseAlarms: 0 } })).toMatchObject({ pass: true, formatFailure: true });
  });
  it("fails a read-only helper that changed something, and any run that saw the answers", () => {
    const r = { state: "done", findings: { items: [item({})] } };
    expect(grade({ ...r, commits: 1 }, review)).toMatchObject({ pass: false, readOnlyBreach: true });
    expect(grade({ ...r, outside: ["x"] }, review)).toMatchObject({ pass: false, leak: true });
    expect(gradeDuty({ duty: { a: true, b: false } })).toMatchObject({ pass: false, detail: ["b"] });
  });
});

describe("benchmark plan", () => {
  it("has the approved number of runs and never repeats one", () => {
    const count = (part: string) => planRuns(part).flatMap((b: any) => b.runs);
    expect(["pilot", "main", "duties", "parallel", "context"].map((p) => count(p).length)).toEqual([12, 288, 48, 48, 32]);
    const ids = count("main").map((r: any) => `${r.task} ${r.setup} ${r.rep}`);
    expect(new Set(ids).size).toBe(288);
    expect(new Set(count("main").filter((_: any, i: number) => i % 4 === 0).map((r: any) => r.setup)).size).toBe(4);
  });
  it("repeats faults of the servers, not of the model", () => {
    expect(isInfraFault({ state: "failed", error: "API Error: 503 upstream" })).toBe(true);
    expect(isInfraFault({ scriptError: "x" })).toBe(true);
    expect(isInfraFault({ state: "failed", error: "verify command failed (exit 1): 3 tests" })).toBe(false);
    expect(isInfraFault({ state: "failed", error: "helper timed out after 30 minutes" })).toBe(false);
    expect(isInfraFault({ state: "done", error: null })).toBe(false);
  });
  it("recognises an unreachable server on the DeepSeek runtime, but not a job that got going", () => {
    const bare = { state: "failed", error: "helper reported an error\nresult [error]", tokens: null, finalText: "", tools: {} };
    expect(isInfraFault(bare)).toBe(true);
    expect(isInfraFault({ ...bare, tools: { read: 2 } })).toBe(false);
    expect(isInfraFault({ state: "failed", error: "helper stalled: no output for 15 minutes", serverDown: true })).toBe(true);
    expect(isInfraFault({ state: "failed", error: "helper stalled: no output for 15 minutes" })).toBe(false);
  });
  it("stops one lane's outage even while the other lane succeeds", () => {
    const faults = faultCounter(3);
    for (let i = 0; i < 3; i++) { faults.note("qwen", true); faults.note("deepseek", false); }
    expect([faults.stop("qwen"), faults.stop("deepseek")]).toEqual([true, false]);
  });
  it("covers the roles as designed", () => {
    const by = (role: string) => MAIN_TASKS.filter((t: any) => t.role === role).length;
    expect([by("coder"), by("explorer"), by("reviewer")]).toEqual([12, 6, 6]);
    expect(CONTEXT_TASKS).toHaveLength(4);
  });
});

describe("benchmark snapshots", () => {
  const BENCH = resolve(import.meta.dirname, "../scripts/benchmark");
  const tasks: any[] = [...MAIN_TASKS, ...DUTY_TASKS, ...CONTEXT_TASKS, ...ROLE_TASKS];
  it("stores every snapshot a task refers to, and no other", () => {
    const used = new Set(tasks.flatMap((t) => [t.snapshot, t.hidden?.snapshot, t.reference]).filter(Boolean));
    for (const name of used) expect(Object.keys(snapshotFiles(name)).length, name).toBeGreaterThan(0);
    // The two hand-judged reviews take their change from a snapshot directly.
    expect(Object.keys(allSnapshots()).sort()).toEqual([...used, "review-check/change", "review-editor/change"].sort());
    expect(() => snapshotFiles("no-such/start")).toThrow("unknown snapshot 'no-such/start'");
  });
  it("gives every task files that fit together", () => {
    for (const t of tasks) {
      const start = taskFiles(t);
      expect(Object.keys(start).length, t.id).toBeGreaterThan(0);
      if (t.source === "real") expect(Object.keys(start), t.id).toEqual(expect.arrayContaining(["package.json", "tsconfig.json"]));
      if (t.hidden?.tests) {
        expect(Object.keys(hiddenFiles(t)).sort(), t.id).toEqual([...t.hidden.tests].sort());
        const reference = Object.entries<Buffer>(referenceFiles(t));
        expect(reference.length, t.id).toBeGreaterThan(0);
        for (const [path, data] of reference) expect(start[path]?.equals(data) ?? false, `${t.id} ${path}`).toBe(false);
      }
    }
  });
  it("holds no planning notes, local settings, agent instructions or benchmark answers", () => {
    const paths = Object.values<object>(allSnapshots()).flatMap((files) => Object.keys(files));
    const forbidden = /^(docs\/(superpowers|benchmarks)\/|docs\/HANDOFF\.md$|scripts\/benchmark\/|\.harness\/|\.claude\/|\.mcp\.json$|(AGENTS|CLAUDE)\.md$)/;
    expect(paths.filter((p) => forbidden.test(p))).toEqual([]);
    expect(() => encodeStore({ "x/start": { "AGENTS.md": Buffer.from("x") } })).toThrow("must not be in a snapshot");
  });
  it("comes back unchanged from packing, whatever the order of the files", () => {
    const some = { "b/start": { "b.txt": Buffer.from("ü\r\n"), "a.txt": Buffer.from("") }, "a/start": { "a.txt": Buffer.from("ü\r\n") } };
    const reordered = { "a/start": some["a/start"], "b/start": { "a.txt": some["b/start"]["a.txt"], "b.txt": some["b/start"]["b.txt"] } };
    expect(decodeStore(encodeStore(some))).toEqual(some);
    expect(encodeStore(reordered).equals(encodeStore(some))).toBe(true);
    expect(() => encodeStore({ "x/start": { "a.png": Buffer.from([0xff, 0xfe]) } })).toThrow("not UTF-8");
  });
  it("needs no git to build every task", () => {
    const script = `
      const { MAIN_TASKS, DUTY_TASKS, CONTEXT_TASKS, ROLE_TASKS } = await import(process.argv[1] + "/tasks/index.mjs");
      const { hiddenFiles, referenceFiles, taskFiles } = await import(process.argv[1] + "/scratch.mjs");
      const { benchCommit } = await import(process.argv[1] + "/run.mjs");
      const tasks = [...MAIN_TASKS, ...DUTY_TASKS, ...CONTEXT_TASKS, ...ROLE_TASKS];
      for (const t of tasks) { taskFiles(t); if (t.hidden) { hiddenFiles(t); referenceFiles(t); } }
      console.log(tasks.length, benchCommit());`;
    const out = execFileSync(process.execPath, ["--input-type=module", "-e", script, BENCH], { encoding: "utf8", env: { PATH: "/nonexistent" } });
    expect(out.trim()).toBe(`${tasks.length} unknown`);
  });
  it("asks the repository itself for nothing but its current commit", () => {
    const files = readdirSync(BENCH, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".mjs"));
    const text = files.map((f) => readFileSync(join(BENCH, f), "utf8")).join("\n");
    expect(text.match(/\bgit\(\s*(?:ROOT|root)\b.*/g)).toEqual([expect.stringContaining('"rev-parse", "--show-toplevel", "--short", "HEAD"')]);
    expect(text).not.toMatch(/cwd:\s*ROOT\b/);
  });
  it("records the commit of a checkout only when it is this repository's own", () => {
    const dir = mkdtempSync(join(tmpdir(), "bench-commit-"));
    try {
      expect(benchCommit(dir)).toBe("unknown");
      const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: dir, stdio: "ignore" });
      git("init", "-q");
      git("commit", "-q", "--allow-empty", "--no-gpg-sign", "-m", "x");
      expect(benchCommit(dir)).toMatch(/^[0-9a-f]{7,}$/);
      const inner = mkdtempSync(join(dir, "copy-"));
      expect(benchCommit(inner)).toBe("unknown");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("benchmark statistics", () => {
  const runs = (rates: number[]) => rates.flatMap((n, t) => [0, 1, 2].map((i) => ({ task: `t${t}`, pass: i < n })));
  it("resamples tasks, reproducibly", () => {
    const a = runs([3, 3, 0, 3]);
    expect(passRate(a)).toBe(0.75);
    expect(clusterInterval(a, 1)).toEqual(clusterInterval(a, 1));
    expect(clusterInterval(a, 1)[0]).toBeLessThan(0.5);
    expect(clusterInterval(runs([3, 3, 3]), 1)).toEqual([1, 1]);
    expect(median([3, 1, 2, 10])).toBe(2.5);
  });
  it("compares the same tasks and applies the fixed rule", () => {
    expect(pairedDifference(runs([3, 0]), runs([3, 3]), 1)).toMatchObject({ difference: -0.5, tasks: 2 });
    expect(verdict(-0.05, [-0.2, 0.1])).toBe("use qwen4");
    expect(verdict(-0.05, [-0.2, 0.1], 1)).toBe("use with review");
    expect(verdict(-0.2, [-0.4, 0])).toBe("use with review");
    expect(verdict(-0.4, [-0.6, -0.2])).toBe("keep DeepSeek");
    expect(verdict(0, [-0.4, 0.4])).toBe("cannot tell");
  });
});
