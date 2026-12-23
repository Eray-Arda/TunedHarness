export type Key =
  | { name: "up" | "down" | "pageup" | "pagedown" | "enter" | "escape" | "backspace" | "ctrl-c" | "ctrl-o" | "ctrl-x" }
  | { name: "tab" | "shift-tab" }
  | { name: "char"; ch: string }
  | { name: "paste"; text: string }
  | { name: "mouse"; button: number; x: number; y: number; press: boolean };

const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";

const KNOWN_CSI = ["\x1b[A", "\x1b[B", "\x1b[5~", "\x1b[6~", "\x1b[Z"];

/** Alt+arrow, Home, End, Delete or Page keys sent as a second ESC before the usual sequence. */
const ALT_NAV_RE = /^\x1b\x1b(?:\[(?:[ABCDHF]|[356]~)|O[ABCDHF])/;
/** Alt plus a printable character, Enter, Tab or Backspace. `[` is left to the CSI handling. */
const ALT_KEY_RE = /^\x1b(?:[\b\t\r\n]|[^\x00-\x1f[])/u;

function normalizePaste(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

function parseAvailable(s: string, final: boolean): { keys: Key[]; rest: string } {
  const keys: Key[] = [];
  let i = 0;
  while (i < s.length) {
    const ch = s[i];

    if (ch === "\x1b") {
      const rest = s.slice(i);
      if (rest.startsWith(PASTE_START)) {
        const bodyStart = i + PASTE_START.length;
        const end = s.indexOf(PASTE_END, bodyStart);
        if (end >= 0) {
          keys.push({ name: "paste", text: normalizePaste(s.slice(bodyStart, end)) });
          i = end + PASTE_END.length;
          continue;
        }
        if (!final) return { keys, rest };
        keys.push({ name: "paste", text: normalizePaste(s.slice(bodyStart)) });
        i = s.length;
        continue;
      }
      if (!final && rest.length >= 2 && PASTE_START.startsWith(rest)) {
        return { keys, rest };
      }
      if (rest.startsWith("\x1b[<")) {
        const mouse = /^\x1b\[<(\d+);(\d+);(\d+)([Mm])/.exec(rest);
        if (mouse) {
          keys.push({
            name: "mouse",
            button: Number(mouse[1]),
            x: Number(mouse[2]),
            y: Number(mouse[3]),
            press: mouse[4] === "M",
          });
          i += mouse[0].length;
          continue;
        }
        if (!final) return { keys, rest };
      }
      if (rest.startsWith("\x1bO")) {
        if (rest.length >= 3) {
          const c = rest[2];
          if (c === "A") keys.push({ name: "up" });
          else if (c === "B") keys.push({ name: "down" });
          i += 3;
          continue;
        }
        if (!final) return { keys, rest };
      }
      if (rest.startsWith("\x1b[A")) {
        keys.push({ name: "up" });
        i += 3;
        continue;
      }
      if (rest.startsWith("\x1b[B")) {
        keys.push({ name: "down" });
        i += 3;
        continue;
      }
      if (rest.startsWith("\x1b[5~")) {
        keys.push({ name: "pageup" });
        i += 4;
        continue;
      }
      if (rest.startsWith("\x1b[6~")) {
        keys.push({ name: "pagedown" });
        i += 4;
        continue;
      }
      if (rest.startsWith("\x1b[Z")) {
        keys.push({ name: "shift-tab" });
        i += 3;
        continue;
      }
      if (!final && rest.length >= 2) {
        if (KNOWN_CSI.some((seq) => seq.startsWith(rest))) {
          return { keys, rest };
        }
      }
      const csi = /^\x1b\[[0-?]*[ -/]*[@-~]/.exec(rest);
      if (csi) {
        i += csi[0].length;
        continue;
      }
      if (!final && rest.startsWith("\x1b[")) {
        return { keys, rest };
      }
      // Terminals send Alt/Option combinations as ESC plus the key in the same chunk: swallow both,
      // so that deleting or jumping by word does not act as the escape key.
      const alt = ALT_NAV_RE.exec(rest) ?? ALT_KEY_RE.exec(rest);
      if (alt) {
        i += alt[0].length;
        continue;
      }
      // A lone ESC: the escape key, followed by anything after it.
      keys.push({ name: "escape" });
      i += 1;
      continue;
    }

    if (ch === "\t") {
      keys.push({ name: "tab" });
      i += 1;
      continue;
    }
    if (ch === "\r" || ch === "\n") {
      keys.push({ name: "enter" });
      i += 1;
      continue;
    }
    if (ch === "\x7f") {
      keys.push({ name: "backspace" });
      i += 1;
      continue;
    }
    if (ch === "\x03") {
      keys.push({ name: "ctrl-c" });
      i += 1;
      continue;
    }
    if (ch === "\x0f") {
      keys.push({ name: "ctrl-o" });
      i += 1;
      continue;
    }
    if (ch === "\x18") {
      keys.push({ name: "ctrl-x" });
      i += 1;
      continue;
    }

    const cp = s.codePointAt(i) ?? 0;
    if (cp < 0x20 || cp === 0x7f) {
      i += 1;
      continue;
    }
    const c = String.fromCodePoint(cp);
    keys.push({ name: "char", ch: c });
    i += c.length;
  }
  return { keys, rest: "" };
}

export function parseKeys(chunk: string): Key[] {
  return parseAvailable(chunk, true).keys;
}

export function createKeyParser(): (chunk: string) => Key[] {
  let pending = "";
  return (chunk: string): Key[] => {
    pending += chunk;
    const { keys, rest } = parseAvailable(pending, false);
    pending = rest;
    return keys;
  };
}

export interface WatchState {
  selected?: string;
  scroll: number;
  /** False: the helper list, where ↑↓ move the selection. True: the selected helper is open. */
  open: boolean;
  expanded: boolean;
  /** Per-helper message drafts, keyed by job id, so switching helpers never mixes text. */
  drafts: Record<string, string>;
  /** True while the message box is set to interrupt the helper's current step (default queue). */
  interrupt?: boolean;
  confirmStop?: string;
  notice?: string;
}

export type Effect =
  | { type: "quit"; interrupted: boolean }
  | { type: "send"; jobId: string; text: string; interrupt?: boolean }
  | { type: "stop"; jobId: string };

export function initialState(): WatchState {
  return { scroll: 0, open: false, expanded: false, drafts: {} };
}

function draftOf(s: WatchState, id: string | undefined): string {
  if (id === undefined) return "";
  return s.drafts[id] ?? "";
}

function setDraft(s: WatchState, id: string, text: string): WatchState {
  const drafts = { ...s.drafts };
  if (text.length === 0) delete drafts[id];
  else drafts[id] = text;
  return { ...s, drafts };
}

function setInterrupt(s: WatchState, on: boolean): WatchState {
  if (on) return { ...s, interrupt: true };
  if (s.interrupt === undefined) return s;
  const { interrupt: _drop, ...rest } = s;
  return rest;
}

/** Move the selection to the next (delta 1) or previous (delta -1) helper, stopping at the ends. */
function switchHelper(s: WatchState, ids: string[], delta: number): WatchState {
  if (ids.length === 0) {
    if (s.selected === undefined) return s;
    const { selected: _drop, ...rest } = s;
    return rest;
  }
  const current = s.selected === undefined ? -1 : ids.indexOf(s.selected);
  let next: number;
  if (current < 0) next = delta < 0 ? ids.length - 1 : 0;
  else next = Math.min(Math.max(current + delta, 0), ids.length - 1);
  const selected = ids[next];
  if (selected === s.selected) return s;
  return { ...s, selected, scroll: 0 };
}

export function reduce(
  s: WatchState,
  k: Key,
  ctx: { ids: string[]; pageSize: number },
): { state: WatchState; effects: Effect[] } {
  const effects: Effect[] = [];
  const page = Number.isFinite(ctx.pageSize) ? Math.max(0, Math.floor(ctx.pageSize)) : 0;

  if (k.name === "ctrl-x") {
    if (s.selected !== undefined && s.confirmStop === s.selected) {
      effects.push({ type: "stop", jobId: s.selected });
      return { state: { ...s, confirmStop: undefined }, effects };
    }
    if (s.selected === undefined) {
      return { state: s.confirmStop === undefined ? s : { ...s, confirmStop: undefined }, effects };
    }
    return { state: { ...s, confirmStop: s.selected }, effects };
  }

  const hadConfirm = s.confirmStop !== undefined;
  const base: WatchState = hadConfirm ? { ...s, confirmStop: undefined } : s;

  if (k.name === "ctrl-c") {
    effects.push({ type: "quit", interrupted: true });
    return { state: base, effects };
  }

  if (k.name === "escape") {
    if (hadConfirm) return { state: base, effects };
    if (!base.open) {
      effects.push({ type: "quit", interrupted: false });
      return { state: base, effects };
    }
    // Back to the list; the helper's draft stays for when it is opened again.
    return { state: setInterrupt({ ...base, open: false, scroll: 0 }, false), effects };
  }

  if (!base.open) {
    // The helper list: arrows move the selection, enter opens the selected helper.
    if (k.name === "up") return { state: switchHelper(base, ctx.ids, -1), effects };
    if (k.name === "down") return { state: switchHelper(base, ctx.ids, 1), effects };
    if (k.name === "enter" && base.selected !== undefined) {
      // Opening the message box always starts in queue mode.
      return { state: setInterrupt({ ...base, open: true, scroll: 0 }, false), effects };
    }
    return { state: base, effects };
  }

  if (k.name === "tab") {
    return { state: setInterrupt(base, base.interrupt !== true), effects };
  }

  if (k.name === "up") {
    return { state: { ...base, scroll: base.scroll + 1 }, effects };
  }
  if (k.name === "down") {
    return { state: { ...base, scroll: Math.max(0, base.scroll - 1) }, effects };
  }
  if (k.name === "pageup") {
    return { state: { ...base, scroll: base.scroll + page }, effects };
  }
  if (k.name === "pagedown") {
    return { state: { ...base, scroll: Math.max(0, base.scroll - page) }, effects };
  }
  if (k.name === "ctrl-o") {
    return { state: { ...base, expanded: !base.expanded }, effects };
  }

  if (k.name === "char") {
    if (base.selected === undefined) return { state: base, effects };
    return {
      state: setDraft(base, base.selected, draftOf(base, base.selected) + k.ch),
      effects,
    };
  }
  if (k.name === "paste") {
    if (base.selected === undefined) return { state: base, effects };
    return {
      state: setDraft(base, base.selected, draftOf(base, base.selected) + k.text),
      effects,
    };
  }
  if (k.name === "backspace") {
    if (base.selected === undefined) return { state: base, effects };
    const chars = Array.from(draftOf(base, base.selected));
    if (chars.length === 0) return { state: base, effects };
    return {
      state: setDraft(base, base.selected, chars.slice(0, -1).join("")),
      effects,
    };
  }
  if (k.name === "enter") {
    if (base.selected !== undefined) {
      const draft = draftOf(base, base.selected);
      if (draft.trim().length > 0) {
        effects.push(
          base.interrupt === true
            ? { type: "send", jobId: base.selected, text: draft, interrupt: true }
            : { type: "send", jobId: base.selected, text: draft },
        );
        // The next message starts in queue mode again.
        return { state: setInterrupt(setDraft(base, base.selected, ""), false), effects };
      }
    }
    return { state: base, effects };
  }

  return { state: base, effects };
}

/**
 * Keep the selection steady while the job record exists, even after the job ages out of the
 * visible list. When the record is gone, move to a neighbour; the first selection is the first
 * running job (when `preferredId` is given) or the first shown job.
 */
export function syncSelection(
  s: WatchState,
  ids: string[],
  previousIds: string[],
  existingIds: string[] = ids,
  preferredId?: string,
): WatchState {
  if (s.selected !== undefined && existingIds.includes(s.selected)) return s;
  if (ids.length === 0) {
    if (s.selected === undefined) return s;
    const { selected: _drop, ...rest } = s;
    return rest;
  }
  let next = preferredId !== undefined && ids.includes(preferredId) ? preferredId : ids[0];
  if (s.selected !== undefined) {
    const oldIndex = previousIds.indexOf(s.selected);
    if (oldIndex >= 0) next = ids[Math.min(oldIndex, ids.length - 1)];
  }
  if (next === s.selected) return s;
  return { ...s, selected: next };
}
