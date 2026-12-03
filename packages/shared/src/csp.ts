import { config } from 'zod';

/**
 * The web app runs under `script-src 'self'` (no 'unsafe-eval', security.ts). zod's JIT probe
 * calls `new Function('')` on the first object parse: the CSP blocks it and zod falls back, but
 * the browser still reports an eval violation (Chrome's Issues panel, FIX-28). zod reads the flag
 * when each object schema is built, so this runs before any schema module is evaluated: the web
 * entry imports apps/web/src/lib/no-eval.ts first. The server keeps the JIT (no CSP there).
 */
export function zodWithoutEval(): void {
  config({ jitless: true });
}
