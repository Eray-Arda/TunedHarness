import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";

/** How much of the end of `stream.jsonl` is read for live progress. */
export const ACTIVITY_TAIL_BYTES = 64 * 1024;
/** How many recent helper actions are returned. */
export const MAX_ACTIVITY_ITEMS = 5;
/** Maximum length of one action line. */
export const MAX_ACTIVITY_CHARS = 120;
/** Hard cap on how many bytes of the stream are scanned backwards for live activity. */
export const MAX_ACTIVITY_SCAN_BYTES = 2 * 1024 * 1024;

/** Size of one backwards read when scanning the stream for recent actions. */
const ACTIVITY_CHUNK_BYTES = ACTIVITY_TAIL_BYTES;
const EMPTY = Buffer.alloc(0);

/**
 * Input keys that describe a tool call without echoing file contents or results, in the same
 * priority order the CLI's `logs` renderer uses (`file_path`, `path`, `command`, ...).
 */
const TOOL_INPUT_KEYS = ["file_path", "path", "command", "pattern", "url", "description"] as const;

const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]+/g;

/** Replace control characters with spaces, collapse whitespace and trim. */
function cleanText(s: string): string {
  return s.replace(CONTROL_RE, " ").replace(/\s+/g, " ").trim();
}

/**
 * One action line such as `Edit src/foo.ts` or `Bash npm test`, at most 120 code points.
 * Returns undefined when the cleaned tool name is empty.
 */
function actionLine(name: string, input: unknown): string | undefined {
  const tool = cleanText(name);
  if (!tool) return undefined;
  let arg = "";
  // Only object inputs are inspected through the key whitelist; a string input is not display text.
  if (input && typeof input === "object") {
    for (const key of TOOL_INPUT_KEYS) {
      const value = (input as Record<string, unknown>)[key];
      if (typeof value === "string" && value.trim()) {
        arg = cleanText(value);
        if (arg) break;
      }
    }
  }
  const line = arg ? `${tool} ${arg}` : tool;
  if (line.length <= MAX_ACTIVITY_CHARS) return line;
  const chars = Array.from(line);
  return chars.length > MAX_ACTIVITY_CHARS
    ? chars.slice(0, MAX_ACTIVITY_CHARS).join("").trimEnd()
    : line;
}

/** Extract the action lines from one complete JSONL line. */
function actionsFromLine(raw: string): string[] {
  if (!raw.includes("tool_use")) return [];
  const line = raw.trim();
  if (!line) return [];
  let ev: unknown;
  try {
    ev = JSON.parse(line);
  } catch {
    return []; // partial line or garbage
  }
  if (!ev || typeof ev !== "object") return [];
  const e = ev as { type?: unknown; message?: { content?: unknown } };
  if (e.type !== "assistant" || !Array.isArray(e.message?.content)) return [];
  const actions: string[] = [];
  for (const block of e.message.content as unknown[]) {
    if (!block || typeof block !== "object") continue;
    const b = block as { type?: unknown; name?: unknown; input?: unknown };
    if (b.type !== "tool_use" || typeof b.name !== "string") continue;
    const action = actionLine(b.name, b.input);
    if (action !== undefined) actions.push(action);
  }
  return actions;
}

/**
 * Extract the last up to 5 helper tool actions (oldest first) from a tail of `stream.jsonl`.
 * Pure: tolerates a partial first line, malformed lines and non-assistant events. Only the tool
 * name plus its path/command (or similar scalar input) is used; tool results and file contents
 * are never included.
 */
export function extractActivity(tail: string): string[] {
  const actions: string[] = [];
  for (const raw of tail.split("\n")) actions.push(...actionsFromLine(raw));
  return actions.slice(-MAX_ACTIVITY_ITEMS);
}

/**
 * Read at most the last `maxBytes` of `file`, dropping any partial first line. Returns undefined
 * when the file cannot be read (missing, directory, permission error).
 */
export function readTail(file: string, maxBytes = ACTIVITY_TAIL_BYTES): string | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(file, "r");
    const size = fstatSync(fd).size;
    if (size <= 0) return "";
    const wantStart = Math.max(0, size - maxBytes);
    // Start one byte early so a clean line boundary is distinguishable from a mid-line cut.
    const readStart = wantStart > 0 ? wantStart - 1 : 0;
    const len = size - readStart;
    const buf = Buffer.allocUnsafe(len);
    let off = 0;
    while (off < len) {
      const n = readSync(fd, buf, off, len - off, readStart + off);
      if (n <= 0) break;
      off += n;
    }
    let text = buf.subarray(0, off).toString("utf8");
    if (readStart > 0) {
      const nl = text.indexOf("\n");
      text = nl >= 0 ? text.slice(nl + 1) : "";
    }
    return text;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}

