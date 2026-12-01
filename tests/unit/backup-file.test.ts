// T-26 / NFR-08 (critical): the streaming file path of the backup — written encrypted as it
// streams, never left half-written, verified before use, and every failure of the external tool
// (cannot start, non-zero exit, input that fails its tag) fails the run.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { text } from 'node:stream/consumers';
import { after, test } from 'node:test';
import type { BackupManifest } from '@beh/shared';
import { OpsError, open } from '../../apps/server/src/ops/backup-crypto.ts';
import {
  decryptStream,
  verifyFile,
  writeEncrypted,
} from '../../apps/server/src/ops/backup-file.ts';
import { main } from '../../apps/server/src/ops/cli.ts';
import { runTool, toolVersion } from '../../apps/server/src/ops/pg-tools.ts';

const dir = mkdtempSync(path.join(tmpdir(), 'beh-backup-'));
after(() => rmSync(dir, { recursive: true, force: true }));
const KEY = randomBytes(32);
const M: BackupManifest = {
  format: 1,
  createdAt: '2026-12-01T00:00:00.000Z',
  database: 'beh_test',
  pgDump: 'pg_dump 16',
  tables: { users: 1 },
  forcedRls: ['users'],
  migrations: ['000_a.sql'],
};
let n = 0;
const file = () => path.join(dir, `b${n++}.behbak`);
const isOps = (re: RegExp) => (e: unknown) => e instanceof OpsError && re.test(e.message);

test('NFR-08: a streamed backup (1 MiB, many chunks) verifies and decrypts back to the input', async () => {
  const plain = randomBytes(1 << 20);
  const out = file();
  const chunks = Array.from({ length: 64 }, (_, i) => plain.subarray(i * 16384, (i + 1) * 16384));
  const bytes = await writeEncrypted(Readable.from(chunks), out, KEY, M);
  assert.equal(bytes, readFileSync(out).length);
  assert.ok(!existsSync(`${out}.partial`));
  const { manifest, info } = await verifyFile(out, KEY);
  assert.deepEqual(manifest, M);
  const back = Buffer.concat(await decryptStream(out, KEY, info).toArray());
  assert.ok(back.equals(plain));
  assert.ok(open(KEY, readFileSync(out)).plain.equals(plain), 'stream and in-memory forms agree');
});

test('NFR-08: an empty dump still round-trips (BVA 0 bytes)', async () => {
  const out = file();
  await writeEncrypted(Readable.from([]), out, KEY, M);
  const { info } = await verifyFile(out, KEY);
  assert.equal(await text(decryptStream(out, KEY, info)), '');
});

test('NFR-08: a tampered byte, a wrong key or a truncated file is refused by verifyFile', async () => {
  const out = file();
  await writeEncrypted(Readable.from([randomBytes(5000)]), out, KEY, M);
  const good = readFileSync(out);
  for (const at of [20, good.length - 2000, good.length - 1]) {
    const bad = Buffer.from(good);
    bad[at] = (bad[at] ?? 0) ^ 0x10;
    const p = file();
    writeFileSync(p, bad);
    await assert.rejects(verifyFile(p, KEY), isOps(/./), `byte ${at}`);
  }
  await assert.rejects(verifyFile(out, randomBytes(32)), isOps(/authentication failed/));
  const short = file();
  writeFileSync(short, good.subarray(0, 40));
  await assert.rejects(verifyFile(short, KEY), isOps(/truncated|length/));
});

test('NFR-08: a failing producer (pg_dump error) leaves no file, finished or partial', async () => {
  const out = file();
  await assert.rejects(
    writeEncrypted(
      Readable.from([Buffer.from('partial dump')]),
      out,
      KEY,
      M,
      Promise.reject(new OpsError('pg_dump exited with 1')),
    ),
    isOps(/pg_dump exited/),
  );
  assert.ok(!existsSync(out) && !existsSync(`${out}.partial`));
  const broken = new Readable({
    read() {
      this.destroy(new Error('stream broke'));
    },
  });
  await assert.rejects(writeEncrypted(broken, out, KEY, M), /stream broke/);
  assert.ok(!existsSync(out) && !existsSync(`${out}.partial`));
});

