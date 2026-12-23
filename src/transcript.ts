import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import type { JobState } from "./jobs.js";
import { listMessages, messageLabel, parseMessageIds, type JobMessage } from "./messages.js";
import { stripAnsi, truncate, wrap } from "./text.js";

/** Default maximum bytes read from the end of `stream.jsonl` (partial-message events take most of them). */
export const TRANSCRIPT_MAX_BYTES = 24 * 1024 * 1024;
/** Default maximum characters returned by `peekPage`. */
export const PEEK_MAX_CHARS = 8000;
/** Width used when `peekPage` formats entries. */
const PEEK_WIDTH = 120;
/** Minimum budget left before `peekPage` appends the cut end of the next older entry. */
const PEEK_CUT_MIN_CHARS = 200;
const PEEK_CUT_MARKER = "…(cut) ";

export type Entry = { end: number } & (
  | { kind: "text"; text: string }
  | { kind: "thinking"; text: string }
  | { kind: "tool"; name: string; arg: string; callId?: string }
  | { kind: "output"; lines: string[]; isError: boolean; callId?: string }
  | { kind: "message"; id: string }
  | { kind: "run"; run: number; instruction?: string }
  | { kind: "end"; ok: boolean; text: string }
);

const TOOL_INPUT_KEYS = ["file_path", "path", "command", "pattern", "url", "description"] as const;

const THINKING_RE = /"subtype"\s*:\s*"thinking_tokens"/;

interface ReadResult {
  entries: Entry[];
  end: number;
  truncated: boolean;
}

function readBytes(file: string, start: number, len: number): Buffer | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(file, "r");
    const buf = Buffer.allocUnsafe(len);
    let off = 0;
    while (off < len) {
      const n = readSync(fd, buf, off, len - off, start + off);
      if (n <= 0) break;
      off += n;
    }
    return buf.subarray(0, off);
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        /* ignore */
      }
    }
  }
}

function toolArg(input: unknown): string {
  if (!input || typeof input !== "object") return "";
  for (const key of TOOL_INPUT_KEYS) {
    const value = (input as Record<string, unknown>)[key];
    if (typeof value === "string" && value.trim()) {
      const arg = stripAnsi(value).replace(/\s+/g, " ").trim();
      if (arg) return arg;
    }
  }
  return "";
}

function toolResultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const block of content) {
      if (!block || typeof block !== "object") continue;
      const b = block as { type?: unknown; text?: unknown };
      if (b.type === "text" && typeof b.text === "string") parts.push(b.text);
    }
    return parts.join("\n");
  }
  return "";
}

