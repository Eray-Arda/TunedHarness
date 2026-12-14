import { describe, it, expect, beforeEach } from "vitest";
import { mkdtempSync, mkdirSync, symlinkSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { confineDecision } from "../src/hooks/confine.js";

let wt: string;
let outside: string;
beforeEach(() => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "harness-conf-")));
  wt = join(base, "wt");
  outside = join(base, "outside");
  mkdirSync(wt);
  mkdirSync(outside);
});
const w = (p: string, tool = "Write") =>
  confineDecision({ toolName: tool, toolInput: { file_path: p }, worktree: wt });

describe("confineDecision", () => {
  it("allows a file inside the worktree (even if not yet existing)", () => {
    expect(w(join(wt, "a.ts")).allow).toBe(true);
    expect(w(join(wt, "new", "deep", "a.ts")).allow).toBe(true);
  });
  it("denies paths starting with ~ (host tools may expand them)", () => {
    expect(w("~/.zshrc").allow).toBe(false);
    expect(w("~").allow).toBe(false);
    expect(w("~user/x").allow).toBe(false);
    expect(w(join(wt, "~notme")).allow).toBe(true);
  });
  it("denies .. escape", () => {
    expect(w(join(wt, "..", "x")).allow).toBe(false);
  });
  it("denies absolute outside path", () => {
    const d = w("/etc/x");
    expect(d.allow).toBe(false);
    if (!d.allow) expect(d.reason).toContain(wt);
  });
  it("denies symlink inside worktree pointing outside", () => {
    symlinkSync(outside, join(wt, "link"));
    expect(w(join(wt, "link", "f.txt")).allow).toBe(false);
  });
  it("denies a dangling symlink pointing outside", () => {
    symlinkSync(join(outside, "not-yet"), join(wt, "dangle"));
    expect(w(join(wt, "dangle")).allow).toBe(false);
  });
  it("denies a symlink loop", () => {
    symlinkSync(join(wt, "b"), join(wt, "a"));
    symlinkSync(join(wt, "a"), join(wt, "b"));
    expect(w(join(wt, "a")).allow).toBe(false);
  });
  it("applies .. after symlink resolution", () => {
    symlinkSync(join(outside, "sub"), join(wt, "lnk"));
    mkdirSync(join(outside, "sub"));
    expect(w(wt + "/lnk/../x").allow).toBe(false);
  });
  it("allows a dangling symlink that stays inside", () => {
    symlinkSync(join(wt, "later"), join(wt, "ok"));
    expect(w(join(wt, "ok")).allow).toBe(true);
  });
  it("covers Edit, MultiEdit and NotebookEdit (notebook_path)", () => {
    expect(w("/etc/x", "Edit").allow).toBe(false);
    expect(w("/etc/x", "MultiEdit").allow).toBe(false);
    expect(
      confineDecision({ toolName: "NotebookEdit", toolInput: { notebook_path: "/etc/n.ipynb" }, worktree: wt }).allow,
    ).toBe(false);
  });
  it("denies a file tool with no path", () => {
    expect(confineDecision({ toolName: "Write", toolInput: {}, worktree: wt }).allow).toBe(false);
  });
  it("allows non-file tools", () => {
    expect(confineDecision({ toolName: "Bash", toolInput: { command: "ls" }, worktree: wt }).allow).toBe(true);
    expect(w("/etc/x", "Read").allow).toBe(true);
  });
});
