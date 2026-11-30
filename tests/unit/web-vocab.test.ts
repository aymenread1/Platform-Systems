// T-10 / FR-10 (UI): the flashcard client — API calls against a fake fetch (valid, malformed, HTTP
// errors), box counts per box (BVA 0–3), the current card (next known, unknown, empty deck) and the
// view after a rating, plus a property: applying a rating changes exactly one card's box.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { VocabCard, VocabView } from '@beh/shared';
import fc from 'fast-check';
import type { FetchLike } from '../../apps/web/src/lib/api.ts';
import {
  applyRating,
  BOX_LABELS,
  boxCounts,
  currentCard,
  loadVocab,
  masteredCount,
  rateTerm,
} from '../../apps/web/src/lib/vocab.ts';

const ID = (i: number) => `00000000-0000-4000-8000-0000000000${String(i).padStart(2, '0')}`;
const card = (i: number, box: number): VocabCard => ({
  id: ID(i),
  position: i,
  term: `term ${i}`,
  ar: `مصطلح ${i}`,
  definition: `Definition ${i}.`,
  box,
});
const VIEW: VocabView = { cards: [card(1, 0), card(2, 1), card(3, 2), card(4, 3)], next: ID(2) };

function fake(status: number, body: unknown) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchImpl: FetchLike = async (url, init) => {
    calls.push({ url, init });
    const type = status >= 400 ? 'application/problem+json' : 'application/json';
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': type } });
  };
  return { calls, fetchImpl };
}

test('FR-10: loadVocab / rateTerm — valid, malformed → server, HTTP errors passed on', async () => {
  const get = fake(200, VIEW);
  const v = await loadVocab(get.fetchImpl);
  assert.ok(v.ok && v.value.cards.length === 4);
  assert.equal(get.calls[0]?.url, '/api/v1/learn/vocab');

  const put = fake(200, { termId: ID(2), box: 2, next: ID(1) });
  const r = await rateTerm(ID(2), true, put.fetchImpl);
  assert.ok(r.ok && r.value.box === 2);
  assert.equal(put.calls[0]?.url, `/api/v1/learn/vocab/${ID(2)}`);
  assert.equal(put.calls[0]?.init.method, 'PUT');
  assert.deepEqual(JSON.parse(String(put.calls[0]?.init.body)), { known: true });

  const bad = [
    { cards: [{ ...card(1, 0), box: 4 }], next: null },
    { cards: [{ ...card(1, 0), box: -1 }], next: null },
    { cards: 'x', next: null },
  ];
  for (const body of bad) {
    assert.deepEqual(await loadVocab(fake(200, body).fetchImpl), {
      ok: false,
      error: { kind: 'server' },
    });
  }
  assert.deepEqual(await rateTerm('x', false, fake(404, {}).fetchImpl), {
    ok: false,
    error: { kind: 'notFound' },
  });
  assert.deepEqual(await rateTerm(ID(1), false, fake(422, {}).fetchImpl), {
    ok: false,
    error: { kind: 'invalid' },
  });
});

test('FR-10: boxCounts and masteredCount — one card in each box 0–3, empty deck', () => {
  assert.deepEqual(boxCounts(VIEW.cards), [1, 1, 1, 1]);
  assert.equal(masteredCount(VIEW.cards), 2);
  assert.deepEqual(boxCounts([]), [0, 0, 0, 0]);
  assert.equal(masteredCount([]), 0);
  assert.equal(BOX_LABELS.length, 4);
});

test('FR-10: currentCard — the server’s next card, the first when unknown, null when empty', () => {
  const cases: Array<[string, VocabView, number | null]> = [
    ['next is the 2nd', VIEW, 2],
    ['next null → first', { ...VIEW, next: null }, 1],
    ['next not in deck → first', { ...VIEW, next: ID(99) }, 1],
    ['empty deck', { cards: [], next: null }, null],
  ];
  for (const [name, view, place] of cases) {
    const got = currentCard(view);
    assert.equal(got?.place ?? null, place, name);
    if (got) assert.equal(got.card, view.cards[got.place - 1]);
  }
});

test('FR-10: property — applyRating changes exactly the rated card’s box and takes the next card', () => {
  fc.assert(
    fc.property(
      fc.integer({ min: 0, max: 3 }),
      fc.integer({ min: 0, max: 3 }),
      fc.integer({ min: 1, max: 4 }),
      (at, box, next) => {
        const termId = VIEW.cards[at]?.id as string;
        const out = applyRating(VIEW, { termId, box, next: ID(next) });
        assert.equal(out.next, ID(next));
        out.cards.forEach((c, i) => {
          assert.equal(c.box, i === at ? box : VIEW.cards[i]?.box);
        });
      },
    ),
  );
});
