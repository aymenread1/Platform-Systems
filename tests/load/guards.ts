// T-25 (TEST-ONLY): the safety checks of the load tooling (seed.ts, run.ts), kept pure for tests.

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

type Env = Record<string, string | undefined>;

/**
 * Throws unless the owner URL points at a local host (or LOAD_ALLOW_REMOTE=1) and the database is
 * a *_test one (or LOAD_DB_CONFIRM repeats its name): the seed truncates every bank table.
 */
export function assertLoadTarget(ownerUrl: string, dbName: string, env: Env): void {
  let host = '';
  try {
    host = new URL(ownerUrl).hostname;
  } catch {
    throw new Error('refusing to seed: the owner database URL does not parse');
  }
  if (!LOCAL_HOSTS.has(host) && env.LOAD_ALLOW_REMOTE !== '1') {
    throw new Error(`refusing to seed host ${host}: set LOAD_ALLOW_REMOTE=1 to confirm`);
  }
  if (!dbName.endsWith('_test') && env.LOAD_DB_CONFIRM !== dbName) {
    throw new Error(`refusing to seed ${dbName}: set LOAD_DB_CONFIRM=${dbName} to confirm`);
  }
}

/** The server child's environment: the parent's without any *_MIGRATION_* (owner) variable. */
export function serverEnv(parent: Env, over: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(parent)) {
    if (v !== undefined && !/(^|_)MIGRATION_/.test(k)) out[k] = v;
  }
  return { ...out, ...over };
}
