/**
 * Translates `session.event` notifications from the native SDK into the Claude Code
 * stream-json shapes consumed by the runner, transcript and activity readers.
 */

type JsonObject = Record<string, unknown>;

interface Usage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const zeroUsage = (): Usage => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });

const WORKSPACE_TOOL_NAMES: Record<string, string> = {
  "mcp__tuned_workspace__read_file": "Read",
  "mcp__tuned_workspace__write_file": "Write",
  "mcp__tuned_workspace__edit_file": "Edit",
  "mcp__tuned_workspace__bash": "Bash",
  "mcp__tuned_workspace__grep": "Grep",
  "mcp__tuned_workspace__glob": "Glob",
};

function normalizeToolName(name: string): string {
  return WORKSPACE_TOOL_NAMES[name] ?? name;
}

function renameAlias(input: JsonObject, aliases: readonly string[], canonical: string): void {
  if (Object.prototype.hasOwnProperty.call(input, canonical)) return;
  for (const alias of aliases) {
    if (typeof input[alias] === "string") {
      input[canonical] = input[alias];
      delete input[alias];
      return;
    }
  }
}

function normalizeToolInput(name: string, input: JsonObject): JsonObject {
  const out: JsonObject = { ...input };
  if (name === "Read" || name === "Write" || name === "Edit") {
    renameAlias(out, ["path", "file", "filename", "filePath"], "file_path");
  }
  if (name === "Write") {
    renameAlias(out, ["text", "contents"], "content");
  }
  if (name === "Edit") {
    renameAlias(out, ["old_text", "oldText", "old_str", "oldString"], "old_string");
    renameAlias(out, ["new_text", "newText", "new_str", "newString"], "new_string");
  }
  if (name === "Bash") {
    renameAlias(out, ["cmd", "shellCommand", "shell_command"], "command");
  }
  if (name === "Grep" || name === "Glob") {
    renameAlias(out, ["query", "regex"], "pattern");
  }
  return out;
}

