-- T-26 (FR-22 review of T-04): repeated sign-in failures of one address with one reason inside 15
-- minutes are logged once (the first event, as before) and counted; the count is written as one
-- `auth.login.failure_repeat` row (meta: reason, repeats, firstId) when the window ends: on the
-- next failure after it, on a successful sign-in, or by the owner job (023's ops_session()). The
-- window table holds a sha256 of the lower-cased address, never the address.

create function login_email_hash(p_email citext) returns bytea
  language sql immutable
  as $$ select sha256(convert_to(lower(p_email::text), 'UTF8')) $$;

create table audit_login_bursts (
  email_hash bytea not null check (octet_length(email_hash) = 32),
  reason text not null check (char_length(reason) between 1 and 20),
  first_id bigint not null,
  started_at timestamptz not null,
  repeats int not null default 0 check (repeats >= 0),
  tenant_id uuid,
  actor_id uuid,
  last_ip inet,
  primary key (email_hash, reason)
);
create index audit_login_bursts_started_idx on audit_login_bursts (started_at);
alter table audit_login_bursts enable row level security;
alter table audit_login_bursts force row level security;
-- The sign-in function may touch only the windows of the address it is verifying.
create policy login_email on audit_login_bursts to beh_owner
  using (email_hash = login_email_hash(current_login_email()))
  with check (email_hash = login_email_hash(current_login_email()));
create policy ops_purge on audit_login_bursts to beh_owner using (ops_session());

-- Ends windows: writes the count row when some failures were only counted, then removes them.
-- p_hash null = every expired window (owner job); otherwise one address, p_reason null = all its
-- reasons. Returns how many count rows were written.
create function audit_login_flush(p_hash bytea, p_reason text, p_before timestamptz) returns int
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
             jsonb_build_object('reason', g.reason, 'repeats', g.repeats, 'firstId', g.first_id)
        from gone g where g.repeats > 0 order by g.first_id
  ) select count(*)::int into v_n from gone where repeats > 0;
  return v_n;
end $$;

-- One sign-in outcome (p_reason null = success). Called by auth_verify_otp, which holds the
-- address's advisory lock, so the windows of one address are never updated concurrently.
create function audit_login(p_tenant uuid, p_actor uuid, p_email citext, p_ip inet, p_reason text,
                            p_now timestamptz) returns void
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
  update audit_login_bursts set repeats = repeats + 1, last_ip = p_ip
    where email_hash = v_hash and reason = p_reason and p_now < started_at + interval '15 minutes';
  if found then
    return;
  end if;
  perform audit_login_flush(v_hash, p_reason, null);
  insert into audit_log (tenant_id, actor_id, action, ip, meta)
    values (p_tenant, p_actor, 'auth.login.failure', p_ip, jsonb_build_object('reason', p_reason));
  -- RETURNING would need a read policy that the sign-in path must not have.
  v_id := currval(pg_get_serial_sequence('audit_log', 'id'));
  insert into audit_login_bursts (email_hash, reason, first_id, started_at, tenant_id, actor_id, last_ip)
    values (v_hash, p_reason, v_id, p_now, p_tenant, p_actor, p_ip);
end $$;

-- As in 004, except that the outcome is logged through audit_login().
drop function auth_verify_otp(citext, bytea, timestamptz, bytea, timestamptz, inet);
create function auth_verify_otp(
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
  perform pg_advisory_xact_lock(hashtextextended('otp:e:' || p_email, 0));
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

-- Operations rows are written by the owner job only, never through audit_bank / audit_platform.
create or replace function audit_reserved(p_action text) returns void
  language plpgsql immutable
as $$
begin
  if p_action like 'auth.%' or p_action like 'privacy.%' or p_action like 'ops.%' then
    raise exception 'reserved audit action' using errcode = '42501';
  end if;
end $$;

-- The owner jobs read this table too (023: every forced-RLS table has ops_read).
create policy ops_read on audit_login_bursts for select to beh_owner using (ops_session());

revoke all on function login_email_hash(citext) from public;
revoke all on function audit_login_flush(bytea, text, timestamptz) from public;
revoke all on function audit_login(uuid, uuid, citext, inet, text, timestamptz) from public;
revoke all on function auth_verify_otp(citext, bytea, timestamptz, bytea, timestamptz, inet) from public;
grant execute on function auth_verify_otp(citext, bytea, timestamptz, bytea, timestamptz, inet) to beh_app;
