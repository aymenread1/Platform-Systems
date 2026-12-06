-- T-26 review (NFR-08, FR-22): hardening of the owner jobs' database side.
--
-- 1. audit_partition_ensure(): a month whose rows were parked in the default partition (the job
--    was off for months) no longer fails every day: under the same locks the rows move into the
--    new partition (built standalone, then attached). Locks are taken parent first, then default,
--    the order every insert takes them, so the job never deadlocks a sign-in; the job's
--    `lock_timeout` (retention.ts) bounds how long an insert can queue behind it.
-- 2. The partition functions run with TimeZone = UTC whatever the caller's session uses.
-- 3. Sign-in failure windows keep the first address and the distinct addresses (≤ 32) besides the
--    last; the count row carries `firstIp` and `ipCount`.
-- 4. The per-address advisory lock of auth_request_otp / auth_verify_otp is on lower(email), so
--    one address in different letter cases is serialised (its window key is already lower-cased).
--    The window key stays an unkeyed sha256 of the address: the HMAC key (OTP_HMAC_KEY) lives in
--    the app, not in the database, and the table is owner-only, holds rows for 15 minutes at most
--    and is never in the app role's reach (docs/ops/RUNBOOK.md §9).

create or replace function audit_partition_ensure(p_month timestamptz) returns boolean
  language plpgsql
  set search_path = public, pg_temp
  set timezone = 'UTC'
as $$
declare
  v_from timestamptz := date_trunc('month', p_month);
  v_to timestamptz := date_trunc('month', p_month) + interval '1 month';
  v_name text := 'audit_log_' || to_char(p_month, 'YYYY_MM');
  v_parked boolean;
begin
  if to_regclass(v_name) is not null then
    return false;
  end if;
  lock table only audit_log in access exclusive mode;
  lock table audit_log_default in access exclusive mode;
  -- The owner reads (and may move) the parked rows only while it holds both locks.
  alter table audit_log_default no force row level security;
  select exists (select 1 from audit_log_default where at >= v_from and at < v_to) into v_parked;
  if not v_parked then
    alter table audit_log_default force row level security;
    execute format('create table %I partition of audit_log for values from (%L) to (%L)',
                   v_name, v_from, v_to);
  else
    alter table audit_log_default disable trigger audit_log_no_change;
    execute format('create table %I (like audit_log including defaults including constraints)', v_name);
    execute format('with m as (delete from audit_log_default where at >= $1 and at < $2 returning *)'
                   ' insert into %I select * from m', v_name) using v_from, v_to;
    alter table audit_log_default enable trigger audit_log_no_change;
    alter table audit_log_default force row level security;
    execute format('alter table audit_log attach partition %I for values from (%L) to (%L)',
                   v_name, v_from, v_to);
  end if;
  perform audit_partition_secure(v_name);
  return true;
end $$;

alter function audit_partitions_ensure(timestamptz, int, boolean) set timezone = 'UTC';
alter function audit_partitions_drop(timestamptz, int, boolean) set timezone = 'UTC';

-- ---------------------------------------------------------------------------------------------
-- 3. Sign-in failure windows: first and distinct addresses.
alter table audit_login_bursts
  add column first_ip inet,
  add column ips inet[] not null default '{}' check (cardinality(ips) <= 32);

create or replace function audit_login_flush(p_hash bytea, p_reason text, p_before timestamptz)
  returns int
  language plpgsql
  set search_path = public, pg_temp
as $$
declare
  v_n int;
begin
  with gone as (
    delete from audit_login_bursts b
      where (p_hash is null or b.email_hash = p_hash) and (p_reason is null or b.reason = p_reason)
        and (p_before is null or b.started_at + interval '15 minutes' <= p_before)
      returning b.*
  ), logged as (
    insert into audit_log (tenant_id, actor_id, action, ip, meta)
      select g.tenant_id, g.actor_id, 'auth.login.failure_repeat', g.last_ip,
             jsonb_build_object('reason', g.reason, 'repeats', g.repeats, 'firstId', g.first_id,
                                'ipCount', cardinality(g.ips))
             || case when g.first_ip is null then '{}'::jsonb
                     else jsonb_build_object('firstIp', host(g.first_ip)) end
        from gone g where g.repeats > 0 order by g.first_id
  ) select count(*)::int into v_n from gone where repeats > 0;
  return v_n;
end $$;

create or replace function audit_login(p_tenant uuid, p_actor uuid, p_email citext, p_ip inet,
                                       p_reason text, p_now timestamptz) returns void
  language plpgsql
  set search_path = public, pg_temp
as $$
declare
  v_hash bytea := login_email_hash(p_email);
  v_id bigint;
