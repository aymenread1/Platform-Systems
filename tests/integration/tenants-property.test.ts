// FIX-03 / FR-04 (critical, D-03): bank creation through POST /platform/tenants.
// 1. All five inputs (name_ar, name_en, slug, admin_email, seat_limit) crossed 3-wise with robust
//    BVA lengths/values (min−1, min, min+1, nominal, max−1, max, max+1). Why 3-wise and not 7⁵ =
//    16,807 creates: the five rules are independent (one schema each, no rule reads two fields),
//    so any fault needs at most the combination of a few of them; with more than four variables a
//    strength-3 covering array (every value combination of any three fields, 487 rows) replaces the
//    product. The interacting DB-level trio (slug × name_ar × seat_limit) stays crossed 7³ in
//    tests/integration/tenancy.test.ts.
// 2. A fast-check property over the create rules: for any input (valid and invalid classes of every
//    field, wrong types, an extra key, a reused slug or address), the answer is 201 exactly when the
//    SRS rules hold and the slug and address are free; 409 SLUG_TAKEN / EMAIL_TAKEN when only those
//    fail; 422 otherwise — and the number of banks grows by one exactly on 201, with the names
//    trimmed and the first bank_admin's address case-folded.
import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { EMAIL_TAKEN, SLUG_TAKEN } from '@beh/shared';
import fc from 'fast-check';
import type { FastifyInstance } from 'fastify';
import { cover3 } from '../unit/covering-array.ts';
import * as a from './admin-helpers.ts';
import * as h from './helpers.ts';

const dbs = h.openDbs();
const URL = '/api/v1/platform/tenants';
let server: FastifyInstance;
let root: string;

before(async () => {
  await h.prepare(dbs);
  server = await a.buildServer(dbs);
});
beforeEach(async () => {
  await h.reset(dbs);
  root = await a.seeded(dbs, await h.seed(dbs), 'platform');
});
after(async () => {
  await h.reset(dbs);
  await server.close();
  await dbs.db.end();
  await dbs.owner.end();
});

const len7 = (min: number, max: number) => [
  min - 1,
  min,
  min + 1,
  Math.floor((min + max) / 2),
  max - 1,
  max,
  max + 1,
];
const inRange = (n: number, min: number, max: number) => n >= min && n <= max;
const create = (payload: unknown) => a.call(server, 'POST', URL, root, payload);
const banks = async () => (await h.countRows(dbs, 'tenants')) as number;

/** A slug of exactly `n` characters, unique per `i` when n ≥ 3 (shorter ones are refused anyway). */
const slugOf = (n: number, i: number) => `s${i.toString(36)}`.padEnd(n, '-').slice(0, n);

/** An address of exactly `n` characters, unique per `i` (i < 1,296) when n ≥ 6. */
function emailOf(n: number, i: number): string {
  const t = i.toString(36).padStart(2, '0');
  if (n < 8) return `${t[0]}@${t[1]}${'d'.repeat(Math.max(0, n - 6))}.sa`.slice(0, n);
  const local = `${t}${'a'.repeat(62)}`.slice(0, Math.min(64, n - 6));
  return `${local}@${'d'.repeat(n - local.length - 4)}.sa`;
}

test('FR-04: create 3-wise over name_ar × name_en × slug × admin_email × seat_limit (robust values, 487 rows) → 201 only when all five hold', async () => {
  const rows = cover3({
    nameAr: len7(2, 120),
    nameEn: len7(2, 120),
    slug: len7(3, 40),
    email: len7(6, 254),
    seats: len7(1, 100_000),
  });
  let created = 0;
  for (const [i, c] of rows.entries()) {
    const body = {
      nameAr: 'ب'.repeat(c.nameAr),
      nameEn: 'B'.repeat(c.nameEn),
      slug: slugOf(c.slug, i),
      adminEmail: emailOf(c.email, i),
      seatLimit: c.seats,
    };
    const ok =
      inRange(c.nameAr, 2, 120) &&
      inRange(c.nameEn, 2, 120) &&
      inRange(c.slug, 3, 40) &&
      inRange(c.email, 6, 254) &&
      inRange(c.seats, 1, 100_000);
    const res = await create(body);
    assert.equal(res.statusCode, ok ? 201 : 422, `row ${i}: ${JSON.stringify(c)}`);
    if (ok) {
      created++;
      assert.deepEqual(
        [res.json().slug, res.json().nameEn, res.json().seatLimit],
        [body.slug, body.nameEn, body.seatLimit],
      );
    }
  }
  assert.ok(created > 0 && created < rows.length, `${created} of ${rows.length}`);
  assert.equal(await banks(), 3 + created, 'the 3 seeded banks plus one per 201');
});

type Field<T> = { value: T; ok: boolean };
const ok = <T>(value: T): Field<T> => ({ value, ok: true });
const bad = <T>(value: T): Field<T> => ({ value, ok: false });

