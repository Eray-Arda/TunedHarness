import { describe, it, expect, afterEach, vi } from "vitest";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listModels, testModel, SseReader, type SseEvent } from "../src/model-check.js";
import { NO_KEY_TOKEN, type Profile } from "../src/config.js";
import { NATIVE_VERSION } from "../src/runtime/native-launch.js";

let dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function tmpHome(): string {
  const dir = mkdtempSync(join(tmpdir(), "harness-model-check-"));
  dirs.push(dir);
  return dir;
}

/** An env whose saved-key store is empty, so only draft keys or NO_KEY_TOKEN are used. */
function homeEnv(): NodeJS.ProcessEnv {
  return { HARNESS_HOME: tmpHome() };
}

const customProfile = (baseUrl: string): Profile => ({ backend: "custom", model: "test-model", baseUrl });

interface Call { url: string; init: Record<string, unknown> }

function capturingFetch(
  handler: (call: Call) => Response | Promise<Response>,
): { fetch: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const f = async (input: unknown, init?: unknown): Promise<Response> => {
    const url =
      typeof input === "string" ? input
        : input instanceof URL ? input.href
          : String((input as { url?: string })?.url ?? input);
    const call: Call = { url, init: (init ?? {}) as Record<string, unknown> };
    calls.push(call);
    return handler(call);
  };
  return { fetch: f as unknown as typeof fetch, calls };
}

const neverFetch = (() => new Promise<Response>(() => {})) as unknown as typeof fetch;

const headersOf = (call: Call | undefined): Record<string, string> =>
  (call?.init.headers ?? {}) as Record<string, string>;

/** A local server that only answers if listening on 127.0.0.1 is permitted. */
async function tryListen(): Promise<boolean> {
  const server = createServer();
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    server.close();
    return true;
  } catch {
    return false;
  }
}

const localListenOk = await tryListen();

const ANTHROPIC_TOOL_USE_STREAM = [
  'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1"}}\n\n',
  'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"tu_1","name":"report_ready","input":{}}}\n\n',
  'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"ok\\": true}"}}\n\n',
  'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
  'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"}}\n\n',
  'event: message_stop\ndata: {"type":"message_stop"}\n\n',
].join("");

