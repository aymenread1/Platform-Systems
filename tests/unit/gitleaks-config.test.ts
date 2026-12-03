// Gate cycle 2 delta L7 (CLAUDE.md rule 3): the reviewed gitleaks exceptions cannot drift onto a
// real secret. .gitleaksignore holds commit fingerprints only (a commit never changes), and the
// .gitleaks.toml allowlist names exact fixture values (anchored), each present in a unit test, for
// the generic-api-key rule in tests/unit only. The scans themselves are in the gate evidence.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';

const read = (p: string) => readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8');
const IGNORE = read('.gitleaksignore');
const TOML = read('.gitleaks.toml');

test('QUALITY(أ) (delta L7): .gitleaksignore lists commit fingerprints only, never path:line', () => {
  const entries = IGNORE.split(/\r?\n/).filter((l) => l.trim() !== '' && !l.startsWith('#'));
  assert.equal(entries.length, 5);
  for (const e of entries) {
    assert.match(e, /^[0-9a-f]{40}:tests\/unit\/[a-z0-9-]+\.test\.ts:generic-api-key:\d+$/, e);
  }
});

test('QUALITY(أ) (delta L7): the allowlist keeps the default rules and names exact fixture values', () => {
  assert.match(TOML, /^\[extend\]\r?\nuseDefault = true$/m);
  assert.match(TOML, /^targetRules = \["generic-api-key"\]$/m);
  assert.match(TOML, /^condition = "AND"$/m);
  assert.match(TOML, /^paths = \['''\^tests\/unit\/\[a-z0-9-\]\+\\.test\\.ts\$'''\]$/m);
  const values = [...TOML.matchAll(/^ {2}'''(.+)''',$/gm)].map((m) => m[1] ?? '');
  assert.equal(values.length, 3);
  const units = new URL('../../tests/unit/', import.meta.url);
  const sources = readdirSync(units)
    .filter((f) => f.endsWith('.test.ts'))
    .map((f) => readFileSync(new URL(f, units), 'utf8'))
    .join('\n');
  for (const v of values) {
    assert.match(v, /^\^[\w[\]-]+\$$/, `${v}: anchored, no wildcard`);
    const re = new RegExp(v.slice(1, -1));
    assert.ok(re.test(sources), `${v} is a real fixture of tests/unit`);
    assert.equal(re.test('Zq8V3kLm9Pq2Rt5Xw7Yb1Nc4Hd6Jf0Gs'), false, `${v} spares a real key`);
  }
});