const ARABIC = [...'بنكالريضمصفوحد'];
/** A name: trimmed length decides; padded with spaces sometimes; wrong types are invalid. */
const nameArb = fc.oneof(
  {
    weight: 6,
    arbitrary: fc
      .string({ minLength: 2, maxLength: 120, unit: fc.constantFrom(...ARABIC) })
      .map((s) => ok<unknown>(s)),
  },
  fc
    .tuple(
      fc.nat({ max: 125 }),
      fc.constantFrom('', ' ', '  '),
      fc.constantFrom(...ARABIC, 'a', 'Z', ' '),
    )
    .map(([n, pad, ch]) => {
      const core =
        n === 0
          ? ''
          : `${ch === ' ' ? 'x' : ch}${ch.repeat(Math.max(0, n - 2))}${n > 1 ? 'y' : ''}`;
      const s = `${pad}${core}${pad}`;
      return { value: s, ok: inRange(s.trim().length, 2, 120) };
    }),
  fc.constantFrom(bad(42), bad(null), bad(['بنك'])),
);
const slugArb = (i: () => number) =>
  fc.oneof(
    {
      weight: 6,
      arbitrary: fc.integer({ min: 3, max: 40 }).map((n) => ok<unknown>(slugOf(n, i()))),
    },
    fc.nat({ max: 45 }).map((n) => {
      const s = slugOf(n, i());
      return { value: s, ok: inRange(n, 3, 40) };
    }),
    fc.constantFrom(
      bad('Bank-1'),
      bad('my bank'),
      bad('my_bank'),
      bad('بنك-1'),
      bad("x'; drop table tenants; --"),
      bad(7),
    ),
  );
const emailArb = (i: () => number) =>
  fc.oneof(
    {
      weight: 6,
      arbitrary: fc.integer({ min: 6, max: 254 }).map((n) => ok<unknown>(emailOf(n, i()))),
    },
    fc.tuple(fc.integer({ min: 4, max: 256 }), fc.boolean()).map(([n, upper]) => {
      const e = emailOf(n, i());
      return { value: upper ? e.toUpperCase() : e, ok: inRange(n, 6, 254) };
    }),
    fc.constantFrom(bad(''), bad('no-at.sa'), bad('two@@b.sa'), bad('sp ace@b.sa'), bad(5)),
  );
const seatArb = fc.oneof(
  { weight: 6, arbitrary: fc.integer({ min: 1, max: 100_000 }).map((n) => ok<unknown>(n)) },
  fc.integer({ min: -3, max: 100_003 }).map((n) => ({ value: n, ok: inRange(n, 1, 100_000) })),
  fc.constantFrom(ok(1), ok(100_000), bad(0), bad(100_001), bad(1.5), bad('10'), bad(null)),
);

/** A 201: the bank as sent (names trimmed) and its first bank_admin with the address case-folded. */
async function assertCreated(body: Record<string, unknown>, t: Record<string, unknown>) {
  assert.deepEqual(
    [t.nameAr, t.nameEn, t.slug, t.seatLimit, t.active, t.seatsUsed],
    [String(body.nameAr).trim(), String(body.nameEn).trim(), body.slug, body.seatLimit, true, 0],
  );
  const [u] = await h.unrestricted(
    dbs,
    ['users'],
    (tx) => tx`select email::text as email, role::text as role from users
               where tenant_id = ${String(t.id)}`,
  );
  assert.deepEqual({ ...u }, { email: String(body.adminEmail).toLowerCase(), role: 'bank_admin' });
}

type Twist = 'none' | 'slug' | 'email' | 'extra';
type Prior = { slug: string; email: string } | undefined;

/** The request body: a twist reuses the last created slug or address, or adds a forbidden key. */
function bodyOf(f: Record<string, Field<unknown>>, twist: Twist, prior: Prior) {
  const body: Record<string, unknown> = {
    nameAr: f.nameAr?.value,
    nameEn: f.nameEn?.value,
    slug: twist === 'slug' && prior ? prior.slug : f.slug?.value,
    adminEmail: twist === 'email' && prior ? prior.email.toUpperCase() : f.email?.value,
    seatLimit: f.seats?.value,
  };
  if (twist === 'extra') body.tenantId = '00000000-0000-4000-8000-000000000001';
  const reused = prior !== undefined && (twist === 'slug' || twist === 'email');
  const valid =
    twist !== 'extra' &&
    ['nameAr', 'nameEn', 'seats'].every((k) => f[k]?.ok) &&
    ((twist === 'slug' && prior !== undefined) || f.slug?.ok === true) &&
    ((twist === 'email' && prior !== undefined) || f.email?.ok === true);
  return { body, reused, valid };
}

test('FR-04: property — for any create input, 201 ⇔ the SRS rules hold and slug/address are free; else 409 or 422; banks +1 only on 201', async () => {
  let n = 0;
  const next = () => n++;
  const done: Array<{ slug: string; email: string }> = [];
  const fields = fc.record({
    nameAr: nameArb,
    nameEn: nameArb,
    slug: slugArb(next),
    email: emailArb(next),
    seats: seatArb,
  });
  const twists = fc.constantFrom<Twist>('none', 'slug', 'email', 'extra');
  await fc.assert(
    fc.asyncProperty(fields, twists, async (f, twist) => {
      const { body, reused, valid } = bodyOf(f, twist, done.at(-1));
      const before = await banks();
      const res = await create(body);
      const want = !valid ? 422 : reused ? 409 : 201;
      assert.equal(res.statusCode, want, JSON.stringify(body));
      if (want === 409) assert.equal(res.json().type, twist === 'slug' ? SLUG_TAKEN : EMAIL_TAKEN);
      if (want === 201) {
        await assertCreated(body, res.json());
        done.push({ slug: String(body.slug), email: String(body.adminEmail).toLowerCase() });
      }
      assert.equal(await banks(), before + (want === 201 ? 1 : 0));
    }),
    { numRuns: 150 },
  );
  assert.ok(done.length > 0, 'some inputs were valid');
});
