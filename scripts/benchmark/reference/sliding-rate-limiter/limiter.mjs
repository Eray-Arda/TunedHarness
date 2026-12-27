import { SlidingWindow, instant, positive } from "./window.mjs";
const check = (key) => { if (typeof key !== "string" || key === "") throw new TypeError("key must be a non-empty string"); };
export class RateLimiter {
  #windows = new Map();
  constructor({ limit, windowMs, maxKeys = 1000 } = {}) {
    this.limit = positive(limit, "limit");
    this.windowMs = positive(windowMs, "windowMs");
    this.maxKeys = positive(maxKeys, "maxKeys");
  }
  #touch(key) {
    const w = this.#windows.get(key);
    if (w) { this.#windows.delete(key); this.#windows.set(key, w); }
    return w;
  }
  consume(key, now = Date.now()) {
    check(key); instant(now);
    let w = this.#touch(key);
    if (!w) {
      while (this.#windows.size >= this.maxKeys) this.#windows.delete(this.#windows.keys().next().value);
      w = new SlidingWindow({ limit: this.limit, windowMs: this.windowMs });
      this.#windows.set(key, w);
    }
    return w.consume(now);
  }
  peek(key, now = Date.now()) {
    check(key); instant(now);
    return this.#touch(key)?.peek(now) ?? { allowed: true, remaining: this.limit, retryAfterMs: 0 };
  }
  reset(key) { check(key); return this.#windows.delete(key); }
  get keyCount() { return this.#windows.size; }
}
