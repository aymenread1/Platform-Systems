-- T-04 / FR-22: append-only audit log. T-05 / FR-23 (part): privacy notice acknowledgements.
--
-- audit_log: beh_app may only INSERT, for the bank set in `app.tenant_id` (tenant_isolation), and
-- only the columns below (id and `at` come from the database, so time cannot be back-dated).
-- Rows without a bank (platform admin actions, sign-in attempts for unknown emails) and sign-in /
-- logout rows are written by SECURITY DEFINER functions, which run as the owner. No role has an
-- UPDATE or DELETE policy, and triggers refuse UPDATE, DELETE and TRUNCATE even for the owner, so
-- there is no deletion path at all (retention ≥ 12 months). No foreign keys: the log outlives the
-- rows it mentions. Reading is only through audit_list() for a platform admin session.
--
-- privacy_acks: one row per user and notice version. The app reads its own bank's rows; writing
-- goes through privacy_ack(), which takes the session id, so a row is always for the session user.

create table audit_log (
  id bigint generated always as identity primary key,
  tenant_id uuid,
  actor_id uuid,
  action text not null check (action ~ '^[a-z]+(\.[a-z_]+){1,3}$' and char_length(action) <= 60),
  target text check (char_length(target) between 1 and 100),
  ip inet,
  at timestamptz not null default now(),
  meta jsonb not null default '{}' check (jsonb_typeof(meta) = 'object' and octet_length(meta::text) <= 1024)
);
create index audit_log_tenant_at_idx on audit_log (tenant_id, at);
create index audit_log_tenant_id_idx on audit_log (tenant_id, id);
create index audit_log_action_id_idx on audit_log (action, id);

alter table audit_log enable row level security;
alter table audit_log force row level security;
create policy tenant_isolation on audit_log
  using (tenant_id = current_tenant_id()) with check (tenant_id = current_tenant_id());
-- Owner path only (reviewed SECURITY DEFINER functions below); beh_app never acts as the owner.
create policy owner_append on audit_log for insert to beh_owner with check (true);
create policy platform_read on audit_log for select to beh_owner
  using (current_setting('app.audit_reader', true) = 'on');

create function audit_log_immutable() returns trigger
  language plpgsql
as $$
begin
  raise exception 'audit_log is append-only' using errcode = '42501';
end $$;
create trigger audit_log_no_change before update or delete on audit_log
  for each row execute function audit_log_immutable();
create trigger audit_log_no_truncate before truncate on audit_log
  for each statement execute function audit_log_immutable();

grant insert (tenant_id, actor_id, action, target, ip, meta) on audit_log to beh_app;

-- Platform-level entry for a platform admin session (no bank): actor and tenant (null) come from
-- the session, never from the caller.
create function audit_platform(p_session bytea, p_action text, p_target text, p_ip inet, p_meta jsonb)
  returns void
  language plpgsql security definer
  set search_path = public, pg_temp
as $$
declare
  v_user uuid;
  v_ok boolean;
begin
  perform set_config('app.session_id', encode(p_session, 'hex'), true);
  select s.user_id into v_user from sessions s where s.id = p_session and s.tenant_id is null;
  perform set_config('app.session_user', coalesce(v_user::text, ''), true);
  v_ok := exists (select 1 from users u where u.id = v_user and u.role = 'platform_admin');
  perform auth_session_clear();
  if not v_ok then
    raise exception 'platform admin session required' using errcode = '42501';
  end if;
  insert into audit_log (tenant_id, actor_id, action, target, ip, meta)
    values (null, v_user, p_action, p_target, p_ip, p_meta);
end $$;

-- Newest first, keyset by id (`id < p_before`), optional bank and action filters, 1–100 rows.
-- Dynamic SQL so each call is planned for the filters it actually has (index on (tenant_id, id),
-- (action, id) or the primary key): O(log n + limit) without an action filter.
create function audit_list(p_session bytea, p_before bigint, p_limit int, p_tenant uuid, p_action text)
  returns table (id bigint, tenant_id uuid, actor_id uuid, action text, target text, ip inet,
                 at timestamptz, meta jsonb)
  language plpgsql security definer
  set search_path = public, pg_temp
as $$
declare
  v_user uuid;
  v_ok boolean;
begin
  perform set_config('app.session_id', encode(p_session, 'hex'), true);
  select s.user_id into v_user from sessions s where s.id = p_session and s.tenant_id is null;
  perform set_config('app.session_user', coalesce(v_user::text, ''), true);
  v_ok := exists (select 1 from users u where u.id = v_user and u.role = 'platform_admin' and u.active);
  perform auth_session_clear();
  if not v_ok then
    raise exception 'platform admin session required' using errcode = '42501';
  end if;
  perform set_config('app.audit_reader', 'on', true);
  return query execute
    'select a.id, a.tenant_id, a.actor_id, a.action, a.target, a.ip, a.at, a.meta
       from audit_log a where a.id < $1'
    || case when p_tenant is null then '' else ' and a.tenant_id = $2' end
    || case when p_action is null then '' else ' and a.action = $3' end
    || ' order by a.id desc limit $4'
    using coalesce(p_before, 9223372036854775807), p_tenant, p_action,
          least(greatest(coalesce(p_limit, 50), 1), 100);
  perform set_config('app.audit_reader', '', true);
end $$;

