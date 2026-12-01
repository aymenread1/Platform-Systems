// T-25 (NFR-05, ADR-0007): the in-memory request limits of one app instance. Every limit answers
// 429 with Retry-After; the numbers are set well above real use (ADR-0007 gives the reasoning).
// Multi-instance note: each instance counts on its own, so N instances allow up to N × the limit;
// a deployment with more than one instance must also limit at the reverse proxy.

/**
 * Fixed-window counter per key, in memory. A hit costs one Map lookup; the map is bounded
 * (`maxKeys`, oldest window evicted first, O(1)), so a flood of distinct keys cannot grow memory
 * without limit.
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
    if (!w || this.#expired(w.start, nowMs)) {
      this.hits.delete(key);
      if (this.hits.size >= this.maxKeys) {
        this.hits.delete(this.hits.keys().next().value as string);
      }
      w = { start: nowMs, count: 0 };
      this.hits.set(key, w);
    }
    w.count += 1;
    if (w.count <= this.limit) return 0;
    return this.#wait(w.start, nowMs);
  }

  /** Like `hit` but counts nothing: 0 while the key still has room in its window. O(1). */
  peek(key: string, nowMs: number): number {
    const w = this.hits.get(key);
    if (!w || this.#expired(w.start, nowMs) || w.count < this.limit) return 0;
    return this.#wait(w.start, nowMs);
  }

  /** Past its end, or the clock stepped back before its start (never a window that cannot end). */
  #expired(start: number, nowMs: number): boolean {
    return nowMs < start || nowMs - start >= this.windowMs;
  }

  #wait(start: number, nowMs: number): number {
    return Math.max(1, Math.ceil((start + this.windowMs - nowMs) / 1000));
  }

  get size(): number {
    return this.hits.size;
  }
}

/** At most `max` concurrent holders per key (e.g. one export at a time per session). */
export class SlotLimiter {
  readonly #held = new Map<string, number>();
  readonly max: number;

  constructor(max: number) {
    this.max = max;
  }

  /** A release function (safe to call twice), or null when the key already holds `max`. O(1). */
  take(key: string): (() => void) | null {
    const n = this.#held.get(key) ?? 0;
    if (n >= this.max) return null;
    this.#held.set(key, n + 1);
    let done = false;
    return () => {
      if (done) return;
      done = true;
      const left = (this.#held.get(key) ?? 1) - 1;
      if (left > 0) this.#held.set(key, left);
      else this.#held.delete(key);
    };
  }

  held(key: string): number {
    return this.#held.get(key) ?? 0;
  }
}

/**
 * Keys seen recently (e.g. session-token hashes a lookup found valid), each for `ttlMs` after it
 * was last seen; at most `maxKeys`, the least recently seen evicted first. O(1) per call.
 */
export class RecentKeys {
  readonly #seen = new Map<string, number>();
  readonly ttlMs: number;
  readonly maxKeys: number;

  constructor(ttlMs: number, maxKeys: number) {
    this.ttlMs = ttlMs;
    this.maxKeys = maxKeys;
  }

