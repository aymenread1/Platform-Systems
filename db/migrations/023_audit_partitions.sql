-- T-26 (NFR-08, FR-22 review of T-04): monthly audit partitions and owner-only operations.
--
-- 1. ops_session(): true only in a direct session of the table owner (session_user =
--    current_user, so never inside a SECURITY DEFINER function called by beh_app) that set
--    `app.ops = on`. The owner jobs (backup, retention) use it: `ops_read` lets them read every row
--    of every forced-RLS table, and `ops_purge` lets the retention job delete expired rows. The app
--    role can set the flag but its own session is never the owner's, so it gains nothing.
-- 2. audit_log becomes RANGE-partitioned by month of `at` (UTC), with a default partition so an
--    insert never fails when the job has not created a month yet. Rows, ids, checks, indexes,
--    policies, the append-only triggers and the (absent) app grants are carried over. Partitions
--    are dropped only by audit_partitions_drop(), run by the owner job, never below 12 months.

-- Declared IMMUTABLE on purpose, so the planner folds it to a constant when it plans a query:
-- `<policy> OR false` simplifies back to `<policy>`, and the owner's indexed lookups inside the
-- SECURITY DEFINER functions (by email, id, hash) keep their index scans. As STABLE, the extra OR
-- arm forced sequential scans (a 5,000-row import preview went from < 10 s to 34 s). A plan cached
-- in one session keeps the value it was planned with; app sessions are always false (session_user
-- is beh_app), and the job sessions set the flag before their first statement and never unset it.
create function ops_session() returns boolean
  language sql immutable
  as $$ select session_user = current_user and current_setting('app.ops', true) = 'on' $$;

-- pg_dump reads with an empty search_path, and the owner's policies are evaluated for its reads:
-- the one policy helper naming a non-catalog type (citext) must resolve it on its own.
alter function current_login_email() set search_path = public, pg_temp;

-- ---------------------------------------------------------------------------------------------
-- 2. audit_log partitioning
alter table audit_log rename to audit_log_old;
alter sequence audit_log_id_seq rename to audit_log_old_id_seq;
alter table audit_log_old no force row level security;

create table audit_log (
  id bigint generated always as identity,
  tenant_id uuid,
  actor_id uuid,
  action text not null check (action ~ '^[a-z]+(\.[a-z_]+){1,3}$' and char_length(action) <= 60),
  target text check (char_length(target) between 1 and 100),
  ip inet,
  at timestamptz not null default now(),
  meta jsonb not null default '{}' check (jsonb_typeof(meta) = 'object' and octet_length(meta::text) <= 1024),
  primary key (id, at)
) partition by range (at);

-- RLS on one partition: forced, the bank policy of the parent, and the owner-job read.
create function audit_partition_secure(p_name text) returns void
  language plpgsql
  set search_path = public, pg_temp
as $$
begin
  execute format('alter table %I enable row level security', p_name);
  execute format('alter table %I force row level security', p_name);
  execute format('create policy tenant_isolation on %I using (tenant_id = current_tenant_id())'
                 ' with check (tenant_id = current_tenant_id())', p_name);
  execute format('create policy ops_read on %I for select to beh_owner using (ops_session())', p_name);
end $$;

-- The partition of the UTC month containing p_month; false when it already exists. A row of that
-- month already in the default partition makes PostgreSQL refuse (the job then fails loudly).
create function audit_partition_ensure(p_month timestamptz) returns boolean
  language plpgsql
  set search_path = public, pg_temp
as $$
declare
  v_from timestamp := date_trunc('month', p_month at time zone 'UTC');
  v_name text := 'audit_log_' || to_char(v_from, 'YYYY_MM');
begin
  if to_regclass(v_name) is not null then
    return false;
  end if;
  execute format('create table %I partition of audit_log for values from (%L) to (%L)', v_name,
                 v_from at time zone 'UTC', (v_from + interval '1 month') at time zone 'UTC');
  perform audit_partition_secure(v_name);
  return true;
end $$;

create table audit_log_default partition of audit_log default;
select audit_partition_secure('audit_log_default');
select audit_partition_ensure(m)
  from generate_series(
    date_trunc('month', coalesce((select min(at) from audit_log_old), now()) at time zone 'UTC'),
    date_trunc('month', now() at time zone 'UTC') + interval '3 months', interval '1 month') m;

insert into audit_log (id, tenant_id, actor_id, action, target, ip, at, meta) overriding system value
  select id, tenant_id, actor_id, action, target, ip, at, meta from audit_log_old;
select setval(pg_get_serial_sequence('audit_log', 'id'),
              coalesce((select max(id) from audit_log_old), 0) + 1, false);