describe("listModels", () => {
  it("reads ids and context_length or max_model_len", async () => {
    const env = homeEnv();
    const { fetch, calls } = capturingFetch(async () =>
      new Response(
        JSON.stringify({
          data: [
            { id: "alpha", context_length: 524288, max_output_tokens: 65536 },
            { name: "beta", max_model_len: 131072 },
            { id: "   ", context_length: 10 },
            { context_length: 5 },
            { id: "alpha", context_length: 999 },
          ],
        }),
        { status: 200 },
      ));
    const r = await listModels({ profile: customProfile("https://example.invalid") }, { fetch, env });
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.models).toEqual([
        { id: "alpha", contextWindow: 524288, maxOutputTokens: 65536 },
        { id: "beta", contextWindow: 131072 },
      ]);
    }
    expect(calls[0]?.url).toBe("https://example.invalid/v1/models");
  });

  it("returns 'the server did not send a model list' for HTML with status 200", async () => {
    const r = await listModels({ profile: customProfile("https://example.invalid") }, {
      env: homeEnv(),
      fetch: async () => new Response("<html><body><h1>Not found</h1></body></html>", { status: 200 }),
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toBe("the server did not send a model list");
  });

  it("caps the list at 1000 models, ids at 200 characters, bodies at 2 MB, and strips control characters", async () => {
    const env = homeEnv();
    const many = Array.from({ length: 1200 }, (_, i) => ({ id: `m${i}` }));
    const r1 = await listModels({ profile: customProfile("https://example.invalid") }, {
      env,
      fetch: async () => new Response(JSON.stringify({ data: many }), { status: 200 }),
    });
    expect(r1.ok).toBe(true);
    if (r1.ok) expect(r1.models).toHaveLength(1000);

    const dirtyId = `al${String.fromCharCode(0)}pha\u001b[31m`;
    const r2 = await listModels({ profile: customProfile("https://example.invalid") }, {
      env,
      fetch: async () => new Response(JSON.stringify({ data: [{ id: "x".repeat(300) }, { id: dirtyId }] }), { status: 200 }),
    });
    expect(r2.ok).toBe(true);
    if (r2.ok) {
      expect(r2.models[0]?.id).toHaveLength(200);
      expect(r2.models[1]?.id).toBe("alpha");
    }

    const r3 = await listModels({ profile: customProfile("https://example.invalid") }, {
      env,
      fetch: async () => new Response("a".repeat(2 * 1024 * 1024 + 100), { status: 200 }),
    });
    expect(r3.ok).toBe(false);
    if (!r3.ok) expect(r3.message).toContain("2 MB");
  });

  it("sends the key as a Bearer token with redirect: 'error'", async () => {
    const env = homeEnv();
    const { fetch, calls } = capturingFetch(async () => new Response(JSON.stringify({ data: [] }), { status: 200 }));
    const r = await listModels({ profile: customProfile("https://example.invalid"), key: "sk-bearer-1" }, { fetch, env });
    expect(r.ok).toBe(true);
    expect(calls[0]?.init.redirect).toBe("error");
    expect(headersOf(calls[0]).Authorization).toBe("Bearer sk-bearer-1");
    // A server that declares no credential gets the placeholder, like a real helper sends.
    const r2 = await listModels({ profile: customProfile("https://example.invalid") }, { fetch, env });
    expect(r2.ok).toBe(true);
    expect(headersOf(calls[1]).Authorization).toBe(`Bearer ${NO_KEY_TOKEN}`);
  });

  it("never puts the key in a message, even when the server echoes it", async () => {
    const env = homeEnv();
    const plainKey = "sk-leak-9f3k";
    const r1 = await listModels({ profile: customProfile("https://example.invalid"), key: plainKey }, {
      env,
      fetch: async () => new Response(JSON.stringify({ error: { message: `invalid key ${plainKey}` } }), { status: 400 }),
    });
    expect(r1.ok).toBe(false);
    if (!r1.ok) {
      expect(r1.message).not.toContain(plainKey);
      expect(r1.message).toContain("***");
    }

    // A URL-encoded echo of a key with special characters.
    const encodedKey = "sk/leak+9f3k=";
    const encoded = encodeURIComponent(encodedKey);
    const r2 = await listModels({ profile: customProfile("https://example.invalid"), key: encodedKey }, {
      env,
      fetch: async () => new Response(JSON.stringify({ error: { message: `bad token ${encoded}` } }), { status: 401 }),
    });
    expect(r2.ok).toBe(false);
    if (!r2.ok) {
      expect(r2.message).not.toContain(encoded);
      expect(r2.message).not.toContain(encodedKey);
    }

    // A JSON-escaped echo: a key containing a quote appears escaped inside the JSON body.
    const quoteKey = 'sk"q-1';
    const r3 = await testModel({ profile: customProfile("https://example.invalid"), key: quoteKey }, {
      env,
      fetch: async () => new Response(JSON.stringify({ error: { message: `rejected ${quoteKey}` } }), { status: 401 }),
    });
    expect(JSON.stringify(r3)).not.toContain(quoteKey);
    expect(JSON.stringify(r3)).not.toContain('sk\\"q-1');
  });

  it("lists deepseek models from the documented address", async () => {
    const { fetch, calls } = capturingFetch(async () =>
      new Response(
        JSON.stringify({ data: [{ id: "deepseek-flash", context_window: 1048576, max_output_tokens: 393216 }] }),
        { status: 200 },
      ));
    const r = await listModels(
      {
        profile: {
          backend: "deepseek", runtime: "deepseek-harness", model: "deepseek-flash", tokenEnv: "DEEPSEEK_API_KEY",
        },
        key: "sk-ds-1",
      },
      { fetch, env: homeEnv() },
    );
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.models).toEqual([{ id: "deepseek-flash", contextWindow: 1048576, maxOutputTokens: 393216 }]);
    }
    expect(calls[0]?.url).toBe("https://api.deepseek.com/models");
    expect(headersOf(calls[0]).Authorization).toBe("Bearer sk-ds-1");
  });

  it("times out the list after 15 seconds", async () => {
    vi.useFakeTimers();
    try {
      const p = listModels({ profile: customProfile("https://example.invalid"), key: "k" }, {
        fetch: neverFetch,
        env: homeEnv(),
      });
      await vi.advanceTimersByTimeAsync(15_000);
      const r = await p;
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.message).toContain("timed out after 15 seconds");
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports a damaged key store instead of rejecting", async () => {
    const home = tmpHome();
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, "model-keys.json"), "{ not valid json");
    const env = { HARNESS_HOME: home };
    // A custom profile with tokenEnv makes resolveModelKey read the store, which throws BAD_KEYS.
    const profile: Profile = { backend: "custom", model: "m", baseUrl: "https://example.invalid", tokenEnv: "LOCAL_TOKEN" };
    const list = await listModels({ profile }, { env, fetch: neverFetch });
    expect(list.ok).toBe(false);
    if (!list.ok) expect(list.message).toContain("model-keys.json");
    const test = await testModel({ profile }, { env, fetch: neverFetch });
    expect(test.steps.at(-1)?.step).toBe("key");
    expect(test.steps.at(-1)?.ok).toBe(false);
    expect(test.steps.at(-1)?.detail).toContain("model-keys.json");
  });
});

