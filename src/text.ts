const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]+/g;

const EMOJI_PRESENTATION_RE = /\p{Emoji_Presentation}/u;
const EMOJI_RE = /\p{Emoji}/u;
const VS16 = "\ufe0f";

/** Terminal column width of one code point: 0 for combining marks, 2 for common wide/emoji ranges. */
function codePointWidth(cp: number): number {
  if (cp === 0xfe0f || (cp >= 0x0300 && cp <= 0x036f)) return 0;
  if (cp >= 0x231a && EMOJI_PRESENTATION_RE.test(String.fromCodePoint(cp))) return 2;
  if (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1f64f) ||
    (cp >= 0x1f900 && cp <= 0x1f9ff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  ) {
    return 2;
  }
  return 1;
}

/** Code points of `s`, each keeping any following variation selector 16, so cuts never separate them. */
export function splitChars(s: string): string[] {
  const out: string[] = [];
  for (const ch of s) {
    if (ch === VS16 && out.length > 0) out[out.length - 1] += ch;
    else out.push(ch);
  }
  return out;
}

/** Width of one `splitChars` element: VS16 makes a text symbol draw as a wide emoji. */
function charWidth(ch: string): number {
  if (ch.length > 1 && ch.endsWith(VS16) && EMOJI_RE.test(ch)) return 2;
  return codePointWidth(ch.codePointAt(0) ?? 0);
}

/** Terminal column width of a string. */
export function displayWidth(s: string): number {
  let w = 0;
  for (const ch of splitChars(s)) w += charWidth(ch);
  return w;
}

/** Truncate to `max` display columns, ending in `…` when anything is cut. */
export function truncate(s: string, max: number): string {
  if (max <= 0) return "";
  if (displayWidth(s) <= max) return s;
  if (max === 1) return "…";
  let out = "";
  let w = 0;
  for (const ch of splitChars(s)) {
    const cw = charWidth(ch);
    if (w + cw > max - 1) break;
    out += ch;
    w += cw;
  }
  return out + "…";
}

/** Pad on the right with spaces to `width` display columns. */
export function padRight(s: string, width: number): string {
  const w = displayWidth(s);
  return w >= width ? s : s + " ".repeat(width - w);
}

/** Strip control/bidi characters and collapse whitespace, as activity.ts does for action lines. */
export function cleanText(s: string): string {
  return s.replace(CONTROL_RE, " ").replace(/\s+/g, " ").trim();
}

/** Remove ANSI/escape sequences, then control characters other than newline. */
export function stripAnsi(s: string): string {
  return s
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)?/g, "")
    .replace(/(?:\u001b\[|\u009b)[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\u001b[@-_]/g, "")
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]+/g, "").replace(/\t/g, "  ");
}

/** Wrap text by display columns, breaking at spaces first and long words when needed. */
export function wrap(s: string, width: number): string[] {
  const max = Number.isFinite(width) && width > 0 ? Math.floor(width) : 1;
  const out: string[] = [];
  for (const hardLine of s.split("\n")) {
    if (hardLine === "") {
      out.push("");
      continue;
    }
    if (displayWidth(hardLine) <= max) {
      out.push(hardLine);
      continue;
    }
    let lineChars: string[] = [];
    let lineW = 0;
    let lastSpace = -1;
    const flushAtSpace = (): void => {
      out.push(lineChars.slice(0, lastSpace).join(""));
      lineChars = lineChars.slice(lastSpace + 1);
      lineW = displayWidth(lineChars.join(""));
      lastSpace = lineChars.lastIndexOf(" ");
    };
    for (const ch of splitChars(hardLine)) {
      const cw = charWidth(ch);
      if (lineChars.length > 0 && lineW + cw > max) {
        if (ch === " ") {
          out.push(lineChars.join(""));
          lineChars = [];
          lineW = 0;
          lastSpace = -1;
          continue;
        }
        while (lineChars.length > 0 && lineW + cw > max) {
          if (lastSpace > 0) {
            flushAtSpace();
          } else {
            out.push(lineChars.join(""));
            lineChars = [];
            lineW = 0;
            lastSpace = -1;
          }
        }
      }
      lineChars.push(ch);
      lineW += cw;
      if (ch === " ") lastSpace = lineChars.length - 1;
    }
    if (lineChars.length > 0) out.push(lineChars.join(""));
  }
  return out;
}
