import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { NO_KEY_TOKEN, credentialName, resolveRuntime, type Profile } from "./config.js";
import { envKeyRefusal, resolveModelKey } from "./model-keys.js";
import { NATIVE_VERSION, nativeBaseUrl, resolveNativeInstallation } from "./runtime/native-launch.js";
import { safeText } from "./watch-format.js";
import { truncate } from "./text.js";

/**
 * List a server's models and test one model with a single small streamed request.
 *
 * Addresses:
 * - custom: lists at `{root}/v1/models`; tests at `{root}/v1/messages` on the claude-code runtime
 *   and `{root}/v1/chat/completions` on the deepseek-harness runtime, where root is the profile's
 *   baseUrl with a pasted `/v1` or `/v1/messages` ending removed.
 * - opencode-go: lists at `https://opencode.ai/inference/go/v1/models` and tests at the two
 *   addresses the runtimes already use (profiles.ts OPENCODE_GO_URL and native-launch.ts GO_URL).
 * - deepseek: confirmed against the official API documentation (fetched 2026-12-29):
 *   - model list: `GET https://api.deepseek.com/models` — the docs page
 *     https://api-docs.deepseek.com/api/list-models documents `GET /models`, and the docs' API
 *     base URL is `https://api.deepseek.com` (https://api-docs.deepseek.com/).
 *   - chat completions: `POST https://api.deepseek.com/chat/completions` — the curl example on
 *     https://api-docs.deepseek.com/.
 * - anthropic: lists nothing ("type a model name"); its test runs `claude auth status` only.
 *
 * The key is never shown: every message is one line, cleaned of control characters, capped at
 * 200 characters, and the key is replaced by `***` even when a server echoes it (raw, URL-encoded
 * or JSON-escaped).
 */

/** A model not yet saved: the profile being configured, plus an optionally typed key. */
export interface ModelDraft { profile: Profile; key?: string }

/** One entry of a server's model list. */
export interface ListedModel {
  id: string;
  /** Display name, when the server gives one that differs from the id. */
  name?: string;
  canonicalId?: string;
  /** Release time in seconds since 1970. */
  released?: number;
  /** What the server says the model can do; undefined when it does not say. */
  chat?: boolean;
  tools?: boolean;
  /** Listed for Claude-style `/v1/messages` requests; undefined when the server does not say. */
  messagesApi?: boolean;
  contextWindow?: number;
  maxOutputTokens?: number;
}

export type ModelListResult = { ok: true; models: ListedModel[] } | { ok: false; message: string };

/**
 * The parts of a model test, in order. "installed" is the runtime check on the deepseek-harness
 * runtime and the Claude login check on the anthropic backend.
 */
export type TestStep = "installed" | "reachable" | "key" | "model" | "stream" | "tools";

export interface ModelTestResult {
  /** Only the steps that ran, in order; the first failed step is the last (a failed "tools" may follow an ok "stream"). */
  steps: { step: TestStep; ok: boolean; detail?: string }[];
  /** Milliseconds from the request until the first streamed output, when the server streamed. */
  firstOutputMs?: number;
}

export interface CheckOptions {
  env?: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
  signal?: AbortSignal;
  /** Claude login check; the default runs `claude auth status`. The signal aborts the child. */
  claudeStatus?: (signal?: AbortSignal) => Promise<boolean>;
  /** List address to use instead of the default one; refused when it is not on the profile's own origin. */
  listUrl?: string;
  /** List without a key, for a public list: no Authorization header is sent. */
  anonymous?: boolean;
}

const LIST_TIMEOUT_MS = 15_000;
const TEST_TIMEOUT_MS = 60_000;
const CLAUDE_STATUS_TIMEOUT_MS = 10_000;
/** Cap on response bodies and streams read from a server. */
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_MODELS = 1000;
const MAX_ID_CHARS = 200;
const MESSAGE_CHARS = 200;
const SNIPPET_BYTES = 2000;

// The Claude-runtime OpenCode Go base (profiles.ts OPENCODE_GO_URL) and the native-runtime
// OpenAI base (native-launch.ts GO_URL); the list address is the plan's.
const OPENCODE_GO_MESSAGES = "https://opencode.ai/inference/go/anthropic/v1/messages";
const OPENCODE_GO_CHAT = "https://opencode.ai/inference/go/openai/v1/chat/completions";
const OPENCODE_GO_MODELS = "https://opencode.ai/inference/go/v1/models";

// DeepSeek official API, confirmed against the docs pages cited in the file header.
const DEEPSEEK_BASE = "https://api.deepseek.com";
const DEEPSEEK_CHAT = `${DEEPSEEK_BASE}/chat/completions`;
const DEEPSEEK_MODELS = `${DEEPSEEK_BASE}/models`;

