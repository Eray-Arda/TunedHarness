import type { ServerEntry } from "./helper-mcp/config-edit.js";
import { PRESETS } from "./helper-mcp/presets.js";
import { displayWidth, padRight, truncate, wrap } from "./text.js";
import { renderLine, safeText, type Line, type Span, type Style } from "./watch-format.js";
import type {
  ConsoleServer,
  ConsoleState,
  DeleteScreen,
  KeyScreen,
  KeyStatusRow,
  OfferScreen,
  RolesScreen,
  TestScreen,
  WizardState,
} from "./mcp-console-state.js";

export interface ConsoleViewInput {
  state: ConsoleState;
  width: number;
  height: number;
  color?: boolean;
}

const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

function span(text: string, style?: Style): Span {
  return style === undefined ? { text } : { text, style };
}

function lineWidth(line: Line): number {
  let w = 0;
  for (const sp of line) w += displayWidth(sp.text);
  return w;
}

function normalizeWidth(w: number): number {
  return Number.isFinite(w) && w > 0 ? Math.floor(w) : 80;
}

function normalizeHeight(h: number): number {
  return Number.isFinite(h) ? Math.max(0, Math.floor(h)) : 24;
}

function commandText(entry: ServerEntry): string {
  return [entry.command, ...(entry.args ?? [])].join(" ");
}

function hasCache(entry: ServerEntry): boolean {
  return entry.cache !== undefined && entry.cache !== false;
}

function hintLine(width: number, hints: string[]): Line {
  const chosen = hints.find((h) => displayWidth(h) <= width) ?? hints[hints.length - 1] ?? "";
  return [span(chosen, "dim")];
}

function headerLine(s: ConsoleState, width: number): Line {
  const sc = s.screen;
  let title: string;
  let right: string | undefined;
  switch (sc.kind) {
    case "list":
      title = "Helper MCP servers";
      right = ".harness/config.yaml";
      break;
    case "wizard":
      title = sc.flow === "add" ? "Add MCP server" : "Edit MCP server";
      right = `step: ${sc.step}`;
      break;
    case "test":
      title = `Test ${safeText(sc.serverName)}`;
      break;
    case "key":
      title = `Set key · ${safeText(sc.serverName)}`;
      break;
    case "delete":
      title = "Delete server";
      break;
    case "roles":
      title = `Roles · ${safeText(sc.serverName)}`;
      break;
    case "offer":
      title = "Saved";
      break;
    default:
      title = "Helper MCP servers";
      break;
  }
  const left: Line = [span(" "), span(title, "bold")];
  if (right !== undefined) {
    const lw = lineWidth(left);
    const rw = displayWidth(right);
    if (lw + 1 + rw <= width) {
      return [...left, span(" ".repeat(width - lw - rw)), span(right, "dim")];
    }
  }
  return left;
}

function inputLine(value: string, placeholder: string): Line {
  return [
    span("› ", "accent"),
    span(value.length > 0 ? safeText(value) : placeholder, value.length > 0 ? undefined : "dim"),
  ];
}

function checkboxLines(roles: string[], ticked: string[], cursor: number): Line[] {
  const set = new Set(ticked);
  return roles.map((role, i) => {
    const focused = i === cursor;
    const on = set.has(role);
    return [
      span(focused ? "▸ " : "  ", focused ? "accent" : undefined),
      span(on ? "[x] " : "[ ] ", on ? "ok" : "dim"),
      span(safeText(role), focused ? "bold" : undefined),
    ];
  });
}

function displayRoles(ticked: string[], allRoles: string[]): string {
  if (allRoles.length === 0) return "all roles";
  const set = new Set(ticked);
  if (allRoles.every((role) => set.has(role))) return "all roles";
  const chosen = allRoles.filter((role) => set.has(role));
  return chosen.length > 0 ? chosen.join(", ") : "(none)";
}

