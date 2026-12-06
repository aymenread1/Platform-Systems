// T-27 (quality gate evidence; TEST-ONLY): samples the load server's memory and the test database's
// connections every MONITOR_EVERY seconds (60) to a CSV, to spot leaks during the soak run.
//   node --env-file=.env tests/load/monitor.ts <out.csv> [minutes=75]
// Windows only (the server process is found by its command line through PowerShell). Read-only:
// statistics views only, no table locks.
import { execFileSync } from 'node:child_process';
import { appendFileSync, writeFileSync } from 'node:fs';
import postgres from 'postgres';

const [out = 'monitor.csv', minutes = '75'] = process.argv.slice(2);
const every = Number(process.env.MONITOR_EVERY || 60) * 1000;
const url = process.env.TEST_MIGRATION_DATABASE_URL ?? '';
const sql = postgres(url, { max: 1, onnotice: () => undefined });
const db = new URL(url).pathname.slice(1);

/**
 * Working set and private bytes (MB) of the load server: the node process whose command line runs
 * apps/server/src/server.ts (the port is not visible to Get-NetTCPConnection from every shell).
 */
function serverMemory(): string[] {
  const ps = `$w = Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -like '*apps/server/src/server.ts*' } | Select-Object -First 1; if ($w) { $p = Get-Process -Id $w.ProcessId; "$($p.Id),$($p.WorkingSet64),$($p.PrivateMemorySize64)" }; exit 0`;
  const line = execFileSync('powershell.exe', ['-NoProfile', '-Command', ps]).toString().trim();
  if (!line) return ['', '', ''];
  const [pid = '', ws = '0', priv = '0'] = line.split(',');
  return [pid, (Number(ws) / 2 ** 20).toFixed(1), (Number(priv) / 2 ** 20).toFixed(1)];
}

async function sample(): Promise<string> {
  const [conn] = await sql<{ total: number; active: number; idle: number; other: number }[]>`
    select count(*)::int total,
           count(*) filter (where state = 'active')::int active,
           count(*) filter (where state = 'idle')::int idle,
           count(*) filter (where state not in ('active', 'idle'))::int other
    from pg_stat_activity where datname = ${db}`;
  const [ins] = await sql<{ quiz: string; scen: string }[]>`
    select (select n_tup_ins from pg_stat_user_tables where relname = 'quiz_attempts') quiz,
           (select n_tup_ins from pg_stat_user_tables where relname = 'scenario_attempts') scen`;
  const mem = serverMemory();
  return [
    new Date().toISOString(),
    ...mem,
    conn?.total,
    conn?.active,
    conn?.idle,
    conn?.other,
    ins?.quiz,
    ins?.scen,
  ].join(',');
}

writeFileSync(
  out,
  'time,pid,rss_mb,private_mb,pg_conn_total,pg_active,pg_idle,pg_other,quiz_ins,scenario_ins\n',
);
const end = Date.now() + Number(minutes) * 60_000;
while (Date.now() < end) {
  appendFileSync(out, `${await sample()}\n`);
  await new Promise((r) => setTimeout(r, every));
}
await sql.end();
