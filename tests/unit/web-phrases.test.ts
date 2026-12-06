// T-12 / FR-12, FR-13, FR-14 (UI clients): the phrase-bank and home clients against a fake fetch
// (URL building, valid, malformed, HTTP errors), the Arabic result count by grammatical number
// (0, 1, 2, 3, 10, 11), copy outcomes (copied / no clipboard / refused) and the home step texts.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Home } from '@beh/shared';
import type { FetchLike } from '../../apps/web/src/lib/api.ts';
import { completionText, loadHome, stepView } from '../../apps/web/src/lib/home.ts';
import { COPY_TEXT, copyText, countText, loadPhrases } from '../../apps/web/src/lib/phrases.ts';

const U = '0b7e3c1a-5d2f-4a6b-8c9d-1e2f3a4b5c6d';
const P = '1b7e3c1a-5d2f-4a6b-8c9d-1e2f3a4b5c6d';

function fake(status: number, body: unknown) {
  const calls: string[] = [];
  const fetchImpl: FetchLike = async (url) => {
    calls.push(url);
    const type = status >= 400 ? 'application/problem+json' : 'application/json';
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': type } });
  };
  return { calls, fetchImpl };
}

const LIST = {
  units: [{ id: U, title_en: 'Unit', title_ar: 'وحدة' }],
  phrases: [{ id: P, unitId: U, en: 'Hello', ar: 'مرحبا' }],
};

test('FR-12: loadPhrases — URL for no filter, q, unit, both and special characters', async () => {
  const cases: Array<[string, string, string]> = [
    ['', '', '/api/v1/learn/phrases'],
    ['fee', '', '/api/v1/learn/phrases?q=fee'],
    ['', U, `/api/v1/learn/phrases?unit=${U}`],
    ['fee', U, `/api/v1/learn/phrases?q=fee&unit=${U}`],
    ['a&b=c #1', '', '/api/v1/learn/phrases?q=a%26b%3Dc+%231'],
    ['بطاقة', '', '/api/v1/learn/phrases?q=%D8%A8%D8%B7%D8%A7%D9%82%D8%A9'],
  ];
  for (const [q, unit, url] of cases) {
    const f = fake(200, LIST);
    const out = await loadPhrases(q, unit, f.fetchImpl);
    assert.ok(out.ok && out.value.phrases.length === 1, url);
    assert.equal(f.calls[0], url);
  }
});

test('FR-12: loadPhrases — malformed answer → server, HTTP errors passed on', async () => {
  for (const body of [{ units: [], phrases: [{ id: 'x' }] }, { units: 'x' }, []]) {
    assert.deepEqual(await loadPhrases('', '', fake(200, body).fetchImpl), {
      ok: false,
      error: { kind: 'server' },
    });
  }
  const errors: Array<[number, string]> = [
    [404, 'notFound'],
    [422, 'invalid'],
    [403, 'forbidden'],
    [500, 'server'],
  ];
  for (const [status, kind] of errors) {
    assert.deepEqual(await loadPhrases('', U, fake(status, {}).fetchImpl), {
      ok: false,
      error: { kind },
    });
  }
});

test('FR-12: countText — grammatical number for 0, 1, 2, 3, 10, 11, 50', () => {
  const table: Array<[number, string]> = [
    [0, 'لا توجد عبارات مطابقة'],
    [1, 'عبارة واحدة'],
    [2, 'عبارتان'],
    [3, '3 عبارات'],
    [10, '10 عبارات'],
    [11, '11 عبارة'],
    [50, '50 عبارة'],
  ];
  for (const [n, text] of table) assert.equal(countText(n), text, String(n));
});

test('FR-12: copyText — copied, no clipboard API, permission refused', async () => {
  const written: string[] = [];
  const ok = { clipboard: { writeText: async (t: string) => void written.push(t) } };
  assert.equal(await copyText(ok, 'Hello'), 'copied');
  assert.deepEqual(written, ['Hello']);
  assert.equal(await copyText({}, 'Hello'), 'unavailable');
  const refused = {
    clipboard: {
      writeText: async () => {
        throw new Error('denied');
      },
    },
  };
  assert.equal(await copyText(refused, 'Hello'), 'failed');
  assert.ok(Object.values(COPY_TEXT).every((t) => t.length > 0));
  assert.equal(new Set(Object.values(COPY_TEXT)).size, 3);
});

const HOME: Home = {
  level: { level: 'B1', score: 40 },
  completion: { done: 3, total: 10, percent: 30 },
  next: { kind: 'unit', unitId: U, title_en: 'Cash', title_ar: 'النقد', position: 4 },
  phraseOfDay: { id: P, unitId: U, en: 'Hello', ar: 'مرحبا' },
};

test('FR-14: loadHome — valid, null level and phrase, malformed, HTTP errors', async () => {
  const f = fake(200, HOME);
  const ok = await loadHome(f.fetchImpl);
  assert.ok(ok.ok && ok.value.completion.percent === 30);
  assert.equal(f.calls[0], '/api/v1/learn/home');
  const empty = { ...HOME, level: null, phraseOfDay: null, next: { kind: 'placement' } };
  assert.ok((await loadHome(fake(200, empty).fetchImpl)).ok);
  for (const body of [
    { ...HOME, completion: { done: 1, total: 2, percent: 101 } },
    { ...HOME, level: { level: 'Z9', score: 1 } },
    { ...HOME, next: { kind: 'final' } },
    { ...HOME, extra: 1 },
  ]) {
    assert.deepEqual(await loadHome(fake(200, body).fetchImpl), {
      ok: false,
      error: { kind: 'server' },
    });
  }
  assert.deepEqual(await loadHome(fake(403, {}).fetchImpl), {
    ok: false,
    error: { kind: 'forbidden' },
  });
});

test('FR-14: stepView and completionText — one text and target per decision', () => {
  const placement = stepView({ kind: 'placement' });
  assert.equal(placement.button, 'تحديد المستوى');
  assert.equal(placement.href, '#/placement');
  const unit = stepView(HOME.next);
  assert.equal(unit.href, '#/units');
  assert.equal(unit.en, 'Cash');
  assert.match(unit.text, /4/);
  const sim = stepView({ kind: 'simulator' });
  assert.equal(sim.href, '#/sim');
  assert.equal(completionText(HOME.completion), 'وحدات مكتملة: 3 من 10');
});
