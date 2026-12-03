// FIX-04 / gate D-19, D-37 (QUALITY ب, medium) FR-24: decision tables for the seed readers.
// Pairwise is not applicable: the seed has no interacting input variables (one committed file,
// read whole; see docs/adr/0008-test-technique-waivers.md), so its rules are tested as decision
// tables — every combination of the conditions that decide accept or reject.
// parseSeed, per item: C1 input is an array, C2 the item fits its kind's schema, C3 its key is new,
// C4 it has no parent, C5 its parent came earlier. finalSeedItems, per entry: C1 input is an array,
// C2 the entry is an object, C3 its key is a string.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  contentId,
  finalSeedItems,
  parseSeed,
  readSeed,
  uuidV5,
} from '../../apps/server/src/db/content-seed.ts';
import { seedFile } from '../../scripts/extract-legacy-content.ts';
import { VALID } from './content-fixtures.ts';

const unit = (n: number) => ({
  key: `unit:${n}`,
  kind: 'unit',
  parent: null,
  position: n,
  body: VALID.unit,
});
const phrase = (n: number, parent: string) => ({
  key: `${parent}/phrase:${n}`,
  kind: 'phrase',
  parent,
  position: n,
  body: VALID.phrase,
});

type Outcome = 'accepted' | RegExp;
/** [C1 array, C2 valid item, C3 new key, C4 no parent, C5 parent earlier] → outcome; '-' = any. */
const PARSE_TABLE: Array<
  [string, boolean, boolean | '-', boolean | '-', boolean | '-', boolean | '-', unknown, Outcome]
> = [
  ['R1 not an array (object)', false, '-', '-', '-', '-', { items: [] }, /must be an array/],
  ['R1 not an array (string)', false, '-', '-', '-', '-', '[]', /must be an array/],
  ['R1 not an array (null)', false, '-', '-', '-', '-', null, /must be an array/],
  ['R2 bad body', true, false, '-', '-', '-', [{ ...unit(1), body: {} }], /./],
  ['R2 unknown kind', true, false, '-', '-', '-', [{ ...unit(1), kind: 'quiz' }], /./],
  ['R2 position 0', true, false, '-', '-', '-', [{ ...unit(1), position: 0 }], /./],
  ['R2 extra field', true, false, '-', '-', '-', [{ ...unit(1), x: 1 }], /./],
  [
    'R3 duplicate key',
    true,
    true,
    false,
    '-',
    '-',
    [unit(1), unit(1)],
    /duplicate content key unit:1 at 1/,
  ],
  ['R4 top-level item', true, true, true, true, '-', [unit(1), unit(2)], 'accepted'],
  ['R4 empty file', true, '-', '-', '-', '-', [], 'accepted'],
  [
    'R5 child after parent',
    true,
    true,
    true,
    false,
    true,
    [unit(1), phrase(1, 'unit:1')],
    'accepted',
  ],
  [
    'R6 child before parent',
    true,
    true,
    true,
    false,
    false,
    [phrase(1, 'unit:1'), unit(1)],
    /must come first/,
  ],
  [
    'R6 unknown parent',
    true,
    true,
    true,
    false,
    false,
    [unit(1), phrase(1, 'unit:9')],
    /parent unit:9 of/,
  ],
];

test('FR-24: decision table — parseSeed accepts or rejects by array × schema × key × parent', () => {
  for (const [rule, , , , , , input, outcome] of PARSE_TABLE) {
    if (outcome === 'accepted') {
      const items = parseSeed(input);
      assert.equal(items.length, (input as unknown[]).length, rule);
    } else {
      assert.throws(() => parseSeed(input), outcome, rule);
    }
  }
  // Every rule R1–R6 appears, and both outcomes.
  const rules = new Set(PARSE_TABLE.map(([r]) => r.slice(0, 2)));
  assert.deepEqual([...rules].sort(), ['R1', 'R2', 'R3', 'R4', 'R5', 'R6']);
});

test('FR-24: decision table — finalSeedItems by array × entry × key', () => {
  const body = { level: 'B1', text: 'q', options: ['a', 'b', 'c', 'd'], correct: 0 };
  const table: Array<[string, unknown, Outcome]> = [
    ['not an array', { a: 1 }, /must be an array/],
    ['null entry', [null], /final question 0 has no key/],
    ['number entry', [7], /final question 0 has no key/],
    ['numeric key', [{ key: 1, body }], /final question 0 has no key/],
    ['missing key, second entry', [{ key: 'a', body }, { body }], /final question 1 has no key/],
    [
      'valid',
      [
        { key: 'a', body },
        { key: 'b', body },
      ],
      'accepted',
    ],
    ['empty', [], 'accepted'],
  ];
  for (const [rule, input, outcome] of table) {
    if (outcome !== 'accepted') {
      assert.throws(() => finalSeedItems(input), outcome, rule);
      continue;
    }
    const out = finalSeedItems(input) as Array<{ key: string; kind: string; position: number }>;
    assert.deepEqual(
      out.map((x) => [x.key, x.kind, x.position]),
      (input as Array<{ key: string }>).map((e, i) => [`final_q:${e.key}`, 'final_q', i + 1]),
      rule,
    );
  }
});

test('FR-24: readSeed — with and without the final bank (null leaves it out)', async () => {
  const all = await readSeed();
  const prototype = await readSeed(seedFile, null);
  assert.equal(all.length - prototype.length, 72);
  assert.ok(prototype.every((i) => i.kind !== 'final_q'));
});

test('FR-24: uuidV5 — version 5 and variant 10 bits on 400 derived keys', () => {
  for (let i = 0; i < 400; i++) {
    const id = uuidV5(`k${i}`);
    assert.equal(id[14], '5', id);
    assert.ok('89ab'.includes(id[19] as string), id);
  }
  assert.equal(contentId('unit:1'), uuidV5('content:unit:1'));
});
