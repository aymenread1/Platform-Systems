import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

// Gate D2-03 (CLAUDE.md rule 3): the CI workflow must not carry a literal password; the database
// role passwords are generated per run with openssl and masked before use.
const CI = readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8');

test('NFR-09: CI workflow holds no literal database password', () => {
  assert.doesNotMatch(CI, /password\s+'[^']+'/i, 'SQL password literal');
  assert.doesNotMatch(CI, /^\s*(PGPASSWORD|POSTGRES_PASSWORD)\s*:/m, 'password env literal');
  // A URL with credentials must take them from a shell variable, never a literal.
  for (const m of CI.matchAll(/postgres:\/\/[^:\s]+:([^@\s]+)@/g)) {
    assert.match(m[1] ?? '', /^\$\{\w+\}$/, m[0]);
  }
});

test('NFR-09: CI generates and masks each role password for the run', () => {
  for (const name of ['owner_pw', 'app_pw']) {
    assert.match(CI, new RegExp(`${name}="\\$\\(openssl rand -hex 24\\)"`));
    assert.match(CI, new RegExp(`::add-mask::\\$${name}`));
  }
  assert.match(CI, />> "\$GITHUB_ENV"/);
});

test('NFR-09: CI workflow stays plain YAML (spaces only, no tab indentation)', () => {
  assert.doesNotMatch(CI, /^\t/m);
  assert.match(CI, /^jobs:\r?\n {2}verify:\r?\n/m);
});
