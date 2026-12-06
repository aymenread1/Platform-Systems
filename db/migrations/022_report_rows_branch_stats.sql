-- NFR-04: report_rows_bank no longer depends on the planner statistics of `branches`.
--
-- Found when tests/integration/reports-perf.test.ts failed (concurrent p95 2.0–2.6 s, one call
-- 1.4 s) right after the perf seed: `branches` had never been analyzed (reltuples = -1 after the
-- seed's truncate + 50 inserts; autovacuum analyzes it only past 50 + 10% changes, so a platform
-- with up to ~50 branches may never get statistics). The planner then estimated 1 branch → 3
-- trainees, drove the join from `branches`, and put the per-trainee completions (`done`) on the
-- inner side of a nested loop: 9,948 × 3,731 = 37 million join-filter tests (2.6 s). With the
-- statistics the same query takes 70 ms (hash and merge joins).
--
-- The measures are now computed from `users` alone in a materialized CTE (estimated from the
-- statistics of `users` and the attempt tables, which a bank of any size has), and the branch name
-- is joined last, to the finished rows. A materialized CTE is an optimisation fence: the planner
-- cannot reorder `branches` back in front, whatever it believes about that table. Same rows and
-- values as 015 (the inner join to branches is kept, now at the end). No `enable_*` switch is used
-- for this: those add 1e10 to a plan's cost, which would also cross jit_above_cost and pay for JIT
-- compilation on every call.

create or replace function report_rows_bank(p_branches uuid[], p_from timestamptz, p_to timestamptz)
  returns table (
    user_id uuid, full_name text, email text, employee_no text, branch_id uuid,
    branch_name text, completion numeric, average numeric, before_level text, after_level text,
    low_completion boolean, low_average boolean
  )
  language plpgsql stable
  set search_path = public, pg_temp
  -- As in 015: every table read here has an index led by tenant_id (RLS test in the index).
  set enable_seqscan = off
as $$
begin
  return query
  with units as (
    select coalesce(array_agg(id), '{}') as ids, count(*)::numeric as n
    from content_published where kind = 'unit'
  ),
  done as (
    select c.user_id, count(*) as k from unit_completions c, units
    where c.unit_id = any (units.ids)
      and (p_from is null or c.completed_at >= p_from) and (p_to is null or c.completed_at < p_to)
    group by c.user_id
  ),
  tests as (
    select r.user_id, avg(r.pct) as average from report_results r
    where (p_from is null or r.attempt_at >= p_from) and (p_to is null or r.attempt_at < p_to)
    group by r.user_id
  ),
  before as (
    select distinct on (p.user_id) p.user_id, p.level from placement_attempts p
    order by p.user_id, p.created_at, p.id
  ),
  after as (
    select distinct on (f.user_id) f.user_id, f.level from final_attempts f
    where f.submitted_at is not null
      and (p_from is null or f.submitted_at >= p_from) and (p_to is null or f.submitted_at < p_to)
    order by f.user_id, f.submitted_at desc, f.id desc
  ),
  measured as materialized (
    select u.id, u.full_name, u.email::text as email, u.employee_no, u.branch_id,
           case when units.n = 0 then null else coalesce(d.k, 0) * 100.0 / units.n end
             as completion,
           t.average, bf.level as before_level, af.level as after_level
    from users u cross join units
    left join done d on d.user_id = u.id
    left join tests t on t.user_id = u.id
    left join before bf on bf.user_id = u.id
    left join after af on af.user_id = u.id
    where u.role = 'trainee' and u.active and u.branch_id = any (p_branches)
  )
  select m.id, m.full_name, m.email, m.employee_no, m.branch_id, b.name, m.completion, m.average,
         m.before_level, m.after_level, report_low_completion(m.completion),
         report_low_average(m.average)
  from measured m join branches b on b.id = m.branch_id;
end $$;
