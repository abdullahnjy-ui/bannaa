// In-memory sliding-window rate limiter for abuse protection (login, signup,
// password reset, API bursts). Counters reset on restart, which is acceptable
// for throttling; durable limits (builds/day, tokens/month) live in SQLite.
'use strict';

class RateLimiter {
  constructor() { this.hits = new Map(); this.timer = setInterval(() => this.sweep(), 60000); this.timer.unref(); }
  /** Returns { ok, retryAfter } and records the hit. */
  hit(key, limit, windowMs) {
    const t = Date.now();
    const arr = (this.hits.get(key) || []).filter((x) => x > t - windowMs);
    if (arr.length >= limit) { this.hits.set(key, arr); return { ok: false, retryAfter: Math.ceil((arr[0] + windowMs - t) / 1000) }; }
    arr.push(t); this.hits.set(key, arr);
    return { ok: true, retryAfter: 0 };
  }
  peek(key, limit, windowMs) {
    const t = Date.now();
    const arr = (this.hits.get(key) || []).filter((x) => x > t - windowMs);
    return arr.length >= limit ? { ok: false, retryAfter: Math.ceil((arr[0] + windowMs - t) / 1000) } : { ok: true };
  }
  reset(key) { this.hits.delete(key); }
  sweep() { const t = Date.now(); for (const [k, v] of this.hits) if (!v.length || v[v.length - 1] < t - 3600000) this.hits.delete(k); }
}

module.exports = { RateLimiter };