const INSTALL_COMMAND =
  'npm install --prefix "${HARNESS_HOME:-$HOME/.harness}/native-runtime" --no-audit --no-fund node@24.22.3 @deepseek-ai/dsh@' +
  NATIVE_VERSION;

const TOOL_NAME = "report_ready";
const MAX_TEST_TOKENS = 256;
const TEST_PROMPT = "Call the report_ready tool with ok set to true. Do not write anything else.";

/** One line, control characters removed, whitespace collapsed. */
function oneLine(text: string): string {
  return safeText(text).replace(/\s+/g, " ").trim();
}

/** Replace the key wherever it appears: raw, URL-encoded or JSON-escaped. */
function redactKey(text: string, key: string | undefined): string {
  if (key === undefined || key === "" || key === NO_KEY_TOKEN) return text;
  const variants = [key, JSON.stringify(key).slice(1, -1)];
  try {
    variants.push(encodeURIComponent(key));
  } catch {
    // A key with a lone surrogate has no URL-encoded form.
  }
  let out = text;
  for (const variant of variants) {
    if (variant !== "" && out.includes(variant)) out = out.split(variant).join("***");
  }
  return out;
}

/** The one-line, key-free, at-most-200-character form of every message shown. */
function message(text: string, key?: string): string {
  return truncate(redactKey(oneLine(text), key), MESSAGE_CHARS);
}

/**
 * Resolve the draft's key: the typed key when not empty, else the saved store or an allowed
 * environment variable (`envKeyAllowed`). A
 * damaged model-keys.json (BAD_KEYS) is reported as `error`, never thrown, so neither listModels
 * nor testModel rejects because of it.
 */
function resolveDraftKey(draft: ModelDraft, env: NodeJS.ProcessEnv): { key?: string; error?: string } {
  if (draft.key) return { key: draft.key };
  try {
    return { key: resolveModelKey(draft.profile, env) };
  } catch (e) {
    // The store error names the file only; it never carries a key value, so no redaction is needed.
    return { error: message(e instanceof Error ? e.message : String(e)) };
  }
}

/** Why there is no key to send: the variable may not go to this server, or there is none at all. */
function noKeyText(profile: Profile, cred: string, env: NodeJS.ProcessEnv): string {
  const refusal = envKeyRefusal(profile, env);
  return refusal !== undefined
    ? `${refusal}. Save the key for this address.`
    : `No key for this server: save one or set ${cred}.`;
}

function networkText(e: unknown): string {
  const err = e as { message?: string; code?: string | number; cause?: { code?: string | number } } | undefined;
  const code = err?.cause?.code ?? err?.code;
  const text =
    typeof code === "string" && code !== ""
      ? `${err?.message ?? "request failed"} (${code})`
      : err?.message ?? String(e);
  return `Could not reach the server: ${text}`;
}

function findErrorMessage(obj: Record<string, unknown> | undefined): string | undefined {
  const err = obj?.error;
  if (typeof err === "string" && err !== "") return err;
  if (typeof err === "object" && err !== null) {
    const record = err as Record<string, unknown>;
    const m = record.message;
    if (typeof m === "string" && m !== "") return m;
    const t = record.type;
    if (typeof t === "string" && t !== "") return t;
  }
  const m = obj?.message;
  if (typeof m === "string" && m !== "") return m;
  return undefined;
}

