// T-07 / FR-08, FR-09, FR-11, FR-18, FR-21: the public projection never carries an answer.
// Property test over generated valid bodies of every kind.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ANSWER_FIELDS,
  CONTENT_KINDS,
  type ContentKind,
  contentBodySchemas,
  LEVELS,
  publicBodySchemas,
  toPublic,
} from '@beh/shared';
import fc from 'fast-check';
import { VALID } from './content-fixtures.ts';

const txt = (max: number) => fc.string({ minLength: 1, maxLength: max });
const level = fc.constantFrom(...LEVELS);
const question = (extra: Record<string, fc.Arbitrary<unknown>> = {}) =>
  fc.array(txt(300), { minLength: 2, maxLength: 6 }).chain((options) =>
    fc.record({
      text: txt(500),
      options: fc.constant(options),
      correct: fc.nat({ max: options.length - 1 }),
      weight: fc.integer({ min: 1, max: 5 }),
      ...extra,
    }),
  );
const stepOption = (grade: fc.Arbitrary<number>) =>
  fc.record({ id: fc.uuid(), text: txt(300), grade, feedback_ar: txt(300) });
const step = fc
  .tuple(
    stepOption(fc.constant(2)),
    fc.array(stepOption(fc.constantFrom(0, 1, 2)), { minLength: 1, maxLength: 5 }),
  )
  .map(([best, rest]) => [best, ...rest])
  .filter((o) => new Set(o.map((x) => x.id)).size === o.length)
  .chain((options) =>
    fc.record({
      prompt: txt(500),
      options: fc.shuffledSubarray(options, { minLength: options.length }),
    }),
  );

const BODIES: Record<ContentKind, fc.Arbitrary<unknown>> = {
  unit: fc.record({ title_en: txt(120), title_ar: txt(120), objectives_ar: txt(500) }),
  phrase: fc.record({ en: txt(300), ar: txt(300) }),
  quiz_q: question(),
  placement_q: question({ listen: txt(500) }),
  final_q: question({ level }),
  scenario: fc.record({
    slug: fc.stringMatching(/^[a-z0-9-]{2,40}$/),
    title_en: txt(120),
    title_ar: txt(120),
    level,
  }),
  step,
  term: fc.record({ term: txt(100), ar: txt(200), definition: txt(300) }),
};

/** Every key anywhere in a JSON value. O(size). */
function keysDeep(v: unknown, out = new Set<string>()): Set<string> {
  if (Array.isArray(v)) for (const x of v) keysDeep(x, out);
  else if (v && typeof v === 'object') {
    for (const [k, x] of Object.entries(v)) {
      out.add(k);
      keysDeep(x, out);
    }
  }
  return out;
}

test('FR-21: property — for every kind, the public body has no answer field and fits its schema', () => {
  for (const kind of CONTENT_KINDS) {
    fc.assert(
      fc.property(BODIES[kind], (raw) => {
        const body = contentBodySchemas[kind].parse(raw);
        const pub = toPublic(kind, body);
        const keys = keysDeep(pub);
        for (const f of ANSWER_FIELDS) if (keys.has(f)) return false;
        return publicBodySchemas[kind].safeParse(pub).success;
      }),
      { numRuns: 200 },
    );
  }
});

test('FR-08: property — a question keeps its text and options in order, nothing else', () => {
  fc.assert(
    fc.property(BODIES.placement_q, (raw) => {
      const body = contentBodySchemas.placement_q.parse(raw);
      const pub = toPublic('placement_q', body);
      assert.deepEqual(pub, { text: body.text, options: body.options, listen: body.listen });
      assert.notEqual(pub.options, body.options, 'a copy, not the server array');
    }),
  );
});

test('FR-11: property — step options keep id and text in order, never grade or feedback', () => {
  fc.assert(
    fc.property(step, (raw) => {
      const body = contentBodySchemas.step.parse(raw);
      const pub = toPublic('step', body);
      assert.deepEqual(
        pub.options,
        body.options.map((o) => ({ id: o.id, text: o.text })),
      );
    }),
  );
});

test('FR-21: examples — exact public shapes for each question kind and a step', () => {
  assert.deepEqual(toPublic('quiz_q', contentBodySchemas.quiz_q.parse(VALID.quiz_q)), {
    text: VALID.quiz_q.text,
    options: VALID.quiz_q.options,
  });
  assert.deepEqual(
    Object.keys(toPublic('final_q', contentBodySchemas.final_q.parse(VALID.final_q))),
    ['text', 'options'],
  );
  const noListen = { ...VALID.placement_q };
  delete noListen.listen;
  assert.deepEqual(
    Object.keys(toPublic('placement_q', contentBodySchemas.placement_q.parse(noListen))),
    ['text', 'options'],
  );
  const pubStep = toPublic('step', contentBodySchemas.step.parse(VALID.step));
  assert.deepEqual(Object.keys(pubStep.options[0] ?? {}), ['id', 'text']);
  for (const kind of ['unit', 'phrase', 'scenario', 'term'] as const) {
    assert.deepEqual(toPublic(kind, contentBodySchemas[kind].parse(VALID[kind])), VALID[kind]);
  }
});