describe("listModels details", () => {
  const listOf = async (data: unknown[]) => {
    const { fetch } = capturingFetch(() => new Response(JSON.stringify({ data })));
    const r = await listModels({ profile: customProfile("http://host.test") }, { env: homeEnv(), fetch });
    if (!r.ok) throw new Error(r.message);
    return r.models;
  };

  it("reads names, release dates and what a model can do", async () => {
    expect(await listOf([
      {
        id: "a/b", name: "A: B", canonical_slug: "a/b-20261214", created: 5,
        architecture: { output_modalities: ["text"] }, supported_parameters: ["tools"],
      },
      { id: "img", type: "image", created: 7, released: 6, tags: ["vision"] },
      {
        id: "zen", type: "chat", created: 9, release_date: "1970-01-02", canonical_id: "x/zen",
        capabilities: { tools: { supported: false } }, api: { messages: {} }, limit: { context: 1000 },
      },
    ])).toEqual([
      { id: "a/b", name: "A: B", canonicalId: "a/b-20261214", released: 5, chat: true, tools: true },
      { id: "img", released: 6, chat: false, tools: false },
      { id: "zen", canonicalId: "x/zen", released: 86400, chat: true, tools: false, messagesApi: true, contextWindow: 1000 },
    ]);
  });

  it("reads a list in Anthropic's own format", async () => {
    expect(await listOf([{ type: "model", id: "m-1", display_name: "Model One" }])).toEqual([{ id: "m-1", name: "Model One" }]);
  });

  it("removes control characters and the key from a display name", async () => {
    const { fetch } = capturingFetch(() => new Response(JSON.stringify({ data: [{ id: "m", name: "\u001b[31mred sk-secret-1" }] })));
    const r = await listModels({ profile: customProfile("http://host.test"), key: "sk-secret-1" }, { env: homeEnv(), fetch });
    expect(r.ok && r.models[0]!.name).not.toMatch(/\u001b|sk-secret-1/);
  });

  it("uses a given list address on the same origin", async () => {
    const { fetch, calls } = capturingFetch(() => new Response('{"data":[]}'));
    await listModels({ profile: customProfile("https://host.test/anthropic") }, { env: homeEnv(), fetch, listUrl: "https://host.test/v1/models" });
    expect(calls.map((c) => c.url)).toEqual(["https://host.test/v1/models"]);
  });

  it("refuses a list address on another origin and sends nothing", async () => {
    const { fetch, calls } = capturingFetch(() => new Response('{"data":[]}'));
    const r = await listModels(
      { profile: customProfile("https://host.test"), key: "k" },
      { env: homeEnv(), fetch, listUrl: "https://other.test/v1/models" },
    );
    expect(r).toEqual({ ok: false, message: "The model list address is not on the provider's own server." });
    expect(calls).toEqual([]);
  });

  it("anonymous needs no key and sends no Authorization header", async () => {
    const { fetch, calls } = capturingFetch(() => new Response('{"data":[{"id":"m"}]}'));
    const r = await listModels({ profile: { backend: "opencode-go", model: "x" } }, { env: homeEnv(), fetch, anonymous: true });
    expect(r).toEqual({ ok: true, models: [{ id: "m" }] });
    expect(Object.keys(headersOf(calls[0])).map((h) => h.toLowerCase())).not.toContain("authorization");
  });
});

