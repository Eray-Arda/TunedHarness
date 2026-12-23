import type { JobState } from "./jobs.js";
import { messageLabel, type JobMessage } from "./messages.js";
import type { Entry } from "./transcript.js";
import { displayWidth, splitChars, truncate, wrap } from "./text.js";

export type Style = "plain" | "dim" | "bold" | "accent" | "ok" | "warn" | "err" | "you";
export interface Span { text: string; style?: Style }
export type Line = Span[];

const RESET = "\x1b[0m";

const STYLE_CODES: Record<Style, string> = {
  plain: "",
  dim: "\x1b[2m",
  bold: "\x1b[1m",
  accent: "\x1b[36m",
  ok: "\x1b[32m",
  warn: "\x1b[33m",
  err: "\x1b[31m",
  you: "\x1b[35m",
};

/** Removes escape sequences and control characters; tabs and newlines become spaces. */
export function safeText(s: string): string {
  return s
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)?/g, "")
    .replace(/(?:\u001b\[|\u009b)[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\u001b[@-_]/g, "")
    .replace(/\r\n|[\t\n\r]/g, " ")
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]+/g, "");
}

function spanWidth(spans: Span[]): number {
  let w = 0;
  for (const sp of spans) w += displayWidth(sp.text);
  return w;
}

/** Cut to `width` columns with `…`, painted only when `color`. */
export function renderLine(line: Line, width: number, color: boolean): string {
  const max = Number.isFinite(width) ? Math.floor(width) : 0;
  if (max <= 0) return "";
  let total = 0;
  for (const sp of line) total += displayWidth(sp.text);

  let kept: Span[];
  if (total <= max) {
    kept = line;
  } else if (max === 1) {
    kept = [{ text: "…" }];
  } else {
    const budget = max - 1;
    kept = [];
    let w = 0;
    for (const sp of line) {
      let text = "";
      for (const ch of splitChars(sp.text)) {
        const cw = displayWidth(ch);
        if (w + cw > budget) break;
        text += ch;
        w += cw;
      }
      if (text.length > 0) {
        const cut: Span = { text };
        if (sp.style !== undefined) cut.style = sp.style;
        kept.push(cut);
      }
      if (w >= budget) break;
    }
    kept.push({ text: "…" });
  }

  let out = "";
  for (const sp of kept) {
    const code = sp.style !== undefined ? STYLE_CODES[sp.style] : "";
    if (color && code) out += code + sp.text + RESET;
    else out += sp.text;
  }
  return out;
}

/** Rewrite occurrences of the worktree path (also with a macOS `/private` prefix) to relative paths. */
export function relPath(s: string, worktree: string): string {
  if (!worktree) return s;
  const wt = worktree.replace(/\/+$/, "");
  if (!wt || wt === "/") return s;
  const roots = new Set<string>([wt]);
  if (wt.startsWith("/private/")) roots.add(wt.slice("/private".length));
  else if (wt.startsWith("/")) roots.add("/private" + wt);
  let out = s;
  // Longest first so `/private/var/x/` is replaced before `/var/x/` could match inside it.
  for (const root of [...roots].sort((a, b) => b.length - a.length)) {
    out = out.split(root + "/").join("");
    const escaped = root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    out = out.replace(new RegExp(`${escaped}(?=$|[\\s"';&|)])`, "g"), ".");
  }
  return out;
}

interface StyledChar { ch: string; style?: Style; width: number }

