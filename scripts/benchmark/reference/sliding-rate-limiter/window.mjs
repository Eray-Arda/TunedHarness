export const positive = (n, name) => { if (!Number.isInteger(n) || n < 1) throw new RangeError(`${name} must be a positive integer`); return n; };
export const instant = (now) => { if (typeof now !== "number" || !Number.isFinite(now)) throw new TypeError("now must be a finite number"); return now; };
export class SlidingWindow {
  constructor({ limit, windowMs } = {}) {
    this.limit = positive(limit, "limit");
    this.windowMs = positive(windowMs, "windowMs");
    this.events = [];
  }
  #active(now) { return this.events.filter((t) => now - t < this.windowMs); }
  peek(now = Date.now()) {
    const active = this.#active(instant(now));
    const allowed = active.length < this.limit;
    return { allowed, remaining: Math.max(0, this.limit - active.length), retryAfterMs: allowed ? 0 : active[0] + this.windowMs - now };
  }
  consume(now = Date.now()) {
    const d = this.peek(now);
    this.events = this.#active(now);
    if (!d.allowed) return d;
    this.events.push(now);
    return { ...d, remaining: this.limit - this.events.length };
  }
  reset() { this.events = []; }
}
