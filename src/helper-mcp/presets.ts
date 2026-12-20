import type { ServerEntry } from "./config-edit.js";

export const PRESETS: { id: string; title: string; note: string; entry: ServerEntry }[] = [
  {
    id: "brave",
    title: "Brave Search",
    note: "Web and news search via Brave. Set BRAVE_API_KEY in the key store; results can be cached across helpers.",
    entry: {
      command: "npx",
      args: ["-y", "@brave/brave-search-mcp-server@2.2.0", "--transport", "stdio"],
      env: ["BRAVE_API_KEY"],
      cache: true,
    },
  },
  {
    id: "context7",
    title: "Context7",
    note: "Up-to-date library documentation. Stdio is the default transport (no extra flags); set CONTEXT7_API_KEY in the key store.",
    entry: {
      command: "npx",
      args: ["-y", "@upstash/context7-mcp@4.9.15"],
      env: ["CONTEXT7_API_KEY"],
    },
  },
];

export function findPreset(
  id: string,
): { id: string; title: string; note: string; entry: ServerEntry } | undefined {
  return PRESETS.find((preset) => preset.id === id);
}