function entriesFromEvent(ev: unknown, end: number): Entry[] {
  if (!ev || typeof ev !== "object" || Array.isArray(ev)) return [];
  const e = ev as {
    type?: unknown;
    subtype?: unknown;
    is_error?: unknown;
    result?: unknown;
    run?: unknown;
    instruction?: unknown;
    isReplay?: unknown;
    message?: { content?: unknown; role?: unknown };
  };
  const out: Entry[] = [];

  if (e.type === "assistant") {
    const content = e.message?.content;
    if (!Array.isArray(content)) return out;
    for (const block of content) {
      if (!block || typeof block !== "object") continue;
      const b = block as {
        type?: unknown; text?: unknown; name?: unknown; input?: unknown; id?: unknown; thinking?: unknown;
      };
      if (b.type === "text" && typeof b.text === "string") {
        const text = stripAnsi(b.text);
        if (text.length > 0) out.push({ kind: "text", text, end });
      } else if (b.type === "thinking" && typeof b.thinking === "string") {
        const text = stripAnsi(b.thinking);
        if (text.trim().length > 0) out.push({ kind: "thinking", text, end });
      } else if (b.type === "tool_use" && typeof b.name === "string") {
        const name = stripAnsi(b.name);
        if (name.trim()) {
          const entry: Extract<Entry, { kind: "tool" }> = { kind: "tool", name, arg: toolArg(b.input), end };
          if (typeof b.id === "string" && b.id.length > 0) entry.callId = b.id;
          out.push(entry);
        }
      }
    }
    return out;
  }

  if (e.type === "user") {
    if (e.isReplay === true) {
      const content = e.message?.content;
      if (typeof content === "string") {
        for (const id of parseMessageIds(content)) out.push({ kind: "message", id, end });
      }
      return out;
    }
    const content = e.message?.content;
    if (!Array.isArray(content)) return out;
    for (const block of content) {
      if (!block || typeof block !== "object") continue;
      const b = block as { type?: unknown; content?: unknown; is_error?: unknown; tool_use_id?: unknown };
      if (b.type !== "tool_result") continue;
      const text = stripAnsi(toolResultText(b.content));
      const entry: Extract<Entry, { kind: "output" }> = {
        kind: "output", lines: text.replace(/\n+$/, "").split("\n"), isError: b.is_error === true, end,
      };
      if (typeof b.tool_use_id === "string" && b.tool_use_id.length > 0) entry.callId = b.tool_use_id;
      out.push(entry);
    }
    return out;
  }

  if (e.type === "result") {
    const subtype = typeof e.subtype === "string" ? e.subtype : "";
    const isError = e.is_error === true;
    const ok = !isError && (subtype === "" || subtype === "success");
    const text = typeof e.result === "string" ? stripAnsi(e.result) : "";
    out.push({ kind: "end", ok, text, end });
    return out;
  }

  if (e.type === "harness" && e.subtype === "run") {
    const run = typeof e.run === "number" && Number.isFinite(e.run) ? e.run : 0;
    const entry: Extract<Entry, { kind: "run" }> = { kind: "run", run, end };
    if (typeof e.instruction === "string") entry.instruction = stripAnsi(e.instruction);
    out.push(entry);
    return out;
  }

  return out;
}

/** Read complete lines from `stream.jsonl` starting at byte `start` and append entries. */
function parseBuffer(buf: Buffer, baseOffset: number, entries: Entry[] | undefined, observe?: (event: unknown, end: number) => void): number {
  let pos = 0;
  let consumed = baseOffset;
  while (pos < buf.length) {
    const nl = buf.indexOf(0x0a, pos);
    if (nl < 0) break; // half-written last line: leave it for later
    const lineBuf = buf.subarray(pos, nl);
    const lineEnd = baseOffset + nl + 1;
    pos = nl + 1;
    consumed = lineEnd;
    if (lineBuf.length === 0) continue;
    const raw = lineBuf.toString("utf8");
    const thinking = THINKING_RE.test(raw);
    if (thinking && !observe) continue;
    let ev: unknown;
    try {
      ev = JSON.parse(raw);
    } catch {
      continue;
    }
    observe?.(ev, lineEnd);
    if (!thinking && entries) entries.push(...entriesFromEvent(ev, lineEnd));
  }
  return consumed;
}

/** Scan telemetry before a truncated transcript tail without retaining old transcript entries. */
function observePrefix(
  file: string, from: number, end: number, observe: (event: unknown, end: number) => void,
): void {
  let offset = from;
  let pending = Buffer.alloc(0);
  while (offset < end) {
    const chunk = readBytes(file, offset, Math.min(1024 * 1024, end - offset));
    if (!chunk || chunk.length === 0) break;
    const base = offset - pending.length;
    const buf = pending.length > 0 ? Buffer.concat([pending, chunk]) : chunk;
    const consumed = parseBuffer(buf, base, undefined, observe);
    pending = Buffer.from(buf.subarray(consumed - base));
    offset += chunk.length;
  }
}

