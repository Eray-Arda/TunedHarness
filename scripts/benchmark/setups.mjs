// The four setups under test and the harness config each run gets.
export const LIMITS = { timeoutMinutes: 30, maxOutputTokens: 32768, qwenContext: 262144, effort: "high" };

const QWEN = "qwen4-35b-a3b";
const DEEPSEEK = "deepseek-v4.1-flash";
export const SETUPS = [
  { id: "qwen-cc", label: "qwen4 on Claude Code", model: QWEN, runtime: "claude-code", lane: "qwen" },
  { id: "qwen-dsh", label: "qwen4 on DeepSeek harness", model: QWEN, runtime: "deepseek-harness", lane: "qwen" },
  { id: "ds-cc", label: "DeepSeek on Claude Code", model: DEEPSEEK, runtime: "claude-code", lane: "deepseek" },
  { id: "ds-dsh", label: "DeepSeek on DeepSeek harness", model: DEEPSEEK, runtime: "deepseek-harness", lane: "deepseek" },
];
export const setupById = (id) => {
  const setup = SETUPS.find((s) => s.id === id);
  if (!setup) throw new Error(`unknown setup '${id}'`);
  return setup;
};

/** The small-context arm copies the user's current live settings: 65,536 tokens with 16,384 for output. */
const outputCap = (contextWindow) => (contextWindow <= 65536 ? 16384 : LIMITS.maxOutputTokens);

/** The profile block for one setup. The qwen4 address comes from the environment, never from the repo. */
function profile(setup, { qwenUrl, contextWindow }) {
  const native = setup.runtime === "deepseek-harness";
  const qwen = setup.lane === "qwen";
  return {
    runtime: setup.runtime,
    model: setup.model,
    effort: LIMITS.effort,
    ...(qwen ? { backend: "custom", baseUrl: qwenUrl, tokenEnv: "BENCH_QWEN_TOKEN" } : { backend: "opencode-go" }),
    ...(native ? { native: {
      contextWindow: qwen ? contextWindow : 1_000_000,
      maxOutputTokens: qwen ? outputCap(contextWindow) : LIMITS.maxOutputTokens,
      ...(qwen ? { thinkingFormat: "qwen" } : {}),
    } } : {}),
  };
}

/** JSON is valid YAML, so the config needs no YAML writer. */
export function configYaml(setup, {
  qwenUrl, verify, web = false, contextWindow = LIMITS.qwenContext, maxParallel = 1, link = [], mcpServers = {}, instructions = {},
}) {
  const text = (role) => (instructions[role] ? { instructions: instructions[role] } : {});
  return JSON.stringify({
    maxParallel,
    roles: {
      coder: { profile: "bench", ...text("coder") },
      explorer: { profile: "bench", readOnly: true, ...text("explorer") },
      reviewer: { profile: "bench", readOnly: true, ...text("reviewer") },
    },
    profiles: { bench: profile(setup, { qwenUrl, contextWindow }) },
    helper: { web, timeoutMinutes: LIMITS.timeoutMinutes, stallMinutes: 15, mcpServers },
    worktree: { link },
    ...(verify ? { verify: { command: verify, timeoutMinutes: 5, cache: false } } : {}),
  }, null, 2) + "\n";
}

/** Claude Code takes its limits from the environment; the DeepSeek runtime takes them from the profile. */
export function limitEnv(setup, contextWindow = LIMITS.qwenContext) {
  if (setup.runtime !== "claude-code") return {};
  return {
    CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(setup.lane === "qwen" ? outputCap(contextWindow) : LIMITS.maxOutputTokens),
    ...(setup.lane === "qwen" ? { CLAUDE_CODE_MAX_CONTEXT_TOKENS: String(contextWindow) } : {}),
  };
}
