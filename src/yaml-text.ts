import { stringify } from "yaml";

/**
 * Text-level helpers for writing YAML config files without reformatting untouched lines.
 *
 * - `scalarText` serializes a scalar for splicing, quoting it safely for a flow collection when
 *   its plain form is not flow-safe (a bare `,` `}` `]` `: ` ` #` or a leading indicator would
 *   otherwise be misread as extra keys or a broken flow collection).
 * - `applySplices` replaces value ranges right-to-left so earlier ranges stay valid.
 * - `linePreservingRewrite` applies the line changes of an edited document back onto the original
 *   text, keeping the original bytes of every unchanged line; added or changed lines come from the
 *   edited document's printing.
 */

export interface Splice {
  start: number;
  end: number;
  text: string;
}

/** Serialize a scalar for splicing; undefined for collections or multi-line results (structural). */
export function scalarText(value: unknown, inFlow: boolean): string | undefined {
  // Collections (and Dates) are written structurally, never spliced in as a scalar.
  if (value !== null && typeof value === "object") return undefined;
  const text = stringify(value).replace(/\n$/, "");
  if (text.includes("\n")) {
    // A multi-line string inside a flow collection must stay on one line; JSON escapes are valid YAML.
    return inFlow && typeof value === "string" ? JSON.stringify(value) : undefined;
  }
  if (!inFlow || typeof value !== "string") return text;
  return isFlowSafeScalarText(text) ? text : JSON.stringify(value);
}

/** True when a plain (unquoted) scalar text is safe to place inside a flow collection. */
function isFlowSafeScalarText(text: string): boolean {
  if (text === "") return false;
  const first = text[0];
  if (first === "'" || first === '"') return true; // quoted scalars are flow-safe as they are
  if (/\s/.test(first) || /\s$/.test(text)) return false;
  if (/[,[\]{}:#]/.test(text)) return false;
  if (/[*&!|>%@`?-]/.test(first)) return false;
  return true;
}

/** Apply splices right-to-left so earlier ranges stay valid. */
export function applySplices(text: string, splices: Splice[]): string {
  const sorted = [...splices].sort((a, b) => b.start - a.start);
  let out = text;
  for (const splice of sorted) {
    out = out.slice(0, splice.start) + splice.text + out.slice(splice.end);
  }
  return out;
}

const collapse = (line: string): string => line.replace(/\s+/g, " ").trim();

/**
 * Map each line of the printed untouched document (n0) to the corresponding line of the original
 * text. Direct alignment when the line counts match and every line is equal after collapsing
 * whitespace; otherwise align by skipping blank lines. Undefined when the lines do not correspond.
 */
function correspondence(originalLines: string[], n0Lines: string[]): Map<number, number> | undefined {
  if (
    originalLines.length === n0Lines.length &&
    originalLines.every((line, i) => collapse(line) === collapse(n0Lines[i]))
  ) {
    return new Map(n0Lines.map((_, i): [number, number] => [i, i]));
  }
  const align = new Map<number, number>();
  let o = 0;
  let n = 0;
  let matched = 0;
  while (o < originalLines.length || n < n0Lines.length) {
    if (o < originalLines.length && collapse(originalLines[o]) === "") {
      o++;
      continue;
    }
    if (n < n0Lines.length && collapse(n0Lines[n]) === "") {
      n++;
      continue;
    }
    if (o >= originalLines.length || n >= n0Lines.length) return undefined;
    if (collapse(originalLines[o]) !== collapse(n0Lines[n])) return undefined;
    align.set(n, o);
    matched++;
    o++;
    n++;
  }
  return matched > 0 ? align : undefined;
}

/** LCS match of n1 lines against n0 lines: result[j] is the n0 index matched to n1[j], or -1. */
function lcsMatch(n0Lines: string[], n1Lines: string[]): number[] {
  const n = n0Lines.length;
  const m = n1Lines.length;
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = n0Lines[i] === n1Lines[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const result = new Array<number>(m).fill(-1);
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (n0Lines[i] === n1Lines[j]) {
      result[j] = i;
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      i++;
    } else {
      j++;
    }
  }
  return result;
}

/**
 * Apply the line changes from the untouched document's printing (n0) to the edited document's
 * printing (n1) back onto the original text: unchanged lines keep their original bytes, and added
 * or changed lines come from n1. Undefined when n0 does not correspond to the original text, in
 * which case the caller uses n1 as a whole.
 */
export function linePreservingRewrite(original: string, n0: string, n1: string): string | undefined {
  const originalLines = original.split("\n");
  const n0Lines = n0.split("\n");
  const n1Lines = n1.split("\n");
  const align = correspondence(originalLines, n0Lines);
  if (!align) return undefined;
  const match = lcsMatch(n0Lines, n1Lines);
  const out: string[] = [];
  for (let j = 0; j < n1Lines.length; j++) {
    const i = match[j];
    if (i === -1) {
      out.push(n1Lines[j]); // inserted line
      continue;
    }
    const originalIndex = align.get(i);
    out.push(originalIndex === undefined ? n1Lines[j] : originalLines[originalIndex]);
  }
  return out.join("\n");
}