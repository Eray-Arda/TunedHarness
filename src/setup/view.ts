import { providerById } from "../providers.js";
import { maskedLine, pickView, textLine } from "../settings/fields.js";
import { displayWidth, padRight, truncate, wrap } from "../text.js";
import { safeText, type Line, type Style } from "../watch-format.js";
import {
  canTypeModel, catalogOf, goneRoles, loadingChoices, modelItems, offeredKey, pageRows, type Catalog, type SetupState,
} from "./state.js";
import type { ProviderChoice, RoleChoice, SetupData } from "./types.js";

/** Draws the setup. Every frame fits the given size and keeps the row with the cursor visible. */

interface Size { width: number; height: number }

const line = (text: string, style?: Style): Line => [style ? { text, style } : { text }];

/** A row with the cursor mark in front; `label` is a fixed column before the value. */
function row(focused: boolean, text: string, style?: Style, label?: string): Line {
  return [
    { text: focused ? "▸ " : "  ", ...(focused ? { style: "accent" as const } : {}) },
    ...(label !== undefined ? [{ text: label, style: "dim" as const }] : []),
    { text, ...(focused ? { style: "bold" as const } : style ? { style } : {}) },
  ];
}

const notes = (text: string, width: number, style: Style): Line[] =>
  wrap(safeText(text), Math.max(1, width)).map((l) => line(l, style));

/**
 * Title, notes, rows, one pinned row and the key hints, cut to the height: hints and the title go first,
 * then notes, and the rows scroll around the cursor. Spare lines become blank lines between the parts.
 */
function frame(o: { title: string; notes?: Line[]; rows: Line[]; cursor: number; pinned?: Line; hint: string }, size: Size): Line[] {
  const height = Math.max(0, Math.floor(size.height));
  const pinned = o.pinned ? [o.pinned] : [];
  let left = height - pinned.length - Math.min(1, o.rows.length);
  if (left < 0) return (o.cursor >= o.rows.length ? pinned : o.rows.slice(o.cursor, o.cursor + 1)).slice(0, height);
  const title = left > 0 ? [line(o.title, "bold")] : [];
  left -= title.length;
  const hint = left > 0 ? [line(o.hint, "dim")] : [];
  left -= hint.length;
  const spare = left - Math.max(0, o.rows.length - 1);
  const shownNotes = (o.notes ?? []).slice(0, Math.min(left, Math.max(spare, 2)));
  const room = Math.min(1, o.rows.length) + left - shownNotes.length;
  const start = Math.min(Math.max(0, o.cursor - Math.floor(room / 2)), Math.max(0, o.rows.length - room));
  const rows = o.rows.slice(start, start + room);
  let blank = room - rows.length;
  const gap = (wanted: boolean): Line[] => (wanted && blank > 0 && blank-- > 0 ? [[]] : []);
  const afterTitle = gap(title.length > 0);
  const beforeHint = gap(hint.length > 0);
  const beforePinned = gap(pinned.length > 0);
  const afterNotes = gap(shownNotes.length > 0);
  return [
    ...title, ...afterTitle, ...shownNotes, ...afterNotes, ...rows, ...beforePinned, ...pinned, ...beforeHint, ...hint,
  ];
}

function host(address: string | undefined): string {
  try { return new URL(address ?? "").host; } catch { return address ?? ""; }
}

function providerTitle(p: ProviderChoice): string {
  return p.id === "custom" ? host(p.baseUrl) : providerById(p.id)?.title ?? p.id;
}

/** Where a key for this provider is sent. */
function keyHost(p: ProviderChoice): string {
  const known = providerById(p.id);
  if (known?.backend === "opencode-go") return "opencode.ai";
  return host(known?.baseUrl ?? p.baseUrl);
}

function catalogStatus(c: Catalog): { text: string; style?: Style } {
  if (c.test?.state === "running") return { text: "checking ..." };
  if (c.test?.state === "ok") return { text: c.provider.key.from === "login" || c.provider.key.from === "none" ? "works" : "key works", style: "ok" };
  if (c.test) return { text: `test failed: ${c.test.message ?? "no reason given"}`, style: "warn" };
  if (c.state === "loading") return { text: "getting models ..." };
  if (c.state === "failed") return { text: `no model list: ${c.message ?? "no reason given"}`, style: "warn" };
  return { text: `${c.models.length} models` };
}

