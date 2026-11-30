-- T-17 / T-18 (FR-15, FR-16): manager dashboard and bank reports.
--
-- 1. final_attempts (ARCHITECTURE row; written by T-19, FR-18). Created now so the reports read a
--    real table: until T-19 fills it, every trainee's «after» level (A-09) is null (shown «—»).
--    T-19 adds its own write grants and any columns its rules need; the reports read only
--    user_id, submitted_at and level of submitted attempts.
-- 2. report_results: the official result of every test a trainee took — the latest attempt of each
--    unit quiz (correct ÷ total × 100) and of each scenario (A-08) — one row per (user, item),
--    kept by AFTER INSERT triggers on quiz_attempts and scenario_attempts (owner rights, inside
--    the attempt's own transaction and bank). It turns ≤ 500,000 attempts per bank (NFR-02) into
--    ≤ users × (units + scenarios) rows, so a bank-wide report reads each trainee's results once
--    (ARCHITECTURE hot path 3). The app role can only read it. Existing attempts are backfilled.
-- 3. Covering indexes led by (tenant_id, user_id) for the per-trainee aggregates.
-- 4. report_low_completion / report_low_average: the FR-15 alert rule on unrounded values
--    (< 50% completion, < 70% test average; a trainee lags when either holds). No published unit
--    or no test result is not a low value.
-- 5. report_rows: one row per active trainee of the given branches with the FR-15 measures,
--    SECURITY INVOKER (RLS of the session's bank applies to every table it reads); the caller
--    decides the branches (manager: own branches only; bank_admin: the bank). Definitions (SRS
--    FR-15 «قرارات التنفيذ»):
--    completion = completed units that are still published ÷ published units × 100 (null when
--                 nothing is published), counting completions dated in the period.
--    average    = mean of the trainee's official test results (report_results) dated in the
--                 period; null when there is none.
--    before     = level of the first placement attempt ever (A-02), not limited by the period.
--    after      = level of the latest submitted final attempt in the period (A-09).
--    Period: [p_from, p_to) on completed_at / attempt_at / submitted_at; a null bound is open.
--    Cost: one pass over the bank's completions, results and placement attempts through the
--    indexes below, hash-joined to the trainees in scope: O(t + c + r + p), no per-trainee query.

create table final_attempts (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  user_id uuid not null,
  question_ids uuid[] not null check (cardinality(question_ids) between 1 and 100),
  started_at timestamptz not null default now(),
  deadline_at timestamptz not null,
  submitted_at timestamptz,
  score numeric(5,2) check (score between 0 and 100),
  level text check (level in ('A2', 'B1', 'B2', 'C1')),
  check (deadline_at > started_at),
  -- a submitted attempt has its score and level; an open one has neither
  check ((submitted_at is null) = (score is null) and (score is null) = (level is null)),
  foreign key (tenant_id, user_id) references users (tenant_id, id)
);
create index final_attempts_user_idx on final_attempts (tenant_id, user_id);
create index final_attempts_report_idx on final_attempts (tenant_id, user_id, submitted_at, id)
  include (level) where submitted_at is not null;

alter table final_attempts enable row level security;
alter table final_attempts force row level security;
create policy tenant_isolation on final_attempts
  using (tenant_id = current_tenant_id()) with check (tenant_id = current_tenant_id());
grant select on final_attempts to beh_app;

create table report_results (
  tenant_id uuid not null,
  user_id uuid not null,
  -- the unit (quiz) or scenario; no foreign key, so content can be reseeded like the attempts
  item_id uuid not null,
  kind text not null check (kind in ('quiz', 'scenario')),
  pct numeric not null check (pct between 0 and 100),
  attempt_id uuid not null,
  attempt_at timestamptz not null,
  primary key (user_id, item_id),
  foreign key (tenant_id, user_id) references users (tenant_id, id)
);
create index report_results_user_idx on report_results (tenant_id, user_id, attempt_at)
  include (pct);

-- Keeps the latest attempt (created_at, then id) of each (user, item); an older one never wins.
create function report_results_keep(
  p_tenant uuid, p_user uuid, p_item uuid, p_kind text, p_pct numeric, p_id uuid, p_at timestamptz
) returns void
  language sql security definer
  set search_path = public, pg_temp
as $$
  insert into report_results as r (tenant_id, user_id, item_id, kind, pct, attempt_id, attempt_at)
  values (p_tenant, p_user, p_item, p_kind, p_pct, p_id, p_at)
  on conflict (user_id, item_id) do update
    set pct = excluded.pct, attempt_id = excluded.attempt_id, attempt_at = excluded.attempt_at
    where (excluded.attempt_at, excluded.attempt_id) > (r.attempt_at, r.attempt_id)
$$;
revoke all on function report_results_keep(uuid, uuid, uuid, text, numeric, uuid, timestamptz)
  from public;

create function report_results_quiz() returns trigger
  language plpgsql security definer
  set search_path = public, pg_temp
as $$
begin
  perform report_results_keep(new.tenant_id, new.user_id, new.unit_id, 'quiz',
                              new.correct * 100.0 / new.total, new.id, new.created_at);
  return null;
end $$;
create trigger report_results_quiz after insert on quiz_attempts
  for each row execute function report_results_quiz();

create function report_results_scenario() returns trigger
  language plpgsql security definer
  set search_path = public, pg_temp
as $$
begin
  perform report_results_keep(new.tenant_id, new.user_id, new.scenario_id, 'scenario', new.score,
                              new.id, new.created_at);
  return null;
end $$;
create trigger report_results_scenario after insert on scenario_attempts
  for each row execute function report_results_scenario();

-- Backfill from the attempts already stored (every bank: RLS is lifted for this statement only).
alter table quiz_attempts no force row level security;
alter table scenario_attempts no force row level security;
insert into report_results (tenant_id, user_id, item_id, kind, pct, attempt_id, attempt_at)
select distinct on (q.user_id, q.unit_id) q.tenant_id, q.user_id, q.unit_id, 'quiz',
       q.correct * 100.0 / q.total, q.id, q.created_at
from quiz_attempts q order by q.user_id, q.unit_id, q.created_at desc, q.id desc;
insert into report_results (tenant_id, user_id, item_id, kind, pct, attempt_id, attempt_at)
select distinct on (a.user_id, a.scenario_id) a.tenant_id, a.user_id, a.scenario_id, 'scenario',
       a.score, a.id, a.created_at
from scenario_attempts a order by a.user_id, a.scenario_id, a.created_at desc, a.id desc;
alter table quiz_attempts force row level security;
alter table scenario_attempts force row level security;

alter table report_results enable row level security;
alter table report_results force row level security;
create policy tenant_isolation on report_results
  using (tenant_id = current_tenant_id()) with check (tenant_id = current_tenant_id());
grant select on report_results to beh_app;

drop index placement_attempts_user_idx;
create index placement_attempts_user_idx
  on placement_attempts (tenant_id, user_id, created_at, id) include (level);
drop index unit_completions_tenant_idx;
create index unit_completions_tenant_idx
  on unit_completions (tenant_id, user_id, completed_at) include (unit_id);
create index users_report_idx on users (tenant_id, branch_id, id)
  where role = 'trainee' and active;

create function report_low_completion(p_completion numeric) returns boolean
  language sql immutable
  as $$ select coalesce(p_completion < 50, false) $$;
create function report_low_average(p_average numeric) returns boolean
  language sql immutable
  as $$ select coalesce(p_average < 70, false) $$;

create function report_rows(p_branches uuid[], p_from timestamptz, p_to timestamptz)
  returns table (
    user_id uuid, full_name text, email text, employee_no text, branch_id uuid,
    branch_name text, completion numeric, average numeric, before_level text, after_level text,
    low_completion boolean, low_average boolean
  )
  language plpgsql stable
  set search_path = public, pg_temp
  -- The row-level policy's tenant test is evaluated once in an index condition but once per row in
  -- a sequential scan (~1 µs each); every table read here has an index led by tenant_id.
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

grant execute on function report_low_completion(numeric) to beh_app;
grant execute on function report_low_average(numeric) to beh_app;
grant execute on function report_rows(uuid[], timestamptz, timestamptz) to beh_app;