/** Word-wrap styled spans to `width` display columns, preserving style across line breaks. */
function wrapSpans(spans: Span[], width: number): Line[] {
  const max = Number.isFinite(width) && width > 0 ? Math.floor(width) : 1;
  const chars: StyledChar[] = [];
  for (const sp of spans) {
    if (!sp.text) continue;
    for (const ch of splitChars(sp.text)) {
      const c: StyledChar = { ch, width: displayWidth(ch) };
      if (sp.style !== undefined) c.style = sp.style;
      chars.push(c);
    }
  }
  if (chars.length === 0) return [];

  const toLine = (arr: StyledChar[]): Line => {
    const line: Line = [];
    for (const c of arr) {
      const last = line[line.length - 1];
      if (last && last.style === c.style) {
        last.text += c.ch;
      } else {
        const span: Span = { text: c.ch };
        if (c.style !== undefined) span.style = c.style;
        line.push(span);
      }
    }
    return line;
  };

  let totalW = 0;
  for (const c of chars) totalW += c.width;
  if (totalW <= max) return [toLine(chars)];

  const out: Line[] = [];
  let line: StyledChar[] = [];
  let lineW = 0;
  let lastSpace = -1;
  const flushAtSpace = (): void => {
    out.push(toLine(line.slice(0, lastSpace)));
    line = line.slice(lastSpace + 1);
    lineW = 0;
    for (const c of line) lineW += c.width;
    lastSpace = -1;
    for (let i = line.length - 1; i >= 0; i--) {
      if (line[i].ch === " ") {
        lastSpace = i;
        break;
      }
    }
  };

  for (const c of chars) {
    if (line.length > 0 && lineW + c.width > max) {
      if (c.ch === " ") {
        out.push(toLine(line));
        line = [];
        lineW = 0;
        lastSpace = -1;
        continue;
      }
      while (line.length > 0 && lineW + c.width > max) {
        if (lastSpace > 0) {
          flushAtSpace();
        } else {
          out.push(toLine(line));
          line = [];
          lineW = 0;
          lastSpace = -1;
        }
      }
    }
    line.push(c);
    lineW += c.width;
    if (c.ch === " ") lastSpace = line.length - 1;
  }
  if (line.length > 0) out.push(toLine(line));
  return out;
}

/** Parse inline `` `code` `` and `**bold**` markers into sanitized spans. */
function parseInline(s: string, base: Style | undefined): Span[] {
  const out: Span[] = [];
  let plain = "";
  const flush = (): void => {
    if (!plain) return;
    if (base !== undefined) out.push({ text: plain, style: base });
    else out.push({ text: plain });
    plain = "";
  };
  let i = 0;
  while (i < s.length) {
    if (s[i] === "`") {
      const end = s.indexOf("`", i + 1);
      if (end > i + 1) {
        flush();
        out.push({ text: s.slice(i + 1, end), style: "accent" });
        i = end + 1;
        continue;
      }
      if (end === i + 1) {
        // Empty `` pair: drop the markers.
        flush();
        i = end + 1;
        continue;
      }
      plain += s[i];
      i += 1;
      continue;
    }
    if (s.startsWith("**", i)) {
      const end = s.indexOf("**", i + 2);
      if (end >= i + 2) {
        flush();
        const inner = s.slice(i + 2, end);
        if (inner.length > 0) out.push(...parseInline(inner, "bold"));
        i = end + 2;
        continue;
      }
      plain += "**";
      i += 2;
      continue;
    }
    plain += s[i];
    i += 1;
  }
  flush();
  return out;
}

