// Cordis plugin loaded only by the pinned, private SDK composition. IPC is
// inherited from the bridge, never exposed as a model-facing tool or socket.
interface NativeAgent {
  id: string;
  status: string;
  cancel(cause: { kind: "user" }, options: { keepInbox: boolean }): void;
  model: {
    current(): { provider: string; model: string; reasoningEffort?: string } | undefined;
    select(selection: { provider: string; model: string; reasoningEffort: string }): void;
  };
}

interface NativeControlContext {
  agents: { get(id: string): NativeAgent | undefined };
  tools: { getAll(): readonly { name: string }[] };
  effect(register: () => () => void, label: string): void;
  on(event: string, listener: (payload: { agent: NativeAgent; frame?: unknown }, next: () => Promise<unknown>) => unknown, options?: { global: boolean }): unknown;
}

export const name = "tuned-native-control";
export const inject = ["agents", "tools"];

export function apply(ctx: NativeControlContext, config: { maxTurns?: number } = {}): void {
  if (!process.send) throw new Error("TunedHarness native control requires a private IPC channel");
  const send = (message: Record<string, unknown>) => { if (process.connected) process.send?.(message); };
  ctx.effect(() => {
    const receive = (value: unknown) => {
      if (!value || typeof value !== "object") return;
      const request = value as Record<string, unknown>;
      if (request.type !== "tuned-control" || typeof request.id !== "string") return;
      try {
        if (request.method === "ready") {
          const tools = ctx.tools.getAll().map(tool => tool.name);
          send({ type: "tuned-control-result", id: request.id, ok: true, tools });
          return;
        }
        if (typeof request.sessionId !== "string") throw new Error("Missing native session ID");
        const agent = ctx.agents.get(request.sessionId);
        if (!agent) throw new Error("Native session is unavailable");
        if (request.method === "interrupt") {
          agent.cancel({ kind: "user" }, { keepInbox: true });
        } else if (request.method === "effort") {
          if (request.effort !== "high" && request.effort !== "max") throw new Error("Invalid native effort");
          const current = agent.model.current();
          if (!current || current.provider !== request.provider || current.model !== request.model) {
            throw new Error("Native session provider or model changed");
          }
          agent.model.select({ provider: current.provider, model: current.model, reasoningEffort: request.effort });
        } else {
          throw new Error("Unknown native control method");
        }
        send({ type: "tuned-control-result", id: request.id, ok: true });
      } catch (e) {
        send({ type: "tuned-control-result", id: request.id, ok: false, error: e instanceof Error ? e.message : String(e) });
      }
    };
    process.on("message", receive);
    return () => process.off("message", receive);
  }, "tuned-native-control.ipc");
  if (config.maxTurns !== undefined) {
    let steps = 0;
    ctx.on("agent/pre-step", async (_payload, next) => {
      if (++steps > config.maxTurns!) throw new Error("Native helper reached its configured model step limit");
      return next();
    }, { global: true });
  }
  // Live text/reasoning deltas are useful for activity and usage estimates.
  // Forward only the delta size or visible text; durable assistant messages
  // remain the authoritative transcript.
  ctx.on("agent/assistant-stream", ({ agent, frame }) => {
    if (!frame || typeof frame !== "object") return;
    const info = frame as Record<string, unknown>;
    if (info.type !== "chunk" || !info.chunk || typeof info.chunk !== "object") return;
    const chunk = info.chunk as Record<string, unknown>;
    if (chunk.type === "text-delta" && typeof chunk.text === "string") {
      send({ type: "tuned-live", sessionId: agent.id, text: chunk.text });
    } else {
      send({ type: "tuned-live", sessionId: agent.id });
    }
  }, { global: true });
}