function errorText(obj: Record<string, unknown> | undefined): string {
  return findErrorMessage(obj) ?? "the server reported an error";
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseJsonBody(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** The error message a JSON body carries; undefined when it is empty, not JSON, or has none. */
function bodyErrorMessage(text: string): string | undefined {
  const trimmed = text.trim();
  if (trimmed === "") return undefined;
  const parsed = parseJsonBody(trimmed);
  return isPlainObject(parsed) ? findErrorMessage(parsed) : undefined;
}

/** What a non-2xx body shows: its JSON error message when it parses, else the cleaned text. */
function bodyShown(text: string): string {
  const trimmed = text.trim();
  if (trimmed === "") return "";
  const parsed = parseJsonBody(trimmed);
  return isPlainObject(parsed) ? errorText(parsed) : trimmed;
}

/** A server's model list entry, checked: id required, limits positive integers only. */
const CONTEXT_FIELDS = ["context_length", "max_model_len", "context_window", "max_input_tokens"];
const OUTPUT_FIELDS = ["max_output_tokens", "max_completion_tokens"];

function positiveInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined;
}

/**
 * Read `{data: [...]}` or `{models: [...]}` (entry `id`, else `name`); skip entries without a
 * usable id, remove duplicates, cap ids and the list size. Undefined means "no model list".
 */
function parseModelList(raw: unknown, key: string | undefined): ListedModel[] | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const entries = Array.isArray(obj.data) ? obj.data : Array.isArray(obj.models) ? obj.models : undefined;
  if (entries === undefined) return undefined;
  const seen = new Set<string>();
  const models: ListedModel[] = [];
  for (const entry of entries) {
    if (models.length >= MAX_MODELS) break;
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) continue;
    const record = entry as Record<string, unknown>;
    const rawId = typeof record.id === "string" && record.id !== "" ? record.id
      : typeof record.name === "string" && record.name !== "" ? record.name
        : undefined;
    if (rawId === undefined) continue;
    const clean = (text: string): string => redactKey(safeText(text).trim(), key).slice(0, MAX_ID_CHARS);
    const id = clean(rawId);
    if (id === "" || seen.has(id)) continue;
    seen.add(id);
    const model: ListedModel = { id, ...modelDetails(record, id, clean) };
    for (const field of CONTEXT_FIELDS) {
      const value = positiveInt(record[field]);
      if (value !== undefined) { model.contextWindow = value; break; }
    }
    if (model.contextWindow === undefined && isRecord(record.limit)) {
      const value = positiveInt(record.limit.context);
      if (value !== undefined) model.contextWindow = value;
    }
    for (const field of OUTPUT_FIELDS) {
      const value = positiveInt(record[field]);
      if (value !== undefined) { model.maxOutputTokens = value; break; }
    }
    models.push(model);
  }
  return models;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Display name, release date and abilities, from the fields the known providers use. Absent means "not said". */
function modelDetails(record: Record<string, unknown>, id: string, clean: (text: string) => string): Partial<ListedModel> {
  const details: Partial<ListedModel> = {};
  const text = (value: unknown): string | undefined =>
    typeof value === "string" && clean(value) !== "" ? clean(value) : undefined;
  const name = text(record.name) ?? text(record.display_name);
  if (name !== undefined && name !== id) details.name = name;
  const canonical = text(record.canonical_id) ?? text(record.canonical_slug);
  if (canonical !== undefined && canonical !== id) details.canonicalId = canonical;
  const day = typeof record.release_date === "string" ? Date.parse(record.release_date) / 1000 : undefined;
  const released = positiveInt(record.released) ?? positiveInt(day) ?? positiveInt(record.created);
  if (released !== undefined) details.released = released;
  const outputs = isRecord(record.architecture) ? record.architecture.output_modalities : undefined;
  // Anthropic's format marks every entry with the type "model", which says nothing about its use.
  if (typeof record.type === "string" && record.type !== "model") details.chat = record.type === "chat" || record.type === "language";
  else if (Array.isArray(outputs)) details.chat = outputs.includes("text");
  const ability = isRecord(record.capabilities) ? record.capabilities.tools : undefined;
  if (isRecord(ability) && typeof ability.supported === "boolean") {
    details.tools = ability.supported;
  } else if (Array.isArray(record.supported_parameters) || Array.isArray(record.tags)) {
    const listed = [record.supported_parameters, record.tags].flatMap((v) => (Array.isArray(v) ? v : []));
    details.tools = listed.includes("tools") || listed.includes("tool-use");
  }
  if (isRecord(record.api)) details.messagesApi = Object.hasOwn(record.api, "messages");
  return details;
}

/**
 * Read a response body up to `limit` bytes. `cut` is true when the body is larger than the limit;
 * the bytes read so far (up to the limit) are still returned, so a caller can show their first
 * part instead of nothing.
 */