drop table audit_log_old;

create index audit_log_id_idx on audit_log (id);
create index audit_log_tenant_at_idx on audit_log (tenant_id, at);
create index audit_log_tenant_id_idx on audit_log (tenant_id, id);
create index audit_log_action_id_idx on audit_log (action, id);
create index audit_log_actor_idx on audit_log (tenant_id, actor_id, id);
create index audit_log_target_idx on audit_log (tenant_id, target, id);

alter table audit_log enable row level security;
alter table audit_log force row level security;
create policy tenant_isolation on audit_log
  using (tenant_id = current_tenant_id()) with check (tenant_id = current_tenant_id());
create policy owner_append on audit_log for insert to beh_owner with check (true);
create policy platform_read on audit_log for select to beh_owner
  using (current_setting('app.audit_reader', true) = 'on');
-- Row triggers on the parent are cloned to every partition, present and future.
create trigger audit_log_no_change before update or delete on audit_log
  for each row execute function audit_log_immutable();
create trigger audit_log_no_truncate before truncate on audit_log
  for each statement execute function audit_log_immutable();
revoke all on audit_log from beh_app;

-- Creates the partitions of the current UTC month and the p_ahead (0–24) following ones; returns
-- how many were (or, dry, would be) created. Idempotent. O(p_ahead).
create function audit_partitions_ensure(p_now timestamptz, p_ahead int, p_dry boolean)
  returns int
  language plpgsql
  set search_path = public, pg_temp
as $$
declare
  v_n int := 0;
  m timestamptz;
begin
  if p_ahead is null or p_ahead not between 0 and 24 then
    raise exception 'partitions ahead out of range' using errcode = '22023';
  end if;
  -- Two overlapping job runs: the second waits, then finds the partitions already there.
  perform pg_advisory_xact_lock(hashtextextended('audit_partitions', 0));
  for k in 0 .. p_ahead loop
    m := (date_trunc('month', p_now at time zone 'UTC') + make_interval(months => k)) at time zone 'UTC';
    if p_dry then
      v_n := v_n + (to_regclass('audit_log_' || to_char(m at time zone 'UTC', 'YYYY_MM')) is null)::int;
    elsif audit_partition_ensure(m) then
      v_n := v_n + 1;
    end if;
  end loop;
  return v_n;
end $$;

-- Detaches and drops the monthly partitions whose every row is at least p_months (≥ 12) old: the
-- partition ends on or before the start of the current UTC month minus p_months. Returns their
-- names, oldest first (dry: drops nothing). The default partition is never dropped.
create function audit_partitions_drop(p_now timestamptz, p_months int, p_dry boolean)
  returns text[]
  language plpgsql
  set search_path = public, pg_temp
as $$
declare
  v_cut timestamp := date_trunc('month', p_now at time zone 'UTC') - make_interval(months => p_months);
  v_names text[];
begin
  if p_months is null or p_months < 12 then
    raise exception 'audit retention must be at least 12 months' using errcode = '22023';
  end if;
  select coalesce(array_agg(c.relname::text order by c.relname), '{}') into v_names
    from pg_inherits i join pg_class c on c.oid = i.inhrelid
    where i.inhparent = 'audit_log'::regclass and c.relname ~ '^audit_log_[0-9]{4}_[0-9]{2}$'
      and to_timestamp(substr(c.relname, 11), 'YYYY_MM')::timestamp + interval '1 month' <= v_cut;
  if not p_dry then
    for k in 1 .. cardinality(v_names) loop
      execute format('alter table audit_log detach partition %I', v_names[k]);
      execute format('drop table %I', v_names[k]);
    end loop;
  end if;
  return v_names;
end $$;

-- ---------------------------------------------------------------------------------------------
-- 1. Owner-job read on every forced-RLS table (later migrations add it to their new tables; the
--    backup refuses to run while a forced table lacks it, so no table is dumped half-empty).
do $$
declare
  r record;
begin
  for r in select c.relname from pg_class c
           where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p')
             and c.relrowsecurity and c.relforcerowsecurity
             and not exists (select 1 from pg_policies p where p.schemaname = 'public'
                             and p.tablename = c.relname and p.policyname = 'ops_read') loop
    execute format('create policy ops_read on %I for select to beh_owner using (ops_session())', r.relname);
  end loop;
end $$;

revoke all on function ops_session() from public;
revoke all on function audit_partition_secure(text) from public;
revoke all on function audit_partition_ensure(timestamptz) from public;
revoke all on function audit_partitions_ensure(timestamptz, int, boolean) from public;
revoke all on function audit_partitions_drop(timestamptz, int, boolean) from public;
