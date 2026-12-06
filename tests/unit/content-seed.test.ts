// T-07 / FR-24 (medium): the committed seed file matches the prototype, has the expected counts,
// never carries TEAM demo data, and the literal reader / id derivation behave at their edges.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { CONTENT_KINDS, type ContentKind } from '@beh/shared';
import {
  CONTENT_NAMESPACE,
  contentId,
  finalSeedItems,
  parseSeed,
  readSeed,
  uuidV5,
} from '../../apps/server/src/db/content-seed.ts';
import { extract, legacyFile, seedFile } from '../../scripts/extract-legacy-content.ts';
import { readConst } from '../../scripts/js-literal.ts';
import { EXPECTED, VALID } from './content-fixtures.ts';

const legacy = await readFile(legacyFile, 'utf8');

test('FR-24: the committed db/seed/content.json equals a fresh extraction of the prototype', async () => {
  const committed = JSON.parse(await readFile(seedFile, 'utf8'));
  assert.deepEqual(committed, extract(legacy));
  assert.equal((await readSeed(seedFile, null)).length, committed.length);
  assert.equal((await readSeed()).length, committed.length + 72);
});

test('FR-24: counts — 10 units, 4 scenarios, 30 terms, 12 placement questions, 72 final questions', async () => {
  const items = await readSeed();
  const counts = Object.fromEntries(CONTENT_KINDS.map((k) => [k, 0])) as Record<
    ContentKind,
    number
  >;
  for (const it of items) counts[it.kind] += 1;
  assert.deepEqual(counts, EXPECTED);
  const steps = items.filter((i) => i.kind === 'step');
  for (const sc of items.filter((i) => i.kind === 'scenario')) {
    assert.equal(steps.filter((st) => st.parent === sc.key).length, 4, sc.key);
  }
});

test('FR-24: TEAM demo data is never imported', async () => {
  const team = readConst(legacy, 'TEAM');
  assert.ok(Array.isArray(team) && team.length > 0);
  const json = await readFile(seedFile, 'utf8');
  for (const row of team) {
    assert.ok(Array.isArray(row));
    assert.equal(json.includes(String(row[0])), false, `${String(row[0])} must not be seeded`);
  }
});

test('FR-11: step option ids are stable, unique across all steps, and derived from their key', async () => {
  const ids = (await readSeed())
    .filter((i) => i.kind === 'step')
    .flatMap((i) => (i.body as { options: Array<{ id: string }> }).options.map((o) => o.id));
  assert.equal(new Set(ids).size, ids.length);
  assert.equal(ids[0], contentId('scenario:fx/step:1/option:1'));
});

test('FR-24: uuidV5 matches the RFC 4122 vector and always sets version 5 / variant 10', () => {
  const dns = '6ba7b810-9dad-11d1-80b4-00c04fd430c8';
  assert.equal(uuidV5('www.example.com', dns), '2ed6657d-e927-568b-95e1-2665a8aea6a2');
  for (const key of ['', 'unit:1', 'ü'.repeat(500)]) {
    const id = uuidV5(key);
    assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.equal(uuidV5(key, CONTENT_NAMESPACE), id, 'deterministic');
  }
  assert.notEqual(contentId('unit:1'), contentId('unit:2'));
});

test('FR-24: parseSeed rejects a non-array, a duplicate key, a child before its parent, a bad body', () => {
  const unit = { key: 'unit:1', kind: 'unit', parent: null, position: 1, body: VALID.unit };
  const phrase = {
    key: 'unit:1/phrase:1',
    kind: 'phrase',
    parent: 'unit:1',
    position: 1,
    body: VALID.phrase,
  };
  assert.equal(parseSeed([unit, phrase]).length, 2);
  assert.throws(() => parseSeed({}), /must be an array/);
  assert.throws(() => parseSeed([unit, unit]), /duplicate content key unit:1/);
  assert.throws(() => parseSeed([phrase, unit]), /must come first/);
  assert.throws(() => parseSeed([{ ...unit, body: {} }]));
});

