// FIX-10 (QUALITY أ: zero unhandled errors or rejected promises). Loaded into every test process
// with `--import ./tests/setup/fail-on-unhandled.ts` (package.json test scripts; node --test hands
// the flag to each test file's process). Any `unhandledRejection` or `uncaughtException` — even
// one that fires after its test has ended, where node:test would only print a warning — is
// printed with a fixed marker and sets the exit code to 1, so the file and the whole run fail.
// A test that expects such an event (tests/unit/fail-on-unhandled.test.ts) runs it in a child.
export const MARKER = '[fail-on-unhandled]';

function fail(kind: string) {
  return (err: unknown) => {
    const text = err instanceof Error ? (err.stack ?? err.message) : String(err);
    process.stderr.write(`${MARKER} ${kind}: ${text}\n`);
    process.exitCode = 1;
  };
}

process.on('unhandledRejection', fail('unhandledRejection'));
process.on('uncaughtException', fail('uncaughtException'));