function summaryLines(width: number, rows: [string, string][]): Line[] {
  const out: Line[] = [];
  const labelWidth = Math.max(...rows.map(([label]) => displayWidth(label))) + 1;
  for (const [label, value] of rows) {
    const avail = Math.max(1, width - labelWidth);
    const wrapped = wrap(safeText(value), avail);
    const shown = wrapped.length > 0 ? wrapped : [""];
    shown.forEach((part, idx) => {
      if (idx === 0) out.push([span(padRight(label, labelWidth), "dim"), span(part)]);
      else out.push([span(" ".repeat(labelWidth)), span(part)]);
    });
  }
  return out;
}

function serverRow(sv: ConsoleServer, selected: boolean, nameWidth: number): Line {
  const out: Line = [
    span(" "),
    span(selected ? "▸" : " ", selected ? "accent" : undefined),
    span(" "),
    span(padRight(truncate(safeText(sv.name), nameWidth), nameWidth), selected ? "bold" : undefined),
    span("  "),
    span(truncate(safeText(commandText(sv.entry)), 40)),
    span("  "),
  ];
  const roles = sv.entry.roles !== undefined && sv.entry.roles.length > 0
    ? sv.entry.roles.join(", ")
    : "all roles";
  out.push(span(safeText(roles), "dim"));
  for (const key of sv.keys) {
    out.push(span("  "));
    out.push(span(key.set ? "✓" : "✗", key.set ? "ok" : "warn"));
    out.push(span(" "));
    out.push(span(safeText(key.name)));
  }
  if (hasCache(sv.entry)) {
    out.push(span("  "));
    out.push(span("cached", "dim"));
  }
  return out;
}

function listBody(s: ConsoleState, budget: number): Line[] {
  if (budget <= 0) return [];
  if (s.servers.length === 0) {
    return [[span("No MCP servers configured. Press a to add one.", "dim")]];
  }
  const nameWidth = Math.max(1, Math.min(20, ...s.servers.map((sv) => displayWidth(safeText(sv.name)))));
  const total = s.servers.length;
  if (total <= budget) {
    return s.servers.map((sv) => serverRow(sv, sv.name === s.selected, nameWidth));
  }
  const selIdx = Math.max(0, s.servers.findIndex((sv) => sv.name === s.selected));
  const rowsBudget = budget >= 2 ? budget - 1 : budget;
  let start = Math.max(0, selIdx - Math.floor(rowsBudget / 2));
  start = Math.min(start, Math.max(0, total - rowsBudget));
  const rows = s.servers
    .slice(start, start + rowsBudget)
    .map((sv) => serverRow(sv, sv.name === s.selected, nameWidth));
  if (budget >= 2) {
    const more = total - rowsBudget;
    rows.push([span(`+${more} more`, "dim")]);
  }
  return rows;
}