function parseArguments(value: unknown): JsonObject {
  if (isObject(value)) return { ...value };
  if (typeof value !== "string") return {};
  const text = value.trim();
  if (text.length === 0) return {};
  try {
    const parsed: unknown = JSON.parse(text);
    return isObject(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function makeToolUse(id: string, rawName: string, rawArguments: unknown): JsonObject {
  const name = normalizeToolName(rawName);
  return {
    type: "tool_use",
    id,
    name,
    input: normalizeToolInput(name, parseArguments(rawArguments)),
  };
}

function pickNumber(object: JsonObject, keys: readonly string[]): { value: number; seen: boolean } {
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(object, key)) continue;
    const value = object[key];
    if (typeof value === "number" && Number.isFinite(value)) {
      return { value: value > 0 ? value : 0, seen: true };
    }
  }
  return { value: 0, seen: false };
}

function readUsage(value: unknown): Usage | undefined {
  if (!isObject(value)) return undefined;
  const input = pickNumber(value, ["inputTokens", "input_tokens"]);
  const output = pickNumber(value, ["outputTokens", "output_tokens"]);
  const cacheRead = pickNumber(value, [
    "cacheReadTokens", "cacheReadInputTokens", "cache_read_tokens", "cache_read_input_tokens",
  ]);
  const cacheWrite = pickNumber(value, [
    "cacheWriteTokens", "cacheCreationInputTokens", "cache_write_tokens", "cache_creation_input_tokens",
  ]);
  if (!input.seen && !output.seen && !cacheRead.seen && !cacheWrite.seen) return undefined;
  return {
    input: input.value,
    output: output.value,
    cacheRead: cacheRead.value,
    cacheWrite: cacheWrite.value,
  };
}

function readDuration(data: JsonObject): number | undefined {
  for (const key of ["durationMs", "duration_ms", "duration", "elapsedMs", "elapsed_ms"]) {
    const value = data[key];
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value;
  }
  return undefined;
}

function readEventTime(event: JsonObject): number | undefined {
  const time = event.time;
  if (typeof time === "number" && Number.isFinite(time)) return time;
  if (typeof time === "string") {
    const parsed = Date.parse(time);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function readReasonKind(data: JsonObject): string | undefined {
  const reason = data.reason;
  if (typeof reason === "string" && reason.length > 0) return reason;
  if (isObject(reason) && typeof reason.kind === "string" && reason.kind.length > 0) {
    return reason.kind;
  }
  return undefined;
}

function modelFrom(value: unknown): string | undefined {
  if (!isObject(value)) return undefined;
  for (const key of ["model", "modelId", "model_id"]) {
    const model = value[key];
    if (typeof model === "string" && model.length > 0) return model;
  }
  if (isObject(value.source)) return modelFrom(value.source);
  return undefined;
}

function normalizeToolResultContent(content: unknown): string | JsonObject[] {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const blocks: JsonObject[] = [];
    for (const block of content) {
      if (typeof block === "string") {
        blocks.push({ type: "text", text: block });
      } else if (isObject(block)) {
        if (block.type === "text") {
          if (typeof block.text === "string") blocks.push({ type: "text", text: block.text });
        } else if (block.type === "reasoning" || block.type === "thinking") {
          // Reasoning is not part of a Claude-shaped tool result.
        } else if (typeof block.type === "string") {
          blocks.push({ ...block });
        }
      }
    }
    return blocks;
  }
  if (content === undefined || content === null) return "";
  if (isObject(content)) {
    if (content.type === "text" && typeof content.text === "string") return content.text;
    try {
      const text = JSON.stringify(content);
      return text ?? String(content);
    } catch {
      return String(content);
    }
  }
  return String(content);
}

export class NativeEvents {
  readonly sessionId: string;
  /** Reason kind of the most recent well-formed turn/end, for the bridge. */
  lastReason: string | undefined;
  /** Number of turn/end events translated so far (per session/launch). */
  totalTurns = 0;

  private readonly seenSeq = new Set<number>();
  private readonly seenCallIds = new Set<string>();
  private finalText = "";
  private pendingUsage: Usage = zeroUsage();
  private pendingUsageSeen = false;
  private totalUsage: Usage = zeroUsage();
  private totalUsageSeen = false;
  private turnStartedAt: number | undefined;
  private model: string | undefined;

  constructor(sessionId: string) {
    this.sessionId = sessionId;
  }

  accept(notification: unknown): Record<string, unknown>[] {
    if (!isObject(notification)) return [];
    if (notification.method !== "session.event") return [];
    const params = notification.params;
    if (!isObject(params)) return [];
    if (params.sessionId !== this.sessionId) return [];
    const event = params.event;
    if (!isObject(event)) return [];
    if (typeof event.type !== "string" || event.type.length === 0) return [];
    const seq = event.seq;
    if (typeof seq !== "number" || !Number.isFinite(seq)) return [];
    if (this.seenSeq.has(seq)) return [];
    this.seenSeq.add(seq);
    const data = isObject(event.data) ? event.data : {};

    switch (event.type) {
      case "turn/start":
        return this.handleTurnStart(event);
      case "assistant/message":
        return this.handleAssistant(data);
      case "tool/call":
        return this.handleToolCall(data);
      case "tool/result":
        return this.handleToolResult(data);
      case "turn/end":
        return this.handleTurnEnd(data, event);
      default:
        return [];
    }
  }

  private handleTurnStart(event: JsonObject): Record<string, unknown>[] {
    this.finalText = "";
    this.pendingUsage = zeroUsage();
    this.pendingUsageSeen = false;
    this.turnStartedAt = readEventTime(event);
    this.seenCallIds.clear();
    return [{
      type: "system",
      subtype: "init",
      session_id: this.sessionId,
      permissionMode: "tuned-native",
    }];
  }

  private handleAssistant(data: JsonObject): Record<string, unknown>[] {
    const message = data.message;
    if (!isObject(message)) return [];
    this.noteModel(data);
    this.noteModel(message);
    if (!Array.isArray(message.content)) return [];
    const usage = readUsage(data.usage);
    if (usage) {
      this.pendingUsageSeen = true;
      this.pendingUsage = {
        input: this.pendingUsage.input + usage.input,
        output: this.pendingUsage.output + usage.output,
        cacheRead: this.pendingUsage.cacheRead + usage.cacheRead,
        cacheWrite: this.pendingUsage.cacheWrite + usage.cacheWrite,
      };
    }

    const content: JsonObject[] = [];
    const textParts: string[] = [];
    for (const raw of message.content) {
      if (!isObject(raw)) continue;
      if (raw.type === "text") {
        if (typeof raw.text !== "string") continue;
        content.push({ type: "text", text: raw.text });
        textParts.push(raw.text);
      } else if (raw.type === "tool-call") {
        const rawId = raw.id;
        const rawName = raw.name;
        if (typeof rawId !== "string" || rawId.length === 0) continue;
        if (typeof rawName !== "string" || rawName.length === 0) continue;
        if (this.seenCallIds.has(rawId)) continue;
        this.seenCallIds.add(rawId);
        content.push(makeToolUse(rawId, rawName, raw.arguments ?? raw.input));
      }
      // `reasoning` and unknown block types are intentionally excluded.
    }
    if (textParts.length > 0) this.finalText = textParts.join("\n");
    if (content.length === 0) return [];
    return [{
      type: "assistant",
      message: { role: "assistant", content },
    }];
  }

  private handleToolCall(data: JsonObject): Record<string, unknown>[] {
    const rawId = data.callId ?? data.id ?? data.toolCallId;
    const rawName = data.name;
    if (typeof rawId !== "string" || rawId.length === 0) return [];
    if (typeof rawName !== "string" || rawName.length === 0) return [];
    this.noteModel(data);
    if (this.seenCallIds.has(rawId)) return [];
    this.seenCallIds.add(rawId);
    return [{
      type: "assistant",
      message: {
        role: "assistant",
        content: [makeToolUse(rawId, rawName, data.arguments ?? data.input)],
      },
    }];
  }

  private handleToolResult(data: JsonObject): Record<string, unknown>[] {
    const message = data.message;
    if (!isObject(message)) return [];
    const rawId = message.toolCallId ?? message.tool_call_id ?? message.toolUseId ?? message.tool_use_id;
    if (typeof rawId !== "string" || rawId.length === 0) return [];
    const content = normalizeToolResultContent(message.content);
    const isError = message.isError === true || message.is_error === true;
    return [{
      type: "user",
      message: {
        role: "user",
        content: [{
          type: "tool_result",
          tool_use_id: rawId,
          content,
          is_error: isError,
        }],
      },
    }];
  }

  private handleTurnEnd(data: JsonObject, event: JsonObject): Record<string, unknown>[] {
    const kind = readReasonKind(data);
    if (kind === undefined) return [];
    this.noteModel(data);
    const explicit = readUsage(data.usage);
    const turnUsageSeen = explicit !== undefined || this.pendingUsageSeen;
    const turn = explicit ?? this.pendingUsage;
    if (turnUsageSeen) {
      this.totalUsage = {
        input: this.totalUsage.input + turn.input,
        output: this.totalUsage.output + turn.output,
        cacheRead: this.totalUsage.cacheRead + turn.cacheRead,
        cacheWrite: this.totalUsage.cacheWrite + turn.cacheWrite,
      };
      this.totalUsageSeen = true;
    }
    const explicitDuration = readDuration(data);
    const endTime = readEventTime(event);
    const durationMs = explicitDuration ?? (
      this.turnStartedAt !== undefined && endTime !== undefined
        ? Math.max(0, endTime - this.turnStartedAt)
        : 0
    );
    this.totalTurns += 1;
    this.lastReason = kind;
    const modelKey = this.model ?? "native";
    const frame: Record<string, unknown> = {
      type: "result",
      subtype: kind === "completed" ? "success" : kind,
      is_error: kind !== "completed",
      result: this.finalText,
      session_id: this.sessionId,
      duration_ms: durationMs,
      num_turns: 1,
    };
    if (turnUsageSeen) {
      frame.usage = {
        input_tokens: turn.input,
        output_tokens: turn.output,
        cache_read_input_tokens: turn.cacheRead,
        cache_creation_input_tokens: turn.cacheWrite,
      };
    }
    if (this.totalUsageSeen) {
      frame.modelUsage = {
        [modelKey]: {
          inputTokens: this.totalUsage.input,
          outputTokens: this.totalUsage.output,
          cacheReadInputTokens: this.totalUsage.cacheRead,
          costBasis: "unknown",
        },
      };
    }
    this.finalText = "";
    this.pendingUsage = zeroUsage();
    this.pendingUsageSeen = false;
    this.turnStartedAt = undefined;
    this.seenCallIds.clear();
    return [frame];
  }

  private noteModel(value: unknown): void {
    const model = modelFrom(value);
    if (model !== undefined) this.model = model;
  }
}
