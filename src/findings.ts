import { z } from "zod";

export const FINDING_SEVERITIES = ["critical", "high", "medium", "low", "info"] as const;
export type FindingSeverity = (typeof FINDING_SEVERITIES)[number];

export interface Finding {
  severity: FindingSeverity;
  title: string;
  detail: string;
  file?: string;
  line?: number;
  suggestion?: string;
}

export type ParseFindingsResult =
  | { findings: Finding[]; verdict?: string; truncated?: boolean }
  | { error: string };

export const MAX_FINDINGS = 100;
export const FINDING_CAPS = { title: 200, detail: 2000, suggestion: 1000, file: 300, verdict: 500 } as const;

const payloadSchema = z.object({
  verdict: z.unknown().optional(),
  findings: z.array(z.unknown()),
});

const findingSchema = z.object({
  severity: z.unknown().optional(),
  title: z.string(),
  detail: z.string(),
  file: z.unknown().optional(),
  line: z.unknown().optional(),
  suggestion: z.unknown().optional(),
});

/** Only the last 512 KB of a message are scanned for findings fences. */
const MAX_FENCE_SCAN_CHARS = 512 * 1024;

interface FenceBlock {
  value: unknown;
  /** Offset of the opener line in the original text. */
  start: number;
  /** Offset just past the closing fence line (including its trailing newline when present). */
  end: number;
}

interface FenceExtraction {
  sawOpener: boolean;
  /** Blocks whose content parsed as JSON, in source order. */
  blocks: FenceBlock[];
  /** Error from the last opener that failed to produce a JSON value. */
  lastError: string | undefined;
}

