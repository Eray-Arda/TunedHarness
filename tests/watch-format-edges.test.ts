import { describe, expect, it } from "vitest";
import { relPath, renderLine, transcriptLines, type Line } from "../src/watch-format.js";
import type { Entry } from "../src/transcript.js";
import type { JobState } from "../src/jobs.js";

const text = (lines: Line[]): string => lines.map((l) => renderLine(l, 80, false)).join("\n");
const render = (entries: Entry[], jobState: JobState = "running"): string =>
  text(transcriptLines({ entries, messages: [], width: 80, expanded: false, jobState, worktree: "/w/job", truncated: false }));
const bash = (arg: string): Entry => ({ kind: "tool", name: "Bash", arg, end: 1 });
const output = (line: string): Entry => ({ kind: "output", lines: [line], isError: false, end: 2 });

describe("watch format edges", () => {
  it("collapses only a bare timer, never a command that does work", () => {
    expect(render([bash("node -e 'setTimeout(()=>{},45000)'"), output("")])).toBe("◌ waited 45s");
    const real = render([bash("node -e 'deploy(); setTimeout(()=>{},10)'"), output("deployed")]);
    expect(real).toContain("deploy()");
    expect(real).toContain("1 lines");
  });

  it("does not claim an unanswered call is still running once the job has stopped", () => {
    const stopped = render([bash("npm test")], "cancelled");
    expect(stopped).toContain("no result");
    expect(stopped).not.toContain("running…");
    expect(render([bash("sleep 30")], "cancelled")).toBe("◌ wait interrupted");
  });

  it("shows fenced code as written", () => {
    const out = render([{ kind: "text", text: "Run:\n```ts\nconst a = `x` ** 2; # no\n```\nDone", end: 1 }]);
    expect(out).toContain("    const a = `x` ** 2; # no");
    expect(out).not.toContain("```");
    expect(out).not.toContain("'ts");
    expect(out).toContain("  Done");
  });

  it("shortens the bare worktree path too", () => {
    expect(relPath("cd /w/job && git status", "/w/job")).toBe("cd . && git status");
    expect(relPath("ls /w/job", "/w/job")).toBe("ls .");
    expect(relPath("ls /w/job-other", "/w/job")).toBe("ls /w/job-other");
  });
});
