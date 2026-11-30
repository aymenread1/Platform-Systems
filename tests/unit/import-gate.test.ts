// T-15 review / NFR-06: the upload parse gate as a decision table — one parse per bank, at most
// `limit` banks at once, a slot freed on leave; leaving an unknown bank is harmless.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { IMPORT_PARALLEL, UploadGate } from '../../apps/server/src/modules/imports/gate.ts';

test('NFR-06: gate — same bank twice refused, limit+1 banks refused, slots freed on leave', () => {
  const g = new UploadGate();
  assert.equal(IMPORT_PARALLEL, 2);
  assert.equal(g.enter('a'), true);
  assert.equal(g.enter('a'), false);
  assert.equal(g.enter('b'), true);
  assert.equal(g.enter('c'), false);
  assert.equal(g.active, 2);
  g.leave('a');
  assert.equal(g.enter('c'), true);
  assert.equal(g.enter('a'), false);
  g.leave('zzz');
  g.leave('b');
  g.leave('c');
  assert.equal(g.active, 0);
  const one = new UploadGate(1);
  assert.equal(one.enter('x'), true);
  assert.equal(one.enter('y'), false);
});
