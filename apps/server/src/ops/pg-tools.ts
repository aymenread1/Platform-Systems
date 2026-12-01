// T-26: running pg_dump / pg_restore. Connection details go to the child through PG* environment
// variables (never on the command line, where other local users could read the password), and the
// child gets only those plus what the OS needs to start a process.
import { spawn } from 'node:child_process';
import path from 'node:path';
import { Readable } from 'node:stream';
import { OpsError } from './backup-crypto.ts';

/** PG* variables for one connection URL; `options` becomes PGOPTIONS (e.g. `-c app.ops=on`). */
export function pgEnv(url: string, options?: string): Record<string, string> {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new OpsError('database URL is not a valid URL');
  }
  if (u.protocol !== 'postgres:' && u.protocol !== 'postgresql:') {
    throw new OpsError('database URL must be postgres://');
  }
  const env: Record<string, string> = {
    PGHOST: u.hostname.replace(/^\[(.*)\]$/, '$1'), // [::1] → ::1
    PGPORT: u.port || '5432',
    PGUSER: decodeURIComponent(u.username),
    PGPASSWORD: decodeURIComponent(u.password),
    PGDATABASE: decodeURIComponent(u.pathname.slice(1)),
  };
  const ssl = u.searchParams.get('sslmode');
  if (ssl) env.PGSSLMODE = ssl;
  if (options) env.PGOPTIONS = options;
  return env;
}

export function pgTool(name: 'pg_dump' | 'pg_restore', dir?: string): string {
  return dir ? path.join(dir, name) : name;
}

const KEEP = ['PATH', 'Path', 'SYSTEMROOT', 'SystemRoot', 'TEMP', 'TMP', 'HOME', 'LANG'];

function childEnv(pg: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const k of KEEP) {
    const v = process.env[k];
    if (v !== undefined) env[k] = v;
  }
  return { ...env, ...pg };
}

/**
 * What of a tool's stderr may reach an error message: the first error line (else the first line),
 * with every value stripped. DETAIL / CONTEXT / COPY lines and quoted literals can carry row data
 * (e.g. `Key (email)=(…)`), and the message ends up in job logs. At most 300 characters.
 */
export function redactToolError(stderr: string): string {
  const lines = stderr.split(/\r?\n/).filter((l) => l.trim());
  const line = lines.find((l) => /\b(error|ERROR|FATAL|PANIC)\b/.test(l)) ?? lines[0] ?? '';
  return line
    .replace(/\(([^()]*)\)=\(.*?\)(?=\s|$|\.)/g, '($1)=(…)')
    .replace(/'[^']*'/g, "'…'")
    .replace(/"[^"]*"/g, '"…"')
    .trim()
    .slice(0, 300);
}

export interface Running {
  stdout: Readable;
  done: Promise<void>;
}

/** Starts `cmd`; `done` rejects with the exit code and redacted error when it fails or cannot start. */
export function runTool(
  cmd: string,
  args: string[],
  pg: Record<string, string>,
  stdin?: Readable,
): Running {
  const child = spawn(cmd, args, {
    env: childEnv(pg),
    stdio: [stdin ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let stderr = '';
  let inputError: Error | undefined;
  child.stderr?.on('data', (d: Buffer) => {
    stderr = (stderr + d.toString('utf8')).slice(-4000);
  });
  const done = new Promise<void>((resolve, reject) => {
    child.on('error', (err) =>
      reject(new OpsError(`${path.basename(cmd)} could not start: ${err.message}`)),
    );
    child.on('close', (code) => {
      if (inputError) reject(inputError);
      else if (code === 0) resolve();
      else
        reject(
          new OpsError(`${path.basename(cmd)} exited with ${code}: ${redactToolError(stderr)}`),
        );
    });
  });
  if (stdin && child.stdin) {
    // A broken pipe means the tool stopped reading: its exit code and stderr say why.
    child.stdin.on('error', (err) => {
      stderr += ` (stdin: ${err.message})`;
    });
    // Input that fails (the tag check at the end) fails the run even if the tool exited 0.
    stdin.on('error', (err) => {
      inputError = err;
      child.kill();
    });
    stdin.pipe(child.stdin);
  }
  return { stdout: child.stdout ?? Readable.from([]), done };
}

/** `pg_dump --version` (recorded in the manifest). */
export async function toolVersion(cmd: string): Promise<string> {
  const run = runTool(cmd, ['--version'], {});
  let out = '';
  run.stdout.on('data', (d: Buffer) => {
    out += d.toString('utf8');
  });
  await run.done;
  return out.trim().slice(0, 200);
}
