-- FIX-05 / gate D-35 (FR-03, defence in depth): the three SECURITY DEFINER trigger functions kept
-- PostgreSQL's default EXECUTE grant to PUBLIC. A trigger function cannot run outside its trigger,
-- so nothing was exposed; the revoke makes them match every other definer function (none is
-- executable by PUBLIC, tests/integration/db-definer.test.ts). Triggers fire whatever the inserting
-- role's EXECUTE privilege, so the app's inserts still assign serials and keep report results.
-- search_path is already pinned on all three (015, 016); it is set again so the rule holds here.
alter function certificates_serial() set search_path = public, pg_temp;
alter function report_results_quiz() set search_path = public, pg_temp;
alter function report_results_scenario() set search_path = public, pg_temp;

revoke all on function certificates_serial() from public;
revoke all on function report_results_quiz() from public;
revoke all on function report_results_scenario() from public;
