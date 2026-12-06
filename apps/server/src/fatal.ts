import { safeErr } from './log.ts';

/**
 * QUALITY (أ) reliability, zero unhandled errors (FIX-10, RUNBOOK §10): an uncaught exception or
 * a rejected promise nobody handled leaves the process in an unknown state. The server logs it
 * once at level fatal (safe fields only, log.ts safeErr) and exits with code 1, and the process
 * manager starts a fresh instance; the 5xx alert and the health probe show the restart.
 */
export interface FatalDeps {
  on(event: 'uncaughtException' | 'unhandledRejection', listener: (err: unknown) => void): unknown;
  log: { fatal(obj: object, msg: string): void };
  exit(code: number): void;
}

export function installFatalHandlers(deps: FatalDeps): void {
  let done = false;
  const fail = (kind: string) => (err: unknown) => {
    if (done) return; // a second failure while exiting adds nothing
    done = true;
    deps.log.fatal({ err: safeErr(err), kind }, 'fatal: exiting');
    deps.exit(1);
  };
  deps.on('uncaughtException', fail('uncaughtException'));
  deps.on('unhandledRejection', fail('unhandledRejection'));
}
