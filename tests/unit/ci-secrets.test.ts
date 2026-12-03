import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

// Gate D2-03 (CLAUDE.md rule 3): the CI workflow must not carry a literal secret; the database
// role passwords are generated per run with openssl and masked before use. Delta L6: the scan
// covers password / secret / token / key assignments in env:, with: and run: lines, CLI flags,
// SQL, and credentials in any URL scheme, with positive and negative fixtures.
const CI = readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8');

/** A name that holds a secret (a bare `key`, e.g. an actions/cache key, is not one). */
const SECRET_NAME = /password|passwd|secret|token|(?:^|[_-])(?:pw|pass)$|[_-]key$/i;
/** A value taken from elsewhere: a GitHub expression, a command substitution or a variable. */
const INDIRECT = /^(?:\$\{\{[^}]*\}\}|\$\(.*|\$\{\w+\}|\$\w+)$/;
const unquote = (v: string) => v.trim().replace(/^(['"])(.*)\1$/, '$2');
const literal = (v: string) => {
  const s = unquote(v);
  return s !== '' && !INDIRECT.test(s);
};

/** Every literal secret in a workflow, as `kind: text`. O(n) in its length. */
function findings(yaml: string): string[] {
  const out: string[] = [];
  for (const m of yaml.matchAll(/^\s*(?:-\s+)?([A-Za-z_][\w.-]*)\s*:[ \t]+(.+?)\s*$/gm)) {
    const [, name = '', value = ''] = m;
    if (SECRET_NAME.test(name) && !/^[|>]/.test(value) && literal(value))
      out.push(`key: ${m[0].trim()}`);
  }
  for (const m of yaml.matchAll(
    /(?:^|[\s;"'?&])(?:export\s+)?([A-Za-z_]\w*)=("[^"]*"|'[^']*'|[^\s;"'&]+)/gm,
  )) {
    if (SECRET_NAME.test(m[1] ?? '') && literal(m[2] ?? '')) out.push(`assign: ${m[0].trim()}`);
  }
  for (const m of yaml.matchAll(/--(?:password|passwd|token|secret|api-key)(?:=|\s+)(\S+)/gi)) {
    if (literal(m[1] ?? '')) out.push(`flag: ${m[0]}`);
  }
  for (const m of yaml.matchAll(/\bpassword\s+(['"])[^'"]*\1/gi)) out.push(`sql: ${m[0]}`);
  for (const m of yaml.matchAll(/\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@'"]+:([^\s@'"]+)@/gi)) {
    if (literal(m[1] ?? '')) out.push(`url: ${m[0]}`);
  }
  return out;
}

test('QUALITY(أ) (delta L6): the scan flags every literal secret spelling (positive fixtures)', () => {
  const flagged = [
    'PGPASSWORD: hunter2',
    'POSTGRES_PASSWORD: "postgres"',
    '  password: abc123',
    '  api_token: ghp_abcdef',
    '  OTP_HMAC_KEY: c2VjcmV0c2VjcmV0',
    '  client-secret: s3cr3t',
    'export DB_PASSWORD=hunter2',
    'APP_TOKEN=abc npm test',
    'owner_pw="fixed-value"',
    'psql --password=hunter2',
    'tool --token abc123',
    "create role x login password 'p'",
    'create role x login password "p"',
    'SMTP_URL: smtp://user:pass@mail.example:25',
    'postgres://u:p@h/db',
    'git clone https://bot:tok123@github.com/x/y',
    'curl "https://h/x?token=abc"',
  ];
  for (const line of flagged) assert.notDeepEqual(findings(line), [], line);
});

test('QUALITY(أ) (delta L6): indirect values and non-secrets pass (negative fixtures)', () => {
  const D = '$'; // GitHub and shell `${…}` written without a JS placeholder
  const clean = [
    `PGPASSWORD: ${D}{{ secrets.PG_PASSWORD }}`,
    `token: ${D}{{ github.token }}`,
    "create role beh_owner login password :'owner_pw';",
    'owner_pw="$(openssl rand -hex 24)"',
    'echo "OTP_HMAC_KEY=$(openssl rand -base64 48)" >> "$GITHUB_ENV"',
    'psql -v owner_pw="$owner_pw" -d postgres',
    `echo "DATABASE_URL=postgres://beh_app:${D}{app_pw}@localhost:5432/beh"`,
    'SMTP_URL: smtp://localhost:1025',
    'TEST_MAILPIT_URL: http://localhost:8025',
    'POSTGRES_HOST_AUTH_METHOD: trust',
    `key: npm-${D}{{ hashFiles('package-lock.json') }}`,
    'PGUSER: postgres',
    'echo "::add-mask::$owner_pw"',
    'options: >-',
  ];
  for (const line of clean) assert.deepEqual(findings(line), [], line);
});

test('QUALITY(أ) (CLAUDE.md rule 3): CI workflow holds no literal secret of any kind', () => {
  assert.deepEqual(findings(CI), []);
});

test('QUALITY(أ) (delta L6): the throwaway Postgres uses trust as its only auth setting', () => {
  const auth = [...CI.matchAll(/^\s*(POSTGRES_\w+)\s*:\s*(.+)$/gm)].map((m) => `${m[1]}=${m[2]}`);
  assert.deepEqual(auth, ['POSTGRES_HOST_AUTH_METHOD=trust']);
});

test('QUALITY(أ) (CLAUDE.md rule 3): CI generates and masks each role password for the run', () => {
  for (const name of ['owner_pw', 'app_pw']) {
    assert.match(CI, new RegExp(`${name}="\\$\\(openssl rand -hex 24\\)"`));
    assert.match(CI, new RegExp(`::add-mask::\\$${name}`));
  }
  assert.match(CI, />> "\$GITHUB_ENV"/);
});

test('QUALITY(أ) (CLAUDE.md rule 3): CI workflow stays plain YAML (spaces only, no tab indentation)', () => {
  assert.doesNotMatch(CI, /^\t/m);
  assert.match(CI, /^jobs:\r?\n {2}verify:\r?\n/m);
});