  add(key: string, nowMs: number): void {
    this.#seen.delete(key);
    if (this.#seen.size >= this.maxKeys)
      this.#seen.delete(this.#seen.keys().next().value as string);
    this.#seen.set(key, nowMs);
  }

  /** Seen within the TTL; a clock that stepped back before the sighting does not count. */
  has(key: string, nowMs: number): boolean {
    const at = this.#seen.get(key);
    return at !== undefined && nowMs >= at && nowMs - at < this.ttlMs;
  }
}

export interface RateRule {
  limit: number;
  windowMs: number;
}

const MIN = 60_000;

/** The window limits (ADR-0007). Keys: client address (/64 for IPv6), user, or bank. */
export interface RateLimits {
  /** Requests that carry a session cookie, per address, counted before the session lookup. */
  cookieIp: RateRule;
  /** Session lookups that found no valid session, per address; at the limit the lookup is skipped. */
  badSessionIp: RateRule;
  /** State-changing requests of a trainee (quiz, scenario check/attempt, placement, vocab, final). */
  learnWrite: RateRule;
  /** State-changing requests of a manager, bank admin or platform admin. */
  adminWrite: RateRule;
  /** The bank admin's user list and search. */
  userSearch: RateRule;
  /** Import uploads (each one checks up to 5,000 e-mail addresses) per admin. */
  importUpload: RateRule;
  /** Report exports (XLSX/PDF) per bank. */
  exportTenant: RateRule;
  /** Certificate PDFs per bank. */
  certificatePdfTenant: RateRule;
  /** Exports or certificate PDFs one session may have in progress at once. */
  sessionExports: number;
  /** Seconds a refused export (another one in progress) is told to wait. */
  slotRetryAfterS: number;
  /** How many session tokens recently found valid are remembered (60 s each, see badSessionIp). */
  validTokens: number;
}

export const RATE_LIMITS: RateLimits = {
  cookieIp: { limit: 6000, windowMs: MIN },
  badSessionIp: { limit: 600, windowMs: MIN },
  learnWrite: { limit: 120, windowMs: MIN },
  adminWrite: { limit: 120, windowMs: MIN },
  userSearch: { limit: 120, windowMs: MIN },
  importUpload: { limit: 30, windowMs: 60 * MIN },
  exportTenant: { limit: 60, windowMs: MIN },
  certificatePdfTenant: { limit: 300, windowMs: MIN },
  sessionExports: 1,
  slotRetryAfterS: 5,
  validTokens: 20_000,
};

/** How long a token found valid may skip the address's failed-lookup budget (ADR-0007). */
const VALID_TOKEN_TTL_MS = MIN;

export type RuleName = Exclude<
  keyof RateLimits,
  'sessionExports' | 'slotRetryAfterS' | 'validTokens'
>;
/**
 * The limits a route can ask for in its config (`config: { rateLimit }`), and what they key on.
 * The two per-bank file limits are counted only once the export starts (its query valid and the
 * user's export slot taken: limits.ts holdExportSlot); before that they are only peeked.
 */
export const ROUTE_RULES = {
  userSearch: 'user',
  importUpload: 'user',
  exportTenant: 'tenant',
  certificatePdfTenant: 'tenant',
} as const satisfies Partial<Record<RuleName, 'user' | 'tenant'>>;
export type RouteRule = keyof typeof ROUTE_RULES;

export const SLOT_RULES: ReadonlySet<RouteRule> = new Set(['exportTenant', 'certificatePdfTenant']);

/** Every limiter of one app instance, on one monotonic clock (unless a test passes its own). */
export class Limiters {
  readonly rules: RateLimits;
  readonly #windows: Record<RuleName, WindowLimiter>;
  readonly #slots: SlotLimiter;
  readonly #valid: RecentKeys;
  readonly #clock: () => number;

  constructor(over: Partial<RateLimits> = {}, clock: () => number = () => performance.now()) {
    this.rules = { ...RATE_LIMITS, ...over };
    this.#clock = clock;
    const w = (r: RateRule) => new WindowLimiter(r.limit, r.windowMs);
    const r = this.rules;
    this.#windows = {
      cookieIp: w(r.cookieIp),
      badSessionIp: w(r.badSessionIp),
      learnWrite: w(r.learnWrite),
      adminWrite: w(r.adminWrite),
      userSearch: w(r.userSearch),
      importUpload: w(r.importUpload),
      exportTenant: w(r.exportTenant),
      certificatePdfTenant: w(r.certificatePdfTenant),
    };
    this.#slots = new SlotLimiter(r.sessionExports);
    this.#valid = new RecentKeys(VALID_TOKEN_TTL_MS, r.validTokens);
  }

  /** Counts a hit on `rule` for `key`: 0 = allowed, else Retry-After seconds. */
  hit(rule: RuleName, key: string): number {
    return this.#windows[rule].hit(key, this.#clock());
  }

  /** 0 while `key` has room under `rule` (nothing counted), else Retry-After seconds. */
  peek(rule: RuleName, key: string): number {
    return this.#windows[rule].peek(key, this.#clock());
  }

  /** One of the user's export slots, or null when it already has `sessionExports` running. */
  exportSlot(userKey: string): (() => void) | null {
    return this.#slots.take(userKey);
  }

  /** A session lookup found this token (hash) valid. */
  sawValid(tokenKey: string): void {
    this.#valid.add(tokenKey, this.#clock());
  }

  /** The token was found valid within the last minute. */
  recentlyValid(tokenKey: string): boolean {
    return this.#valid.has(tokenKey, this.#clock());
  }
}
