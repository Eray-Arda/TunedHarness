import type { ServerEntry } from "./config-edit.js";

const PLACEHOLDER = "[redacted]";

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Replace any listed key value that a server echoed into text, so output never carries it. */
export function redactEnvValues(
  text: string,
  entry: Pick<ServerEntry, "env">,
  env: NodeJS.ProcessEnv,
): string {
  const values = (entry.env ?? [])
    .map((name) => env[name])
    .filter((value): value is string => typeof value === "string" && value.length > 0);
  if (values.length === 0 || text.length === 0) return text;
  const unique = [...new Set(values)].sort((a, b) => b.length - a.length);
  const pattern = new RegExp(unique.map(escapeRegExp).join("|"), "g");
  // Keep already-redacted spans intact so applying this twice is idempotent.
  return text
    .split(PLACEHOLDER)
    .map((part) => part.replace(pattern, PLACEHOLDER))
    .join(PLACEHOLDER);
}
