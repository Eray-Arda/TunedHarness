import { readFileSync } from "node:fs";

function read(): string {
  try {
    return String(JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version);
  } catch {
    // Only a label: an unreadable package.json must not stop a helper or the server.
    return "unknown";
  }
}

/** This package's version, from its package.json. */
export const VERSION = read();
