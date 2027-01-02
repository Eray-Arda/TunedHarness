import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AsyncResult } from "../src/settings/types.js";
import { runEffectSync, type EffectContext } from "../src/settings/actions.js";
import { listModels, testModel } from "../src/model-check.js";
import type { ModelDraft, ModelListResult } from "../src/model-check.js";

// The model list/test functions are the only thing these effects touch; mocking them lets a test
// make one reject (an unexpected failure) or hold its result open (id reuse) deterministically.
vi.mock("../src/model-check.js", () => ({
  listModels: vi.fn(),
  testModel: vi.fn(),
}));

const mockList = vi.mocked(listModels);
const mockTest = vi.mocked(testModel);

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function waitFor(check: () => boolean, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (check()) return;
    await sleep(10);
  }
  if (!check()) throw new Error("waitFor timed out");
}

const DRAFT: ModelDraft = { profile: { backend: "custom", baseUrl: "http://h:8080", model: "m" } };

function makeCtx(): { ctx: EffectContext; delivered: AsyncResult[] } {
  const delivered: AsyncResult[] = [];
  return {
    delivered,
    ctx: {
      cwd: process.cwd(),
      repoRoot: undefined,
      env: process.env,
      deliver: (result) => { delivered.push(result); },
      cancel: () => undefined,
      trackAbort: () => undefined,
      requestQuit: () => undefined,
      setStatus: () => undefined,
      reload: () => undefined,
      startProbe: () => undefined,
    },
  };
}

beforeEach(() => {
  mockList.mockReset();
  mockTest.mockReset();
});

describe("where the model list comes from", () => {
  const list = (baseUrl: string) => {
    mockList.mockResolvedValueOnce({ ok: true, models: [{ id: "image", chat: false }, { id: "talk" }] });
    const { ctx, delivered } = makeCtx();
    runEffectSync({ type: "listModels", id: 1, draft: { profile: { backend: "custom", baseUrl, model: "m" } } }, ctx);
    return delivered;
  };

  it("a known provider's own list address is used, and its entries that cannot chat are left out", async () => {
    const delivered = list("https://api.moonshot.ai/anthropic");
    await waitFor(() => delivered.length === 1);
    expect(mockList.mock.calls[0]![1]).toMatchObject({ listUrl: "https://api.moonshot.ai/v1/models" });
    expect(delivered[0]).toMatchObject({ result: { models: [{ id: "talk" }] } });
  });

  it("any other server keeps the default address and its whole list", async () => {
    const delivered = list("http://h:8080");
    await waitFor(() => delivered.length === 1);
    expect(mockList.mock.calls[0]![1]!.listUrl).toBeUndefined();
    expect(delivered[0]).toMatchObject({ result: { models: [{ id: "image" }, { id: "talk" }] } });
  });
});

describe("model effect failures and cancellation", () => {
  it("delivers a failed list result when listModels rejects unexpectedly", async () => {
    mockList.mockRejectedValueOnce(new Error("boom with secret s3cr3t-key"));
    const { ctx, delivered } = makeCtx();
    const draft: ModelDraft = { ...DRAFT, key: "s3cr3t-key" };
    expect(() => runEffectSync({ type: "listModels", id: 7, draft }, ctx)).not.toThrow();
    await waitFor(() => delivered.length === 1);
    const first = delivered[0]!;
    if (first.type !== "models") throw new Error("expected a models result");
    expect(first.result.ok).toBe(false);
    if (!first.result.ok) expect(first.result.message).toContain("boom");
    // The draft's key is scrubbed from the message, like every other error path.
    expect(JSON.stringify(delivered[0])).not.toContain("s3cr3t-key");
  });

  it("delivers a failed test result when testModel rejects unexpectedly", async () => {
    mockTest.mockRejectedValueOnce(new Error("boom"));
    const { ctx, delivered } = makeCtx();
    expect(() => runEffectSync({ type: "testModel", id: 8, draft: DRAFT }, ctx)).not.toThrow();
    await waitFor(() => delivered.length === 1);
    const first = delivered[0]!;
    if (first.type !== "test") throw new Error("expected a test result");
    // A result whose first step is failed with the message.
    expect(first.result.steps.length).toBe(1);
    expect(first.result.steps[0]!.ok).toBe(false);
    expect(first.result.steps[0]!.detail).toContain("boom");
  });

  it("a finished request's cleanup does not abort a newer request that reuses the id", async () => {
    const tracked = new Map<number, AbortController>();
    let resolveFirst!: (result: ModelListResult) => void;
    let resolveSecond!: (result: ModelListResult) => void;
    mockList
      .mockImplementationOnce(() => new Promise<ModelListResult>((resolve) => { resolveFirst = resolve; }))
      .mockImplementationOnce(() => new Promise<ModelListResult>((resolve) => { resolveSecond = resolve; }));
    const { ctx, delivered } = makeCtx();
    // Mirror the app's registry: cancel removes and aborts only the controller still registered
    // under the id, so a finished request cannot abort a newer one that reused the id.
    ctx.trackAbort = (id, ctrl) => { tracked.set(id, ctrl); };
    ctx.cancel = (id, ctrl) => {
      const registered = tracked.get(id);
      if (registered === undefined) return;
      if (ctrl !== undefined && registered !== ctrl) return;
      registered.abort();
      tracked.delete(id);
    };
    runEffectSync({ type: "listModels", id: 1, draft: DRAFT }, ctx);
    runEffectSync({ type: "listModels", id: 1, draft: DRAFT }, ctx);
    resolveFirst({ ok: true, models: [] });
    await waitFor(() => delivered.length === 1);
    // The newer request under id 1 is untouched by the finished one's cleanup.
    expect(tracked.get(1)?.signal.aborted).toBe(false);
    resolveSecond({ ok: true, models: [] });
    await waitFor(() => delivered.length === 2);
  });
});
