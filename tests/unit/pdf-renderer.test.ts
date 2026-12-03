// T-21 (FR-19 / FR-17, ADR-0004) critical: the PDF renderer's limits with a fake browser — at most
// 2 pages render at once, 20 more wait (FIFO), the 21st waiting job is refused (503 path); every
// render has a deadline (also while the browser launches); the browser starts lazily, restarts
// after a crash or a failed launch; close() refuses new and queued jobs and drains running ones.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import fc from 'fast-check';
import {
  PdfBusyError,
  PdfClosedError,
  type PdfEngine,
  type PdfJob,
  type PdfLimits,
  PdfRenderer,
  PdfTimeoutError,
  PdfUnavailableError,
} from '../../apps/server/src/pdf/renderer.ts';
import { deferred } from '../integration/pdf-helpers.ts';

const JOB: PdfJob = { html: '<p>x</p>', landscape: true, pageNumbers: false };
const LIMITS: PdfLimits = { pages: 2, queue: 20, timeoutMs: 1000, retryAfterS: 5 };

/** A browser whose renders finish only when the test opens `gate` (or the signal aborts). */
function fakeBrowser() {
  const state = {
    running: 0,
    peak: 0,
    order: [] as string[],
    closed: 0,
    launches: 0,
    disconnect: [] as Array<() => void>,
    gate: deferred<void>(),
  };
  const launch = async (): Promise<PdfEngine> => {
    state.launches += 1;
    return {
      onDisconnect: (fn) => state.disconnect.push(fn),
      close: async () => {
        state.closed += 1;
      },
      render: async (job, signal) => {
        state.running += 1;
        state.peak = Math.max(state.peak, state.running);
        try {
          await Promise.race([
            state.gate.promise,
            new Promise((_, reject) =>
              signal.addEventListener('abort', () => reject(new Error('aborted'))),
            ),
          ]);
          state.order.push(job.html);
          return Buffer.from(`%PDF ${job.html}`);
        } finally {
          state.running -= 1;
        }
      },
    };
  };
  return { state, launch };
}

const settle = <T>(p: Promise<T>) =>
  p.then(
    (v) => ({ ok: true as const, v }),
    (e: unknown) => ({ ok: false as const, e }),
  );
const tick = () => new Promise((r) => setImmediate(r));

test('FR-19/NFR-04 (ADR-0004): queue BVA — 2 rendering + 19/20 waiting are accepted, the 21st waiting job is refused', async () => {
  for (const [jobs, refused] of [
    [21, 0],
    [22, 0],
    [23, 1],
    [25, 3],
  ] as const) {
    const { state, launch } = fakeBrowser();
    const r = new PdfRenderer(launch, LIMITS);
    const all = Array.from({ length: jobs }, (_, i) => settle(r.render({ ...JOB, html: `${i}` })));
    await tick();
    assert.deepEqual(
      { active: r.stats().active, queued: r.stats().queued },
      { active: 2, queued: Math.min(jobs - 2, 20) },
    );
    state.gate.resolve();
    const out = await Promise.all(all);
    const busy = out.filter((x) => !x.ok);
    assert.equal(busy.length, refused, `${jobs} jobs`);
    for (const b of busy) {
      assert.ok(b.e instanceof PdfBusyError && b.e instanceof PdfUnavailableError);
      assert.equal(b.e.retryAfterS, 5);
    }
    assert.equal(state.peak, 2, 'never more than 2 pages at once');
    assert.equal(r.stats().peak, 2);
    assert.deepEqual(r.stats(), { active: 0, queued: 0, peak: 2, launches: 1 });
    await r.close();
  }
});

test('FR-19/NFR-04 (ADR-0004): waiting jobs get a page in arrival order (FIFO)', async () => {
  const { state, launch } = fakeBrowser();
  const r = new PdfRenderer(launch, { ...LIMITS, pages: 1 });
  const all = ['a', 'b', 'c', 'd'].map((html) => r.render({ ...JOB, html }));
  await tick();
  state.gate.resolve();
  await Promise.all(all);
  assert.deepEqual(state.order, ['a', 'b', 'c', 'd']);
  await r.close();
});

test('FR-19/NFR-04 (ADR-0004): property — for any burst size and limits, accepted = min(n, pages + queue), peak ≤ pages', async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.integer({ min: 0, max: 40 }),
      fc.integer({ min: 1, max: 4 }),
      fc.integer({ min: 0, max: 25 }),
      async (n, pages, queue) => {
        const { state, launch } = fakeBrowser();
        const r = new PdfRenderer(launch, { ...LIMITS, pages, queue });
        const all = Array.from({ length: n }, () => settle(r.render(JOB)));
        await tick();
        state.gate.resolve();
        const out = await Promise.all(all);
        assert.equal(out.filter((x) => x.ok).length, Math.min(n, pages + queue));
        assert.ok(state.peak <= pages);
        assert.equal(r.stats().active, 0);
        await r.close();
      },
    ),
    { numRuns: 60 },
  );
});