function roleValue(s: SetupState, data: SetupData, role: string, gone: string[]): { text: string; style?: Style } {
  const choice: RoleChoice | undefined = s.roles[role];
  if (!choice) return { text: "not chosen", style: "warn" };
  if (choice.kind === "new") return { text: choice.model.name ?? choice.model.id };
  const saved = data.saved[choice.name];
  if (!saved) return { text: `${choice.name} · not found`, style: "warn" };
  if (saved.unchecked) return { text: `${choice.name} · address from this repo's config, not checked`, style: "warn" };
  if (!saved.usable) return { text: `${choice.name} · no key on this computer`, style: "warn" };
  const model = saved.profile.model;
  if (gone.includes(role)) return { text: `${model} · no longer offered, choose another`, style: "warn" };
  return { text: catalogOf(s, data, choice.name)?.models.find((m) => m.id === model)?.name ?? model };
}

const capital = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);

function pageView(s: SetupState, data: SetupData, size: Size): Line[] {
  const rows = pageRows(data);
  const gone = goneRoles(s, data);
  const name = (r: (typeof rows)[number]): string => capital(safeText(r.kind === "role" ? r.role : r.kind));
  const column = Math.min(16, Math.max(...rows.map((r) => displayWidth(name(r))))) + 2;
  const source = s.catalogs[0];
  const value = (r: (typeof rows)[number]): { text: string; style?: Style } => {
    switch (r.kind) {
      case "role": return roleValue(s, data, r.role, gone);
      case "provider": {
        if (!source) return { text: Object.values(s.roles).some(Boolean) ? "saved models" : "not chosen" };
        const status = catalogStatus(source);
        return { text: `${providerTitle(source.provider)} · ${status.text}`, ...(status.style ? { style: status.style } : {}) };
      }
      case "search": return { text: !s.search ? "off" : data.ownSearch ? "this repo's own exa server" : "Exa (no key)" };
      case "mode": return { text: s.mode === "autonomous" ? "autonomous: merges without asking you" : "ask me first (supervised)" };
      case "save": return { text: s.saving ? "Saving ..." : "Save" };
    }
  };
  const lines = rows.map((r, i) => {
    const v = value(r);
    const label = r.kind === "save" ? undefined : padRight(truncate(name(r), column - 2), column);
    return row(i === s.page, safeText(v.text), v.style, label);
  });
  return frame({
    title: `Ready to set up ${safeText(data.repoName)}`,
    notes: [...(s.notice ? notes(s.notice, size.width, "err") : []), ...data.warnings.flatMap((w) => notes(w, size.width, "warn"))],
    rows: lines.slice(0, -1), cursor: s.page, pinned: lines.at(-1),
    hint: "↑↓ move · Enter change · Esc leave without saving",
  }, size);
}

function keyView(s: SetupState, data: SetupData, size: Size): Line[] {
  const provider = s.draft!.provider;
  const offered = offeredKey(s, data);
  const pasteRow = offered ? 1 : 0;
  const label = {
    saved: "Use the saved key", env: `Use the key in ${providerById(provider.id)?.tokenEnv ?? "the environment"}`,
    other: "Use the key this computer already has for the same company",
  };
  const focused = s.keyForm.cursor === pasteRow;
  const mark = { text: focused ? "▸ " : "  ", ...(focused ? { style: "accent" as const } : {}) };
  return frame({
    title: `Paste your ${safeText(providerTitle(provider))} key`,
    notes: [
      ...(s.keyForm.error ? notes(s.keyForm.error, size.width, "err") : []),
      line(`sent only to ${safeText(keyHost(provider))}`, "dim"),
    ],
    rows: [
      ...(offered ? [row(s.keyForm.cursor === 0, label[offered])] : []),
      [mark, ...maskedLine("Key: ", s.keyForm.text, Math.max(1, size.width - 3)), { text: focused ? "▏" : "", style: "accent" }],
    ],
    cursor: s.keyForm.cursor, hint: "Enter continue · Esc back",
  }, size);
}

