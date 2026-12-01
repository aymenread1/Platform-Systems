-- T-25 (NFR-04, FR-15/16/17): report_rows reads only the trainees in scope.
--
-- In 015 every per-trainee CTE (completions, results, placement, final) aggregated the whole bank
-- and the branch filter was applied only when joining to the trainees, so a manager of one
-- 200-trainee branch paid for the bank's 10,000. Now:
-- - report_rows_bank: 015's function, renamed, unchanged (one pass over each table of the bank).
-- - report_rows_scoped: a `scope` CTE (the active trainees of the given branches, through
--   users_report_idx) comes first and each CTE reads only those trainees' rows (`user_id in
--   scope`, through the (tenant_id, user_id, ...) indexes of 015): O(s + c_s + r_s + p_s) for the
--   s trainees in scope and their own completions, results and attempts. The final select keeps
--   015's join and filter, so the rows and every value are the same.
-- - report_rows (same signature, callers unchanged): narrow scope (under a quarter of the bank's
--   active trainees, one index-only scan of users_report_idx decides) → scoped; otherwise → bank,
--   which is cheaper there than one index probe per trainee.
-- Measured on NFR-02 data (10,000 users, 500,000 attempts; docs/perf, median of 10): one branch
-- 54 → 12 ms, two branches 54 → 16 ms, ten 56 → 45 ms; whole bank 78 → 81 ms (the scope count).

alter function report_rows(uuid[], timestamptz, timestamptz) rename to report_rows_bank;

create function report_rows_scoped(p_branches uuid[], p_from timestamptz, p_to timestamptz)
  returns table (
    user_id uuid, full_name text, email text, employee_no text, branch_id uuid,
    branch_name text, completion numeric, average numeric, before_level text, after_level text,
    low_completion boolean, low_average boolean
  )
  language plpgsql stable
  set search_path = public, pg_temp
  -- As in 015: every table read here has an index led by tenant_id (RLS test in the index).
  set enable_seqscan = off
  -- Planned for the actual branch list on each call, never a generic plan.
  set plan_cache_mode = force_custom_plan
as $$
begin
  return query
  with scope as materialized (
    select u.id from users u
    where u.role = 'trainee' and u.active and u.branch_id = any (p_branches)
  ),
  units as (
    select coalesce(array_agg(id), '{}') as ids, count(*)::numeric as n
    from content_published where kind = 'unit'
  ),
  done as (
    select c.user_id, count(*) as k from unit_completions c, units
    where c.user_id in (select s.id from scope s)
      and c.unit_id = any (units.ids)
      and (p_from is null or c.completed_at >= p_from) and (p_to is null or c.completed_at < p_to)
    group by c.user_id
  ),
  tests as (
    select r.user_id, avg(r.pct) as average from report_results r
    where r.user_id in (select s.id from scope s)
      and (p_from is null or r.attempt_at >= p_from) and (p_to is null or r.attempt_at < p_to)
    group by r.user_id
  ),
  before as (
    select distinct on (p.user_id) p.user_id, p.level from placement_attempts p
    where p.user_id in (select s.id from scope s)
    order by p.user_id, p.created_at, p.id
  ),
  after as (
    select distinct on (f.user_id) f.user_id, f.level from final_attempts f
    where f.user_id in (select s.id from scope s)
      and f.submitted_at is not null
      and (p_from is null or f.submitted_at >= p_from) and (p_to is null or f.submitted_at < p_to)
    order by f.user_id, f.submitted_at desc, f.id desc
  ),
  measured as (
    select u.id, u.full_name, u.email::text as email, u.employee_no, u.branch_id, b.name,
           case when units.n = 0 then null else coalesce(d.k, 0) * 100.0 / units.n end
             as completion,
           t.average, bf.level as before_level, af.level as after_level
    from users u join branches b on b.id = u.branch_id cross join units
    left join done d on d.user_id = u.id
    left join tests t on t.user_id = u.id
    left join before bf on bf.user_id = u.id
    left join after af on af.user_id = u.id
    where u.role = 'trainee' and u.active and u.branch_id = any (p_branches)
  )
  select m.id, m.full_name, m.email, m.employee_no, m.branch_id, m.name, m.completion, m.average,
         m.before_level, m.after_level, report_low_completion(m.completion),
         report_low_average(m.average)
  from measured m;
end $$;

create function report_rows(p_branches uuid[], p_from timestamptz, p_to timestamptz)
  returns table (
    user_id uuid, full_name text, email text, employee_no text, branch_id uuid,
    branch_name text, completion numeric, average numeric, before_level text, after_level text,
    low_completion boolean, low_average boolean
  )
  language plpgsql stable
  set search_path = public, pg_temp
as $$
begin
  if (select count(*) filter (where u.branch_id = any (p_branches)) * 4 < count(*)
      from users u where u.role = 'trainee' and u.active) then
    return query select * from report_rows_scoped(p_branches, p_from, p_to);
  else
    return query select * from report_rows_bank(p_branches, p_from, p_to);
  end if;
end $$;

revoke all on function report_rows_scoped(uuid[], timestamptz, timestamptz) from public;
revoke all on function report_rows(uuid[], timestamptz, timestamptz) from public;
grant execute on function report_rows_scoped(uuid[], timestamptz, timestamptz) to beh_app;
grant execute on function report_rows(uuid[], timestamptz, timestamptz) to beh_app;