test('FR-19/NFR-04 (ADR-0004): the browser is launched lazily, once, and again after a crash', async () => {
  const { state, launch } = fakeBrowser();
  state.gate.resolve();
  const r = new PdfRenderer(launch, LIMITS);
  assert.equal(state.launches, 0, 'nothing launched before the first PDF');
  await Promise.all([r.render(JOB), r.render(JOB), r.render(JOB)]);
  assert.equal(state.launches, 1);
  for (const fn of state.disconnect) fn(); // the browser process died
  await r.render(JOB);
  assert.equal(state.launches, 2, 'relaunched after the crash');
  assert.equal(r.stats().launches, 2);
  await r.close();
  assert.equal(state.closed, 1, 'the running browser is closed with the renderer');
});

test('FR-19/NFR-04 (ADR-0004): a stale disconnect (an older browser) does not drop the current one', async () => {
  const { state, launch } = fakeBrowser();
  state.gate.resolve();
  const r = new PdfRenderer(launch, LIMITS);
  await r.render(JOB);
  const first = state.disconnect[0] as () => void;
  first();
  await r.render(JOB);
  first(); // the old browser's event again
  await r.render(JOB);
  assert.equal(state.launches, 2);
  await r.close();
});

test('FR-19/NFR-04 (ADR-0004): a failed launch fails that render only; the next one launches again', async () => {
  const { state, launch } = fakeBrowser();
  state.gate.resolve();
  let fail = true;
  const r = new PdfRenderer(async () => {
    if (fail) throw new Error('no chromium');
    return launch();
  }, LIMITS);
  await assert.rejects(r.render(JOB), /no chromium/);
  assert.equal(r.stats().active, 0, 'the page is freed');
  fail = false;
  assert.match((await r.render(JOB)).toString(), /^%PDF/);
  await r.close();
});

test('FR-19/NFR-04 (ADR-0004): a render past its deadline is aborted (PdfTimeoutError) and frees its page', async () => {
  const { launch } = fakeBrowser(); // the gate never opens
  const r = new PdfRenderer(launch, { ...LIMITS, pages: 1, timeoutMs: 30 });
  const late = settle(r.render(JOB));
  const next = settle(r.render(JOB));
  const [a, b] = await Promise.all([late, next]);
  for (const x of [a, b]) assert.ok(!x.ok && x.e instanceof PdfTimeoutError);
  assert.equal(r.stats().active, 0);
  await r.close();
});

test('FR-19/NFR-04 (ADR-0004): a launch that hangs still meets the deadline', async () => {
  const r = new PdfRenderer(() => new Promise<PdfEngine>(() => undefined), {
    ...LIMITS,
    timeoutMs: 20,
  });
  await assert.rejects(r.render(JOB), PdfTimeoutError);
  assert.equal(r.stats().active, 0);
});

test('FR-19/NFR-04 (ADR-0004): an engine error that is not a timeout reaches the caller unchanged', async () => {
  const r = new PdfRenderer(
    async () => ({
      onDisconnect: () => undefined,
      close: async () => undefined,
      render: async () => {
        throw new Error('print failed');
      },
    }),
    LIMITS,
  );
  await assert.rejects(r.render(JOB), /print failed/);
  assert.equal(r.stats().active, 0);
  await r.close();
});

test('FR-19/NFR-04 (ADR-0004): close() refuses queued and new jobs, lets running ones finish, closes the browser', async () => {
  const { state, launch } = fakeBrowser();
  const r = new PdfRenderer(launch, LIMITS);
  const running = [settle(r.render(JOB)), settle(r.render(JOB))];
  const queued = settle(r.render(JOB));
  await tick();
  const closed = r.close();
  const q = await queued;
  assert.ok(!q.ok && q.e instanceof PdfClosedError);
  await assert.rejects(r.render(JOB), PdfClosedError);
  assert.equal(state.closed, 0, 'not closed while pages still render');
  state.gate.resolve();
  for (const x of await Promise.all(running)) assert.ok(x.ok);
  await closed;
  assert.equal(state.closed, 1);
});

test('FR-19/NFR-04 (ADR-0004): close() with no browser launched, or after a failed launch, just ends', async () => {
  const idle = new PdfRenderer(async () => {
    throw new Error('never called');
  }, LIMITS);
  await idle.close();
  const failing = deferred<PdfEngine>();
  const r = new PdfRenderer(() => failing.promise, LIMITS);
  const pending = settle(r.render(JOB));
  await tick();
  failing.reject(new Error('no chromium'));
  const out = await pending;
  assert.ok(!out.ok);
  await r.close();
});

test('FR-19/NFR-04 (ADR-0004): close() does not hang on a launch that never finished (deadline), nor on one that fails late', async () => {
  const hanging = new PdfRenderer(() => new Promise<PdfEngine>(() => undefined), {
    ...LIMITS,
    timeoutMs: 20,
  });
  await assert.rejects(hanging.render(JOB), PdfTimeoutError);
  await hanging.close(); // resolves after one more deadline

  const late = deferred<PdfEngine>();
  const r = new PdfRenderer(() => late.promise, { ...LIMITS, timeoutMs: 20 });
  await assert.rejects(r.render(JOB), PdfTimeoutError);
  const closing = r.close();
  late.reject(new Error('no chromium'));
  await closing;
});