function wizardBody(s: ConsoleState, w: WizardState, width: number): Line[] {
  const lines: Line[] = [];
  const pushError = (): void => {
    if (w.error !== undefined && w.error.length > 0) {
      lines.push([span(safeText(w.error), "err")]);
    }
  };
  switch (w.step) {
    case "preset": {
      lines.push([span("Choose a preset:", "bold")]);
      const options = [
        ...PRESETS.map((p) => ({ title: p.title, note: p.note })),
        { title: "Custom command", note: "Enter name, command line, env names and roles yourself." },
      ];
      options.forEach((opt, i) => {
        const selected = i === w.presetIndex;
        lines.push([
          span(selected ? "▸ " : "  ", selected ? "accent" : undefined),
          span(safeText(opt.title), selected ? "bold" : undefined),
          span("  "),
          span(safeText(opt.note), "dim"),
        ]);
      });
      break;
    }
    case "name":
      lines.push([span("Server name", "bold")]);
      lines.push(inputLine(w.name, "my-server"));
      pushError();
      break;
    case "command":
      lines.push([span("Command line", "bold")]);
      lines.push(inputLine(w.commandText, "npx -y pkg@1.2.3"));
      lines.push([span("Parsed without a shell: no pipes, ;, &&, $(...) or backticks.", "dim")]);
      pushError();
      break;
    case "env":
      lines.push([span("Command: ", "dim"), span(safeText(w.command))]);
      lines.push([
        span("Args: ", "dim"),
        span(w.args.length > 0 ? safeText(w.args.join(" ")) : "(none)", w.args.length > 0 ? undefined : "dim"),
      ]);
      lines.push([span("Environment variable names (comma-separated, may be empty)", "bold")]);
      lines.push(inputLine(w.envText, "(none)"));
      pushError();
      break;
    case "roles":
      lines.push([span("Roles that get this server", "bold")]);
      lines.push([span("space toggles; all ticked = every role", "dim")]);
      if (s.roles.length === 0) lines.push([span("(no roles configured)", "dim")]);
      else lines.push(...checkboxLines(s.roles, w.ticked, w.rolesCursor));
      pushError();
      break;
    case "cache": {
      lines.push([span("Cache results?", "bold")]);
      lines.push([
        span(w.cacheOn ? "● " : "○ ", w.cacheOn ? "accent" : "dim"),
        span("yes", w.cacheOn ? "bold" : undefined),
        span("    "),
        span(!w.cacheOn ? "● " : "○ ", !w.cacheOn ? "accent" : "dim"),
        span("no", !w.cacheOn ? "bold" : undefined),
      ]);
      const original = w.originalCache;
      const detailed = original !== undefined && original !== false && typeof original === "object"
        ? original
        : undefined;
      if (w.cacheOn) {
        // The lifetime is editable whenever caching is on; the default hours are shown.
        lines.push([
          span("Lifetime (hours): ", "dim"),
          span(w.cacheHoursText === "" ? "(none)" : safeText(w.cacheHoursText)),
        ]);
        if (detailed !== undefined) {
          const hasTools = detailed.tools !== undefined && Object.keys(detailed.tools).length > 0;
          const hasIgnoreCase = detailed.ignoreCaseArgs !== undefined && detailed.ignoreCaseArgs.length > 0;
          if (hasTools || hasIgnoreCase) {
            lines.push([span("Per-tool lifetimes and ignored-case arguments are edited in the file.", "dim")]);
          }
        }
        lines.push([span("y / n or space to change; digits edit the lifetime in hours.", "dim")]);
      } else {
        lines.push([span("y / n or space to change.", "dim")]);
      }
      pushError();
      break;
    }
    case "confirm": {
      lines.push([span(`Save server '${safeText(w.name)}'?`, "bold")]);
      lines.push([]);
      lines.push(...summaryLines(width, [
        ["Name:", w.name],
        ["Command:", w.command],
        ["Args:", w.args.length > 0 ? w.args.join(", ") : "(none)"],
        ["Env:", w.env.length > 0 ? w.env.join(", ") : "(none)"],
        ["Roles:", displayRoles(w.ticked, s.roles)],
        ["Cache:", w.cacheOn ? "on" : "off"],
      ]));
      pushError();
      break;
    }
  }
  return lines;
}

function keyBody(s: ConsoleState, sc: KeyScreen): Line[] {
  const lines: Line[] = [];
  const server = s.servers.find((sv) => sv.name === sc.serverName);
  const statusMap = new Map<string, KeyStatusRow>();
  for (const row of server?.keys ?? []) statusMap.set(row.name, row);

  if (sc.phase === "pick") {
    lines.push([span(`Choose a key to set for ${safeText(sc.serverName)}:`, "bold")]);
    sc.names.forEach((name, i) => {
      const set = statusMap.get(name)?.set === true;
      const focused = i === sc.pickIndex;
      lines.push([
        span(focused ? "▸ " : "  ", focused ? "accent" : undefined),
        span(set ? "✓" : "✗", set ? "ok" : "warn"),
        span(" "),
        span(safeText(name), focused ? "bold" : undefined),
      ]);
    });
    if (sc.error !== undefined && sc.error.length > 0) {
      lines.push([span(safeText(sc.error), "err")]);
    }
    return lines;
  }

  lines.push([span("Key: ", "dim"), span(safeText(sc.keyName ?? ""), "bold")]);
  const count = Array.from(sc.input).length;
  lines.push([
    span("Value: ", "dim"),
    span(count > 0 ? "•".repeat(count) : "(type a value)", count > 0 ? undefined : "dim"),
  ]);
  if (sc.error !== undefined && sc.error.length > 0) {
    lines.push([span(safeText(sc.error), "err")]);
  }
  return lines;
}

