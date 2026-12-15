import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";

/** How much of the end of `stream.jsonl` is read for live progress. */
export const ACTIVITY_TAIL_BYTES = 64 * 1024;
/** How many recent helper actions are returned. */
export const MAX_ACTIVITY_ITEMS = 5;
/** Maximum length of one action line. */
export const MAX_ACTIVITY_CHARS = 120;

/**
 * Input keys that describe a tool call without echoing file contents or results, in the same
 * priority order the CLI's `logs` renderer uses (`file_path`, `path`, `command`, ...).
 */
const TOOL_INPUT_KEYS = ["file_path", "path", "command", "pattern", "url", "description"] as const;

const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]+/g;

/** Replace control characters with spaces, collapse whitespace and trim. */
function cleanText(s: string): string {
  return s.replace(CONTROL_RE, " ").replace(/\s+/g, " ").trim();
}

/** One action line such as `Edit src/foo.ts` or `Bash npm test`, at most 120 chars. */
function actionLine(name: string, input: unknown): string {
  const tool = cleanText(name);
  let arg = "";
  if (typeof input === "string") {
    arg = cleanText(input);
  } else if (input && typeof input === "object") {
    for (const key of TOOL_INPUT_KEYS) {
      const value = (input as Record<string, unknown>)[key];
      if (typeof value === "string" && value.trim()) {
        arg = cleanText(value);
        break;
      }
    }
  }
  const line = arg ? `${tool} ${arg}` : tool;
  return line.length > MAX_ACTIVITY_CHARS ? line.slice(0, MAX_ACTIVITY_CHARS).trimEnd() : line;
}

/**
 * Extract the last up to 5 helper tool actions (oldest first) from a tail of `stream.jsonl`.
 * Pure: tolerates a partial first line, malformed lines and non-assistant events. Only the tool
 * name plus its path/command (or similar scalar input) is used; tool results and file contents
 * are never included.
 */
export function extractActivity(tail: string): string[] {
  const actions: string[] = [];
  for (const raw of tail.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    let ev: unknown;
    try {
      ev = JSON.parse(line);
    } catch {
      continue; // partial first line or garbage
    }
    if (!ev || typeof ev !== "object") continue;
    const e = ev as { type?: unknown; message?: { content?: unknown } };
    if (e.type !== "assistant" || !Array.isArray(e.message?.content)) continue;
    for (const block of e.message.content as unknown[]) {
      if (!block || typeof block !== "object") continue;
      const b = block as { type?: unknown; name?: unknown; input?: unknown };
      if (b.type !== "tool_use" || typeof b.name !== "string" || !b.name.trim()) continue;
      actions.push(actionLine(b.name, b.input));
    }
  }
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
 * Live progress for a running job: the last few helper actions from `.harness/jobs/<id>/stream.jsonl`.
 * Undefined when the stream file is missing or unreadable (so the caller omits the field).
 */
export function readCurrentActivity(jobDir: string): string[] | undefined {
  const tail = readTail(join(jobDir, "stream.jsonl"));
  return tail === undefined ? undefined : extractActivity(tail);
}