begin
  if p_reason is null then
    perform audit_login_flush(v_hash, null, null);
    insert into audit_log (tenant_id, actor_id, action, ip) values (p_tenant, p_actor, 'auth.login.success', p_ip);
    return;
  end if;
  update audit_login_bursts set repeats = repeats + 1, last_ip = p_ip,
      ips = case when p_ip is null or p_ip = any(ips) or cardinality(ips) >= 32 then ips
                 else ips || p_ip end
    where email_hash = v_hash and reason = p_reason and p_now < started_at + interval '15 minutes';
  if found then
    return;
  end if;
  perform audit_login_flush(v_hash, p_reason, null);
  insert into audit_log (tenant_id, actor_id, action, ip, meta)
    values (p_tenant, p_actor, 'auth.login.failure', p_ip, jsonb_build_object('reason', p_reason));
  -- RETURNING would need a read policy that the sign-in path must not have.
  v_id := currval(pg_get_serial_sequence('audit_log', 'id'));
  insert into audit_login_bursts (email_hash, reason, first_id, started_at, tenant_id, actor_id,
                                  last_ip, first_ip, ips)
    values (v_hash, p_reason, v_id, p_now, p_tenant, p_actor, p_ip, p_ip,
            case when p_ip is null then '{}'::inet[] else array[p_ip] end);
end $$;

-- ---------------------------------------------------------------------------------------------
-- 4. As in 002 / 024, except that the address lock is on lower(email).
create or replace function auth_request_otp(p_email citext, p_ip inet, p_hash bytea, p_now timestamptz)
  returns table (retry_after int, deliver boolean)
  language plpgsql security definer
  set search_path = public, pg_temp
as $$
declare
  v_ip inet := case when family(p_ip) = 6 then network(set_masklen(p_ip, 64))::inet else p_ip end;
  v_since timestamptz := p_now - interval '15 minutes';
  v_by_email int; v_email_oldest timestamptz; v_by_ip int; v_ip_oldest timestamptz;
  v_wait int := 0;
  v_deliver boolean := false;
begin
  perform set_config('app.login_email', p_email, true), set_config('app.login_ip', v_ip::text, true);
  -- Fixed order (email, then IP) so concurrent callers cannot deadlock.
  perform pg_advisory_xact_lock(hashtextextended('otp:e:' || lower(p_email::text), 0));
  perform pg_advisory_xact_lock(hashtextextended('otp:i:' || v_ip::text, 0));
  select count(*) filter (where email = p_email), min(created_at) filter (where email = p_email),
         count(*) filter (where requested_ip = v_ip), min(created_at) filter (where requested_ip = v_ip)
    into v_by_email, v_email_oldest, v_by_ip, v_ip_oldest
    from otp_challenges where created_at > v_since;
  if v_by_email >= 3 then
    v_wait := ceil(extract(epoch from v_email_oldest + interval '15 minutes' - p_now));
  end if;
  if v_by_ip >= 20 then
    v_wait := greatest(v_wait, ceil(extract(epoch from v_ip_oldest + interval '15 minutes' - p_now)));
  end if;
  if v_by_email >= 3 or v_by_ip >= 20 then
    v_wait := greatest(v_wait, 1);
  else
    insert into otp_challenges (email, code_hash, requested_ip, created_at, expires_at)
      values (p_email, p_hash, v_ip, p_now, p_now + interval '10 minutes');
    v_deliver := exists (
      select 1 from users u left join tenants t on t.id = u.tenant_id
      where u.email = p_email and u.active and (u.tenant_id is null or t.active));
  end if;
  perform auth_clear_login();
  return query select v_wait, v_deliver;
end $$;

create or replace function auth_verify_otp(
  p_email citext, p_hash bytea, p_now timestamptz, p_session_id bytea, p_session_expires timestamptz,
  p_ip inet
) returns user_role
  language plpgsql security definer
  set search_path = public, pg_temp
as $$
declare
  c otp_challenges%rowtype;
  v_has boolean;
  u record;
  v_role user_role;
  v_reason text;
begin
  perform set_config('app.login_email', p_email, true);
  perform pg_advisory_xact_lock(hashtextextended('otp:e:' || lower(p_email::text), 0));
  select * into c from otp_challenges where email = p_email order by id desc limit 1 for update;
  v_has := found;
  select u2.id, u2.tenant_id, u2.role, u2.active and (u2.tenant_id is null or t.active) as ok into u
    from users u2 left join tenants t on t.id = u2.tenant_id where u2.email = p_email;
  if not v_has then v_reason := 'no_code';
  elsif c.used_at is not null then v_reason := 'used';
  elsif c.attempts >= 5 then v_reason := 'locked';
  elsif c.expires_at < p_now then v_reason := 'expired';
  elsif c.code_hash <> p_hash then
    update otp_challenges set attempts = attempts + 1 where id = c.id;
    v_reason := 'wrong_code';
  else
    update otp_challenges set used_at = p_now where id = c.id;
    if u.ok then
      insert into sessions (id, user_id, tenant_id, created_at, last_seen_at, expires_at)
        values (p_session_id, u.id, u.tenant_id, p_now, p_now, p_session_expires);
      v_role := u.role;
    else
      v_reason := 'inactive';
    end if;
  end if;
  perform audit_login(u.tenant_id, u.id, p_email, p_ip, v_reason, p_now);
  perform auth_clear_login();
  return v_role;
end $$;