test('FR-24: literal reader — escapes, numbers, nesting, quoted keys, trailing commas', () => {
  const src = `const A = [ 'it\\'s', "say \\"hi\\"", 'a\\\\b\\n\\u0041', -1.5, 2, true, null,
    { t: 'x', "q-k": [1,], }, ];`;
  assert.deepEqual(readConst(src, 'A'), [
    "it's",
    'say "hi"',
    'a\\b\nA',
    -1.5,
    2,
    true,
    null,
    { t: 'x', 'q-k': [1] },
  ]);
  const proto = readConst("const P={__proto__:'x'};", 'P') as Record<string, unknown>;
  assert.equal(Object.getPrototypeOf(proto), Object.prototype, 'no prototype pollution');
  assert.equal(Object.getOwnPropertyDescriptor(proto, '__proto__')?.value, 'x');
});

test('FR-24: literal reader refuses anything executable or malformed', () => {
  for (const [src, msg] of [
    ['const X=[alert(1)];', /unsupported literal/],
    ['const X=[`t`];', /unsupported literal/],
    ['const X=foo;', /unsupported literal/],
    ["const X=['a];", /unterminated string/],
    ["const X=['a\nb'];", /unterminated string/],
    ["const X=['\\x41'];", /unsupported escape/],
    ['const X=[1 2];', /expected , or \]/],
    ['const X={a 1};', /expected :/],
    ['const X={a:1 b:2};', /expected , or \}/],
    ['const X={1:2};', /expected a key/],
    ['const X=[1]', /expected ; after X/],
    ['const Y=[1];', /const X not found/],
  ] as const) {
    assert.throws(() => readConst(src, 'X'), msg, src);
  }
});

test('FR-18/A-03: the final bank — 72 final_q items, 18 per level, ids derived from their key', async () => {
  const finals = (await readSeed()).filter((i) => i.kind === 'final_q');
  assert.equal(finals.length, 72);
  const perLevel: Record<string, number> = {};
  for (const f of finals) {
    const level = (f.body as { level: string }).level;
    perLevel[level] = (perLevel[level] ?? 0) + 1;
    assert.equal(f.parent, null);
    assert.match(f.key, /^final_q:final-(a2|b1|b2|c1)-[0-9]{2}$/);
  }
  assert.deepEqual(perLevel, { A2: 18, B1: 18, B2: 18, C1: 18 });
  assert.deepEqual(
    finals.map((f) => f.position),
    finals.map((_, i) => i + 1),
  );
  assert.equal(contentId('final_q:final-a2-01'), contentId(finals[0]?.key as string));
});

test('FR-18: finalSeedItems refuses a non-array and an entry without a key', () => {
  assert.throws(() => finalSeedItems({}), /must be an array/);
  assert.throws(() => finalSeedItems([{ body: {} }]), /final question 0 has no key/);
  assert.throws(() => finalSeedItems([null]), /final question 0 has no key/);
  assert.deepEqual(finalSeedItems([{ key: 'final-x-01', body: 1 }]), [
    { key: 'final_q:final-x-01', kind: 'final_q', parent: null, position: 1, body: 1 },
  ]);
});

test('FR-18: the final bank never reaches the browser — no web source imports a seed file, no built asset holds a question', async () => {
  const { readdir } = await import('node:fs/promises');
  const { existsSync } = await import('node:fs');
  const files = async (dir: string): Promise<string[]> =>
    (await readdir(dir, { recursive: true, withFileTypes: true }))
      .filter((d) => d.isFile())
      .map((d) => `${d.parentPath}/${d.name}`);
  for (const f of await files('apps/web/src')) {
    const text = await readFile(f, 'utf8');
    assert.ok(!/db\/seed|final-questions|content\.json/.test(text), f);
  }
  if (!existsSync('apps/web/dist')) return; // the build is checked when present
  const texts = (await readSeed())
    .filter((i) => i.kind === 'final_q')
    .map((i) => (i.body as { text: string }).text);
  for (const f of await files('apps/web/dist')) {
    const text = await readFile(f, 'utf8');
    for (const q of texts) assert.ok(!text.includes(q), `${f} holds "${q.slice(0, 30)}"`);
  }
});
