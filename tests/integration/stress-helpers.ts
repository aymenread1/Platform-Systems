// FIX-04 / gate D-21 (QUALITY ب, critical: a stress test of each critical path): 200 requests at
// once on the write paths of FR-04, FR-06, FR-07, FR-17, FR-18, FR-19 and FR-21, as already done
// for FR-01/02/03/08/09/11/22/23. Invariants are asserted by each test (exact counts, no
// duplicates); these helpers enforce the common rules on every answer:
//   - never a 5xx other than 503;
//   - a 503 is a documented refusal (NFR-06 load shedding, ADR-0004 PDF queue, or a retry-safe
//     serialization/deadlock/statement-timeout abort, app.ts) and always carries Retry-After;
//   - a 429 is the documented per-user export slot (ADR-0007) and always carries Retry-After.
// A client that receives a 503 for a retry-safe abort sends the request again; `served` does so.
import assert from 'node:assert/strict';

export const STRESS = 200;

export interface Answer {
  statusCode: number;
  headers: Record<string, string | string[] | number | undefined>;
  body: string;
}

/** Asserts the common rules on one answer (see the file header). */
export function checkAnswer(r: Answer, label = ''): void {
  assert.ok(r.statusCode < 500 || r.statusCode === 503, `${label} ${r.statusCode} ${r.body}`);
  if (r.statusCode === 503 || r.statusCode === 429) {
    assert.ok(r.headers['retry-after'], `${label} ${r.statusCode} without Retry-After`);
  }
}

/** Sends until the answer is not a 503 (a retry-safe refusal), as a client honouring it does. */
export async function served<R extends Answer>(send: () => Promise<R>, label = ''): Promise<R> {
  for (let i = 0; i < 50; i++) {
    const r = await send();
    checkAnswer(r, label);
    if (r.statusCode !== 503) return r;
    await new Promise((res) => setTimeout(res, 5 + Math.floor(Math.random() * 20)));
  }
  throw new Error(`${label}: still 503 after 50 tries`);
}

/** `n` calls of `fn` started together. */
export const burst = <T>(n: number, fn: (i: number) => Promise<T>): Promise<T[]> =>
  Promise.all(Array.from({ length: n }, (_, i) => fn(i)));

/** Status code → how many answers had it. */
export function tally(rs: readonly Answer[]): Record<number, number> {
  const out: Record<number, number> = {};
  for (const r of rs) out[r.statusCode] = (out[r.statusCode] ?? 0) + 1;
  return out;
}
