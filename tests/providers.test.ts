import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { listModels, type ListedModel } from "../src/model-check.js";
import {
  offeredModels, pickDefaultModel, profileFor, providerById, providerForProfile, PROVIDERS, visibleProviders,
} from "../src/providers.js";
import { configSchema } from "../src/config.js";

const LISTS = join(import.meta.dirname, "fixtures", "model-lists");

/** A recorded provider list, read through the real parser. */
async function load(name: string): Promise<ListedModel[]> {
  const body = readFileSync(join(LISTS, `${name}.json`), "utf8");
  const r = await listModels(
    { profile: { backend: "custom", model: "x", baseUrl: "https://example.test" } },
    { env: { HARNESS_HOME: "/nonexistent" }, fetch: (async () => new Response(body)) as unknown as typeof fetch },
  );
  if (!r.ok) throw new Error(r.message);
  return r.models;
}

const openrouter = providerById("openrouter")!;

describe("pickDefaultModel", () => {
  for (const [file, id] of [
    ["openrouter", "deepseek/deepseek-v4.1-flash-1214"],
    ["vercel", "deepseek/deepseek-v4.1-flash-1214"],
    ["zen", "deepseek-v4.1-flash"],
    ["go", "deepseek-v4.1-flash"],
  ] as const) {
    it(`picks Flash 1214 from the ${file} list`, async () => {
      expect(pickDefaultModel(await load(file))?.id).toBe(id);
    });
  }

  it("falls back to the plain DeepSeek Flash", () => {
    expect(pickDefaultModel([{ id: "deepseek-pro" }, { id: "deepseek-flash" }])?.id).toBe("deepseek-flash");
  });

  it("the fallback skips free, fast, batch and other variants, and takes the newest", () => {
    expect(pickDefaultModel([
      { id: "deepseek-v9-flash-free", released: 9 },
      { id: "deepseek-v9-flash-ultrafast", released: 9 },
      { id: "deepseek-v9-flash:tee", released: 9 },
      { id: "deepseek-v4-flash", released: 4 },
      { id: "deepseek-v5-flash", released: 5 },
    ])?.id).toBe("deepseek-v5-flash");
  });

  it("gives nothing when there is no DeepSeek Flash", () => {
    expect(pickDefaultModel([{ id: "kimi-k3" }])).toBeUndefined();
  });
});

describe("offeredModels", () => {
  it("hides only what the provider marks as unusable", () => {
    const ids = offeredModels(openrouter, [{ id: "a" }, { id: "b", chat: false }, { id: "c", tools: false }]).map((m) => m.id);
    expect(ids).toEqual(["a"]);
  });

  it("sorts newest first, undated last", () => {
    const ids = offeredModels(openrouter, [{ id: "x" }, { id: "old", released: 1 }, { id: "new", released: 2 }]).map((m) => m.id);
    expect(ids).toEqual(["new", "old", "x"]);
  });

  it("hides the non-chat entries of the recorded lists", async () => {
    // OpenRouter's list holds only models that answer with text, so it has nothing to hide here.
    for (const name of ["vercel", "zen", "go"]) {
      const all = await load(name);
      const offered = offeredModels(openrouter, all);
      expect(all.some((m) => m.chat === false), name).toBe(true);
      expect(offered.every((m) => m.chat !== false), name).toBe(true);
      expect(offered.length, name).toBeGreaterThan(0);
    }
  });
});

describe("the provider table", () => {
  it("has the ten providers, in the order the picker shows them", () => {
    expect(PROVIDERS.map((p) => p.id)).toEqual([
      "opencode-go", "opencode-zen", "openrouter", "vercel", "deepseek", "claude", "zai", "kimi", "minimax", "custom",
    ]);
  });

  it("keeps every list address on the origin helpers use, so a key goes to one host", () => {
    for (const p of PROVIDERS) {
      if (p.baseUrl && p.listUrl) expect(new URL(p.listUrl).origin, p.id).toBe(new URL(p.baseUrl).origin);
    }
  });

  it("hides providers no helper job has passed on, unless asked", () => {
    expect(visibleProviders({}).every((p) => p.verified)).toBe(true);
    expect(visibleProviders({ HARNESS_ALL_PROVIDERS: "1" })).toHaveLength(PROVIDERS.length);
  });

  it("makes a valid profile for each provider and finds the provider again from it", () => {
    for (const p of PROVIDERS) {
      const profile = profileFor(p, { id: "some-model" }, p.id === "custom" ? "http://127.0.0.1:11434" : undefined);
      expect(() => configSchema.parse({ profiles: { m: profile } }), p.id).not.toThrow();
      expect(providerForProfile(profile)?.id, p.id).toBe(p.id === "custom" ? undefined : p.id);
    }
  });

  it("stores the context limit the provider gives, and leaves the output limit to Claude Code", () => {
    const profile = profileFor(openrouter, { id: "m", contextWindow: 1048576, maxOutputTokens: 384000 });
    expect(profile.contextWindow).toBe(1048576);
    expect(profile.maxOutputTokens).toBeUndefined();
  });

  it("matches an address with a trailing slash, and not another address on the same host", () => {
    expect(providerForProfile({ backend: "custom", model: "m", baseUrl: "https://openrouter.ai/api/" })?.id).toBe("openrouter");
    expect(providerForProfile({ backend: "custom", model: "m", baseUrl: "https://openrouter.ai/other" })).toBeUndefined();
    expect(providerForProfile({ backend: "custom", model: "m", baseUrl: "https://openrouter.ai.evil.test/api" })).toBeUndefined();
  });
});
