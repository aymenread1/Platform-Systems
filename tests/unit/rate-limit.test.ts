// T-25 (NFR-05, NFR-06, ADR-0007) critical: the shared limiters, the load shedder and the PDF
// queue's per-bank cap, on fake clocks. BVA at every limit (n / n+1) and window edge (last ms of
// the window / first ms of the next), properties (never more than the limit pass per window; never
// more than `max` slots held), and recovery of the shedder once the pressure is gone.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import fc from 'fast-check';
import { OVERLOAD, OverloadGuard } from '../../apps/server/src/overload.ts';
import { PdfBusyError, type PdfJob, PdfRenderer } from '../../apps/server/src/pdf/renderer.ts';
import {
  Limiters,
  RATE_LIMITS,
  type RuleName,
  SlotLimiter,
  WindowLimiter,
} from '../../apps/server/src/rate-limit.ts';
import { gatedEngine } from '../integration/pdf-helpers.ts';

test('NFR-05: peek BVA — room until the limit, then the wait; it never counts a hit', () => {
  const l = new WindowLimiter(3, 10_000);
  assert.equal(l.peek('k', 0), 0, 'unknown key');
  for (let i = 1; i <= 2; i++) l.hit('k', 0);
  assert.equal(l.peek('k', 1), 0, 'limit - 1 used');
  assert.equal(l.peek('k', 1), 0, 'peeking twice counts nothing');
  l.hit('k', 1);
  assert.equal(l.peek('k', 2), 10, 'limit used: wait to the end of the window');
  assert.equal(l.peek('k', 9_999), 1, 'last ms of the window');
  assert.equal(l.peek('k', 10_000), 0, 'first ms of the next window');
});

test('NFR-05: slots BVA — max holders, the next refused; release frees one, twice is once', () => {
  const s = new SlotLimiter(2);
  const a = s.take('x');
  const b = s.take('x');
  assert.ok(a && b);
  assert.equal(s.take('x'), null, 'max + 1');
  assert.ok(s.take('y'), 'another key has its own slots');
  a();
  a();
  assert.equal(s.held('x'), 1, 'a double release frees one slot');
  assert.ok(s.take('x'));
  assert.equal(s.take('x'), null);
  b();
  assert.equal(s.held('x'), 1);
});

test('NFR-05 property: slots — for any take/release sequence, never more than max held', () => {
  fc.assert(
    fc.property(fc.array(fc.tuple(fc.boolean(), fc.nat(3)), { maxLength: 200 }), (ops) => {
      const s = new SlotLimiter(1);
      const held: Array<() => void> = [];
      for (const [take, i] of ops) {
        if (take) {
          const r = s.take('k');
          if (r) held.push(r);
        } else held.splice(i % Math.max(1, held.length), 1)[0]?.();
        assert.ok(s.held('k') <= 1);
        assert.equal(s.held('k'), held.length);
      }
    }),
  );
});

const RULES: RuleName[] = [
  'cookieIp',
  'badSessionIp',
  'learnWrite',
  'adminWrite',
  'userSearch',
  'importUpload',
  'exportTenant',
  'certificatePdfTenant',
];

test('NFR-05: every default rule — n pass, n+1 → Retry-After, last ms refused, next window passes', () => {
  for (const rule of RULES) {
    let now = 1_000_000;
    const l = new Limiters({}, () => now);
    const { limit, windowMs } = RATE_LIMITS[rule];
    for (let i = 1; i <= limit; i++) assert.equal(l.hit(rule, 'k'), 0, `${rule} hit ${i}`);
    assert.equal(l.hit(rule, 'k'), windowMs / 1000, `${rule} n+1`);
    assert.equal(l.hit(rule, 'other'), 0, `${rule}: another key`);
    now += windowMs - 1;
    assert.equal(l.hit(rule, 'k'), 1, `${rule}: last ms`);
    now += 1;
    assert.equal(l.hit(rule, 'k'), 0, `${rule}: next window`);
  }
});