async function readBodyLimited(res: Response, limit: number): Promise<{ text: string; cut: boolean }> {
  if (!res.body) {
    const text = await res.text();
    return { text, cut: Buffer.byteLength(text) > limit };
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let kept = 0;
  let cut = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = value as Uint8Array;
      if (kept + chunk.byteLength > limit) {
        // Keep the part of this chunk that fits, then stop: the body is larger than the limit.
        const room = limit - kept;
        if (room > 0) chunks.push(chunk.slice(0, room));
        kept += room;
        cut = true;
        await reader.cancel().catch(() => undefined);
        break;
      }
      chunks.push(chunk);
      kept += chunk.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(kept);
  let at = 0;
  for (const chunk of chunks) {
    merged.set(chunk, at);
    at += chunk.byteLength;
  }
  return { text: new TextDecoder("utf-8").decode(merged), cut };
}

/** The first part of an error body for a message, with `cut` when it was truncated. */
async function readSnippet(res: Response): Promise<{ text: string; cut: boolean }> {
  try {
    return await readBodyLimited(res, SNIPPET_BYTES);
  } catch {
    return { text: "", cut: false };
  }
}

/** The profile's server root: trailing slashes and a pasted /v1 or /v1/messages ending removed. */
function customRoot(baseUrl: string): string {
  let root = baseUrl.replace(/\/+$/, "");
  if (root.endsWith("/v1/messages")) root = root.slice(0, -"/v1/messages".length);
  return nativeBaseUrl(root);
}

function listUrl(profile: Profile): string | undefined {
  if (profile.backend === "opencode-go") return OPENCODE_GO_MODELS;
  if (profile.backend === "deepseek") return DEEPSEEK_MODELS;
  if (profile.backend === "custom" && profile.baseUrl) return `${customRoot(profile.baseUrl)}/models`;
  return undefined;
}

function sameOrigin(a: string, b: string): boolean {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

function testTarget(profile: Profile): { url: string; api: "anthropic" | "openai" } | undefined {
  const runtime = resolveRuntime(profile);
  if (profile.backend === "opencode-go") {
    return runtime === "deepseek-harness"
      ? { url: OPENCODE_GO_CHAT, api: "openai" }
      : { url: OPENCODE_GO_MESSAGES, api: "anthropic" };
  }
  if (profile.backend === "deepseek") return { url: DEEPSEEK_CHAT, api: "openai" };
  if (profile.backend === "custom" && profile.baseUrl) {
    const root = customRoot(profile.baseUrl);
    return runtime === "deepseek-harness"
      ? { url: `${root}/chat/completions`, api: "openai" }
      : { url: `${root}/messages`, api: "anthropic" };
  }
  return undefined;
}

function toolParameters(): Record<string, unknown> {
  return {
    type: "object",
    properties: { ok: { type: "boolean", description: "True when everything is ready." } },
    required: ["ok"],
  };
}

/** The one small test request: one tool, streaming, at most 256 output tokens, no thinking settings. */
function requestBody(api: "anthropic" | "openai", model: string): Record<string, unknown> {
  const base = { model, max_tokens: MAX_TEST_TOKENS, stream: true };
  if (api === "anthropic") {
    return {
      ...base,
      tools: [{ name: TOOL_NAME, description: "Call this tool as soon as you are ready.", input_schema: toolParameters() }],
      messages: [{ role: "user", content: TEST_PROMPT }],
    };
  }
  return {
    ...base,
    tools: [{
      type: "function",
      function: { name: TOOL_NAME, description: "Call this tool as soon as you are ready.", parameters: toolParameters() },
    }],
    messages: [{ role: "user", content: TEST_PROMPT }],
  };
}

function requestHeaders(api: "anthropic" | "openai", key: string): Record<string, string> {
  return {
    Authorization: `Bearer ${key}`,
    "content-type": "application/json",
    accept: "text/event-stream",
    // The same header the claude-code runtime sends with ANTHROPIC_AUTH_TOKEN, plus the version.
    ...(api === "anthropic" ? { "anthropic-version": "2023-06-01" } : {}),
  };
}

export interface SseEvent { event: string; data: string }

/** Cap on the total bytes one SSE stream may contribute to a test. */
export const MAX_SSE_BYTES = 2 * 1024 * 1024;

/**
 * A minimal server-sent-events reader: handles chunks split at any byte (including multi-byte
 * UTF-8 characters and CRLF pairs split across chunks), ignores comments, joins multi-line data,
 * and caps the total bytes read at 2 MB (`overLimit` then stays true and no further bytes are
 * accepted). Push body chunks; complete events come out of `push()`; `finish()` flushes a trailing
 * event that has no final blank line.
 */
export class SseReader {
  /** True once the 2 MB cap is reached; no further bytes are accepted. */
  overLimit = false;
  private buf = "";
  private eventName = "";
  private dataLines: string[] = [];
  private bytesRead = 0;
  private decoder = new TextDecoder("utf-8");

  push(chunk: Uint8Array): SseEvent[] {
    if (this.overLimit) return [];
    this.bytesRead += chunk.byteLength;
    if (this.bytesRead > MAX_SSE_BYTES) {
      this.overLimit = true;
      return [];
    }
    return this.consume(this.decoder.decode(chunk, { stream: true }));
  }

  finish(): SseEvent[] {
    const events = this.consume(this.decoder.decode());
    if (this.buf !== "") {
      const event = this.line(this.buf);
      this.buf = "";
      if (event) events.push(event);
    }
    if (this.dataLines.length > 0) {
      events.push({ event: this.eventName || "message", data: this.dataLines.join("\n") });
      this.eventName = "";
      this.dataLines = [];
    }
    return events;
  }

  private consume(text: string): SseEvent[] {
    this.buf += text;
    const events: SseEvent[] = [];
    for (;;) {
      const nl = this.buf.indexOf("\n");
      const cr = this.buf.indexOf("\r");
      if (nl === -1 && cr === -1) break;
      let line: string;
      let rest: string;
      if (cr !== -1 && (nl === -1 || cr < nl)) {
        if (cr === this.buf.length - 1) break; // a trailing CR may start a CRLF pair
        if (this.buf[cr + 1] === "\n") {
          line = this.buf.slice(0, cr);
          rest = this.buf.slice(cr + 2);
        } else {
          line = this.buf.slice(0, cr);
          rest = this.buf.slice(cr + 1);
        }
      } else {
        line = this.buf.slice(0, nl);
        rest = this.buf.slice(nl + 1);
      }
      const event = this.line(line);
      if (event) events.push(event);
      this.buf = rest;
    }
    return events;
  }

  private line(text: string): SseEvent | null {
    if (text === "") {
      if (this.dataLines.length > 0) {
        const event = { event: this.eventName || "message", data: this.dataLines.join("\n") };
        this.eventName = "";
        this.dataLines = [];
        return event;
      }
      this.eventName = "";
      return null;
    }
    if (text.startsWith(":")) return null; // comment / keep-alive
    const colon = text.indexOf(":");
    const field = colon === -1 ? text : text.slice(0, colon);
    let value = colon === -1 ? "" : text.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "data") this.dataLines.push(value);
    else if (field === "event") this.eventName = value;
    return null;
  }
}

interface EventInfo { toolCall?: boolean; error?: string; output?: boolean }

/** True when an OpenAI delta field carries model output (non-empty string or array). */
function nonEmptyOutput(value: unknown): boolean {
  if (typeof value === "string") return value !== "";
  if (Array.isArray(value)) return value.length > 0;
  return value !== undefined && value !== null;
}

/**
 * Classify one SSE event: an Anthropic `error` event, an OpenAI `error` chunk, a tool call, or
 * model output. Output is a Anthropic `content_block_start`/`content_block_delta`, or an OpenAI
 * chunk whose delta has non-empty content, reasoning_content, reasoning or tool_calls. A
 * `message_start`, a ping or `[DONE]` is not output.
 */
function eventInfo(ev: SseEvent): EventInfo {
  let parsed: unknown;
  try {
    parsed = JSON.parse(ev.data);
  } catch {
    parsed = undefined;
  }
  const obj = isPlainObject(parsed) ? parsed : undefined;
  // Some servers send `error: null` or `tool_call: null` in every normal chunk.
  if (ev.event === "error" || obj?.type === "error" || Boolean(obj?.error)) {
    return { error: errorText(obj) };
  }
  if (obj?.type === "content_block_start") {
    const block = obj?.content_block;
    const toolUse =
      typeof block === "object" && block !== null && (block as Record<string, unknown>).type === "tool_use";
    return toolUse ? { toolCall: true, output: true } : { output: true };
  }
  if (obj?.type === "content_block_delta") return { output: true };
  const choices = obj?.choices;
  if (Array.isArray(choices)) {
    for (const choice of choices) {
      if (typeof choice !== "object" || choice === null) continue;
      const delta = (choice as Record<string, unknown>).delta;
      if (typeof delta !== "object" || delta === null) continue;
      const calls = (delta as Record<string, unknown>).tool_calls;
      if (Array.isArray(calls) && calls.length > 0) return { toolCall: true, output: true };
      if (nonEmptyOutput((delta as Record<string, unknown>).tool_call)) return { toolCall: true, output: true };
      if (
        nonEmptyOutput((delta as Record<string, unknown>).content) ||
        nonEmptyOutput((delta as Record<string, unknown>).reasoning_content) ||
        nonEmptyOutput((delta as Record<string, unknown>).reasoning)
      ) {
        return { output: true };
      }
    }
  }
  return {};
}

/** Run `claude auth status` (env HARNESS_CLAUDE_BIN, no shell); true on exit code 0. Aborting kills it. */
function defaultClaudeStatus(env: NodeJS.ProcessEnv): (signal?: AbortSignal) => Promise<boolean> {
  const bin = env.HARNESS_CLAUDE_BIN ?? "claude";
  return async (signal) => {
    const aborted = (): boolean => signal?.aborted === true;
    try {
      if (aborted()) throw new DOMException("The operation was aborted.", "AbortError");
      await new Promise<void>((resolve, reject) => {
        execFile(bin, ["auth", "status"], { shell: false, env, signal }, (error) => {
          if (error) reject(error);
          else resolve();
        });
      });
      return true;
    } catch (e) {
      if (aborted() || (e as { name?: string }).name === "AbortError") throw e;
      const err = e as NodeJS.ErrnoException;
      if (err.code === "ENOENT" || err.code === "EACCES") {
        throw new Error(`Claude binary '${bin}' was not found or is not executable. Set HARNESS_CLAUDE_BIN to its path.`);
      }
      return false;
    }
  };
}

function installedDetail(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  if (msg.includes("not installed")) return message(`DeepSeek runtime is not installed. ${INSTALL_COMMAND}`);
  return message(`${msg} (see docs/NATIVE_RUNTIME.md)`);
}

type Limited<T> =
  | { kind: "work"; value: T }
  | { kind: "error"; error: unknown }
  | { kind: "timeout" }
  | { kind: "cancelled" };

/**
 * Run `work` under a timeout and the caller's signal: whichever settles first wins, so an
 * injected fetch that ignores the signal still cannot hang past the timeout.
 */
async function withLimits<T>(
  work: () => Promise<T>,
  ctrl: AbortController,
  callerSignal: AbortSignal | undefined,
  ms: number,
  state: { timedOut: boolean },
): Promise<Limited<T>> {
  let timer: NodeJS.Timeout | undefined;
  const wrapped = work().then(
    (value): Limited<T> => ({ kind: "work", value }),
    (error): Limited<T> => ({ kind: "error", error }),
  );
  const timeout = new Promise<Limited<T>>((resolve) => {
    timer = setTimeout(() => {
      state.timedOut = true;
      ctrl.abort();
      resolve({ kind: "timeout" });
    }, ms);
  });
  const racers: Promise<Limited<T>>[] = [wrapped, timeout];
  let onAbort: (() => void) | undefined;
  if (callerSignal !== undefined) {
    racers.push(
      new Promise<Limited<T>>((resolve) => {
        if (callerSignal.aborted) {
          resolve({ kind: "cancelled" });
          return;
        }
        onAbort = () => resolve({ kind: "cancelled" });
        callerSignal.addEventListener("abort", onAbort, { once: true });
      }),
    );
  }
  try {
    return await Promise.race(racers);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    // Never leave the abort listener attached to the caller's signal.
    if (callerSignal !== undefined && onAbort !== undefined) {
      callerSignal.removeEventListener("abort", onAbort);
    }
  }
}

/** List the server's models. 15 s timeout, combined with the caller's signal. */
export async function listModels(draft: ModelDraft, o: CheckOptions = {}): Promise<ModelListResult> {
  const env = o.env ?? process.env;
  const fetchImpl = o.fetch ?? globalThis.fetch;
  const { profile } = draft;
  if (profile.backend === "anthropic") return { ok: false, message: "type a model name" };
  const own = listUrl(profile);
  if (own === undefined) return { ok: false, message: "This profile has no server address." };
  const url = o.listUrl ?? own;
  // The key goes with the request, so a list address may never point at another server.
  if (!sameOrigin(url, own)) {
    return { ok: false, message: "The model list address is not on the provider's own server." };
  }
  const resolved = resolveDraftKey(draft, env);
  if (resolved.error !== undefined) return { ok: false, message: resolved.error };
  const key = resolved.key;
  const cred = credentialName(profile);
  if (cred !== undefined && !key && !o.anonymous) {
    return { ok: false, message: message(noKeyText(profile, cred, env)) };
  }
  const sendKey = key ?? NO_KEY_TOKEN;
  const ctrl = new AbortController();
  const state = { timedOut: false };

  const work = async (): Promise<ModelListResult> => {
    const signal = o.signal ? AbortSignal.any([ctrl.signal, o.signal]) : ctrl.signal;
    const res = await fetchImpl(url, {
      method: "GET",
      headers: { ...(o.anonymous ? {} : { Authorization: `Bearer ${sendKey}` }), Accept: "application/json" },
      redirect: "error",
      signal,
    });
    const body = await readBodyLimited(res, MAX_BODY_BYTES);
    if (!res.ok) {
      if (body.cut) {
        return { ok: false, message: message(`The server responded with HTTP ${res.status} and a body larger than 2 MB.`, sendKey) };
      }
      const shown = bodyShown(body.text);
      return { ok: false, message: message(`The server responded with HTTP ${res.status}${shown ? `: ${shown}` : ""}.`, sendKey) };
    }
    if (body.cut) return { ok: false, message: "The server sent a response larger than 2 MB." };
    let raw: unknown;
    try {
      raw = JSON.parse(body.text);
    } catch {
      return { ok: false, message: "the server did not send a model list" };
    }
    const models = parseModelList(raw, sendKey);
    if (models === undefined) return { ok: false, message: "the server did not send a model list" };
    return { ok: true, models };
  };

  const outcome = await withLimits(work, ctrl, o.signal, LIST_TIMEOUT_MS, state);
  if (outcome.kind === "work") return outcome.value;
  if (outcome.kind === "timeout" || state.timedOut) {
    return { ok: false, message: `timed out after ${LIST_TIMEOUT_MS / 1000} seconds` };
  }
  if (outcome.kind === "cancelled" || o.signal?.aborted) return { ok: false, message: "cancelled" };
  if (outcome.kind === "error") {
    return { ok: false, message: message(networkText(outcome.error), sendKey) };
  }
  return { ok: false, message: "cancelled" };
}

/**
 * Test one model: the runtime check (deepseek-harness), then one small streamed request that asks
 * for a single tool call. 60 s timeout, combined with the caller's signal. The anthropic backend
 * checks the Claude login only and sends nothing.
 */
export async function testModel(draft: ModelDraft, o: CheckOptions = {}): Promise<ModelTestResult> {
  const env = o.env ?? process.env;
  const fetchImpl = o.fetch ?? globalThis.fetch;
  const { profile } = draft;
  const steps: ModelTestResult["steps"] = [];

  if (profile.backend === "anthropic") {
    const status = o.claudeStatus ?? defaultClaudeStatus(env);
    const ctrl = new AbortController();
    const state = { timedOut: false };
    const work = async (): Promise<boolean> => {
      const signal = o.signal ? AbortSignal.any([ctrl.signal, o.signal]) : ctrl.signal;
      if (signal.aborted) throw new DOMException("The operation was aborted.", "AbortError");
      return status(signal);
    };
    const outcome = await withLimits(work, ctrl, o.signal, CLAUDE_STATUS_TIMEOUT_MS, state);
    if (outcome.kind === "work" && !state.timedOut && !o.signal?.aborted) {
      const loggedIn = outcome.value;
      steps.push({
        step: "installed",
        ok: loggedIn,
        detail: loggedIn ? "claude auth status: logged in" : "claude auth status failed: not logged in",
      });
    } else if (outcome.kind === "timeout" || state.timedOut) {
      steps.push({
        step: "installed",
        ok: false,
        detail: `timed out after ${CLAUDE_STATUS_TIMEOUT_MS / 1000} seconds`,
      });
    } else if (outcome.kind === "cancelled" || o.signal?.aborted) {
      steps.push({ step: "installed", ok: false, detail: "cancelled" });
    } else if (outcome.kind === "error") {
      const e = outcome.error;
      steps.push({ step: "installed", ok: false, detail: message(e instanceof Error ? e.message : String(e)) });
    }
    return { steps };
  }

  if (resolveRuntime(profile) === "deepseek-harness") {
    try {
      resolveNativeInstallation(env);
      steps.push({ step: "installed", ok: true });
    } catch (e) {
      steps.push({ step: "installed", ok: false, detail: installedDetail(e) });
      return { steps };
    }
  }

  const target = testTarget(profile);
  if (target === undefined) {
    steps.push({ step: "reachable", ok: false, detail: "This profile has no server address." });
    return { steps };
  }

  const resolved = resolveDraftKey(draft, env);
  if (resolved.error !== undefined) {
    steps.push({ step: "key", ok: false, detail: resolved.error });
    return { steps };
  }
  const key = resolved.key;
  const cred = credentialName(profile);
  if (cred !== undefined && !key) {
    steps.push({ step: "key", ok: false, detail: message(noKeyText(profile, cred, env)) });
    return { steps };
  }
  const sendKey = key ?? NO_KEY_TOKEN;
  // Length of the real secret (not the NO_KEY_TOKEN placeholder), for dropping a cut snippet tail.
  const secretLen = key !== undefined && key !== NO_KEY_TOKEN ? key.length : 0;

  const ctrl = new AbortController();
  const state = { timedOut: false };
  let currentStep: TestStep = "reachable";
  let firstOutputMs: number | undefined;
  const startedAt = Date.now();

  const work = async (): Promise<ModelTestResult> => {
    const signal = o.signal ? AbortSignal.any([ctrl.signal, o.signal]) : ctrl.signal;
    const res = await fetchImpl(target.url, {
      method: "POST",
      headers: {
        ...requestHeaders(target.api, sendKey),
        // OpenCode Go refuses a request without a session id (HTTP 400 MissingSessionID).
        ...(profile.backend === "opencode-go" ? { "x-opencode-session": randomUUID() } : {}),
      },
      body: JSON.stringify(requestBody(target.api, profile.model)),
      redirect: "error",
      signal,
    });
    if (!res.ok) {
      const snippet = await readSnippet(res);
      let snippetText = snippet.text;
      // A key cut at the snippet edge would show part of it: drop the tail before redacting.
      if (snippet.cut && secretLen > 0) {
        snippetText = snippetText.slice(0, Math.max(0, snippetText.length - secretLen));
      }
      const shown = bodyShown(snippetText);
      steps.push({ step: "reachable", ok: true });
      if (res.status === 401 || res.status === 403) {
        steps.push({ step: "key", ok: false, detail: message(`The server rejected the key (HTTP ${res.status})${shown ? `: ${shown}` : ""}`, sendKey) });
        return { steps };
      }
      steps.push({ step: "key", ok: true });
      if (res.status === 404) {
        const base = `HTTP 404: the server has no model '${profile.model}', or the address is wrong`;
        const found = bodyErrorMessage(snippetText);
        steps.push({ step: "model", ok: false, detail: message(found ? `${base}: ${found}` : base, sendKey) });
      } else {
        steps.push({ step: "model", ok: false, detail: message(`HTTP ${res.status}${shown ? `: ${shown}` : ""}`, sendKey) });
      }
      return { steps };
    }
    steps.push({ step: "reachable", ok: true }, { step: "key", ok: true }, { step: "model", ok: true });
    if (!res.body) {
      steps.push({ step: "stream", ok: false, detail: "The server sent no response body." });
      return { steps };
    }
    currentStep = "stream";
    const reader = res.body.getReader();
    const sse = new SseReader();
    let toolCall = false;
    let streamError: string | undefined;
    let sawOutput = false;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        for (const ev of sse.push(value as Uint8Array)) {
          const info = eventInfo(ev);
          if (info.output) {
            sawOutput = true;
            // Time to first output is measured at the first event that carries output, not at the
            // first bytes (which may be a message_start or a ping).
            if (firstOutputMs === undefined) firstOutputMs = Date.now() - startedAt;
          }
          if (info.error !== undefined) {
            streamError = info.error;
            break;
          }
          if (info.toolCall) toolCall = true;
        }
        if (streamError !== undefined || sse.overLimit) break;
      }
      for (const ev of sse.finish()) {
        const info = eventInfo(ev);
        if (info.output) {
          sawOutput = true;
          if (firstOutputMs === undefined) firstOutputMs = Date.now() - startedAt;
        }
        if (info.error !== undefined && streamError === undefined) streamError = info.error;
        if (info.toolCall) toolCall = true;
      }
    } finally {
      await reader.cancel().catch(() => undefined);
    }
    if (sse.overLimit) {
      steps.push({ step: "stream", ok: false, detail: "The server stream exceeded 2 MB." });
      return { steps };
    }
    if (streamError !== undefined) {
      steps.push({ step: "stream", ok: false, detail: message(`The stream reported an error: ${streamError}`, sendKey) });
      return { steps };
    }
    if (!sawOutput) {
      steps.push({ step: "stream", ok: false, detail: "The stream ended without output." });
      return { steps };
    }
    steps.push({ step: "stream", ok: true });
    steps.push(
      toolCall
        ? { step: "tools", ok: true }
        : { step: "tools", ok: false, detail: "The reply contained no tool call (the model answered with text or thinking only)." },
    );
    return { steps, ...(firstOutputMs !== undefined ? { firstOutputMs } : {}) };
  };

  const outcome = await withLimits(work, ctrl, o.signal, TEST_TIMEOUT_MS, state);
  if (outcome.kind === "work") return outcome.value;
  const withResult = (step: TestStep, detail: string): ModelTestResult => ({
    steps: [...steps, { step, ok: false, detail }],
    ...(firstOutputMs !== undefined ? { firstOutputMs } : {}),
  });
  if (outcome.kind === "timeout" || state.timedOut) {
    return withResult(currentStep, `timed out after ${TEST_TIMEOUT_MS / 1000} seconds`);
  }
  if (outcome.kind === "cancelled" || o.signal?.aborted) return withResult(currentStep, "cancelled");
  if (outcome.kind === "error") {
    return withResult(currentStep, message(networkText(outcome.error), sendKey));
  }
  return withResult(currentStep, "cancelled");
}