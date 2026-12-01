// T-26 (NFR-08/NFR-09): encrypted logical backup. As the owner role, in one REPEATABLE READ
// snapshot: count every table into the manifest, then run pg_dump (custom format) on that same
// exported snapshot, so the counts describe exactly the rows in the dump. The dump streams through
// AES-256-GCM straight into the file. This is the portable, verifiable copy; the managed database's
// own daily snapshots and 7-day PITR (docs/ops/RUNBOOK.md) are the primary recovery path.
import { existsSync } from 'node:fs';
import type { BackupManifest } from '@beh/shared';
import postgres from 'postgres';
import { OpsError } from './backup-crypto.ts';
import { writeEncrypted } from './backup-file.ts';
import { assertOwner, collectManifest, missingOpsRead, opsTx } from './ops-db.ts';
import { pgEnv, pgTool, runTool, toolVersion } from './pg-tools.ts';

export interface BackupOptions {
  sourceUrl: string;
  outFile: string;
  key: Buffer;
  pgBinDir?: string;
}

export interface BackupResult {
  file: string;
  bytes: number;
  ms: number;
  manifest: BackupManifest;
}

export async function runBackup(o: BackupOptions): Promise<BackupResult> {
  const started = performance.now();
  if (existsSync(o.outFile)) throw new OpsError(`backup file already exists: ${o.outFile}`);
  const dump = pgTool('pg_dump', o.pgBinDir);
  const version = await toolVersion(dump);
  const sql = postgres(o.sourceUrl, { max: 1, onnotice: () => undefined });
  try {
    await assertOwner(sql);
    return await opsTx(
      sql,
      async (tx) => {
        const missing = await missingOpsRead(tx);
        if (missing.length) throw new OpsError(`no ops_read policy on: ${missing.join(', ')}`);
        const [snap] = await tx`select pg_export_snapshot() as id`;
        const manifest = await collectManifest(tx, version, new Date());
        const args = [
          '--format=custom',
          '--enable-row-security',
          '--no-password',
          `--snapshot=${snap?.id}`,
        ];
        const run = runTool(dump, args, pgEnv(o.sourceUrl, '-c app.ops=on'));
        const bytes = await writeEncrypted(run.stdout, o.outFile, o.key, manifest, run.done);
        return { file: o.outFile, bytes, ms: Math.round(performance.now() - started), manifest };
      },
      'isolation level repeatable read read only',
    );
  } finally {
    await sql.end({ timeout: 5 });
  }
}