function deleteBody(sc: DeleteScreen): Line[] {
  return [
    [span(`Delete server '${safeText(sc.serverName)}'?`, "bold")],
    [span("Its keys stay in the key store; other servers may use them.", "dim")],
  ];
}

function rolesBody(s: ConsoleState, sc: RolesScreen): Line[] {
  const lines: Line[] = [
    [span("Roles that get this server", "bold")],
    [span("space toggles; all ticked = every role", "dim")],
  ];
  if (s.roles.length === 0) lines.push([span("(no roles configured)", "dim")]);
  else lines.push(...checkboxLines(s.roles, sc.ticked, sc.cursor));
  if (sc.error !== undefined && sc.error.length > 0) {
    lines.push([span(safeText(sc.error), "err")]);
  }
  return lines;
}

function offerBody(sc: OfferScreen): Line[] {
  return [
    [span("✓ ", "ok"), span(`Saved server '${safeText(sc.serverName)}'.`)],
    [span("Press t to test it, or esc to go back to the list.", "dim")],
  ];
}

function testBody(sc: TestScreen): Line[] {
  const lines: Line[] = [];
  if (sc.phase === "running") {
    const spin = SPINNER[Math.max(0, sc.frame) % SPINNER.length]!;
    lines.push([
      span(spin, "accent"),
      span(" "),
      span(`Testing ${safeText(sc.serverName)}…`, "bold"),
    ]);
    lines.push([span("Starting the server and listing its tools (up to 60 s).", "dim")]);
    return lines;
  }
  const result = sc.result;
  if (!result) {
    lines.push([span("No result.", "dim")]);
    return lines;
  }
  if (result.ok) {
    const ms = Math.max(0, Math.round(result.ms));
    lines.push([
      span("✓ ", "ok"),
      span(`${safeText(sc.serverName)} ok in ${ms} ms`, "bold"),
    ]);
    if (result.tools.length === 0) lines.push([span("  (no tools reported)", "dim")]);
    for (const tool of result.tools) {
      const row: Line = [span("  • ", "dim"), span(safeText(tool.name), "bold")];
      if (tool.description !== undefined && tool.description.length > 0) {
        row.push(span("  "));
        row.push(span(safeText(tool.description), "dim"));
      }
      lines.push(row);
    }
    return lines;
  }
  lines.push([
    span("✗ ", "err"),
    span(`${safeText(sc.serverName)} failed at ${result.stage}`, "err"),
  ]);
  if (result.message.length > 0) {
    lines.push([span(safeText(result.message), "err")]);
  }
  if (result.missing !== undefined && result.missing.length > 0) {
    lines.push([span(`Missing keys: ${result.missing.map(safeText).join(", ")}`, "warn")]);
  }
  if (result.stderrTail.trim().length > 0) {
    lines.push([span("stderr:", "dim")]);
    for (const raw of result.stderrTail.split(/\r\n|\r|\n/)) {
      const clean = safeText(raw);
      if (clean.trim().length > 0) lines.push([span("  " + clean, "dim")]);
    }
  }
  return lines;
}

function bodyLines(s: ConsoleState, width: number, budget: number): Line[] {
  const sc = s.screen;
  switch (sc.kind) {
    case "list":
      return listBody(s, budget);
    case "wizard":
      return wizardBody(s, sc, width);
    case "key":
      return keyBody(s, sc);
    case "test":
      return testBody(sc);
    case "delete":
      return deleteBody(sc);
    case "roles":
      return rolesBody(s, sc);
    case "offer":
      return offerBody(sc);
    default:
      return [];
  }
}

const LIST_HINTS = [
  "a add   t test   e edit   r roles   k set key   d delete   q quit",
  "a add  t test  e edit  r roles  k key  d delete  q quit",
  "a add  t test  e edit  d delete  q quit",
  "a add  t test  q quit",
  "q quit",
];

