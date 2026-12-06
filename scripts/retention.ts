// T-26: owner job entry point (logic and tests: apps/server/src/ops/). Run as the migration owner:
//   node --env-file=.env scripts/retention.ts ...   (see docs/ops/RUNBOOK.md)
import { main } from '../apps/server/src/ops/cli.ts';

process.exitCode = await main(
  'retention',
  process.argv.slice(2),
  process.env,
  console.log,
  console.error,
);
