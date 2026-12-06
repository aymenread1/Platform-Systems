// ADR-0004: one persistent headless browser turns HTML into PDF. At most `pages` documents render
// at once, at most `queue` more wait in memory (FIFO), and anything beyond is refused at once
// (PdfBusyError → 503 with Retry-After) instead of piling up. Each render has a deadline; the
// browser is launched lazily, relaunched after a crash, and closed with the app.

/** One document to print: self-contained HTML (fonts inline, no network, no script). */
export interface PdfJob {
  html: string;
  landscape: boolean;
  /** Print «page / pages» in the bottom margin (long reports). */
  pageNumbers: boolean;
}

/** What the renderer needs from a browser (chromium.ts adapts Playwright; tests use fakes). */
export interface PdfEngine {
  /** Renders `job`; must stop promptly (and reject) once `signal` aborts. */
  render(job: PdfJob, signal: AbortSignal): Promise<Buffer>;
  /** Called once if the browser process dies or disconnects. */
  onDisconnect(fn: () => void): void;
  close(): Promise<void>;
}

export interface PdfLimits {
  /** Documents rendering at the same time (pages open in the browser). */
  pages: number;
  /** Jobs waiting for a page; one more is refused. */
  queue: number;
  /** Deadline of one render, from the moment it gets a page. */
  timeoutMs: number;
  /** Seconds a refused client is told to wait. */
  retryAfterS: number;
  /**
   * T-25: jobs one owner (bank) may have rendering or waiting at once, so no bank can fill the
   * shared queue; one more is refused like a full queue. Unset → no per-owner cap.
   */
  perOwner?: number;
}

export const PDF_LIMITS: PdfLimits = {
  pages: 2,
  queue: 20,
  timeoutMs: 30_000,
  retryAfterS: 5,
  perOwner: 6,
};

/** The renderer cannot produce this document now; the route answers 503 with Retry-After. */
export class PdfUnavailableError extends Error {
  readonly retryAfterS: number;
  constructor(message: string, retryAfterS: number) {
    super(message);
    this.retryAfterS = retryAfterS;
  }
}
/** The queue is full. */
export class PdfBusyError extends PdfUnavailableError {}
/** The render passed its deadline (its page was closed). */
export class PdfTimeoutError extends PdfUnavailableError {}
/** The renderer is shutting down. */
export class PdfClosedError extends PdfUnavailableError {}

/** `p`, or a rejection as soon as `signal` aborts (a launch that hangs still meets the deadline). */
function abortable<T>(p: Promise<T>, signal: AbortSignal, retryAfterS: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const stop = () => reject(new PdfTimeoutError('pdf render timed out', retryAfterS));
    signal.addEventListener('abort', stop, { once: true });
    p.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
  });
}

interface Waiter {
  resolve: () => void;
  reject: (e: Error) => void;
}

export class PdfRenderer {
  readonly #launch: () => Promise<PdfEngine>;
  readonly #limits: PdfLimits;
  #engine: Promise<PdfEngine> | null = null;
  #active = 0;
  #peak = 0;
  #launches = 0;
  #closed = false;
  readonly #waiting: Waiter[] = [];
  readonly #idle: Array<() => void> = [];
  /** Jobs rendering or waiting, per owner (only owners with at least one). */
  readonly #owned = new Map<string, number>();

  constructor(launch: () => Promise<PdfEngine>, limits: PdfLimits = PDF_LIMITS) {
    this.#launch = launch;
    this.#limits = limits;
  }

  /** Pages rendering now, jobs waiting, the most pages ever rendering at once, launches so far. */
  stats() {
    return {
      active: this.#active,
      queued: this.#waiting.length,
      peak: this.#peak,
      launches: this.#launches,
    };
  }

  /**
   * Waits for a page (or is refused), renders, frees the page. `owner` (the bank) counts against
   * the per-owner cap. O(1) besides the render.
   */
  async render(job: PdfJob, owner?: string): Promise<Buffer> {
    const leave = this.#enter(owner);
    try {
      await this.#acquire();
      try {
        return await this.#run(job);
      } finally {
        this.#release();
      }
    } finally {
      leave();
    }
  }

  /** Counts the job against its owner's cap, or refuses it (PdfBusyError). O(1). */
  #enter(owner: string | undefined): () => void {
    const cap = this.#limits.perOwner;
    if (owner === undefined || cap === undefined) return () => undefined;
    const n = this.#owned.get(owner) ?? 0;
    if (n >= cap)
      throw new PdfBusyError('pdf renderer busy for this owner', this.#limits.retryAfterS);
    this.#owned.set(owner, n + 1);
    return () => {
      const left = (this.#owned.get(owner) ?? 1) - 1;
      if (left > 0) this.#owned.set(owner, left);
      else this.#owned.delete(owner);
    };
  }

  /** Refuses new and queued jobs, lets running ones finish (up to their deadline), then closes. */
  async close(): Promise<void> {
    this.#closed = true;
    for (const w of this.#waiting.splice(0))
      w.reject(new PdfClosedError('pdf renderer closed', this.#limits.retryAfterS));
    if (this.#active > 0) await new Promise<void>((resolve) => this.#idle.push(resolve));
    const engine = this.#engine;
    this.#engine = null;
    if (!engine) return;
    // A launch still pending (its render timed out) gets one more deadline; a failed launch left
    // nothing to close.
    const stopped = engine.then(
      (e) => e.close(),
      () => undefined,
    );
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, this.#limits.timeoutMs);
    });
    await Promise.race([stopped, late]);
    clearTimeout(timer);
  }

  #acquire(): Promise<void> {
    if (this.#closed)
      return Promise.reject(new PdfClosedError('pdf renderer closed', this.#limits.retryAfterS));
    if (this.#active < this.#limits.pages) {
      this.#active += 1;
      this.#peak = Math.max(this.#peak, this.#active);
      return Promise.resolve();
    }
    if (this.#waiting.length >= this.#limits.queue) {
      return Promise.reject(new PdfBusyError('pdf renderer busy', this.#limits.retryAfterS));
    }
    return new Promise((resolve, reject) => this.#waiting.push({ resolve, reject }));
  }

  /** Hands the page straight to the next waiter (FIFO), or frees it. */
  #release(): void {
    const next = this.#waiting.shift();
    if (next) {
      next.resolve();
      return;
    }
    this.#active -= 1;
    if (this.#active === 0) for (const done of this.#idle.splice(0)) done();
  }

  async #run(job: PdfJob): Promise<Buffer> {
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), this.#limits.timeoutMs);
    try {
      const engine = await abortable(this.#browser(), abort.signal, this.#limits.retryAfterS);
      return await engine.render(job, abort.signal);
    } catch (err) {
      if (abort.signal.aborted)
        throw new PdfTimeoutError('pdf render timed out', this.#limits.retryAfterS);
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  /** The running browser, launched on first use and again after a crash or a failed launch. */
  #browser(): Promise<PdfEngine> {
    if (this.#engine) return this.#engine;
    this.#launches += 1;
    const started = this.#launch().then((engine) => {
      engine.onDisconnect(() => {
        if (this.#engine === started) this.#engine = null;
      });
      return engine;
    });
    this.#engine = started;
    started.catch(() => {
      if (this.#engine === started) this.#engine = null;
    });
    return started;
  }
}