-- Sign-in now writes one audit row per verification (002 had no log). Same rules as before; the
-- user is looked up on every call so known and unknown emails do the same work. Failure reasons:
-- no_code, used, locked (5 wrong attempts), expired, wrong_code, inactive (right code, but the
-- user or bank is disabled or unknown). Unknown emails are logged with no actor and no bank, and
-- the email itself is never stored; neither is the code or its hash.
drop function auth_verify_otp(citext, bytea, timestamptz, bytea, timestamptz);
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
  insert into audit_log (tenant_id, actor_id, action, ip, meta) values (
    u.tenant_id, u.id,
    case when v_role is null then 'auth.login.failure' else 'auth.login.success' end, p_ip,
    case when v_role is null then jsonb_build_object('reason', v_reason) else '{}'::jsonb end);
  perform auth_clear_login();
  return v_role;
end $$;

-- Logout ends the session and logs it once (concurrent logouts of one session: one row).
drop function auth_session_end(bytea);
create function auth_session_end(p_id bytea, p_ip inet) returns void
  language plpgsql security definer
  set search_path = public, pg_temp
as $$
declare
  s record;
begin
  perform set_config('app.session_id', encode(p_id, 'hex'), true);
  delete from sessions where id = p_id returning user_id, tenant_id into s;
  if found then
    insert into audit_log (tenant_id, actor_id, action, ip) values (s.tenant_id, s.user_id, 'auth.logout', p_ip);
  end if;
  perform auth_session_clear();
end $$;

create table privacy_acks (
  user_id uuid not null references users (id),
  tenant_id uuid references tenants (id),
  version smallint not null check (version >= 1),
  acked_at timestamptz not null default now(),
  primary key (user_id, version),
  -- a bank user's row carries that user's bank (MATCH SIMPLE: skipped for the platform admin)
  foreign key (tenant_id, user_id) references users (tenant_id, id)
);

alter table privacy_acks enable row level security;
alter table privacy_acks force row level security;
create policy tenant_isolation on privacy_acks
  using (tenant_id = current_tenant_id()) with check (tenant_id = current_tenant_id());
create policy session_lookup on privacy_acks for select to beh_owner
  using (user_id = current_session_user());
create policy session_ack on privacy_acks for insert to beh_owner
  with check (user_id = current_session_user() and tenant_id is not distinct from
    (select u.tenant_id from users u where u.id = current_session_user()));
grant select on privacy_acks to beh_app;

-- Records the session user's acknowledgement of `p_version`. Returns true when newly recorded
-- (and audited), false when it already was, null when the session does not exist.
create function privacy_ack(p_session bytea, p_version smallint, p_ip inet) returns boolean
  language plpgsql security definer
  set search_path = public, pg_temp
as $$
declare
  s record;
  v_new boolean;
begin
  perform set_config('app.session_id', encode(p_session, 'hex'), true);
  select user_id, tenant_id into s from sessions where id = p_session;
  if found then
    perform set_config('app.session_user', s.user_id::text, true);
    insert into privacy_acks (user_id, tenant_id, version) values (s.user_id, s.tenant_id, p_version)
      on conflict do nothing;
    v_new := found;
    if v_new then
      insert into audit_log (tenant_id, actor_id, action, target, ip, meta)
        values (s.tenant_id, s.user_id, 'privacy.ack', 'privacy:' || p_version, p_ip,
                jsonb_build_object('version', p_version));
    end if;
  end if;
  perform auth_session_clear();
  return v_new;
end $$;

-- Session lookup (003) now also returns the newest acknowledged notice version, so the privacy
-- gate costs no extra query. Body otherwise unchanged.
drop function auth_session_touch(bytea, timestamptz);
create function auth_session_touch(p_id bytea, p_now timestamptz)
  returns table (user_id uuid, tenant_id uuid, role user_role, branch_id uuid, privacy_version smallint)
  language plpgsql security definer
  set search_path = public, pg_temp
as $$
#variable_conflict use_column
declare
  s sessions%rowtype;
  u record;
begin
  perform set_config('app.session_id', encode(p_id, 'hex'), true);
  select * into s from sessions where id = p_id for update;
  if found and (p_now > s.expires_at or p_now > s.last_seen_at + interval '30 minutes') then
    delete from sessions where id = p_id;
  elsif found then
    perform set_config('app.session_user', s.user_id::text, true);
    select u2.role, u2.branch_id, u2.active and (u2.tenant_id is null or t.active) as ok into u
      from users u2 left join tenants t on t.id = u2.tenant_id where u2.id = s.user_id;
    if u.ok then
      update sessions set last_seen_at = greatest(last_seen_at, p_now) where id = p_id;
      user_id := s.user_id; tenant_id := s.tenant_id; role := u.role; branch_id := u.branch_id;
      privacy_version := (select max(a.version) from privacy_acks a where a.user_id = s.user_id);
      return next;
    else
      delete from sessions where user_id = s.user_id;
    end if;
  end if;
  perform auth_session_clear();
end $$;

revoke all on function audit_log_immutable() from public;
revoke all on function audit_platform(bytea, text, text, inet, jsonb) from public;
revoke all on function audit_list(bytea, bigint, int, uuid, text) from public;
revoke all on function auth_verify_otp(citext, bytea, timestamptz, bytea, timestamptz, inet) from public;
revoke all on function auth_session_end(bytea, inet) from public;
revoke all on function privacy_ack(bytea, smallint, inet) from public;
revoke all on function auth_session_touch(bytea, timestamptz) from public;
grant execute on function audit_platform(bytea, text, text, inet, jsonb) to beh_app;
grant execute on function audit_list(bytea, bigint, int, uuid, text) to beh_app;
grant execute on function auth_verify_otp(citext, bytea, timestamptz, bytea, timestamptz, inet) to beh_app;
grant execute on function auth_session_end(bytea, inet) to beh_app;
grant execute on function privacy_ack(bytea, smallint, inet) to beh_app;
grant execute on function auth_session_touch(bytea, timestamptz) to beh_app;