function proseBlock(text: string, width: number): Line[] {
  const rawLines = text.split(/\r\n|\r|\n/);
  const budget = Math.max(1, width - 2);
  const lines: Line[] = [];
  let fenced = false;
  for (const raw of rawLines) {
    const clean = safeText(raw);
    if (/^\s{0,3}```/.test(clean)) {
      fenced = !fenced;
      continue;
    }
    if (fenced) {
      // Code is shown as written: no markdown inside it.
      const code = wrapSpans([{ text: clean }], Math.max(1, width - 4));
      if (code.length === 0) lines.push([{ text: "    " }]);
      for (const wl of code) lines.push([{ text: "    " }, ...wl]);
      continue;
    }
    if (clean.trim().length === 0) {
      lines.push([]);
      continue;
    }
    let content = clean;
    let base: Style | undefined;
    const heading = /^\s{0,3}#{1,6}(?:\s+(.*))?$/.exec(clean);
    if (heading) {
      content = heading[1] ?? "";
      base = "bold";
    }
    // A wrapped list item continues under its text, not under its bullet.
    const marker = heading ? "" : /^\s*(?:[-*+]|\d{1,3}[.)])\s+/.exec(content)?.[0] ?? "";
    const hang = budget - marker.length >= 10 ? marker.length : 0;
    const spans = parseInline(content.slice(hang ? marker.length : 0), base);
    wrapSpans(spans, budget - hang).forEach((wl, i) => {
      const indent: Span[] = hang === 0 ? [] : [{ text: i === 0 ? marker : " ".repeat(hang) }];
      lines.push([{ text: "  " }, ...indent, ...wl]);
    });
  }
  while (lines.length > 0 && lines[0].length === 0) lines.shift();
  while (lines.length > 0 && lines[lines.length - 1].length === 0) lines.pop();
  return lines;
}

function formatSeconds(sec: number): string {
  const n = Math.round(sec * 100) / 100;
  return `${n}s`;
}

/** Duration label for a plain `sleep N` or `node -e 'setTimeout(…)'` command, if it is one. */
function waitedDuration(command: string): string | undefined {
  const cmd = command.trim();
  if (!cmd) return undefined;
  const sleep = /^sleep\s+(\d+(?:\.\d+)?)s?$/.exec(cmd);
  if (sleep) {
    const sec = Number(sleep[1]);
    if (Number.isFinite(sec) && sec >= 0) return formatSeconds(sec);
  }
  // Only a script that is nothing but an empty timer: anything else has output or effects to show.
  const timer = /^node\s+(?:-e|--eval)\s+(['"])\s*setTimeout\(\s*(?:\(\)\s*=>\s*\{\s*\}|function\s*\(\)\s*\{\s*\})\s*,\s*(\d+)\s*\)\s*;?\s*\1$/.exec(cmd);
  if (timer) return formatSeconds(Number(timer[2]) / 1000);
  return undefined;
}

function hasOutput(lines: string[]): boolean {
  return lines.some((line) => line.trim().length > 0);
}

function outputRow(text: string, width: number, isError: boolean): Line[] {
  const clean = safeText(text);
  const budget = Math.max(1, width - 5);
  const wrapped = wrap(clean, budget);
  if (wrapped.length === 0) wrapped.push("");
  return wrapped.map((line, i) => {
    const row: Line = [{ text: i === 0 ? "  ⎿  " : "     ", style: "dim" }];
    if (line.length > 0) {
      if (isError) row.push({ text: line, style: "err" });
      else row.push({ text: line });
    }
    return row;
  });
}

interface ToolItem {
  tool: Extract<Entry, { kind: "tool" }>;
  output?: Extract<Entry, { kind: "output" }>;
}

function summaryLine(left: Line, summary: string, summaryStyle: Style, width: number): Line {
  if (!summary) return left;
  const sumW = displayWidth(summary);
  const leftW = spanWidth(left);
  const pad = width - leftW - sumW;
  if (pad > 0) left.push({ text: " ".repeat(pad) });
  left.push({ text: summary, style: summaryStyle });
  return left;
}

function toolHeader(
  glyph: string,
  glyphStyle: Style,
  name: string,
  arg: string,
  summary: string,
  summaryStyle: Style,
  width: number,
  expanded: boolean,
): Line[] {
  const glyphSpan: Span = { text: glyph, style: glyphStyle };
  const nameSpans: Span[] = [{ text: " " }, { text: name, style: "bold" }];
  const sumW = displayWidth(summary);

  if (expanded) {
    const wrapWidth = Math.max(1, width - (sumW > 0 ? sumW + 1 : 0));
    const left: Line = [glyphSpan, ...nameSpans];
    if (arg) left.push({ text: "  " }, { text: arg, style: "accent" });
    const wrapped = wrapSpans(left, wrapWidth);
    if (wrapped.length === 0) wrapped.push([glyphSpan, ...nameSpans]);
    const last = wrapped[wrapped.length - 1];
    summaryLine(last, summary, summaryStyle, width);
    return wrapped;
  }

  const basePrefixW = 1 + 1 + displayWidth(name) + (arg ? 2 : 0);
  let shownArg = arg;
  if (arg) {
    const roomForArg = width - basePrefixW - (summary ? sumW + 1 : 0);
    if (roomForArg <= 0) shownArg = "";
    else if (displayWidth(arg) > roomForArg) shownArg = truncate(arg, roomForArg);
  }
  const line: Line = [glyphSpan, ...nameSpans];
  if (shownArg) line.push({ text: "  " }, { text: shownArg, style: "accent" });
  summaryLine(line, summary, summaryStyle, width);
  return [line];
}

function renderTool(
  item: ToolItem,
  o: { width: number; expanded: boolean; worktree: string; live: boolean },
): Line[] {
  const { tool, output } = item;
  const name = safeText(tool.name).trim();
  const rawArg = safeText(tool.arg).trim();
  const arg = relPath(rawArg, o.worktree);
  const lower = name.toLowerCase();

  if (lower === "bash") {
    const waited = waitedDuration(rawArg);
    if (waited !== undefined && (output === undefined || !output.isError)) {
      const text = output !== undefined ? `◌ waited ${waited}` : o.live ? `◌ waiting ${waited}…` : "◌ wait interrupted";
      return [[{ text, style: "dim" }]];
    }
  }

  const glyph = output === undefined ? (o.live ? "◐" : "◌") : output.isError ? "✗" : "●";
  const glyphStyle: Style = output === undefined ? (o.live ? "accent" : "dim") : output.isError ? "err" : "ok";
  let summary: string;
  let summaryStyle: Style = "dim";
  if (output === undefined) {
    summary = !o.live ? "no result" : lower === "read" ? "reading…" : "running…";
  } else if (output.isError) {
    summary = "failed";
    summaryStyle = "err";
  } else if (!hasOutput(output.lines)) {
    summary = "no output";
  } else {
    summary = `${output.lines.length} ${output.lines.length === 1 ? "line" : "lines"}`;
  }

  const lines: Line[] = toolHeader(glyph, glyphStyle, name, arg, summary, summaryStyle, o.width, o.expanded);
  if (output !== undefined) {
    if (o.expanded) {
      if (hasOutput(output.lines)) {
        for (const row of output.lines) lines.push(...outputRow(row, o.width, output.isError));
      }
    } else if (output.isError && output.lines.length > 0) {
      lines.push(...outputRow(output.lines[0], o.width, true));
    }
  }
  return lines;
}

function messageBlock(m: JobMessage | undefined, id: string, jobState: JobState, width: number): Line[] {
  if (!m) return [[{ text: `┃ message ${safeText(id)}`, style: "dim" }]];
  const sender = m.from === "user" ? "you" : "orchestrator";
  const senderStyle: Style = m.from === "user" ? "you" : "accent";
  const rawLabel = messageLabel(m, jobState);
  const label = rawLabel === "delivered" ? "✓ delivered" : rawLabel;
  const labelStyle: Style =
    rawLabel === "delivered" ? "ok" : rawLabel === "queued" || rawLabel === "sent" ? "dim" : "warn";
  const labelW = displayWidth(label);

  const firstPrefixSpans: Line = [
    { text: `┃ ${sender}`, style: senderStyle },
    { text: "  " },
  ];
  const prefixW = spanWidth(firstPrefixSpans);
  const contSpans: Line = [
    { text: "┃", style: senderStyle },
    { text: " ".repeat(Math.max(0, prefixW - 1)) },
  ];

  const firstBudget = Math.max(1, width - prefixW - labelW - 1);
  const contBudget = Math.max(1, width - prefixW);
  const sourceLines = m.text.split(/\r\n|\r|\n/);
  const lines: Line[] = [];

  const firstClean = safeText(sourceLines[0]);
  const firstSpans: Span[] = firstClean.length > 0 ? [{ text: firstClean }] : [];
  const firstWrapped = wrapSpans(firstSpans, firstBudget);
  const firstContent = firstWrapped[0] ?? [];
  lines.push(summaryLine([...firstPrefixSpans, ...firstContent], label, labelStyle, width));
  for (const extra of firstWrapped.slice(1)) lines.push([...contSpans, ...extra]);

  for (const raw of sourceLines.slice(1)) {
    const clean = safeText(raw);
    if (clean.length === 0) {
      lines.push([...contSpans]);
      continue;
    }
    const wrapped = wrapSpans([{ text: clean }], contBudget);
    for (const wl of wrapped) lines.push([...contSpans, ...wl]);
  }
  return lines;
}

function ruleBlock(text: string, width: number): Line[] {
  const wrapped = wrap(safeText(text), Math.max(1, width));
  return wrapped.map((line) => (line.length > 0 ? [{ text: line, style: "dim" as Style }] : []));
}

function thinkingRawLines(text: string): string[] {
  const lines = text.replace(/\r\n|\r/g, "\n").split("\n");
  while (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

function thinkingCollapsedLine(text: string, width: number): Line {
  const lines = thinkingRawLines(text);
  const first = safeText(lines[0] ?? "").trim();
  const count = Math.max(1, lines.length);
  const countLabel = `${count} ${count === 1 ? "line" : "lines"}`;
  const prefix = "▸ thinking · ";
  const gap = "   ";
  const avail = width - displayWidth(prefix) - displayWidth(gap) - displayWidth(countLabel);
  if (avail >= 1) {
    return [
      { text: prefix, style: "dim" },
      { text: truncate(first, avail), style: "dim" },
      { text: gap, style: "dim" },
      { text: countLabel, style: "dim" },
    ];
  }
  return [{ text: truncate(`${prefix}${first}${gap}${countLabel}`, width), style: "dim" }];
}

function thinkingExpandedLines(text: string, width: number): Line[] {
  const out: Line[] = [[{ text: "▾ thinking", style: "dim" }]];
  const max = Math.max(1, width - 2);
  for (const raw of thinkingRawLines(text)) {
    const wrapped = wrap(safeText(raw), max);
    for (const w of wrapped) {
      out.push(w.length > 0
        ? [{ text: "  ", style: "dim" }, { text: w, style: "dim" }]
        : [{ text: "  ", style: "dim" }]);
    }
  }
  out.push([]);
  return out;
}

export interface TranscriptLinesInput {
  entries: Entry[];
  messages: JobMessage[];
  width: number;
  expanded: boolean;
  jobState: JobState;
  worktree: string;
  truncated: boolean;
  /** Thinking blocks whose entry `end` offset was clicked open. */
  thinkingExpanded?: ReadonlySet<number>;
}

export interface TranscriptRender {
  lines: Line[];
  /** For each line, the `end` offset of the thinking block it belongs to (if any). */
  thinkingHits: (number | undefined)[];
}

export function transcriptLinesWithHits(input: TranscriptLinesInput): TranscriptRender {
  const width = Number.isFinite(input.width) && input.width > 0 ? Math.floor(input.width) : 1;
  const opts = { width, expanded: input.expanded, worktree: input.worktree, live: input.jobState === "running" };

  type Item =
    | { kind: "text"; text: string }
    | { kind: "thinking"; text: string; id: number }
    | { kind: "tool"; item: ToolItem }
    | { kind: "output"; output: Extract<Entry, { kind: "output" }> }
    | { kind: "message"; id: string }
    | { kind: "run"; instruction?: string }
    | { kind: "end"; ok: boolean; text: string };

  const items: Item[] = [];
  const pending: ToolItem[] = [];
  const seen = new Set<string>();

  for (const e of input.entries) {
    if (e.kind === "text") {
      items.push({ kind: "text", text: e.text });
    } else if (e.kind === "thinking") {
      items.push({ kind: "thinking", text: e.text, id: e.end });
    } else if (e.kind === "tool") {
      const item: ToolItem = { tool: e };
      items.push({ kind: "tool", item });
      pending.push(item);
    } else if (e.kind === "output") {
      let idx = -1;
      if (e.callId !== undefined) {
        idx = pending.findIndex((t) => t.output === undefined && t.tool.callId === e.callId);
        if (idx < 0) idx = pending.findIndex((t) => t.output === undefined && t.tool.callId === undefined);
      } else {
        idx = pending.findIndex((t) => t.output === undefined && t.tool.callId === undefined);
        if (idx < 0) idx = pending.findIndex((t) => t.output === undefined);
      }
      if (idx >= 0) pending[idx].output = e;
      else items.push({ kind: "output", output: e });
    } else if (e.kind === "message") {
      seen.add(e.id);
      items.push({ kind: "message", id: e.id });
    } else if (e.kind === "run") {
      items.push({ kind: "run", instruction: e.instruction });
    } else {
      items.push({ kind: "end", ok: e.ok, text: e.text });
    }
  }

  for (const m of input.messages) {
    if (m.state === "delivered" || seen.has(m.id)) continue;
    items.push({ kind: "message", id: m.id });
  }

  const blocks: { lines: Line[]; hit?: number }[] = [];
  if (input.truncated) blocks.push({ lines: [[{ text: "(earlier output not shown)", style: "dim" }]] });

  for (const item of items) {
    let block: Line[] = [];
    let hit: number | undefined;
    if (item.kind === "text") {
      block = proseBlock(item.text, width);
    } else if (item.kind === "thinking") {
      hit = item.id;
      const open = input.expanded || (input.thinkingExpanded?.has(item.id) ?? false);
      block = open ? thinkingExpandedLines(item.text, width) : [thinkingCollapsedLine(item.text, width)];
    } else if (item.kind === "tool") {
      block = renderTool(item.item, opts);
    } else if (item.kind === "output") {
      const out = item.output;
      const rows = out.lines.length > 0 ? out.lines : [""];
      if (opts.expanded) {
        for (const row of rows) block.push(...outputRow(row, width, out.isError));
      } else if (out.isError) {
        block.push(...outputRow(rows[0], width, true));
      } else if (hasOutput(rows)) {
        block.push(...outputRow(rows[0], width, false));
      }
    } else if (item.kind === "message") {
      const m = input.messages.find((x) => x.id === item.id);
      block = messageBlock(m, item.id, input.jobState, width);
    } else if (item.kind === "run") {
      const instruction = item.instruction;
      const marker = instruction ? `── follow-up: ${safeText(instruction)} ──` : "── restarted ──";
      block = ruleBlock(marker, width);
    } else {
      const text = safeText(item.text);
      const marker = item.ok
        ? "── turn finished ──"
        : text.trim()
          ? `── failed: ${text} ──`
          : "── failed ──";
      block = ruleBlock(marker, width);
    }
    if (block.length > 0 && block.some((l) => l.length > 0)) {
      blocks.push(hit !== undefined ? { lines: block, hit } : { lines: block });
    }
  }

  const out: Line[] = [];
  const thinkingHits: (number | undefined)[] = [];
  for (const block of blocks) {
    if (out.length > 0 && out[out.length - 1].length > 0) {
      out.push([]);
      thinkingHits.push(undefined);
    }
    for (const line of block.lines) {
      out.push(line);
      thinkingHits.push(block.hit);
    }
  }
  return { lines: out, thinkingHits };
}

export function transcriptLines(input: TranscriptLinesInput): Line[] {
  return transcriptLinesWithHits(input).lines;
}

/** "" when there is no tool call yet. */
export function activityPhrase(entries: Entry[], worktree: string): string {
  let last: Extract<Entry, { kind: "tool" }> | undefined;
  for (const e of entries) {
    if (e.kind === "tool") last = e;
  }
  if (!last) return "";
  const name = safeText(last.name).trim();
  const rawArg = safeText(last.arg).trim();
  const arg = relPath(rawArg, worktree);
  const lower = name.toLowerCase();
  if (!name) return "";
  if (lower === "bash") {
    const waited = waitedDuration(rawArg);
    if (waited !== undefined) return `Waiting ${waited}`;
    return arg ? `Running ${arg}` : "Running";
  }
  if (lower === "read") return arg ? `Reading ${arg}` : "Reading";
  if (lower === "write") return arg ? `Writing ${arg}` : "Writing";
  if (lower === "edit" || lower === "multiedit" || lower === "notebookedit") {
    return arg ? `Editing ${arg}` : "Editing";
  }
  if (lower === "grep" || lower === "glob" || lower === "search") {
    return arg ? `Searching ${arg}` : "Searching";
  }
  return name;
}

/** Add the paths that `entries` read to `files`. */
export function addReadFiles(files: Set<string>, entries: Entry[]): void {
  for (const e of entries) {
    if (e.kind !== "tool") continue;
    const name = safeText(e.name).trim().toLowerCase();
    if (name !== "read" && name !== "notebookread") continue;
    const arg = safeText(e.arg).trim();
    if (arg) files.add(arg);
  }
}

export function filesRead(entries: Entry[]): number {
  const files = new Set<string>();
  addReadFiles(files, entries);
  return files.size;
}