describe("testModel", () => {
  it("reports each step and the time to first output for a streamed reply with a tool call", async () => {
    const r = await testModel({ profile: customProfile("https://example.invalid"), key: "sk-t-1" }, {
      env: homeEnv(),
      fetch: async () => new Response(ANTHROPIC_TOOL_USE_STREAM, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      }),
    });
    expect(r.steps.map((s) => s.step)).toEqual(["reachable", "key", "model", "stream", "tools"]);
    expect(r.steps.every((s) => s.ok)).toBe(true);
    expect(typeof r.firstOutputMs).toBe("number");
    expect(r.firstOutputMs).toBeGreaterThanOrEqual(0);
  });

  it("stops at the failed step: 401 → key, 404 or unknown model → model, refused → reachable", async () => {
    const env = homeEnv();
    const draft = { profile: customProfile("https://example.invalid"), key: "sk-t-7" };

    const r401 = await testModel(draft, {
      env,
      fetch: async () => new Response(JSON.stringify({ error: "bad key" }), { status: 401 }),
    });
    expect(r401.steps.map((s) => [s.step, s.ok])).toEqual([["reachable", true], ["key", false]]);

    const r403 = await testModel(draft, {
      env,
      fetch: async () => new Response(JSON.stringify({ error: "forbidden" }), { status: 403 }),
    });
    expect(r403.steps.map((s) => [s.step, s.ok])).toEqual([["reachable", true], ["key", false]]);

    const r404 = await testModel(draft, {
      env,
      fetch: async () => new Response(JSON.stringify({ error: "model not found" }), { status: 404 }),
    });
    expect(r404.steps.map((s) => [s.step, s.ok])).toEqual([
      ["reachable", true], ["key", true], ["model", false],
    ]);
    expect(r404.steps[2]?.detail).toContain("404");

    const refused = async (): Promise<Response> => {
      throw new TypeError("fetch failed", {
        cause: Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:443"), { code: "ECONNREFUSED" }),
      });
    };
    const rRefused = await testModel(draft, { env, fetch: refused as unknown as typeof fetch });
    expect(rRefused.steps.map((s) => [s.step, s.ok])).toEqual([["reachable", false]]);
    expect(rRefused.steps[0]?.detail).toContain("ECONNREFUSED");
  });

  it("tools is not ok when the reply has no tool call, and the detail says so", async () => {
    const stream = [
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"let me think for a while"}}\n\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ].join("");
    const r = await testModel({ profile: customProfile("https://example.invalid"), key: "k" }, {
      env: homeEnv(),
      fetch: async () => new Response(stream, { status: 200 }),
    });
    expect(r.steps.map((s) => [s.step, s.ok])).toEqual([
      ["reachable", true], ["key", true], ["model", true], ["stream", true], ["tools", false],
    ]);
    expect(r.steps[4]?.detail).toContain("no tool call");
  });

  it("tests with one tool, streaming, and at most 256 output tokens", async () => {
    const { fetch, calls } = capturingFetch(async () =>
      new Response('event: message_stop\ndata: {"type":"message_stop"}\n\n', { status: 200 }));
    await testModel({ profile: customProfile("https://example.invalid"), key: "k" }, { fetch, env: homeEnv() });
    const call = calls[0];
    expect(call?.init.method).toBe("POST");
    expect(call?.url).toBe("https://example.invalid/v1/messages");
    expect(headersOf(call)["anthropic-version"]).toBe("2023-06-01");
    expect(headersOf(call).Authorization).toBe("Bearer k");
    const body = JSON.parse(String(call?.init.body));
    expect(body.tools).toHaveLength(1);
    expect(body.tools[0].name).toBe("report_ready");
    expect(body.tools[0].input_schema.properties.ok.type).toBe("boolean");
    expect(body.stream).toBe(true);
    expect(body.max_tokens).toBeLessThanOrEqual(256);
    expect(JSON.stringify(body)).not.toMatch(/thinking|effort|reasoning/i);
  });

  it("times out after 60 seconds and stops on abort", async () => {
    vi.useFakeTimers();
    try {
      const env = homeEnv();
      const draft = { profile: customProfile("https://example.invalid"), key: "k" };

      const testPromise = testModel(draft, { fetch: neverFetch, env });
      await vi.advanceTimersByTimeAsync(60_000);
      const tr = await testPromise;
      expect(tr.steps.at(-1)?.ok).toBe(false);
      expect(tr.steps.at(-1)?.detail).toContain("timed out after 60 seconds");

      // A caller abort stops the test with "cancelled".
      const ac = new AbortController();
      const aborted = testModel(draft, { fetch: neverFetch, env, signal: ac.signal });
      await Promise.resolve();
      ac.abort();
      const ar = await aborted;
      expect(ar.steps.at(-1)?.ok).toBe(false);
      expect(ar.steps.at(-1)?.detail).toContain("cancelled");
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports a missing deepseek-harness runtime with its install command, without installing it", async () => {
    const home = tmpHome();
    let fetched = 0;
    const r = await testModel(
      { profile: { backend: "opencode-go", runtime: "deepseek-harness", model: "deepseek-v4.1-flash" } },
      {
        env: { HARNESS_HOME: home },
        fetch: (async () => {
          fetched += 1;
          return new Response("{}");
        }) as unknown as typeof fetch,
      },
    );
    expect(r.steps).toHaveLength(1);
    expect(r.steps[0]?.step).toBe("installed");
    expect(r.steps[0]?.ok).toBe(false);
    expect(r.steps[0]?.detail).toContain("npm install");
    expect(r.steps[0]?.detail).toContain(`@deepseek-ai/dsh@${NATIVE_VERSION}`);
    expect(r.steps[0]?.detail).toContain("node@24.22.3");
    expect(fetched).toBe(0);
    expect(existsSync(join(home, "native-runtime"))).toBe(false);
  });

  it("claude login: one step, no fetch", async () => {
    const env = homeEnv();
    let fetched = 0;
    const counting: typeof fetch = (async () => {
      fetched += 1;
      return new Response("{}");
    }) as unknown as typeof fetch;
    const profile: Profile = { backend: "anthropic", model: "claude-sonnet-5-5" };

    const ok = await testModel({ profile }, { env, fetch: counting, claudeStatus: async () => true });
    expect(ok.steps).toHaveLength(1);
    expect(ok.steps[0]?.step).toBe("installed");
    expect(ok.steps[0]?.ok).toBe(true);

    const bad = await testModel({ profile }, { env, fetch: counting, claudeStatus: async () => false });
    expect(bad.steps).toHaveLength(1);
    expect(bad.steps[0]?.ok).toBe(false);
    expect(bad.steps[0]?.detail).toContain("claude auth status");

    // The default check runs `claude auth status`; a missing binary fails the step clearly.
    const bin = "/nonexistent/harness-claude-bin-xyz";
    const missing = await testModel(
      { profile },
      { env: { HARNESS_HOME: tmpHome(), HARNESS_CLAUDE_BIN: bin }, fetch: counting },
    );
    expect(missing.steps).toHaveLength(1);
    expect(missing.steps[0]?.ok).toBe(false);
    expect(missing.steps[0]?.detail).toContain(bin);
    expect(fetched).toBe(0);
  });

  it("passes the caller's env to the claude login check", async () => {
    const dir = tmpHome();
    // The fake claude exits 0 only when it can see FAKE_CLAUDE_SEEN, so the step is true only if
    // the caller's env really reaches the child process.
    const bin = join(dir, "fake-claude");
    writeFileSync(bin, '#!/bin/sh\nif [ -n "$FAKE_CLAUDE_SEEN" ]; then exit 0; fi\nexit 1\n');
    chmodSync(bin, 0o755);
    const profile: Profile = { backend: "anthropic", model: "claude-x" };
    const seen = await testModel({ profile }, {
      env: { HARNESS_HOME: tmpHome(), HARNESS_CLAUDE_BIN: bin, FAKE_CLAUDE_SEEN: "1" },
      fetch: neverFetch,
    });
    expect(seen.steps[0]?.ok).toBe(true);
    const unseen = await testModel({ profile }, {
      env: { HARNESS_HOME: tmpHome(), HARNESS_CLAUDE_BIN: bin },
      fetch: neverFetch,
    });
    expect(unseen.steps[0]?.ok).toBe(false);
  });

  it("cancelling the default claude login check kills claude auth status and reports cancelled", async () => {
    const dir = tmpHome();
    const bin = join(dir, "fake-claude");
    const pidFile = join(dir, "claude.pid");
    writeFileSync(bin, `#!/bin/sh\necho $$ > ${JSON.stringify(pidFile)}\nexec sleep 30\n`);
    chmodSync(bin, 0o755);
    const profile: Profile = { backend: "anthropic", model: "claude-x" };
    const ac = new AbortController();
    const pending = testModel({ profile }, {
      env: { HARNESS_HOME: tmpHome(), HARNESS_CLAUDE_BIN: bin },
      fetch: neverFetch,
      signal: ac.signal,
    });
    for (let i = 0; i < 200 && !existsSync(pidFile); i++) await new Promise((r) => setTimeout(r, 10));
    expect(existsSync(pidFile)).toBe(true);
    const pid = Number(readFileSync(pidFile, "utf8").trim());
    expect(pid).toBeGreaterThan(0);
    ac.abort();
    const r = await pending;
    expect(r.steps).toHaveLength(1);
    expect(r.steps[0]?.step).toBe("installed");
    expect(r.steps[0]?.ok).toBe(false);
    expect(r.steps[0]?.detail).toContain("cancelled");
    // The child process must be gone (poll briefly in case it is still being reaped).
    let alive = true;
    for (let i = 0; i < 200; i++) {
      try {
        process.kill(pid, 0);
        await new Promise((r) => setTimeout(r, 10));
      } catch {
        alive = false;
        break;
      }
    }
    expect(alive).toBe(false);
  });

  it("times out the claude login check after 10 seconds and stops on abort", async () => {
    vi.useFakeTimers();
    try {
      const env = homeEnv();
      const profile: Profile = { backend: "anthropic", model: "claude-x" };
      const hanging = (): Promise<boolean> => new Promise<boolean>(() => {});
      const timed = testModel({ profile }, { env, fetch: neverFetch, claudeStatus: hanging });
      await vi.advanceTimersByTimeAsync(10_000);
      const tr = await timed;
      expect(tr.steps[0]?.ok).toBe(false);
      expect(tr.steps[0]?.detail).toContain("timed out after 10 seconds");

      const ac = new AbortController();
      const aborted = testModel({ profile }, { env, fetch: neverFetch, claudeStatus: hanging, signal: ac.signal });
      await Promise.resolve();
      ac.abort();
      const ar = await aborted;
      expect(ar.steps[0]?.ok).toBe(false);
      expect(ar.steps[0]?.detail).toContain("cancelled");
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not run claude auth status when the signal is already aborted", async () => {
    const dir = tmpHome();
    const marker = join(dir, "ran");
    const bin = join(dir, "fake-claude");
    writeFileSync(bin, `#!/bin/sh\ntouch ${JSON.stringify(marker)}\n`);
    chmodSync(bin, 0o755);
    const ac = new AbortController();
    ac.abort();
    const r = await testModel(
      { profile: { backend: "anthropic", model: "claude-x" } },
      { env: { HARNESS_HOME: tmpHome(), HARNESS_CLAUDE_BIN: bin }, fetch: neverFetch, signal: ac.signal },
    );
    expect(r.steps).toHaveLength(1);
    expect(r.steps[0]?.ok).toBe(false);
    expect(r.steps[0]?.detail).toContain("cancelled");
    expect(existsSync(marker)).toBe(false);
  });

  it("says the address can be wrong on 404, appending the body message when present", async () => {
    const env = homeEnv();
    const draft = { profile: customProfile("https://example.invalid"), key: "sk-t-404" };
    const withMsg = await testModel(draft, {
      env,
      fetch: async () => new Response(JSON.stringify({ error: { message: "model not found" } }), { status: 404 }),
    });
    expect(withMsg.steps[2]?.step).toBe("model");
    expect(withMsg.steps[2]?.detail).toContain("or the address is wrong");
    expect(withMsg.steps[2]?.detail).toContain("model not found");
    const noMsg = await testModel(draft, { env, fetch: async () => new Response("", { status: 404 }) });
    expect(noMsg.steps[2]?.detail).toBe(`HTTP 404: the server has no model 'test-model', or the address is wrong`);
  });

  it("shows the body's error message instead of raw JSON on non-2xx", async () => {
    const env = homeEnv();
    const draft = { profile: customProfile("https://example.invalid"), key: "sk-t-4" };
    const r = await testModel(draft, {
      env,
      fetch: async () => new Response(JSON.stringify({ error: { message: "rate limit exceeded" } }), { status: 429 }),
    });
    expect(r.steps[2]?.step).toBe("model");
    expect(r.steps[2]?.detail).toContain("rate limit exceeded");
    expect(r.steps[2]?.detail).not.toContain('"error"');
    const list = await listModels({ profile: customProfile("https://example.invalid"), key: "sk-t-4" }, {
      env,
      fetch: async () => new Response(JSON.stringify({ error: { message: "unauthorized provider" } }), { status: 403 }),
    });
    expect(list.ok).toBe(false);
    if (!list.ok) {
      expect(list.message).toContain("unauthorized provider");
      expect(list.message).not.toContain('"error"');
    }
  });

  it("drops a key cut at the snippet edge before showing the body", async () => {
    const env = homeEnv();
    // 1950 chars starting at byte 100, so the key straddles the 2000-byte snippet edge and its
    // visible fragment would show without the tail drop.
    const key = "sk-leak-" + "x".repeat(1942);
    const body = "A".repeat(100) + key + "B".repeat(3000);
    const r = await testModel({ profile: customProfile("https://example.invalid"), key }, {
      env,
      fetch: async () => new Response(body, { status: 400 }),
    });
    expect(r.steps[2]?.step).toBe("model");
    expect(JSON.stringify(r)).not.toContain("sk-leak-");
    expect(JSON.stringify(r)).not.toContain(key.slice(0, 50));
  });

  it("measures time to first output at the first output event", async () => {
    const stream = [
      'event: message_start\ndata: {"type":"message_start","message":{"id":"m"}}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"tu","name":"report_ready","input":{}}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ].join("");
    const r = await testModel({ profile: customProfile("https://example.invalid"), key: "sk-t-6" }, {
      env: homeEnv(),
      fetch: async () => new Response(stream, { status: 200 }),
    });
    // message_start is not output; the tool_use content_block_start is, so firstOutputMs is set there.
    expect(r.steps.every((s) => s.ok)).toBe(true);
    expect(typeof r.firstOutputMs).toBe("number");
    expect(r.firstOutputMs).toBeGreaterThanOrEqual(0);
  });

  it("fails the stream when it ends without output", async () => {
    const stream = [
      'event: message_start\ndata: {"type":"message_start","message":{"id":"m"}}\n\n',
      'data: [DONE]\n\n',
    ].join("");
    const r = await testModel({ profile: customProfile("https://example.invalid"), key: "sk-t-7" }, {
      env: homeEnv(),
      fetch: async () => new Response(stream, { status: 200 }),
    });
    expect(r.steps.map((s) => [s.step, s.ok])).toEqual([
      ["reachable", true], ["key", true], ["model", true], ["stream", false],
    ]);
    expect(r.steps[3]?.detail).toContain("stream ended without output");
    expect(r.firstOutputMs).toBeUndefined();
  });
});

describe("testModel false results", () => {
  const profile = customProfile("https://example.invalid");
  const stream = (...chunks: unknown[]): (() => Promise<Response>) => async () =>
    new Response(chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join(""), { status: 200 });
  const step = (r: Awaited<ReturnType<typeof testModel>>, name: string) => r.steps.find((s) => s.step === name);

  it("does not take a null error field for an error", async () => {
    const r = await testModel({ profile, key: "k" }, {
      env: homeEnv(),
      fetch: stream({ error: null, choices: [{ delta: { tool_calls: [{ index: 0 }] } }] }),
    });
    expect(step(r, "stream")).toEqual({ step: "stream", ok: true });
    expect(step(r, "tools")?.ok).toBe(true);
  });

  it("does not take a null tool_call field for a tool call", async () => {
    const r = await testModel({ profile, key: "k" }, {
      env: homeEnv(), fetch: stream({ choices: [{ delta: { tool_call: null, content: "hi" } }] }),
    });
    expect(step(r, "stream")?.ok).toBe(true);
    expect(step(r, "tools")?.ok).toBe(false);
  });

  it("shows an error sent as a plain string, in the stream and in a body", async () => {
    const streamed = await testModel({ profile, key: "k" }, { env: homeEnv(), fetch: stream({ error: "rate limited" }) });
    expect(step(streamed, "stream")?.ok).toBe(false);
    expect(step(streamed, "stream")?.detail).toContain("rate limited");
    const body = await testModel({ profile, key: "k" }, {
      env: homeEnv(), fetch: async () => new Response(JSON.stringify({ error: "rate limited" }), { status: 429 }),
    });
    expect(step(body, "model")?.detail).toBe("HTTP 429: rate limited");
  });

  it("treats an empty typed key as not typed: the saved or environment key, else the placeholder", async () => {
    const env = { ...homeEnv(), OPENCODE_API_KEY: "test-env-key" };
    const go = capturingFetch(async () => new Response("", { status: 500 }));
    await testModel({ profile: { backend: "opencode-go", model: "m" }, key: "" }, { env, fetch: go.fetch });
    await listModels({ profile: { backend: "opencode-go", model: "m" }, key: "" }, { env, fetch: go.fetch });
    expect(go.calls.map((c) => headersOf(c).Authorization)).toEqual(["Bearer test-env-key", "Bearer test-env-key"]);

    const keyless = capturingFetch(async () => new Response("", { status: 500 }));
    await testModel({ profile, key: "" }, { env: homeEnv(), fetch: keyless.fetch });
    await listModels({ profile, key: "" }, { env: homeEnv(), fetch: keyless.fetch });
    expect(keyless.calls.map((c) => headersOf(c).Authorization)).toEqual([`Bearer ${NO_KEY_TOKEN}`, `Bearer ${NO_KEY_TOKEN}`]);
  });

  it("sends a new session id per test to OpenCode Go only", async () => {
    const { fetch, calls } = capturingFetch(async () => new Response("", { status: 500 }));
    const go: Profile = { backend: "opencode-go", model: "m" };
    await testModel({ profile: go, key: "k" }, { env: homeEnv(), fetch });
    await testModel({ profile: go, key: "k" }, { env: homeEnv(), fetch });
    await testModel({ profile, key: "k" }, { env: homeEnv(), fetch });
    const ids = calls.map((c) => headersOf(c)["x-opencode-session"]);
    expect(ids[0]).toMatch(/^[0-9a-f-]{36}$/);
    expect(ids[1]).toMatch(/^[0-9a-f-]{36}$/);
    expect(ids[1]).not.toBe(ids[0]);
    expect(ids[2]).toBeUndefined();
  });

  it("reports a result for a key with a lone surrogate, and still hides it", async () => {
    const key = "secret\ud800";
    const failing = (async () => { throw new Error(`bad header ${key}`); }) as unknown as typeof fetch;
    const tested = await testModel({ profile, key }, { env: homeEnv(), fetch: failing });
    expect(step(tested, "reachable")?.ok).toBe(false);
    const listed = await listModels({ profile, key }, { env: homeEnv(), fetch: failing });
    expect(listed.ok).toBe(false);
    expect(JSON.stringify([tested, listed])).not.toContain("secret");
  });
});

describe("SseReader", () => {
  it("reassembles events from chunks split at any byte", () => {
    const text = 'data: {"a": 1}\n\ndata: héllo\n\n';
    const bytes = new TextEncoder().encode(text);
    const reader = new SseReader();
    const events: SseEvent[] = [];
    for (const b of bytes) events.push(...reader.push(new Uint8Array([b])));
    events.push(...reader.finish());
    expect(events.map((e) => e.data)).toEqual(['{"a": 1}', "héllo"]);
    expect(events.map((e) => e.event)).toEqual(["message", "message"]);
  });

  it("handles CRLF, lone CR, comments and multi-line data", () => {
    const reader = new SseReader();
    const events: SseEvent[] = [];
    events.push(...reader.push(new TextEncoder().encode(": keep-alive\r\n")));
    events.push(...reader.push(new TextEncoder().encode("data: one\r\ndata: two\r\n\r\n")));
    events.push(...reader.push(new TextEncoder().encode("event: error\rdata: boom\r\r")));
    events.push(...reader.finish());
    expect(events).toEqual([
      { event: "message", data: "one\ntwo" },
      { event: "error", data: "boom" },
    ]);
  });

  it("flushes a trailing event that has no final blank line", () => {
    const reader = new SseReader();
    expect(reader.push(new TextEncoder().encode("data: tail"))).toEqual([]);
    expect(reader.finish()).toEqual([{ event: "message", data: "tail" }]);
  });

  it("caps the total bytes read at 2 MB", () => {
    const reader = new SseReader();
    const chunk = new Uint8Array(1024 * 1024).fill(0x61);
    reader.push(chunk);
    reader.push(chunk);
    expect(reader.overLimit).toBe(false);
    reader.push(new Uint8Array([0x61]));
    expect(reader.overLimit).toBe(true);
    expect(reader.push(new TextEncoder().encode("data: more\n\n"))).toEqual([]);
  });
});

describe("against a local HTTP server", () => {
  // Skipped when listening on 127.0.0.1 is not permitted, decided by trying to listen.
  it.skipIf(!localListenOk)("lists and tests against a local HTTP server", async () => {
    const header = (v: string | string[] | undefined): string | undefined => (Array.isArray(v) ? v[0] : v);
    const seen: { url: string; auth?: string; anthropicVersion?: string; body?: unknown }[] = [];
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c as Buffer));
      req.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        const url = req.url ?? "";
        if (req.method === "GET" && url === "/v1/models") {
          seen.push({ url, auth: header(req.headers.authorization) });
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ data: [{ id: "local-model", context_length: 262144 }] }));
          return;
        }
        if (req.method === "POST" && url === "/v1/messages") {
          seen.push({
            url,
            auth: header(req.headers.authorization),
            anthropicVersion: header(req.headers["anthropic-version"]),
            body: JSON.parse(raw || "{}"),
          });
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write('event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"tu_1","name":"report_ready","input":{}}}\n\n');
          res.write('event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n');
          res.end('event: message_stop\ndata: {"type":"message_stop"}\n\n');
          return;
        }
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "not found" }));
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    try {
      const port = (server.address() as AddressInfo).port;
      const baseUrl = `http://127.0.0.1:${port}`;
      const env = homeEnv();
      const profile: Profile = { backend: "custom", model: "local-model", baseUrl };

      const list = await listModels({ profile }, { env });
      expect(list.ok).toBe(true);
      if (list.ok) expect(list.models).toEqual([{ id: "local-model", contextWindow: 262144 }]);

      const test = await testModel({ profile }, { env });
      expect(test.steps.map((s) => [s.step, s.ok])).toEqual([
        ["reachable", true], ["key", true], ["model", true], ["stream", true], ["tools", true],
      ]);
      expect(typeof test.firstOutputMs).toBe("number");

      expect(seen[0]?.auth).toBe(`Bearer ${NO_KEY_TOKEN}`);
      expect(seen[1]?.auth).toBe(`Bearer ${NO_KEY_TOKEN}`);
      expect(seen[1]?.anthropicVersion).toBe("2023-06-01");
      const body = seen[1]?.body as { tools?: { name?: string }[]; max_tokens?: number; stream?: boolean };
      expect(body.tools?.[0]?.name).toBe("report_ready");
      expect(body.stream).toBe(true);
      expect(body.max_tokens).toBeLessThanOrEqual(256);
    } finally {
      server.close();
    }
  });
});