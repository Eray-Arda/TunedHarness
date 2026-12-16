export type Key =
  | { name: "up" | "down" | "pageup" | "pagedown" | "enter" | "escape" | "backspace" | "ctrl-c" | "ctrl-o" | "ctrl-x" }
  | { name: "char"; ch: string }
  | { name: "paste"; text: string };

const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";

const KNOWN_CSI = ["\x1b[A", "\x1b[B", "\x1b[5~", "\x1b[6~"];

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
      // A lone ESC (or an alt-key escape): the escape key, followed by anything after it.
      keys.push({ name: "escape" });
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
  screen: "list" | "view";
  selected?: string;
  scroll: number;
  expanded: boolean;
  input: string;
  confirmStop?: string;
  notice?: string;
}

export type Effect =
  | { type: "quit"; interrupted: boolean }
  | { type: "send"; jobId: string; text: string }
  | { type: "stop"; jobId: string };

export function initialState(): WatchState {
  return { screen: "list", scroll: 0, expanded: false, input: "" };
}

function moveSelection(s: WatchState, ids: string[], delta: number): WatchState {
  if (ids.length === 0) return s.selected === undefined ? s : { ...s, selected: undefined };
  const current = s.selected === undefined ? -1 : ids.indexOf(s.selected);
  let next: number;
  if (current < 0) {
    next = delta < 0 ? ids.length - 1 : 0;
  } else {
    next = Math.min(ids.length - 1, Math.max(0, current + delta));
  }
  return next === current ? s : { ...s, selected: ids[next] };
}

export function reduce(
  s: WatchState,
  k: Key,
  ctx: { ids: string[]; pageSize: number },
): { state: WatchState; effects: Effect[] } {
  const effects: Effect[] = [];
  const page = Number.isFinite(ctx.pageSize) ? Math.max(0, Math.floor(ctx.pageSize)) : 0;

  if (s.screen === "list") {
    if (k.name === "char" && k.ch === "x") {
      if (s.selected !== undefined && s.confirmStop === s.selected) {
        effects.push({ type: "stop", jobId: s.selected });
        return { state: { ...s, confirmStop: undefined }, effects };
      }
      return {
        state: s.selected === undefined && s.confirmStop === undefined
          ? s
          : { ...s, confirmStop: s.selected },
        effects,
      };
    }
    const base: WatchState = s.confirmStop === undefined ? s : { ...s, confirmStop: undefined };
    if (k.name === "up") return { state: moveSelection(base, ctx.ids, -1), effects };
    if (k.name === "down") return { state: moveSelection(base, ctx.ids, 1), effects };
    if (k.name === "enter") {
      if (base.selected !== undefined && ctx.ids.includes(base.selected)) {
        return {
          state: {
            ...base,
            screen: "view",
            scroll: 0,
            expanded: false,
            input: "",
            confirmStop: undefined,
          },
          effects,
        };
      }
      return { state: base, effects };
    }
    if (k.name === "char" && k.ch === "q") {
      effects.push({ type: "quit", interrupted: false });
      return { state: base, effects };
    }
    if (k.name === "ctrl-c") {
      effects.push({ type: "quit", interrupted: true });
      return { state: base, effects };
    }
    return { state: base, effects };
  }

  // screen === "view"
  if (k.name === "ctrl-x") {
    if (s.selected !== undefined && s.confirmStop === s.selected) {
      effects.push({ type: "stop", jobId: s.selected });
      return { state: { ...s, confirmStop: undefined }, effects };
    }
    return { state: { ...s, confirmStop: s.selected }, effects };
  }

  const base: WatchState = s.confirmStop === undefined ? s : { ...s, confirmStop: undefined };

  if (k.name === "char") {
    return { state: { ...base, input: base.input + k.ch }, effects };
  }
  if (k.name === "paste") {
    return { state: { ...base, input: base.input + k.text }, effects };
  }
  if (k.name === "backspace") {
    const chars = Array.from(base.input);
    if (chars.length === 0) return { state: base, effects };
    return { state: { ...base, input: chars.slice(0, -1).join("") }, effects };
  }
  if (k.name === "enter") {
    if (base.selected !== undefined && base.input.trim().length > 0) {
      effects.push({ type: "send", jobId: base.selected, text: base.input });
      return { state: { ...base, input: "" }, effects };
    }
    return { state: base, effects };
  }
  if (k.name === "ctrl-o") {
    return { state: { ...base, expanded: !base.expanded }, effects };
  }
  if (k.name === "escape") {
    return {
      state: {
        ...base,
        screen: "list",
        scroll: 0,
        expanded: false,
        input: "",
        confirmStop: undefined,
      },
      effects,
    };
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
  if (k.name === "ctrl-c") {
    effects.push({ type: "quit", interrupted: true });
    return { state: base, effects };
  }
  return { state: base, effects };
}

export function syncSelection(s: WatchState, ids: string[], previousIds: string[]): WatchState {
  if (s.screen === "view") return s;
  if (ids.length === 0) {
    return s.selected === undefined ? s : { ...s, selected: undefined };
  }
  if (s.selected !== undefined && ids.includes(s.selected)) return s;
  let next = ids[0];
  if (s.selected !== undefined) {
    const oldIndex = previousIds.indexOf(s.selected);
    if (oldIndex >= 0) next = ids[Math.min(oldIndex, ids.length - 1)];
  }
  if (next === s.selected) return s;
  return { ...s, selected: next };
}