function loadingView(s: SetupState, data: SetupData, size: Size): Line[] {
  const title = safeText(s.draft ? providerTitle(s.draft.provider) : "");
  const choices = loadingChoices(s, data);
  if (choices.length === 0) {
    return frame({ title, rows: [line("Getting models ...")], cursor: 0, hint: "Esc back" }, size);
  }
  return frame({
    title, notes: notes(`Could not get the models: ${s.draft?.message ?? "no reason given"}`, size.width, "err"),
    rows: choices.map((c, i) => row(i === s.loadingCursor, c.label)), cursor: s.loadingCursor,
    hint: "↑↓ move · Enter choose · Esc back",
  }, size);
}

function modelsView(s: SetupState, data: SetupData, size: Size): Line[] {
  const source = s.catalogs[0];
  const title = line(s.target !== undefined ? `Model for ${safeText(s.target)}` : "Choose the model for every role", "bold");
  const status = canTypeModel(s)
    ? "This server has no model list. Type the model's name, then Enter."
    : source && source.state !== "ok" ? catalogStatus(source).text : undefined;
  const head = [title, ...(status !== undefined ? notes(status, size.width, "warn").slice(0, 2) : [])];
  const hint = line("type to filter · Enter choose · Esc back", "dim");
  const gap: Line[] = size.height >= 14 ? [[]] : [];
  const room = Math.max(0, size.height - head.length - 1 - 2 * gap.length);
  return [...head, ...gap, ...pickView(s.pick, modelItems(s, data).map((i) => i.label), { width: size.width, height: room }), ...gap, hint]
    .slice(0, Math.max(0, size.height));
}

function doneView(s: SetupState, data: SetupData, size: Size): Line[] {
  const report = s.report;
  const failed = report?.failed;
  const saved = report && report.saved.length > 0 ? `Saved: ${report.saved.join(", ")}.` : "Nothing was saved.";
  const test = s.catalogs[0]?.test;
  const name = safeText(data.repoName);
  const result = test?.state === "running" ? { title: `${name} is saved`, notes: notes("The key is still being checked ...", size.width, "plain") }
    : test?.state === "failed" ? {
      title: `${name} is saved, but the test failed`,
      notes: notes(`${test.message ?? "no reason given"}. To change the key, run harness init again and choose the provider.`, size.width, "err"),
    } : { title: `${name} is ready`, notes: [] };
  return frame({
    title: failed ? "Setup did not finish" : result.title,
    notes: failed
      ? [...notes(`Could not save ${failed.what}: ${failed.message}`, size.width, "err"), ...notes(`${saved} Run harness init again to finish.`, size.width, "plain")]
      : [...result.notes, ...notes(saved, size.width, "plain")],
    rows: [], cursor: 0, hint: "Enter close",
  }, size);
}

export function viewSetup(s: SetupState, data: SetupData, size: Size): Line[] {
  switch (s.screen) {
    case "picker": {
      const column = Math.max(...data.providers.map((p) => displayWidth(p.title))) + 3;
      return frame({
        title: "Select your provider",
        rows: data.providers.map((p, i): Line => [...row(i === s.picker, padRight(p.title, column)), { text: p.note, style: "dim" }]),
        cursor: s.picker, hint: `↑↓ move · Enter choose · Esc ${s.back.length > 0 ? "back" : "leave"}`,
      }, size);
    }
    case "address": {
      const a = s.address;
      const typing = a.cursor === a.found.length;
      return frame({
        title: "Address of your server",
        notes: [
          ...(a.error ? notes(a.error, size.width, "err") : []),
          ...(a.found.length > 0 ? [line("Found on this computer:", "dim")] : []),
        ],
        rows: [
          ...a.found.map((f, i) => row(i === a.cursor, safeText(f))),
          [{ text: typing ? "▸ " : "  ", style: "accent" }, ...textLine("Address:", a.text, Math.max(1, size.width - 2))],
        ],
        cursor: a.cursor, hint: "Enter continue · Esc back",
      }, size);
    }
    case "key": return keyView(s, data, size);
    case "loading": return loadingView(s, data, size);
    case "page": return pageView(s, data, size);
    case "models": return modelsView(s, data, size);
    case "forAll": {
      const role = safeText(s.target ?? "");
      return frame({
        title: "Use this model for all roles?",
        rows: [row(s.forAll === 0, "Yes, for every role"), row(s.forAll === 1, `No, only for ${role}`)],
        cursor: s.forAll, hint: "↑↓ move · Enter choose · Esc back",
      }, size);
    }
    case "done": return doneView(s, data, size);
  }
}