function lowerBound(sorted: number[], target: number): number {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (sorted[mid] < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * Cheap pre-check so obviously non-JSON candidate slices are rejected without flattening them
 * in JSON.parse. Returns true when the slice might be JSON (including >1024 leading whitespace).
 */
function couldBeJson(s: string, start: number, end: number): boolean {
  let i = start;
  while (i < end) {
    const c = s.charCodeAt(i);
    if (c === 32 || c === 9 || c === 10 || c === 13) {
      i++;
      if (i - start > 1024) return true;
      continue;
    }
    if (c === 123 || c === 91 || c === 34 || c === 45) return true; // { [ " -
    if (c >= 48 && c <= 57) return true; // digit
    if (c === 116 || c === 102 || c === 110) return true; // t f n
    return false;
  }
  return false;
}

/**
 * Find opening ```json fences (at the start of a line, with no tag suffix like "jsonc") and the
 * JSON value of each block. For each opener, candidate closers are lines containing only ```;
 * the first closer whose preceding content parses wins for that opener. Trying closers makes
 * literal backticks inside JSON string values harmless (JSON strings cannot contain raw newlines,
 * so a closing fence line can never appear inside a string). A trailing opener with no closer is
 * accepted when its remaining text parses as JSON. Closer positions are found in one pass and
 * reused for every opener, and only the last 512 KB of text are scanned, keeping this linear.
 */
function parseJsonFence(text: string): FenceExtraction {
  let tail = text;
  let base = 0;
  if (text.length > MAX_FENCE_SCAN_CHARS) {
    const cut = text.length - MAX_FENCE_SCAN_CHARS;
    let start = cut;
    if (text.charCodeAt(cut - 1) !== 10) {
      const nl = text.indexOf("\n", cut);
      if (nl === -1) {
        return { sawOpener: false, blocks: [], lastError: undefined };
      }
      start = nl + 1;
    }
    tail = text.slice(start);
    base = start;
  }

  const openRe = /^```json[ \t]*\r?\n/gim;
  const closeRe = /^```[ \t]*\r?$/gm;

  const openStarts: number[] = [];
  const contentStarts: number[] = [];
  for (const open of tail.matchAll(openRe)) {
    const at = open.index ?? 0;
    openStarts.push(at);
    contentStarts.push(at + open[0].length);
  }
  if (contentStarts.length === 0) {
    return { sawOpener: false, blocks: [], lastError: undefined };
  }

  const closerStarts: number[] = [];
  for (const close of tail.matchAll(closeRe)) {
    closerStarts.push(close.index ?? 0);
  }

  const blocks: FenceBlock[] = [];
  let lastError: string | undefined;

  for (let oi = 0; oi < contentStarts.length; oi++) {
    const contentStart = contentStarts[oi];
    const firstCloser = lowerBound(closerStarts, contentStart);
    if (firstCloser < closerStarts.length) {
      let openerError: string | undefined;
      let parsed = false;
      for (let k = firstCloser; k < closerStarts.length; k++) {
        const end = closerStarts[k];
        if (!couldBeJson(tail, contentStart, end)) {
          // Adding more text cannot change the first non-whitespace character, so no later
          // closer can produce a parseable candidate either.
          openerError = "Unexpected token in JSON";
          break;
        }
        try {
          const value = JSON.parse(tail.slice(contentStart, end));
          const nl = tail.indexOf("\n", end);
          blocks.push({
            value,
            start: base + openStarts[oi],
            end: nl === -1 ? text.length : base + nl + 1,
          });
          parsed = true;
          break;
        } catch (e) {
          openerError = e instanceof Error ? e.message : String(e);
        }
      }
      if (!parsed) lastError = openerError ?? "unexpected end of JSON input";
      continue;
    }

    // Unterminated opener. Only the final opener can yield valid JSON (an earlier one's
    // remaining text contains a later opener line, which is never valid JSON), and the final
    // opener's error is the one that gets reported.
    if (oi !== contentStarts.length - 1) continue;
    if (!couldBeJson(tail, contentStart, tail.length)) {
      lastError = "Unexpected token in JSON (missing closing ``` fence)";
      continue;
    }
    try {
      const value = JSON.parse(tail.slice(contentStart));
      blocks.push({ value, start: base + openStarts[oi], end: text.length });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      lastError = `${msg} (missing closing \`\`\` fence)`;
    }
  }

  return { sawOpener: true, blocks, lastError };
}

function normalizeSeverity(value: unknown): FindingSeverity {
  if (typeof value !== "string") return "info";
  const key = value.trim().toLowerCase();
  return (FINDING_SEVERITIES as readonly string[]).includes(key) ? (key as FindingSeverity) : "info";
}

function cap(value: string, max: number): string {
  if (value.length <= max) return value;
  let end = max;
  const code = value.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return value.slice(0, end);
}

/**
 * Parse structured findings from a helper's final message. `structuredOutput` (the stream-json
 * result event's `structured_output` field) wins when present; otherwise the LAST fenced ```json
 * block in `text` whose content is valid JSON is used. Never throws: problems are returned as
 * `{ error }`.
 */
export function parseFindings(text: string | undefined, structuredOutput?: unknown): ParseFindingsResult {
  try {
    let source: unknown;
    const hasStructured = structuredOutput !== undefined && structuredOutput !== null;
    if (hasStructured) {
      if (typeof structuredOutput === "string") {
        try {
          source = JSON.parse(structuredOutput);
        } catch {
          return { error: "structured_output is not valid JSON" };
        }
      } else if (typeof structuredOutput === "object" && !Array.isArray(structuredOutput)) {
        source = structuredOutput;
      } else {
        return { error: "structured_output must be an object or a JSON string" };
      }
    }
    if (source === undefined) {
      if (typeof text !== "string") return { error: "no ```json findings block found in the final message" };
      const extracted = parseJsonFence(text);
      if (!extracted.sawOpener) {
        return { error: "no ```json findings block found in the final message" };
      }
      let foundPayload = false;
      for (const candidate of extracted.blocks) {
        if (payloadSchema.safeParse(candidate.value).success) {
          source = candidate.value;
          foundPayload = true;
        }
      }
      if (!foundPayload) {
        if (extracted.blocks.length > 0) {
          return { error: "invalid findings block: expected an object with a findings array" };
        }
        return { error: `invalid findings JSON: ${extracted.lastError ?? "unexpected end of JSON input"}` };
      }
    }
    const top = payloadSchema.safeParse(source);
    if (!top.success) {
      return { error: "invalid findings block: expected an object with a findings array" };
    }

    const items: Finding[] = [];
    for (const raw of top.data.findings) {
      const parsed = findingSchema.safeParse(raw);
      if (!parsed.success) continue;
      const { title, detail } = parsed.data;
      if (title.trim() === "") continue;
      const finding: Finding = {
        severity: normalizeSeverity(parsed.data.severity),
        title: cap(title, FINDING_CAPS.title),
        detail: cap(detail, FINDING_CAPS.detail),
      };
      if (typeof parsed.data.file === "string") finding.file = cap(parsed.data.file, FINDING_CAPS.file);
      if (
        typeof parsed.data.line === "number" &&
        Number.isSafeInteger(parsed.data.line) &&
        parsed.data.line >= 1
      ) {
        finding.line = parsed.data.line;
      }
      if (typeof parsed.data.suggestion === "string") finding.suggestion = cap(parsed.data.suggestion, FINDING_CAPS.suggestion);
      items.push(finding);
      if (items.length > MAX_FINDINGS) break;
    }

    const truncated = items.length > MAX_FINDINGS;
    const findings = truncated ? items.slice(0, MAX_FINDINGS) : items;
    const trimmedVerdict = typeof top.data.verdict === "string" ? top.data.verdict.trim() : "";
    const verdict = trimmedVerdict !== "" ? cap(trimmedVerdict, FINDING_CAPS.verdict) : undefined;
    return {
      findings,
      ...(verdict !== undefined ? { verdict } : {}),
      ...(truncated ? { truncated: true } : {}),
    };
  } catch (e) {
    return { error: `could not parse findings: ${e instanceof Error ? e.message : String(e)}` };
  }
}

/**
 * Remove the fenced ```json block that `parseFindings` would use as the findings block (the last
 * block whose content parses as an object with a `findings` array) from `text`, keeping the prose
 * around it. Returns `text` unchanged when no such block exists.
 */
export function stripFindingsBlock(text: string): string {
  const extracted = parseJsonFence(text);
  let block: FenceBlock | undefined;
  for (const b of extracted.blocks) {
    if (payloadSchema.safeParse(b.value).success) block = b;
  }
  if (!block) return text;
  const before = text.slice(0, block.start);
  const after = text.slice(block.end);
  if (after.trim() === "") return before.trimEnd();
  if (before.trim() === "") return after.trimStart();
  return `${before.trimEnd()}\n${after.trimStart()}`;
}
