// T-07 / FR-21 (model), FR-24 (medium): body schemas per kind — equivalence classes, robust BVA
// of every FR-21 limit, kind × class combinations, and the seed-item rules.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  CONTENT_KINDS,
  type ContentKind,
  contentBodySchemas,
  contentSeedItemSchema,
  parseContentBody,
} from '@beh/shared';
import { OPT_IDS, opts, question, s, stepOpts, VALID, variant } from './content-fixtures.ts';

const QUESTION_KINDS = ['quiz_q', 'placement_q', 'final_q'] as const;
const ok = (kind: ContentKind, body: unknown) => contentBodySchemas[kind].safeParse(body).success;
const withQ = (kind: ContentKind, over: Record<string, unknown>) => ({ ...VALID[kind], ...over });

test('FR-21: every kind has a valid example body', () => {
  for (const kind of CONTENT_KINDS) assert.ok(ok(kind, VALID[kind]), kind);
  assert.deepEqual(parseContentBody('phrase', VALID.phrase), VALID.phrase);
  assert.throws(() => parseContentBody('phrase', {}));
});

test('FR-21: kind × equivalence class (40 cells) — only the valid class passes', () => {
  const classes = ['valid', 'missing', 'wrong-type', 'empty', 'not-object'];
  let cells = 0;
  for (const kind of CONTENT_KINDS) {
    for (const cls of classes) {
      assert.equal(ok(kind, variant(kind, cls)), cls === 'valid', `${kind} × ${cls}`);
      cells += 1;
    }
    assert.equal(ok(kind, { ...VALID[kind], extra: 1 }), false, `${kind} × unknown field`);
  }
  assert.equal(cells, 40);
});

test('FR-21: robust BVA — question text 0/1/2/499/500/501 chars', () => {
  for (const kind of QUESTION_KINDS) {
    for (const [n, want] of [
      [0, false],
      [1, true],
      [2, true],
      [499, true],
      [500, true],
      [501, false],
    ] as const) {
      assert.equal(ok(kind, withQ(kind, { text: s(n) })), want, `${kind} text ${n}`);
    }
  }
});

test('FR-21: robust BVA — 1/2/3/5/6/7 options, correct at the last index', () => {
  for (const kind of QUESTION_KINDS) {
    for (const [n, want] of [
      [1, false],
      [2, true],
      [3, true],
      [5, true],
      [6, true],
      [7, false],
    ] as const) {
      const body = withQ(kind, { options: opts(n), correct: n - 1 });
      assert.equal(ok(kind, body), want, `${kind} ${n} options`);
    }
  }
});

test('FR-21: robust BVA — option text 0/1/2/299/300/301 chars', () => {
  for (const [n, want] of [
    [0, false],
    [1, true],
    [2, true],
    [299, true],
    [300, true],
    [301, false],
  ] as const) {
    assert.equal(ok('quiz_q', question({ options: [s(n), 'b'], correct: 1 })), want, `${n}`);
    const step = {
      prompt: 'p',
      options: stepOpts(2).map((o, i) => (i ? { ...o, text: s(n) } : o)),
    };
    assert.equal(ok('step', step), want, `step option ${n}`);
  }
});

test('FR-21: robust BVA — correct index -1/0/1/n-1/n/n+1 and non-integers, for n = 2 and 6', () => {
  for (const kind of QUESTION_KINDS) {
    for (const n of [2, 6]) {
      for (const [c, want] of [
        [-1, false],
        [0, true],
        [1, true],
        [n - 1, true],
        [n, false],
        [n + 1, false],
        [0.5, false],
        ['0', false],
        [null, false],
      ] as const) {
        assert.equal(
          ok(kind, withQ(kind, { options: opts(n), correct: c })),
          want,
          `${kind} ${n}/${c}`,
        );
      }
    }
  }
});

test('FR-21: robust BVA — weight 0/1/2/4/5/6 and non-integers', () => {
  for (const kind of QUESTION_KINDS) {
    for (const [w, want] of [
      [0, false],
      [1, true],
      [2, true],
      [4, true],
      [5, true],
      [6, false],
      [2.5, false],
      ['3', false],
    ] as const) {
      assert.equal(ok(kind, withQ(kind, { weight: w })), want, `${kind} weight ${w}`);
    }
  }
});

