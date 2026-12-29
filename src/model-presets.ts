import type { Backend, Runtime } from "./config.js";

/**
 * Presets and pure helpers for the add-model wizard (Task 11 of
 * docs/superpowers/plans/2026-12-29-harness-settings.md). `suggestKeyName` is not a copy of the
 * edit form's name generator: it is the very same `generateKeyName` function, re-exported.
 */

export { generateKeyName as suggestKeyName } from "./settings/model-form.js";

/** The four starting points offered on the wizard's first question. */
export const MODEL_PRESETS: { id: string; title: string; backend: Backend; runtime: Runtime }[] = [
  { id: "opencode-go", title: "OpenCode Go", backend: "opencode-go", runtime: "claude-code" },
  { id: "claude", title: "Claude (your Claude login)", backend: "anthropic", runtime: "claude-code" },
  { id: "deepseek", title: "DeepSeek (official API)", backend: "deepseek", runtime: "deepseek-harness" },
  { id: "custom", title: "Custom server", backend: "custom", runtime: "claude-code" },
];

/**
 * Normalize a server address: trim it, default a missing scheme to http, accept only http and
 * https, reject user name/password/query/fragment, drop trailing slashes and a pasted `/v1` or
 * `/v1/messages` ending. Host names and IPv6 addresses without a scheme work.
 */
export function normalizeAddress(text: string): { baseUrl: string } | { error: string } {
  const raw = text.trim();
  if (raw === "") return { error: "Enter a server address." };
  if (raw.includes("?") || raw.includes("#")) {
    return { error: "The address must not contain a query or fragment." };
  }
  const scheme = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//.exec(raw);
  let candidate: string;
  if (scheme !== null) {
    const name = scheme[1]!.toLowerCase();
    if (name !== "http" && name !== "https") return { error: "Use an http:// or https:// address." };
    candidate = raw;
  } else if (raw.startsWith("[")) {
    candidate = `http://${raw}`;
  } else {
    // A bare IPv6 address has at least two colons before any path; bracket it. A host with a port
    // has one colon and is prefixed as it is.
    const slash = raw.indexOf("/");
    const hostPart = slash === -1 ? raw : raw.slice(0, slash);
    const rest = slash === -1 ? "" : raw.slice(slash);
    const colons = (hostPart.match(/:/g) ?? []).length;
    candidate = colons >= 2 ? `http://[${hostPart}]${rest}` : `http://${raw}`;
  }
  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    return { error: "That is not a valid server address." };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { error: "Use an http:// or https:// address." };
  }
  if (url.username !== "" || url.password !== "") {
    return { error: "The address must not include a user name or password." };
  }
  if (url.search !== "" || url.hash !== "") {
    return { error: "The address must not contain a query or fragment." };
  }
  let path = url.pathname;
  while (path.endsWith("/")) path = path.slice(0, -1);
  if (path.endsWith("/v1/messages")) path = path.slice(0, -"/v1/messages".length);
  else if (path.endsWith("/v1")) path = path.slice(0, -"/v1".length);
  while (path.endsWith("/")) path = path.slice(0, -1);
  return { baseUrl: `${url.origin}${path}` };
}

const RESERVED_MODEL_NAMES = new Set(["__proto__", "constructor", "prototype"]);
const MODEL_NAME_RE = /^[a-z0-9][a-z0-9_-]*$/;

/** The model name a model id suggests: lowercase, schema-safe, and unique among `taken`. */
export function suggestName(model: string, taken: string[]): string {
  let base = model
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "");
  if (base === "") base = "model";
  if (RESERVED_MODEL_NAMES.has(base)) base = `${base}-model`;
  if (!MODEL_NAME_RE.test(base)) base = `model-${base.replace(/[^a-z0-9_-]+/g, "-").replace(/^[-_]+|[-_]+$/g, "")}`;
  const used = new Set(taken);
  let candidate = base;
  let suffix = 2;
  while (used.has(candidate)) {
    candidate = `${base}-${suffix++}`;
  }
  return candidate;
}
