import type { FastifyInstance } from 'fastify';
import { sendProblem } from './problem.ts';

// T-25 / NFR-06 (ADR-0007): load shedding. When the instance is saturated a new request is refused
// at once with 503 + Retry-After instead of waiting in an ever-longer queue. Two signals:
// - in flight: requests accepted and not yet answered (closed) reach `maxInFlight`;
// - database pool wait: a bank transaction waited longer than `maxPoolWaitMs` for a connection
//   (time from asking for the transaction to its first statement); new requests are then refused
//   for `coolDownMs`, after which they are admitted again and the next wait is measured afresh.
//   The clock is monotonic (performance.now), and the cool-down end is never further ahead than
//   `coolDownMs`, so even a clock that steps back recovers within one cool-down.
// The check runs before anything else (onRequest), so a refused request did no work: a 503 never
// follows a commit, and a confirmed attempt (one transaction) is either stored and answered or
// never started. GET /api/v1/health is never refused (it is the monitor's cheap probe), and once
// the load is gone the in-flight count falls and the cool-down lapses: recovery needs no restart.

export interface OverloadOptions {
  maxInFlight: number;
  maxPoolWaitMs: number;
  coolDownMs: number;
  retryAfterS: number;
}

export const OVERLOAD: OverloadOptions = {
  maxInFlight: 1000,
  maxPoolWaitMs: 1000,
  coolDownMs: 1000,
  retryAfterS: 5,
};

export class OverloadGuard {
  readonly opts: OverloadOptions;
  readonly #clock: () => number;
  #inFlight = 0;
  #slowUntil = 0;
  #shed = 0;

  constructor(over: Partial<OverloadOptions> = {}, clock: () => number = () => performance.now()) {
    this.opts = { ...OVERLOAD, ...over };
    this.#clock = clock;
  }

  /** 0 = admitted (and counted until `done`); otherwise the Retry-After seconds. O(1). */
  admit(): number {
    if (this.#inFlight >= this.opts.maxInFlight || this.#saturated()) {
      this.#shed += 1;
      return this.opts.retryAfterS;
    }
    this.#inFlight += 1;
    return 0;
  }

  done(): void {
    this.#inFlight = Math.max(0, this.#inFlight - 1);
  }

  /** Records how long a transaction waited for a pool connection. O(1). */
  poolWait(ms: number): void {
    if (ms > this.opts.maxPoolWaitMs) this.#slowUntil = this.#clock() + this.opts.coolDownMs;
  }

  stats() {
    return {
      inFlight: this.#inFlight,
      shed: this.#shed,
      saturated: this.#saturated(),
    };
  }

  /** Inside the cool-down; an end more than `coolDownMs` ahead (clock stepped back) is clamped. */
  #saturated(): boolean {
    const now = this.#clock();
    this.#slowUntil = Math.min(this.#slowUntil, now + this.opts.coolDownMs);
    return now < this.#slowUntil;
  }
}

declare module 'fastify' {
  interface FastifyInstance {
    overload: OverloadGuard;
  }
}

const HEALTH = '/api/v1/health';

/** Registers the guard as the first onRequest hook. Each admitted request is released once. */
export function registerOverload(app: FastifyInstance, guard: OverloadGuard): void {
  app.decorate('overload', guard);
  app.addHook('onRequest', async (req, reply) => {
    if (req.routeOptions.url === HEALTH) return;
    const wait = guard.admit();
    if (wait > 0) return sendProblem(reply.header('retry-after', String(wait)), 503);
    // 'close' is emitted once per response, whether it finished, failed or the client went away.
    reply.raw.once('close', () => guard.done());
  });
}