test('FR-11: step rules — 1/2/6/7 options, grades 0–2, an excellent option, unique option ids', () => {
  const step = (options: unknown) => ({ prompt: 'Is there a commission?', options });
  for (const [n, want] of [
    [1, false],
    [2, true],
    [6, true],
    [7, false],
  ] as const) {
    assert.equal(ok('step', step(stepOpts(n))), want, `${n} options`);
  }
  for (const [g, want] of [
    [-1, false],
    [0, true],
    [1, true],
    [2, true],
    [3, false],
    [1.5, false],
  ] as const) {
    const options = [stepOpts(2)[0], { ...stepOpts(2)[1], grade: g }];
    assert.equal(ok('step', step(options)), want, `grade ${g}`);
  }
  const noExcellent = stepOpts(3).map((o) => ({ ...o, grade: 1 }));
  assert.equal(ok('step', step(noExcellent)), false, 'no grade-2 option');
  const dup = stepOpts(2).map((o) => ({ ...o, id: OPT_IDS[0] }));
  assert.equal(ok('step', step(dup)), false, 'duplicate option ids');
  const badId = stepOpts(2).map((o, i) => (i ? { ...o, id: 'opt-2' } : o));
  assert.equal(ok('step', step(badId)), false, 'option id not a uuid');
  for (const [n, want] of [
    [0, false],
    [300, true],
    [301, false],
  ] as const) {
    const options = stepOpts(2).map((o) => ({ ...o, feedback_ar: s(n) }));
    assert.equal(ok('step', step(options)), want, `feedback ${n}`);
  }
});

test('FR-11/FR-18: levels and scenario slugs — A2/B1/B2/C1 only, slug 2–40 of [a-z0-9-]', () => {
  for (const [level, want] of [
    ['A2', true],
    ['C1', true],
    ['A1', false],
    ['B1+', false],
    ['', false],
  ] as const) {
    assert.equal(ok('scenario', { ...VALID.scenario, level }), want, `scenario ${level}`);
    assert.equal(ok('final_q', { ...VALID.final_q, level }), want, `final ${level}`);
  }
  for (const [slug, want] of [
    ['f', false],
    ['fx', true],
    [s(40), true],
    [s(41), false],
    ['FX', false],
    ['f x', false],
  ] as const) {
    assert.equal(ok('scenario', { ...VALID.scenario, slug }), want, `slug ${slug}`);
  }
  assert.equal(ok('placement_q', { ...VALID.placement_q, listen: '' }), false, 'empty listen');
  assert.equal(ok('placement_q', question()), true, 'listen is optional');
});

test('FR-24: seed item — key format, parent required exactly for phrase/quiz_q/step, body checked', () => {
  const item = (over: Record<string, unknown>) => ({
    key: 'unit:1/phrase:1',
    kind: 'phrase',
    parent: 'unit:1',
    position: 1,
    body: VALID.phrase,
    ...over,
  });
  const cases: Array<[Record<string, unknown>, boolean]> = [
    [{}, true],
    [{ parent: null }, false],
    [{ kind: 'term', body: VALID.term }, false],
    [{ kind: 'term', body: VALID.term, parent: null }, true],
    [{ key: 'Unit 1' }, false],
    [{ key: 'unit:1/' }, false],
    [{ position: 0 }, false],
    [{ position: 10_001 }, false],
    [{ body: { en: '', ar: 'x' } }, false],
    [{ extra: true }, false],
  ];
  for (const [over, want] of cases) {
    assert.equal(contentSeedItemSchema.safeParse(item(over)).success, want, JSON.stringify(over));
  }
});

// Gate cycle 2 M1: `position` (1..10,000) is the one ranged FR-24 input, so it gets the full
// 4n+1 set (1, 2, nominal 5,000, 9,999, 10,000) plus the robust outside values 0 and 10,001.
test('FR-24: seed item position robust BVA 0/1/2/5000/9999/10000/10001 and non-integers', () => {
  const at = (position: unknown) =>
    contentSeedItemSchema.safeParse({
      key: 'term:1',
      kind: 'term',
      parent: null,
      position,
      body: VALID.term,
    }).success;
  const cases: Array<[unknown, boolean]> = [
    [0, false],
    [1, true],
    [2, true],
    [5_000, true],
    [9_999, true],
    [10_000, true],
    [10_001, false],
    [-1, false],
    [1.5, false],
    ['1', false],
  ];
  for (const [position, want] of cases) assert.equal(at(position), want, `position ${position}`);
});
