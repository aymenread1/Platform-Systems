// T-12 / FR-12 (low): GET /api/v1/learn/phrases.
// Techniques: equivalence classes of q (empty, English, Arabic, no match, both languages) and of
// unit (absent, a unit with matches, a unit without, malformed, unknown, draft-only); BVA on the
// length of q (0, 1, 99, 100, 101 and 5000: truncated, never rejected, with the 101st character
// proven to be the one cut); normalisation through the API (TRANSFER, the three hamza forms,
// ta marbuta, alef maqsura, tashkeel, tatweel, digits); role matrix (401/403, privacy gate);
// cross-bank (content is global, a bank-B trainee sees the same list and nothing of bank A);
// cache (reused while the content is unchanged; a published phrase or a new version shows on the
// next request; a draft never shows).
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, test } from 'node:test';
import { PRIVACY_ACK_REQUIRED, phraseListSchema } from '@beh/shared';
import type { FastifyInstance } from 'fastify';
import { withTenant } from '../../apps/server/src/db/tenant.ts';
import { PhraseIndex } from '../../apps/server/src/modules/phrases/service.ts';
import * as h from './helpers.ts';
import * as ph from './phrases-helpers.ts';
import * as p from './placement-helpers.ts';

const dbs = h.openDbs();
const clock: p.Clock = { now: Date.parse('2026-12-01T08:00:00.000Z') };
let ids: Record<h.UserKey, string>;
let server: FastifyInstance;
let seeded: ph.SeedPhrase[];
let unitIds: string[];

before(async () => {
  await h.prepare(dbs);
  await h.ensureContent(dbs);
  seeded = await ph.seededPhrases(dbs);
  unitIds = [...new Set(seeded.map((s) => s.unitId))];
  server = await p.buildServer(dbs, clock);
});
beforeEach(async () => {
  await h.reset(dbs);
  ids = await h.seed(dbs);
});
after(async () => {
  await h.reset(dbs);
  await server.close();
  await dbs.db.end();
  await dbs.owner.end();
});

const session = (k: h.UserKey = 'trainee') =>
  h.insertSession(dbs, { id: ids[k], bank: h.USERS[k].bank }, clock.now);

/** The seeded phrases that contain `needle` (lower case) in English. */
const withEnglish = (needle: string) =>
  seeded.filter((s) => s.en.toLowerCase().includes(needle)).map((s) => s.id);

async function idsFor(params: Record<string, string>, who: h.UserKey = 'trainee') {
  return (await ph.parsed(server, await session(who), params)).phrases.map((x) => x.id);
}

test('FR-12: no q → all 50 published phrases in course order with the 10 units for the filter', async () => {
  const out = await ph.parsed(server, await session(), {});
  assert.equal(out.phrases.length, 50);
  assert.deepEqual(
    out.phrases.map((x) => x.id),
    seeded.map((s) => s.id),
  );
  assert.deepEqual(
    out.units.map((u) => u.id),
    unitIds,
  );
  assert.equal(out.units[0]?.title_en, 'First Impressions at the Counter');
  assert.ok(out.phrases.every((x) => unitIds.includes(x.unitId)));
  // The same with an explicit empty q.
  assert.deepEqual(
    await idsFor({ q: '' }),
    seeded.map((s) => s.id),
  );
});

test('FR-12: q="TRANSFER" finds the phrases that contain "transfer", whatever the case', async () => {
  const expected = withEnglish('transfer');
  assert.equal(expected.length, 3);
  for (const q of [
    'TRANSFER',
    'transfer',
    'Transfer',
    'tRaNsFeR',
    '  transfer  ',
    'ＴＲＡＮＳＦＥＲ',
  ]) {
    assert.deepEqual(await idsFor({ q }), expected, JSON.stringify(q));
  }
});

test('FR-12: Arabic text is found; English and Arabic classes both match, no match → empty 200', async () => {
  assert.equal((await idsFor({ q: 'الحوالة' })).length, 2);
  assert.deepEqual(await idsFor({ q: 'wire transfer please' }), []);
  assert.deepEqual(await idsFor({ q: 'zzzzzz' }), []);
  // A text that is in the English of one phrase and the Arabic of none, and vice versa.
  assert.equal((await idsFor({ q: 'iqama' })).length, 1);
  assert.equal((await idsFor({ q: 'إقامتك' })).length, 1);
  const res = await ph.search(server, await session(), { q: 'zzzzzz' });
  assert.equal(res.statusCode, 200);
  assert.equal(phraseListSchema.parse(res.json()).units.length, 10);
});

