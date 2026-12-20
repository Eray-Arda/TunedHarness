import { HarnessError } from "../errors.js";

function bad(why: string): never {
  throw new HarnessError("BAD_ARGS", `Invalid command line: ${why}`);
}

/**
 * Split a command line into `{command, args}` using POSIX-shell-style quoting, without any
 * expansion or shell composition. Rejects unquoted `|`, `;`, `&&`, `$(`, and backticks.
 */
export function parseCommandLine(line: string): { command: string; args: string[] } {
  const tokens: string[] = [];
  let token = "";
  let hasToken = false;
  let quote: "'" | '"' | null = null;

  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;

    if (quote === "'") {
      if (c === "'") quote = null;
      else token += c;
      continue;
    }

    if (quote === '"') {
      if (c === '"') {
        quote = null;
        continue;
      }
      if (c === "\\") {
        const next = i + 1 < line.length ? line[i + 1]! : undefined;
        if (next === undefined) bad("trailing backslash");
        if (next === '"' || next === "\\" || next === "$" || next === "`") {
          token += next;
          i++;
        } else if (next === "\n") {
          i++;
        } else {
          token += "\\";
        }
        continue;
      }
      token += c;
      continue;
    }

    if (c === "'" || c === '"') {
      quote = c;
      hasToken = true;
      continue;
    }

    if (c === "\\") {
      const next = i + 1 < line.length ? line[i + 1]! : undefined;
      if (next === undefined) bad("trailing backslash");
      token += next;
      i++;
      hasToken = true;
      continue;
    }

    if (c === " " || c === "\t" || c === "\n" || c === "\r") {
      if (hasToken) {
        tokens.push(token);
        token = "";
        hasToken = false;
      }
      continue;
    }

    if (c === "|" || c === ";") {
      bad(`'${c}' is not supported; only a single command is run`);
    }
    if (c === "&" && line[i + 1] === "&") {
      bad("'&&' is not supported; only a single command is run");
    }
    if (c === "$" && line[i + 1] === "(") {
      bad("'$(' is not supported; no shell expansion is run");
    }
    if (c === "`") {
      bad("backtick command substitution is not supported");
    }
    if (c === "\0") {
      bad("NUL byte in command line");
    }

    token += c;
    hasToken = true;
  }

  if (quote !== null) bad("unterminated quote");
  if (hasToken) tokens.push(token);

  const [command, ...args] = tokens;
  if (command === undefined || command === "") bad("command is empty");
  return { command, args };
}