export function readTranscript(
  jobDir: string,
  o?: { from?: number; maxBytes?: number; observeFrom?: number; observe?: (event: unknown, end: number) => void },
): { entries: Entry[]; end: number; truncated: boolean } {
  const file = join(jobDir, "stream.jsonl");
  const hasFrom = typeof o?.from === "number" && Number.isFinite(o.from);
  const from = hasFrom ? Math.max(0, Math.floor(o!.from as number)) : 0;
  const entries: Entry[] = [];
  if (hasFrom) {
    let size = 0;
    try {
      const fd = openSync(file, "r");
      try {
        size = fstatSync(fd).size;
      } finally {
        closeSync(fd);
      }
    } catch {
      return { entries, end: from, truncated: false };
    }
    if (from >= size) return { entries, end: from, truncated: false };
    const buf = readBytes(file, from, size - from);
    if (!buf) return { entries, end: from, truncated: false };
    const end = parseBuffer(buf, from, entries, o?.observe);
    return { entries, end, truncated: false };
  }

  let size = 0;
  try {
    const fd = openSync(file, "r");
    try {
      size = fstatSync(fd).size;
    } finally {
      closeSync(fd);
    }
  } catch {
    return { entries, end: 0, truncated: false };
  }
  const maxBytes = typeof o?.maxBytes === "number" && Number.isFinite(o.maxBytes)
    ? Math.max(0, Math.floor(o.maxBytes))
    : TRANSCRIPT_MAX_BYTES;
  const truncated = size > maxBytes;
  const start = truncated ? size - maxBytes : 0;
  if (size === 0) return { entries, end: 0, truncated: false };
  if (maxBytes === 0) return { entries, end: start, truncated };
  const buf = readBytes(file, start, size - start);
  if (!buf) return { entries, end: start, truncated };
  if (start === 0) {
    const end = parseBuffer(buf, 0, entries, o?.observe);
    return { entries, end, truncated };
  }
  // Drop the partial first line of a tail read.
  const nl = buf.indexOf(0x0a);
  const prefixEnd = nl < 0 ? start : start + nl + 1;
  if (o?.observe && o.observeFrom !== undefined && o.observeFrom < prefixEnd) {
    observePrefix(file, Math.max(0, o.observeFrom), prefixEnd, o.observe);
  }
  if (nl < 0) return { entries, end: start, truncated };
  const shifted = buf.subarray(nl + 1);
  const end = parseBuffer(shifted, start + nl + 1, entries, o?.observe);
  return { entries, end, truncated };
}

function wrapPrefixed(first: string, cont: string, line: string, width: number): string[] {
  const budget = Math.max(1, width - first.length);
  const wrapped = wrap(line, budget);
  return wrapped.map((w, i) => (i === 0 ? first : cont) + w);
}

export function formatEntry(
  e: Entry,
  messages: JobMessage[],
  o: { width: number; expanded: boolean; jobState: JobState },
): string[] {
  const width = o.width;
  if (e.kind === "text") return wrap(e.text, width);
  if (e.kind === "thinking") {
    const rawLines = e.text.replace(/\r\n|\r/g, "\n").split("\n");
    const first = stripAnsi(rawLines[0] ?? "").trim();
    let count = rawLines.length;
    while (count > 1 && rawLines[count - 1] === "") count--;
    const marker = `▸ thinking · ${first}   ${count} ${count === 1 ? "line" : "lines"}`;
    return [truncate(marker, width)];
  }
  if (e.kind === "tool") {
    const line = e.arg ? `⏺ ${e.name}(${e.arg})` : `⏺ ${e.name}`;
    return wrap(line, width);
  }
  if (e.kind === "output") {
    let content = e.lines;
    if (e.isError) {
      content = content.length > 0 ? [`Error: ${content[0]}`, ...content.slice(1)] : ["Error: "];
    }
    const rows: string[] = [];
    const first = "  ⎿  ";
    const cont = "     ";
    for (const line of content) {
      rows.push(...wrapPrefixed(first, cont, line, width));
    }
    if (o.expanded || rows.length <= 3) return rows;
    return [...rows.slice(0, 3), `     … +${rows.length - 3} lines (ctrl+o to expand)`];
  }
  if (e.kind === "message") {
    const m = messages.find((x) => x.id === e.id);
    if (!m) return wrap(`› message ${e.id}`, width);
    const sender = m.from === "user" ? "you" : "orchestrator";
    const label = messageLabel(m, o.jobState);
    return wrap(`› ${sender}: ${stripAnsi(m.text)}  (${label})`, width);
  }
  if (e.kind === "run") {
    const line = e.instruction ? `── follow-up: ${e.instruction} ──` : "── restarted ──";
    return wrap(line, width);
  }
  const line = e.ok
    ? "── turn finished ──"
    : e.text.trim()
      ? `── failed: ${e.text} ──`
      : "── failed ──";
  return wrap(line, width);
}

