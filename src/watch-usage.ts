/** Usage from the current, unfinished helper turn. Result events reconcile it to provider totals. */
interface MessageUsage {
  input: number;
  output: number;
  thinking: number;
  thinkingChars: number;
  outputChars: number;
}

type Usage = { input_tokens?: unknown; output_tokens?: unknown };

function count(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

function newMessage(): MessageUsage {
  return { input: 0, output: 0, thinking: 0, thinkingChars: 0, outputChars: 0 };
}

function updateUsage(message: MessageUsage, usage: Usage | undefined): void {
  message.input = Math.max(message.input, count(usage?.input_tokens));
  message.output = Math.max(message.output, count(usage?.output_tokens));
}

/** Character-based estimate of the output tokens; the speed estimate builds on it alone. */
function estimatedOutput(message: MessageUsage): number {
  return Math.max(message.thinking, Math.ceil(message.thinkingChars / 4)) + Math.ceil(message.outputChars / 4);
}

function total(message: MessageUsage): number {
  return message.input + Math.max(message.output, estimatedOutput(message));
}

/** Minimum span between samples that counts as a measured rate; shorter spans are noise. */
const MIN_MEASURE_MS = 1000;

interface SpeedBaseline {
  message: MessageUsage;
  tokens: number;
  time: number;
  rate: number | undefined;
  corrected: boolean;
}

/** Incrementally consumes JSON events, including older streams without partial messages. */
export class WatchUsage {
  private messages = new Map<string, MessageUsage>();
  private pending = newMessage();
  private streamingId: string | undefined;
  private modelTotal: number | undefined;
  private runUsage: number | undefined;
  private speedBaseline: SpeedBaseline | undefined;
  private estimatedSpeed: number | undefined;

  private message(id: string): MessageUsage {
    let message = this.messages.get(id);
    if (!message) {
      message = this.pending;
      this.pending = newMessage();
      this.messages.set(id, message);
    }
    return message;
  }

  private current(): MessageUsage {
    return this.streamingId === undefined ? this.pending : this.messages.get(this.streamingId)!;
  }

  private resetTurn(): void {
    this.messages.clear();
    this.pending = newMessage();
    this.streamingId = undefined;
    this.speedBaseline = undefined;
  }

  /**
   * When message_delta reports the real output count for the message being measured,
   * rescale the character-based rate once to the real token scale. Only message_delta
   * counts are final; a small message_start usage must not distort the rate.
   */
  private correctSpeed(message: MessageUsage, usage: Usage | undefined): void {
    const reported = count(usage?.output_tokens);
    if (reported <= 0) return;
    const baseline = this.speedBaseline;
    if (!baseline || baseline.message !== message || baseline.corrected || baseline.rate === undefined) return;
    const estimated = estimatedOutput(message);
    if (estimated <= 0) return;
    this.estimatedSpeed = baseline.rate * (message.output / estimated);
    baseline.corrected = true;
  }

  // Stream JSON is external data; each usage field is checked before it contributes to the count.
  observe(event: any): void {
    if (!event || typeof event !== "object") return;
    if (event.type === "harness" && event.subtype === "run") {
      this.resetTurn();
      this.modelTotal = undefined;
      this.runUsage = undefined;
      this.estimatedSpeed = undefined;
      return;
    }
    if (event.type === "system" && event.subtype === "thinking_tokens") {
      this.current().thinking += count(event.estimated_tokens_delta);
      return;
    }
    if (event.type === "stream_event") {
      const stream = event.event;
      if (stream?.type === "message_start" && typeof stream.message?.id === "string") {
        updateUsage(this.message(stream.message.id), stream.message.usage);
        this.streamingId = stream.message.id;
      } else if (stream?.type === "message_delta") {
        const message = this.current();
        updateUsage(message, stream.usage);
        this.correctSpeed(message, stream.usage);
      } else if (stream?.type === "content_block_delta") {
        const delta = stream.delta;
        if (typeof delta?.thinking === "string") this.current().thinkingChars += delta.thinking.length;
        if (typeof delta?.text === "string") this.current().outputChars += delta.text.length;
        if (typeof delta?.partial_json === "string") this.current().outputChars += delta.partial_json.length;
      } else if (stream?.type === "message_stop") {
        this.streamingId = undefined;
      }
      return;
    }
    if (event.type === "assistant" && typeof event.message?.id === "string") {
      updateUsage(this.message(event.message.id), event.message.usage);
      return;
    }
    if (event.type === "result") {
      if (event.usage && typeof event.usage === "object") {
        this.runUsage = (this.runUsage ?? 0) + count(event.usage.input_tokens) + count(event.usage.output_tokens);
      }
      if (event.modelUsage && typeof event.modelUsage === "object") {
        const models = Object.values(event.modelUsage) as any[];
        if (models.some((model) => typeof model?.inputTokens === "number" || typeof model?.outputTokens === "number")) {
          this.modelTotal = models.reduce((sum, model) => sum + count(model?.inputTokens) + count(model?.outputTokens), 0);
        }
      }
      this.resetTurn();
    }
  }

  /**
   * Called by the UI once per refresh, after new events were observed. `now` is milliseconds.
   * The first sample of a message that already has output is only a baseline, so loading a
   * long log never spikes; the clock starts when output begins, not when message_start
   * arrives, because a server may spend seconds processing the prompt first. A later sample
   * of the same message yields the growth rate, kept until a new run.
   */
  sample(now: number): void {
    const message = this.current();
    if (this.speedBaseline?.message !== message) {
      if (estimatedOutput(message) <= 0) return;
      this.speedBaseline = { message, tokens: estimatedOutput(message), time: now, rate: undefined, corrected: false };
      return;
    }
    if (this.speedBaseline.corrected) return;
    const elapsed = now - this.speedBaseline.time;
    if (elapsed < MIN_MEASURE_MS) return;
    const growth = estimatedOutput(message) - this.speedBaseline.tokens;
    if (growth <= 0) return;
    const rate = growth / (elapsed / 1000);
    this.speedBaseline.rate = rate;
    this.estimatedSpeed = rate;
  }

  /** Tokens per second of the last measured generation, or undefined if never measured. */
  speed(): number | undefined {
    return this.estimatedSpeed;
  }

  /** The reported baseline plus the best available usage from the unfinished turn. */
  value(reported: number | undefined): { total: number; estimated: boolean } | undefined {
    const baseline = this.modelTotal ?? this.runUsage ?? reported;
    let live = total(this.pending);
    for (const message of this.messages.values()) live += total(message);
    if (baseline === undefined && live === 0) return undefined;
    return { total: (baseline ?? 0) + live, estimated: live > 0 };
  }
}