test('FR-12: normalisation table through the API — hamza, ta marbuta, alef maqsura, tashkeel, tatweel, digits', async () => {
  const table: Array<[string, string, number]> = [
    // "سأوقف بطاقتك" (unit 5): alef with hamza above
    ['hamza above typed plain', 'ساوقف', 1],
    ['hamza above as written', 'سأوقف', 1],
    ['hamza below for alef', 'سإوقف', 1],
    ['madda for alef', 'سآوقف', 1],
    // "الحوالة" (units 2 and 4): ta marbuta ↔ ha
    ['ta marbuta', 'الحوالة', 2],
    ['ha for ta marbuta', 'الحواله', 2],
    // "من يوم إلى ثلاثة": alef maqsura ↔ ya, hamza below
    ['alef maqsura', 'إلى ثلاثة', 1],
    ['ya for alef maqsura, plain alef', 'الي ثلاثه', 1],
    // "سيُفعّل حسابك": tashkeel on the phrase, none in the query, and the reverse
    ['no tashkeel in the query', 'سيفعل حسابك', 1],
    ['tashkeel in the query', 'سَيُفَعِّل حسابك', 1],
    // "بطاقتك": tatweel inside the query
    ['tatweel', 'بطـــاقتك', 3],
    // "3.74 ريال": Arabic-Indic digits for Western ones
    ['Arabic-Indic digits', '٣.٧٤ ريال', 1],
    ['mixed words and spaces', '  شكرًا   لصبرك  ', 1],
  ];
  for (const [name, q, count] of table) {
    assert.equal((await idsFor({ q })).length, count, `${name}: ${q}`);
  }
});

test('FR-12: BVA on the length of q — 0, 1, 99, 100 (kept) and 101, 5000 (cut to 100) → always 200', async () => {
  const token = await session();
  const all = seeded.length;
  assert.equal((await ph.parsed(server, token, { q: '' })).phrases.length, all);
  assert.ok((await ph.parsed(server, token, { q: 'a' })).phrases.length > 0, 'length 1');
  const expected = withEnglish('transfer');
  const pad = (n: number, tail = '') => `${'transfer'.padEnd(n - tail.length)}${tail}`;
  // 99 characters: the text then blanks, which normalise away → matches.
  assert.equal(pad(99).length, 99);
  assert.deepEqual(
    (await ph.parsed(server, token, { q: pad(99) })).phrases.map((x) => x.id),
    expected,
  );
  // 100 characters ending in "x": nothing is cut, so the "x" stays and nothing matches.
  assert.equal(pad(100, 'x').length, 100);
  assert.deepEqual((await ph.parsed(server, token, { q: pad(100, 'x') })).phrases, []);
  // 101 characters, the 101st being "x": it is cut, the rest is "transfer" + blanks.
  assert.equal(pad(101, 'x').length, 101);
  assert.deepEqual(
    (await ph.parsed(server, token, { q: pad(101, 'x') })).phrases.map((x) => x.id),
    expected,
  );
  // Far over the limit: still 200 (not 422, not 414).
  const huge = await ph.search(server, token, { q: pad(5000, 'x') });
  assert.equal(huge.statusCode, 200);
  assert.equal(phraseListSchema.parse(huge.json()).phrases.length, expected.length);
});

test('FR-12: unit filter — a unit with matches, a unit without, with and without q, in course order', async () => {
  const token = await session();
  const [u1, u2, u4] = [unitIds[0] as string, unitIds[1] as string, unitIds[3] as string];
  const ofUnit = (u: string) => seeded.filter((s) => s.unitId === u).map((s) => s.id);
  assert.deepEqual(
    (await ph.parsed(server, token, { unit: u1 })).phrases.map((x) => x.id),
    ofUnit(u1),
  );
  assert.equal(ofUnit(u1).length, 5);
  assert.deepEqual(
    await idsFor({ unit: u4, q: 'transfer' }),
    withEnglish('transfer').filter((i) => ofUnit(u4).includes(i)),
  );
  assert.equal((await idsFor({ unit: u4, q: 'transfer' })).length, 2);
  assert.equal((await idsFor({ unit: u2, q: 'transfer' })).length, 1);
  assert.deepEqual(await idsFor({ unit: u1, q: 'transfer' }), []);
  // The unit list in the answer does not shrink with the filter (the dropdown needs every unit).
  assert.equal((await ph.parsed(server, token, { unit: u1, q: 'zzz' })).units.length, 10);
});

test('FR-12: bad queries — malformed unit, repeated q, unknown parameter → 422; unknown or draft-only unit → 404', async () => {
  const token = await session();
  const status = async (query: string) => (await ph.phrases(server, token, query)).statusCode;
  assert.equal(await status('?unit=abc'), 422);
  assert.equal(await status('?unit='), 422);
  assert.equal(await status('?unit=1'), 422);
  assert.equal(await status('?q=a&q=b'), 422);
  assert.equal(await status('?unit=a&unit=b'), 422);
  assert.equal(await status('?foo=bar'), 422);
  assert.equal(await status(`?unit=${randomUUID()}`), 404);
  const draftUnit = await ph.addDraftUnit(dbs);
  try {
    assert.equal(await status(`?unit=${draftUnit}`), 404);
    assert.equal((await ph.parsed(server, token, {})).units.length, 10);
  } finally {
    await ph.cleanContent(dbs, [draftUnit]);
  }
  // A 404/422 body is a problem document and reveals nothing else.
  const res = await ph.phrases(server, token, `?unit=${randomUUID()}`);
  assert.match(String(res.headers['content-type']), /^application\/problem\+json/);
  assert.deepEqual(Object.keys(res.json()).sort(), ['status', 'title', 'type']);
});

