-- T-04/T-05 review fixes (FR-22, FR-23).
-- 1. beh_app loses its INSERT on audit_log: a buggy or injected query could set app.tenant_id to
--    any bank and forge actor, action and IP. Bank rows now go through audit_bank(), which, like
--    audit_platform(), takes actor and bank from the session row. Both refuse auth.* and
--    privacy.*, which only the sign-in, logout and privacy definer functions write.
-- 2. Only the current notice version can be acknowledged (privacy_current_version(), kept equal to
--    PRIVACY_VERSION in packages/shared by a test), and the gate reads that exact version.
-- 3. session_trusted() applies the session rules of auth_session_touch (12-hour expiry, 30-minute
--    idle, active user and bank) without touching the session; every function that trusts a
--    session id uses it. It sets app.session_id / app.session_user for the owner policies; callers
--    clear them with auth_session_clear().

revoke insert (tenant_id, actor_id, action, target, ip, meta) on audit_log from beh_app;
revoke all on audit_log from beh_app;

create function privacy_current_version() returns smallint
  language sql immutable
  as $$ select 1::smallint $$;

create function session_trusted(p_id bytea, p_now timestamptz)
  returns table (user_id uuid, tenant_id uuid, role user_role)
  language plpgsql
  set search_path = public, pg_temp
as $$
#variable_conflict use_column
declare
  s sessions%rowtype;
begin
  perform set_config('app.session_id', encode(p_id, 'hex'), true);
  select * into s from sessions where id = p_id;
  if not found or p_now > s.expires_at or p_now > s.last_seen_at + interval '30 minutes' then
    return;
  end if;
  perform set_config('app.session_user', s.user_id::text, true);
  return query
    select u.id, u.tenant_id, u.role from users u left join tenants t on t.id = u.tenant_id
    where u.id = s.user_id and u.tenant_id is not distinct from s.tenant_id
      and u.active and (u.tenant_id is null or t.active);
end $$;

create function audit_reserved(p_action text) returns void
  language plpgsql immutable
as $$
begin
  if p_action like 'auth.%' or p_action like 'privacy.%' then
    raise exception 'reserved audit action' using errcode = '42501';
  end if;
end $$;

create function audit_bank(
  p_session bytea, p_now timestamptz, p_action text, p_target text, p_ip inet, p_meta jsonb
) returns void
  language plpgsql security definer
  set search_path = public, pg_temp
as $$
declare
  s record;
begin
  perform audit_reserved(p_action);
  select * into s from session_trusted(p_session, p_now);
  perform auth_session_clear();
  if s.user_id is null or s.tenant_id is null then
    raise exception 'bank session required' using errcode = '42501';
  end if;
  insert into audit_log (tenant_id, actor_id, action, target, ip, meta)
    values (s.tenant_id, s.user_id, p_action, p_target, p_ip, p_meta);
end $$;

drop function audit_platform(bytea, text, text, inet, jsonb);
create function audit_platform(
  p_session bytea, p_now timestamptz, p_action text, p_target text, p_ip inet, p_meta jsonb
) returns void
  language plpgsql security definer
  set search_path = public, pg_temp
as $$
declare
  s record;
begin
  perform audit_reserved(p_action);
  select * into s from session_trusted(p_session, p_now);
  perform auth_session_clear();
  if s.user_id is null or s.role <> 'platform_admin' then
    raise exception 'platform admin session required' using errcode = '42501';
  end if;
  insert into audit_log (tenant_id, actor_id, action, target, ip, meta)
    values (null, s.user_id, p_action, p_target, p_ip, p_meta);
end $$;

drop function audit_list(bytea, bigint, int, uuid, text);
create function audit_list(
  p_session bytea, p_before bigint, p_limit int, p_tenant uuid, p_action text, p_now timestamptz
) returns table (id bigint, tenant_id uuid, actor_id uuid, action text, target text, ip inet,
                 at timestamptz, meta jsonb)
  language plpgsql security definer
  set search_path = public, pg_temp
as $$
declare
  s record;
begin
  select * into s from session_trusted(p_session, p_now);
  perform auth_session_clear();
  if s.user_id is null or s.role <> 'platform_admin' then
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

drop function privacy_ack(bytea, smallint, inet);
create function privacy_ack(p_session bytea, p_version smallint, p_ip inet, p_now timestamptz)
  returns boolean
  language plpgsql security definer
  set search_path = public, pg_temp
as $$
declare
  s record;
  v_new boolean;
begin
  if p_version is distinct from privacy_current_version() then
    raise exception 'only the current notice version can be acknowledged' using errcode = '22023';
  end if;
  select * into s from session_trusted(p_session, p_now);
  if s.user_id is not null then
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

-- As in 004, plus: privacy_version is the current version when acknowledged, otherwise null.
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
      privacy_version := (select a.version from privacy_acks a
                          where a.user_id = s.user_id and a.version = privacy_current_version());
      return next;
    else
      delete from sessions where user_id = s.user_id;
    end if;
  end if;
  perform auth_session_clear();
end $$;

revoke all on function privacy_current_version() from public;
revoke all on function session_trusted(bytea, timestamptz) from public;
revoke all on function audit_reserved(text) from public;
revoke all on function audit_bank(bytea, timestamptz, text, text, inet, jsonb) from public;
revoke all on function audit_platform(bytea, timestamptz, text, text, inet, jsonb) from public;
revoke all on function audit_list(bytea, bigint, int, uuid, text, timestamptz) from public;
revoke all on function privacy_ack(bytea, smallint, inet, timestamptz) from public;
revoke all on function auth_session_touch(bytea, timestamptz) from public;
grant execute on function audit_bank(bytea, timestamptz, text, text, inet, jsonb) to beh_app;
grant execute on function audit_platform(bytea, timestamptz, text, text, inet, jsonb) to beh_app;
grant execute on function audit_list(bytea, bigint, int, uuid, text, timestamptz) to beh_app;
grant execute on function privacy_ack(bytea, smallint, inet, timestamptz) to beh_app;
grant execute on function auth_session_touch(bytea, timestamptz) to beh_app;