test('NFR-05: the rules are kept apart, and a test may override any of them', () => {
  const l = new Limiters({ learnWrite: { limit: 1, windowMs: 1000 } }, () => 0);
  assert.equal(l.hit('learnWrite', 'u'), 0);
  assert.equal(l.hit('learnWrite', 'u'), 1);
  assert.equal(l.hit('adminWrite', 'u'), 0, 'another rule, same key');
  assert.equal(l.peek('adminWrite', 'u'), 0);
  assert.deepEqual(l.rules.adminWrite, RATE_LIMITS.adminWrite);
  const slots = new Limiters({ sessionExports: 2 });
  assert.ok(slots.exportSlot('s') && slots.exportSlot('s'));
  assert.equal(slots.exportSlot('s'), null);
});

test('NFR-05: the defaults are above real use (ADR-0007)', () => {
  // A trainee answers at most a few items a minute; 120 is one write every half second.
  assert.ok(RATE_LIMITS.learnWrite.limit >= 120 && RATE_LIMITS.learnWrite.windowMs === 60_000);
  // A whole bank behind one NAT address: 200 users × ~10 requests a minute = 2,000.
  assert.ok(RATE_LIMITS.cookieIp.limit >= 3 * 2000);
  assert.ok(RATE_LIMITS.sessionExports === 1 && RATE_LIMITS.slotRetryAfterS > 0);
});

test('NFR-06: in flight BVA — max admitted, max + 1 shed with Retry-After, done frees one', () => {
  const g = new OverloadGuard({ maxInFlight: 3 }, () => 0);
  for (let i = 0; i < 3; i++) assert.equal(g.admit(), 0);
  assert.equal(g.admit(), OVERLOAD.retryAfterS, 'max + 1');
  assert.deepEqual(g.stats(), { inFlight: 3, shed: 1, saturated: false });
  g.done();
  assert.equal(g.admit(), 0, 'room again after one finished');
  for (let i = 0; i < 10; i++) g.done();
  assert.equal(g.stats().inFlight, 0, 'never below zero');
});

test('NFR-06: pool wait BVA — max-1 / max admitted; max+1 sheds for the cool-down, then recovers', () => {
  let now = 0;
  const g = new OverloadGuard({ maxPoolWaitMs: 100, coolDownMs: 1000, retryAfterS: 2 }, () => now);
  for (const ms of [99, 100]) {
    g.poolWait(ms);
    assert.equal(g.admit(), 0, `${ms} ms`);
    g.done();
  }
  g.poolWait(101);
  assert.equal(g.stats().saturated, true);
  assert.equal(g.admit(), 2, 'shed at once');
  now = 999;
  assert.equal(g.admit(), 2, 'last ms of the cool-down');
  now = 1000;
  assert.equal(g.admit(), 0, 'recovered without any request finishing');
  assert.deepEqual(g.stats(), { inFlight: 1, shed: 2, saturated: false });
});

test('NFR-06 property: for any arrival/finish sequence, in flight never exceeds the limit', () => {
  fc.assert(
    fc.property(
      fc.array(fc.boolean(), { maxLength: 300 }),
      fc.integer({ min: 1, max: 8 }),
      (ops, max) => {
        const g = new OverloadGuard({ maxInFlight: max }, () => 0);
        let mine = 0;
        for (const arrive of ops) {
          if (arrive && g.admit() === 0) mine += 1;
          else if (!arrive && mine > 0) {
            g.done();
            mine -= 1;
          }
          assert.ok(g.stats().inFlight <= max);
          assert.equal(g.stats().inFlight, mine);
        }
      },
    ),
  );
});

const JOB: PdfJob = { html: '<p>x</p>', landscape: true, pageNumbers: false };
const LIMITS = { pages: 2, queue: 20, timeoutMs: 5000, retryAfterS: 5 };

test('NFR-05 / ADR-0004: per-bank PDF cap BVA — cap jobs in, cap + 1 refused, other banks still served', async () => {
  const fake = gatedEngine();
  const r = new PdfRenderer(fake.launch, { ...LIMITS, perOwner: 3 });
  const a = [1, 2, 3].map(() => r.render(JOB, 'bank-a'));
  await assert.rejects(r.render(JOB, 'bank-a'), PdfBusyError, 'cap + 1');
  const b = r.render(JOB, 'bank-b');
  const none = r.render(JOB);
  await new Promise((res) => setTimeout(res, 10));
  assert.deepEqual([r.stats().active, r.stats().queued], [2, 3], 'b and the unowned job queue');
  fake.state.gate.resolve();
  await Promise.all([...a, b, none]);
  assert.ok(await r.render(JOB, 'bank-a'), 'the cap is freed once its jobs are done');
  await r.close();
});