test('FR-12: roles — trainee, manager and bank admin 200; platform admin 403; no session 401; unacknowledged privacy 403', async () => {
  for (const [who, status] of [
    ['trainee', 200],
    ['manager', 200],
    ['admin', 200],
    ['platform', 403],
  ] as const) {
    const res = await ph.phrases(server, await session(who), '?q=transfer');
    assert.equal(res.statusCode, status, who);
  }
  assert.equal((await ph.phrases(server, undefined)).statusCode, 401);
  assert.equal((await ph.phrases(server, 'not-a-session')).statusCode, 401);
  const token = await session('trainee');
  await h.unrestricted(
    dbs,
    ['privacy_acks'],
    (tx) => tx`delete from privacy_acks where user_id = ${ids.trainee}`,
  );
  const gated = await ph.phrases(server, token);
  assert.equal(gated.statusCode, 403);
  assert.equal(gated.json().type, PRIVACY_ACK_REQUIRED);
});

test('FR-12: cross-bank — a bank-B trainee and a bank-B admin get the same global list; no tenant data in it', async () => {
  const a = await ph.parsed(server, await session('trainee'), { q: 'transfer' });
  const b = await ph.parsed(server, await session('traineeB'), { q: 'transfer' });
  const bAdmin = await ph.parsed(server, await session('adminB'), { q: 'transfer' });
  assert.deepEqual(b, a);
  assert.deepEqual(bAdmin, a);
  const text = JSON.stringify(b);
  for (const secret of [h.BANK_A, h.BANK_B, ids.trainee, ids.manager, 'bank-a.sa']) {
    assert.ok(!text.includes(secret), `leaked ${secret}`);
  }
  // A user of a disabled bank is refused like any other API call.
  const off = await h.insertSession(dbs, { id: ids.inOffBank, bank: h.BANK_OFF }, clock.now);
  assert.equal((await ph.phrases(server, off)).statusCode, 401);
});

test('FR-12: cache — rebuilt only when the published content changes; a new phrase, a new version and an archive show at once; a draft never does', async () => {
  const index = new PhraseIndex();
  const run = (q = '') =>
    withTenant(dbs.db, h.BANK_A, async (tx) => (await index.search(tx, { q })) ?? assert.fail());
  assert.equal((await run()).phrases.length, 50);
  assert.equal((await run('transfer')).phrases.length, 3);
  assert.equal((await run('بطاقتك')).phrases.length, 3);
  assert.equal(index.builds, 1, 'unchanged content is not rebuilt');

  const unit = unitIds[0] as string;
  const added: string[] = [];
  try {
    added.push(
      await ph.addPhrase(dbs, unit, { en: 'Wire the funds, please.', ar: 'حوّل الأموال من فضلك.' }),
    );
    assert.equal((await run('wire the funds')).phrases.length, 1);
    assert.equal(index.builds, 2, 'a published phrase invalidates the cache');
    assert.equal((await run()).phrases.length, 51);

    added.push(
      await ph.addPhrase(dbs, unit, { en: 'Secret draft phrase', ar: 'عبارة مسودة' }, 'draft'),
    );
    assert.equal((await run('secret draft')).phrases.length, 0, 'a draft never shows');
    assert.equal(index.builds, 2, 'a draft does not invalidate it');

    // A new version of a published phrase replaces the old text on the next request.
    const target = seeded[0] as ph.SeedPhrase;
    const [cur] = await dbs.owner`select body from content_versions
                                  where item_id = ${target.id} and status = 'published'`;
    await dbs.owner`update content_versions set status = 'archived'
                    where item_id = ${target.id} and version = 1`;
    await dbs.owner`insert into content_versions (item_id, version, status, body)
                    values (${target.id}, 2, 'published',
                            ${dbs.owner.json({ ...cur?.body, en: 'Good evening, welcome.' })})`;
    assert.equal((await run('good evening')).phrases.length, 1);
    assert.equal((await run('good morning')).phrases.length, 0);
    assert.equal(index.builds, 3);
  } finally {
    // Restore the seeded phrase to its first version, and remove the phrases added here.
    const seededOne = (seeded[0] as ph.SeedPhrase).id;
    await dbs.owner.begin(async (tx) => {
      await tx`alter table content_versions disable trigger content_versions_guard`;
      await tx`delete from content_versions where item_id = ${seededOne} and version = 2`;
      await tx`update content_versions set status = 'published'
               where item_id = ${seededOne} and version = 1`;
      await tx`alter table content_versions enable trigger content_versions_guard`;
    });
    await ph.cleanContent(dbs, added);
  }
  assert.equal((await run()).phrases.length, 50);
});