/**
 * Scan `stream.jsonl` backwards in chunks, returning up to the last `MAX_ACTIVITY_ITEMS` actions
 * (oldest first). Stops as soon as enough actions are found or `maxScanBytes` have been read.
 * Lines are carried across chunk boundaries as bytes and decoded only per complete line.
 */
function scanRecentActions(fd: number, size: number, maxScanBytes: number, floor = 0): string[] {
  const newestFirst: string[] = [];
  let pos = size;
  let readTotal = 0;
  let pending: Buffer = EMPTY;
  let skipping = false;

  const acceptLine = (buf: Buffer): void => {
    if (buf.length > maxScanBytes) return; // skip an oversized line, keep the scan going
    const actions = actionsFromLine(buf.toString("utf8"));
    for (let i = actions.length - 1; i >= 0 && newestFirst.length < MAX_ACTIVITY_ITEMS; i--) {
      newestFirst.push(actions[i]);
    }
  };

  while (pos > floor && readTotal < maxScanBytes && newestFirst.length < MAX_ACTIVITY_ITEMS) {
    const len = Math.min(ACTIVITY_CHUNK_BYTES, pos - floor, maxScanBytes - readTotal);
    const start = pos - len;
    const buf = Buffer.allocUnsafe(len);
    let off = 0;
    while (off < len) {
      const n = readSync(fd, buf, off, len - off, start + off);
      if (n <= 0) break;
      off += n;
    }
    if (off === 0) break;
    readTotal += off;
    pos = start;
    const chunk = buf.subarray(0, off);
    let end = chunk.length;
    while (end > 0 && newestFirst.length < MAX_ACTIVITY_ITEMS) {
      if (skipping) {
        // Ignore bytes of the oversized line until the newline on its left.
        const nl = chunk.lastIndexOf(0x0a, end - 1);
        if (nl < 0) {
          end = 0;
          break;
        }
        skipping = false;
        pending = EMPTY;
        end = nl;
        continue;
      }
      const nl = chunk.lastIndexOf(0x0a, end - 1);
      if (nl < 0) {
        const seg = chunk.subarray(0, end);
        pending = pending.length === 0 ? Buffer.from(seg) : Buffer.concat([seg, pending]);
        if (pending.length > maxScanBytes) {
          pending = EMPTY;
          skipping = true;
        }
        end = 0;
        break;
      }
      const seg = chunk.subarray(nl + 1, end);
      const full = pending.length === 0 ? seg : Buffer.concat([seg, pending]);
      acceptLine(full);
      pending = EMPTY;
      end = nl;
    }
  }
  // A pending line is complete only when the scan reached the start of the scanned range, and at a
  // non-zero offset only when the offset itself sits on a line boundary (not mid-line).
  if (pos === floor && !skipping && pending.length > 0 && startsLineAt(fd, floor)) acceptLine(pending);
  return newestFirst.reverse();
}

/** True when byte `offset` starts a line: it is the file start or follows a newline byte. */
function startsLineAt(fd: number, offset: number): boolean {
  if (offset <= 0) return true;
  const b = Buffer.allocUnsafe(1);
  try {
    return readSync(fd, b, 0, 1, offset - 1) === 1 && b[0] === 0x0a;
  } catch {
    return false;
  }
}

/**
 * Live progress for a running job: the last few helper actions from `.harness/jobs/<id>/stream.jsonl`.
 * When `fromOffset` is given, only bytes at or after it are scanned (a run's appended stream).
 * Undefined when the stream file is missing or unreadable (so the caller omits the field).
 */
export function readCurrentActivity(jobDir: string, fromOffset?: number): string[] | undefined {
  const file = join(jobDir, "stream.jsonl");
  let fd: number | undefined;
  try {
    fd = openSync(file, "r");
    const size = fstatSync(fd).size;
    const floor = typeof fromOffset === "number" && Number.isFinite(fromOffset) && fromOffset > 0
      ? Math.floor(fromOffset)
      : 0;
    if (floor >= size) return [];
    return scanRecentActions(fd, size, MAX_ACTIVITY_SCAN_BYTES, floor);
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
  }
}