test('NFR-05 / ADR-0004: a failed job frees its bank slot too; no cap set → only the queue limits', async () => {
  let fail = true;
  const r = new PdfRenderer(
    async () => ({
      onDisconnect: () => undefined,
      close: async () => undefined,
      render: async () => {
        if (fail) throw new Error('crash');
        return Buffer.from('%PDF');
      },
    }),
    { ...LIMITS, perOwner: 1 },
  );
  await assert.rejects(r.render(JOB, 'a'), /crash/);
  fail = false;
  assert.ok(await r.render(JOB, 'a'), 'slot released after the failure');
  const fake = gatedEngine();
  const open = new PdfRenderer(fake.launch, LIMITS);
  const jobs = Array.from({ length: 22 }, () => open.render(JOB, 'a'));
  await assert.rejects(open.render(JOB, 'a'), PdfBusyError, 'the 23rd: queue full');
  fake.state.gate.resolve();
  await Promise.all(jobs);
  await Promise.all([r.close(), open.close()]);
});

test('NFR-06: a clock stepping back after a slow pool wait still recovers within the cool-down', () => {
  let now = 10_000;
  const g = new OverloadGuard({ maxPoolWaitMs: 100, coolDownMs: 1000, retryAfterS: 2 }, () => now);
  g.poolWait(101);
  now = 0; // wall clock stepped back 10 s
  assert.equal(g.admit(), 2, 'still inside the cool-down');
  now = 999;
  assert.equal(g.stats().saturated, true, 'last ms of the cool-down');
  now = 1000;
  assert.equal(g.admit(), 0, 'recovered one cool-down after the step, not 10 s later');
  assert.equal(new OverloadGuard().admit(), 0, 'default clock (monotonic) admits');
});

test('NFR-05: a clock stepping back ends the window — no huge Retry-After, no stuck key', () => {
  for (const rule of ['importUpload', 'cookieIp'] as const) {
    let now = 5 * 3_600_000;
    const l = new Limiters({}, () => now);
    const { limit } = RATE_LIMITS[rule];
    for (let i = 0; i < limit; i++) l.hit(rule, 'k');
    assert.ok(l.hit(rule, 'k') > 0, `${rule}: over the limit`);
    now -= 3_600_000; // stepped back an hour
    assert.equal(l.peek(rule, 'k'), 0, `${rule}: peek sees a fresh window`);
    assert.equal(l.hit(rule, 'k'), 0, `${rule}: a fresh window`);
    for (let i = 1; i < limit; i++) l.hit(rule, 'k');
    assert.equal(l.hit(rule, 'k'), RATE_LIMITS[rule].windowMs / 1000, `${rule}: a full window`);
  }
  assert.equal(new Limiters().hit('learnWrite', 'u'), 0, 'default clock (monotonic)');
});

test('NFR-05: recently valid tokens — TTL BVA (60 s) and a bounded size, oldest evicted', () => {
  let now = 0;
  const l = new Limiters({}, () => now);
  l.sawValid('a');
  assert.equal(l.recentlyValid('a'), true);
  assert.equal(l.recentlyValid('b'), false, 'never seen');
  now = 59_999;
  assert.equal(l.recentlyValid('a'), true, 'last ms of the TTL');
  now = 60_000;
  assert.equal(l.recentlyValid('a'), false, 'TTL over');
  l.sawValid('a');
  now = -1;
  assert.equal(l.recentlyValid('a'), false, 'a clock stepping back forgets it');
  now = 0;
  const small = new Limiters({ validTokens: 3 }, () => now);
  for (const k of ['a', 'b', 'c']) small.sawValid(k);
  small.sawValid('a'); // refreshed: now the newest
  small.sawValid('d');
  assert.deepEqual(
    ['a', 'b', 'c', 'd'].map((k) => small.recentlyValid(k)),
    [true, false, true, true],
    'the oldest (b) evicted at size 3 + 1',
  );
});
