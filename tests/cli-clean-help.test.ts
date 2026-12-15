import { describe, it, expect } from "vitest";
import { buildProgram } from "../src/cli.js";

describe("clean help text", () => {
  it("explains what clean does with and without --done", () => {
    const clean = buildProgram().commands.find((c) => c.name() === "clean");
    expect(clean).toBeDefined();
    const help = clean!.helpInformation().replace(/\s+/g, " ");
    expect(help).toContain("merged, cancelled, failed");
    expect(help).toContain("also unmerged done jobs unless --done is given");
    expect(help).toContain("Queued and running jobs are kept.");
    expect(help).toContain("--done keep unmerged done jobs: remove only merged, cancelled and failed jobs");
    expect(help).toContain("--stale instead prune stale worktrees, locks and old jobs");
  });
});
