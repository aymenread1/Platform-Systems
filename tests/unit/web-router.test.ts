// T-06 / FR-01, FR-03 (UI): role tabs and the hash router, as a decision table of role × route.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type Role, roleSchema } from '@beh/shared';
import {
  hashKey,
  hrefFor,
  ROLE_LABEL,
  ROLE_TABS,
  resolveTab,
} from '../../apps/web/src/lib/router.ts';

const EXPECTED: Record<Role, string[]> = {
  trainee: [
    'الرئيسية',
    'تحديد المستوى',
    'الوحدات',
    'المفردات',
    'المحاكي',
    'العبارات',
    'الاختبار الختامي',
  ],
  manager: ['لوحة الفرع', 'التقارير'],
  bank_admin: ['الفروع', 'المستخدمون', 'الاستيراد', 'التقارير'],
  platform_admin: ['البنوك', 'المحتوى', 'سجل التدقيق'],
};

test('FR-03: each role gets exactly its tabs, in order, with unique keys', () => {
  for (const role of roleSchema.options) {
    const tabs = ROLE_TABS[role];
    assert.deepEqual(
      tabs.map((t) => t.label),
      EXPECTED[role],
      role,
    );
    assert.equal(new Set(tabs.map((t) => t.key)).size, tabs.length, role);
    assert.ok(ROLE_LABEL[role].length > 0);
  }
});

test('FR-03: decision table — every route key × every role resolves to that tab or the home', () => {
  const allKeys = [...new Set(roleSchema.options.flatMap((r) => ROLE_TABS[r].map((t) => t.key)))];
  let cells = 0;
  for (const role of roleSchema.options) {
    const own = new Set(ROLE_TABS[role].map((t) => t.key));
    const home = ROLE_TABS[role][0]?.key;
    for (const key of allKeys) {
      for (const hash of [`#/${key}`, `#${key}`]) {
        const want = own.has(key) ? key : home;
        assert.equal(resolveTab(role, hash).key, want, `${role} ${hash}`);
        cells++;
      }
    }
  }
  assert.equal(cells, 4 * 15 * 2);
});

test('FR-03: malformed hashes fall back to the home tab', () => {
  const bad = [
    '',
    '#',
    '#/',
    '##units',
    '#//units',
    '#UNITS',
    '#units?x=1',
    '#units/',
    '#/units/1',
    'units',
    '# units',
    `#${'a'.repeat(21)}`,
    '#الوحدات',
  ];
  for (const hash of bad) {
    assert.equal(hashKey(hash), '', hash);
    assert.equal(resolveTab('trainee', hash).key, 'home', hash);
  }
});

test('FR-03: hashKey length boundaries 1 and 20 accepted, 0 and 21 refused', () => {
  assert.equal(hashKey('#a'), 'a');
  assert.equal(hashKey(`#${'a'.repeat(20)}`), 'a'.repeat(20));
  assert.equal(hashKey('#'), '');
  assert.equal(hashKey(`#${'a'.repeat(21)}`), '');
});

test('FR-03: hrefFor round-trips through resolveTab for every tab', () => {
  for (const role of roleSchema.options) {
    for (const tab of ROLE_TABS[role]) assert.equal(resolveTab(role, hrefFor(tab)), tab);
  }
});
