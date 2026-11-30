/**
 * FR-20: per-IP fixed-window limit for the public verify page (30 per minute), in memory.
 *
 * Why in memory and not in the database: the page is public and unauthenticated, so a DB-backed
 * counter would turn every anonymous hit — including a flood — into a database write. Here a hit
 * costs one Map lookup. The map is bounded (`maxKeys`, oldest window evicted first, O(1)), so a
 * flood of distinct addresses cannot grow memory without limit. Multi-instance note: each app
 * instance counts on its own, so N instances allow up to 30 × N per minute per IP; deployments
 * with more than one instance should also limit /verify at the reverse proxy (ARCHITECTURE).
 */
export class WindowLimiter {
  private readonly hits = new Map<string, { start: number; count: number }>();

  readonly limit: number;
  readonly windowMs: number;
  readonly maxKeys: number;

  constructor(limit: number, windowMs: number, maxKeys = 50_000) {
    this.limit = limit;
    this.windowMs = windowMs;
    this.maxKeys = maxKeys;
  }

  /** Counts one hit; returns 0 when allowed, else the seconds until the window resets. O(1). */
  hit(key: string, nowMs: number): number {
    let w = this.hits.get(key);
    if (!w || nowMs - w.start >= this.windowMs) {
      this.hits.delete(key);
      if (this.hits.size >= this.maxKeys) {
        this.hits.delete(this.hits.keys().next().value as string);
      }
      w = { start: nowMs, count: 0 };
      this.hits.set(key, w);
    }
    w.count += 1;
    if (w.count <= this.limit) return 0;
    return Math.max(1, Math.ceil((w.start + this.windowMs - nowMs) / 1000));
  }

  get size(): number {
    return this.hits.size;
  }
}
