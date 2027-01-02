import type { Backend, Profile } from "./config.js";
import type { ListedModel } from "./model-check.js";
import { safeText } from "./watch-format.js";

/**
 * The providers setup and `harness settings` offer: names and addresses only. Model names are never
 * stored here: lists are fetched from the provider every time, and `pickDefaultModel` searches the
 * fresh list. A provider is shown only after a real helper job has passed on it
 * (`npm run check:providers`), which is what `verified` records.
 */

export type ProviderId =
  | "opencode-go" | "opencode-zen" | "openrouter" | "vercel" | "deepseek"
  | "claude" | "zai" | "kimi" | "minimax" | "custom";

export interface Provider {
  id: ProviderId;
  title: string;
  note: string;
  backend: Backend;
  /** Claude-style address helpers use; absent for Go and Claude (fixed) and for a custom server. */
  baseUrl?: string;
  /** Model list address; absent when it is the default one for the backend or address. */
  listUrl?: string;
  /** Name the key is saved under, and the environment variable it is offered from. */
  tokenEnv?: string;
  /** A real helper job has passed on this provider. */
  verified: boolean;
}

export const PROVIDERS: readonly Provider[] = [
  {
    id: "opencode-go", title: "OpenCode Go", note: "open models, subscription",
    backend: "opencode-go", tokenEnv: "OPENCODE_API_KEY", verified: true,
  },
  {
    id: "opencode-zen", title: "OpenCode Zen", note: "tested models, pay per use", backend: "custom",
    baseUrl: "https://opencode.ai/inference/anthropic", listUrl: "https://opencode.ai/inference/v1/models",
    tokenEnv: "OPENCODE_API_KEY", verified: false,
  },
  {
    id: "openrouter", title: "OpenRouter", note: "many models, pay per use", backend: "custom",
    baseUrl: "https://openrouter.ai/api", tokenEnv: "OPENROUTER_API_KEY", verified: false,
  },
  {
    id: "vercel", title: "Vercel AI Gateway", note: "many models, pay per use", backend: "custom",
    baseUrl: "https://ai-gateway.vercel.sh/claude-code", listUrl: "https://ai-gateway.vercel.sh/v1/models",
    tokenEnv: "AI_GATEWAY_API_KEY", verified: false,
  },
  {
    id: "deepseek", title: "DeepSeek", note: "DeepSeek's own API", backend: "custom",
    baseUrl: "https://api.deepseek.com/anthropic", listUrl: "https://api.deepseek.com/models",
    tokenEnv: "DEEPSEEK_API_KEY", verified: false,
  },
  { id: "claude", title: "Claude", note: "your Claude login, no key", backend: "anthropic", verified: true },
  {
    id: "zai", title: "Z.AI", note: "GLM models", backend: "custom",
    baseUrl: "https://api.z.ai/api/anthropic", listUrl: "https://api.z.ai/api/paas/v4/models",
    tokenEnv: "ZAI_API_KEY", verified: false,
  },
  {
    id: "kimi", title: "Kimi", note: "Moonshot AI", backend: "custom",
    baseUrl: "https://api.moonshot.ai/anthropic", listUrl: "https://api.moonshot.ai/v1/models",
    tokenEnv: "MOONSHOT_API_KEY", verified: false,
  },
  {
    id: "minimax", title: "MiniMax", note: "MiniMax models", backend: "custom",
    baseUrl: "https://api.minimax.io/anthropic", tokenEnv: "MINIMAX_API_KEY", verified: false,
  },
  {
    id: "custom", title: "Local or custom server", note: "Ollama, LM Studio, your own address",
    backend: "custom", verified: true,
  },
];

/** Claude Code points these at its current models; a Claude login offers no list. */
export const CLAUDE_ALIASES = ["sonnet", "opus", "haiku"] as const;

export function providerById(id: string): Provider | undefined {
  return PROVIDERS.find((p) => p.id === id);
}

/** The providers a user can pick. HARNESS_ALL_PROVIDERS=1 also shows the unverified ones, for testing. */
export function visibleProviders(env: NodeJS.ProcessEnv = process.env): Provider[] {
  return PROVIDERS.filter((p) => p.verified || env.HARNESS_ALL_PROVIDERS === "1");
}

/** The provider a saved model belongs to, by its exact address; undefined for any other server. */
export function providerForProfile(profile: Pick<Profile, "backend" | "baseUrl">): Provider | undefined {
  if (profile.backend !== "custom") return PROVIDERS.find((p) => p.baseUrl === undefined && p.backend === profile.backend);
  const address = profile.baseUrl?.replace(/\/+$/, "");
  return address === undefined ? undefined : PROVIDERS.find((p) => p.baseUrl === address);
}

/**
 * The saved form of one listed model. Only the context limit is stored: some gateways reserve credit
 * for the whole output limit, so Claude Code's own default output limit stays in force.
 */
export function profileFor(provider: Provider, model: ListedModel, baseUrl?: string): Profile {
  const address = provider.baseUrl ?? baseUrl;
  return {
    backend: provider.backend,
    model: model.id,
    ...(provider.backend === "custom" && address !== undefined ? { baseUrl: address } : {}),
    ...(provider.backend === "custom" && provider.tokenEnv !== undefined ? { tokenEnv: provider.tokenEnv } : {}),
    ...(model.contextWindow !== undefined ? { contextWindow: model.contextWindow } : {}),
  };
}

/** What the user can choose from: entries the provider marks as not chat or without tools are left out. */
export function offeredModels(_provider: Provider, models: ListedModel[]): ListedModel[] {
  return models
    .filter((m) => m.chat !== false && m.tools !== false)
    .sort((a, b) => (b.released ?? 0) - (a.released ?? 0));
}

/** Lowercase words separated by single spaces, so `deepseek-v4.1-flash` and `DeepSeek V4.1 Flash` compare equal. */
function words(text: string | undefined): string {
  return safeText(text ?? "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

const PREFERRED = "deepseek v4 1 flash 1214";
/** Words that mark a special variant of a model rather than the plain one. */
const VARIANTS = new Set(["free", "fast", "ultrafast", "batch", "lite", "vision", "tee", "exp", "preview"]);

/**
 * The model every role starts on: DeepSeek V4.1 Flash 1214 where the list has it (the shortest id wins,
 * which is the plain variant), otherwise the newest plain DeepSeek Flash, otherwise nothing.
 */
export function pickDefaultModel(models: ListedModel[]): ListedModel | undefined {
  const shortest = (a: ListedModel, b: ListedModel): number => a.id.length - b.id.length;
  const exact = models
    .filter((m) => [m.id, m.name, m.canonicalId].some((t) => ` ${words(t)} `.includes(` ${PREFERRED} `)))
    .sort(shortest);
  if (exact.length > 0) return exact[0];
  return models
    .filter((m) => {
      const list = [...words(m.id).split(" "), ...words(m.name).split(" ")];
      return list.includes("deepseek") && list.includes("flash") && !list.some((w) => VARIANTS.has(w));
    })
    .sort((a, b) => (b.released ?? 0) - (a.released ?? 0) || shortest(a, b))[0];
}