const NODE = process.execPath;

test('NFR-08: tool runner — exit 0 resolves, non-zero exit and a missing binary reject with OpsError', async () => {
  const ok = runTool(NODE, ['-e', 'process.stdout.write("hi")'], {});
  assert.equal(await text(ok.stdout), 'hi');
  await ok.done;
  await assert.rejects(
    runTool(NODE, ['-e', 'console.error("boom"); process.exit(3)'], {}).done,
    isOps(/exited with 3: boom/),
  );
  await assert.rejects(
    runTool(path.join(dir, 'no-such-tool'), [], {}).done,
    isOps(/could not start/),
  );
  assert.match(await toolVersion(NODE), /^v\d+/);
});

test('NFR-08: tool runner — the child sees only PG* and OS variables, not the app secrets', async () => {
  process.env.OTP_HMAC_KEY_PROBE = 'secret';
  const run = runTool(NODE, ['-e', 'process.stdout.write(JSON.stringify(process.env))'], {
    PGUSER: 'x',
  });
  const env = JSON.parse(await text(run.stdout));
  await run.done;
  delete process.env.OTP_HMAC_KEY_PROBE;
  assert.equal(env.PGUSER, 'x');
  assert.equal(env.OTP_HMAC_KEY_PROBE, undefined);
  assert.equal(env.DATABASE_URL, undefined);
});

test('NFR-08: tool runner — input that fails (bad tag) fails the run even when the tool exits 0', async () => {
  const input = new Readable({ read() {} });
  const run = runTool(
    NODE,
    ['-e', 'process.stdin.resume(); process.stdin.on("end", () => process.exit(0))'],
    {},
    input,
  );
  input.push('data');
  setTimeout(
    () => input.destroy(new OpsError('authentication failed: wrong key or the file was changed')),
    50,
  );
  await assert.rejects(run.done, isOps(/authentication failed/));
  const fed = runTool(
    NODE,
    ['-e', 'process.stdin.pipe(process.stdout)'],
    {},
    Readable.from(['abc']),
  );
  assert.equal(await text(fed.stdout), 'abc');
  await fed.done;
});

test('NFR-08: CLI — missing key, URL or argument and unknown flags exit 1 with a message', async () => {
  const run = async (
    cmd: 'backup' | 'restore' | 'retention',
    argv: string[],
    env: Record<string, string>,
  ) => {
    const errs: string[] = [];
    const code = await main(
      cmd,
      argv,
      env,
      () => undefined,
      (l) => errs.push(l),
    );
    return { code, err: errs.join('\n') };
  };
  const key = randomBytes(32).toString('base64');
  const cases: Array<[Parameters<typeof run>, RegExp]> = [
    [['backup', [], { BACKUP_KEY: key }], /--out <file> is required/],
    [['backup', ['--out', file()], { BACKUP_KEY: key }], /MIGRATION_DATABASE_URL is required/],
    [
      ['backup', ['--out', file()], { MIGRATION_DATABASE_URL: 'postgres://u:p@h/d' }],
      /BACKUP_KEY is required/,
    ],
    [['backup', ['--bogus'], {}], /bogus/],
    [['restore', [], { BACKUP_KEY: key }], /--file <file> is required/],
    [['restore', ['--file', file()], { BACKUP_KEY: key }], /RESTORE_DATABASE_URL is required/],
    [['retention', ['--dry-run'], {}], /MIGRATION_DATABASE_URL is required/],
    [['retention', ['--force'], {}], /force/],
  ];
  for (const [args, re] of cases) {
    const r = await run(...args);
    assert.equal(r.code, 1, args.join(' '));
    assert.match(r.err, re);
    assert.ok(!r.err.includes(key), 'the key is never printed');
  }
});