export function peekPage(
  jobDir: string,
  jobState: JobState,
  o?: { since?: number; maxChars?: number },
): { text: string; cursor: number; earlier?: number; remaining?: number; truncated?: boolean } {
  const maxChars = typeof o?.maxChars === "number" && Number.isFinite(o.maxChars) && o.maxChars > 0
    ? Math.floor(o.maxChars)
    : PEEK_MAX_CHARS;
  const messages = listMessages(jobDir);
  const fmtOpts = { width: PEEK_WIDTH, expanded: false, jobState };
  const hasSince = typeof o?.since === "number" && Number.isFinite(o.since);
  const since = hasSince ? Math.max(0, Math.floor(o!.since as number)) : 0;

  if (hasSince) {
    const read = readTranscript(jobDir, { from: since });
    const entries = read.entries;
    const texts = entries.map((e) => formatEntry(e, messages, fmtOpts).join("\n"));
    const chosen: string[] = [];
    let total = 0;
    let lastEnd = since;
    let count = 0;
    let i = 0;
    while (i < entries.length) {
      // Entries from one log line share an `end` offset; take or leave the whole group.
      let j = i + 1;
      while (j < entries.length && entries[j].end === entries[i].end) j++;
      const group = texts.slice(i, j);
      const add = group.join("\n").length + (chosen.length > 0 ? 1 : 0);
      if (chosen.length > 0 && total + add > maxChars) break;
      chosen.push(...group);
      total += add;
      lastEnd = entries[i].end;
      count += j - i;
      i = j;
      if (total >= maxChars) break;
    }
    let text = chosen.join("\n");
    if (text.length > maxChars) text = text.slice(0, maxChars);
    const remaining = entries.length - count;
    const cursor = count > 0 ? lastEnd : read.end;
    const result: { text: string; cursor: number; remaining: number } = { text, cursor, remaining };
    return result;
  }

  const read = readTranscript(jobDir);
  const entries = read.entries;
  const texts = entries.map((e) => formatEntry(e, messages, fmtOpts).join("\n"));
  const chosen: string[] = [];
  let total = 0;
  let count = 0;
  for (let i = entries.length - 1; i >= 0; i--) {
    const t = texts[i];
    const add = t.length + (chosen.length > 0 ? 1 : 0);
    if (chosen.length > 0 && total + add > maxChars) {
      // Keep the end of the next older entry when enough budget remains to be useful.
      const budget = maxChars - total - 1;
      if (budget >= PEEK_CUT_MIN_CHARS) {
        let start = t.length - (budget - PEEK_CUT_MARKER.length);
        const code = t.charCodeAt(start);
        if (code >= 0xdc00 && code <= 0xdfff) start += 1;
        const cut = PEEK_CUT_MARKER + t.slice(start);
        chosen.unshift(cut);
        total += cut.length + 1;
        count += 1;
      }
      break;
    }
    chosen.unshift(t);
    total += add;
    count += 1;
    if (total >= maxChars) break;
  }
  let text = chosen.join("\n");
  if (text.length > maxChars) text = text.slice(0, maxChars);
  const earlier = entries.length - count;
  const cursor = count > 0 ? entries[entries.length - 1].end : read.end;
  const result: { text: string; cursor: number; earlier: number; truncated: boolean } = {
    text,
    cursor,
    earlier,
    truncated: read.truncated,
  };
  return result;
}
