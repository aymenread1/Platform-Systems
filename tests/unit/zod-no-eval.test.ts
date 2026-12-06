// FIX-28 (D2-15): the web app runs under `script-src 'self'` (no 'unsafe-eval'). zod probes
// `new Function('')` when the first object schema is built and compiles a parser with it on the
// first parse; the CSP blocks both and zod falls back, but Chrome still records an eval violation
// (one "Content security policy" entry in the Issues panel on every page). The web entry imports
// lib/no-eval.ts first, which calls zodWithoutEval() before @beh/shared builds any schema; then
// neither building nor parsing constructs a Function. Its own process (node --test), so zod's
// cached probe starts fresh.
import assert from 'node:assert/strict';
import { test } from 'node:test';

test('FR-02 (CSP, no eval): with the web entry order (no-eval first), building and parsing schemas constructs no Function', async () => {
  const real = globalThis.Function;
  let constructed = 0;
  globalThis.Function = new Proxy(real, {
    construct(target, args) {
      constructed++;
      return Reflect.construct(target, args);
    },
  });
  try {
    await import('../../apps/web/src/lib/no-eval.ts');
    const { sessionResponseSchema } = await import('@beh/shared');
    assert.ok(sessionResponseSchema.safeParse({ me: null }).success);
    assert.ok(sessionResponseSchema.safeParse({ me: null }).success);
  } finally {
    globalThis.Function = real;
  }
  assert.equal(constructed, 0);
});