function screenHints(s: ConsoleState): string[] {
  const sc = s.screen;
  switch (sc.kind) {
    case "list":
      return LIST_HINTS;
    case "wizard":
      switch (sc.step) {
        case "preset":
          return ["↑↓ select  enter choose  esc back", "↑↓ enter  esc back", "esc back"];
        case "roles":
          return ["↑↓ move  space toggle  enter next  esc back", "space toggle  enter  esc back", "esc back"];
        case "cache":
          // Digits edit the lifetime only while caching is on; the hint follows.
          return sc.cacheOn
            ? ["y/n or space  digits lifetime  enter next  esc back", "y/n or space  enter next  esc back", "enter next  esc back", "esc back"]
            : ["y/n or space  enter next  esc back", "enter next  esc back", "esc back"];
        case "confirm":
          return ["enter save  esc back", "esc back"];
        default:
          return ["enter next  esc back", "esc back"];
      }
    case "key":
      return sc.phase === "pick"
        ? ["↑↓ select  enter choose  esc back", "enter choose  esc back", "esc back"]
        : ["enter save  esc back", "esc back"];
    case "delete":
      return ["y delete  esc cancel", "esc cancel"];
    case "test":
      return sc.phase === "result"
        ? ["esc back  r retest", "esc back"]
        : ["esc back"];
    case "offer":
      return ["t test  esc back", "esc back"];
    case "roles":
      return ["↑↓ move  space toggle  enter save  esc back", "space toggle  enter  esc back", "esc back"];
    default:
      return ["esc back"];
  }
}

function footerLine(s: ConsoleState, width: number): Line {
  if (s.status !== undefined) {
    return [span(safeText(s.status.text), s.status.kind === "error" ? "err" : "ok")];
  }
  return hintLine(width, screenHints(s));
}

function fitBody(lines: Line[], budget: number): Line[] {
  if (budget <= 0) return [];
  if (lines.length <= budget) return lines;
  if (budget === 1) return lines.slice(0, 1);
  const remaining = lines.length - (budget - 1);
  return [...lines.slice(0, budget - 1), [span(`… ${remaining} more lines`, "dim")]];
}

/**
 * Pure renderer for the console: returns at most `height` lines, each at most `width` columns
 * wide, painted only when `color` is true. Never includes a typed key value.
 */
export function renderConsoleView(input: ConsoleViewInput): string[] {
  const width = normalizeWidth(input.width);
  const height = normalizeHeight(input.height);
  if (height <= 0) return [];
  const color = input.color === true;
  const s = input.state;

  const showHeader = height >= 2;
  const budget = Math.max(0, height - (showHeader ? 1 : 0) - 1);
  const body = fitBody(bodyLines(s, width, budget), budget);

  const lines: Line[] = [];
  if (showHeader) lines.push(headerLine(s, width));
  lines.push(...body);
  while (lines.length < height - 1) lines.push([]);
  lines.push(footerLine(s, width));

  const out = lines.slice(0, height).map((line) => renderLine(line, width, color));
  while (out.length < height) out.push("");
  return out;
}

// ---------------------------------------------------------------------------
// Pieces the settings tab composes: the shell draws the app header, tab bar and footer, so the tab
// supplies the console's own title, body, status and hints as lines.
// ---------------------------------------------------------------------------

/** The console's screen-title line (its old header), as the first line of the tab body. */
export function consoleTitleLine(s: ConsoleState, width: number): Line {
  return headerLine(s, width);
}

/** The console body lines for the tab, fitted to `budget` lines. */
export function consoleBodyLines(s: ConsoleState, width: number, budget: number): Line[] {
  return fitBody(bodyLines(s, width, budget), budget);
}

/** The console's status line (error or info) when one is set, else undefined. */
export function consoleStatusLine(s: ConsoleState): Line | undefined {
  if (s.status === undefined) return undefined;
  return [span(safeText(s.status.text), s.status.kind === "error" ? "err" : "ok")];
}

/** The console's footer hints, longest first. */
export function consoleHints(s: ConsoleState): string[] {
  return screenHints(s);
}
