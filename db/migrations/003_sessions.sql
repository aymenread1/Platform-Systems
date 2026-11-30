-- T-03 / FR-02, FR-03: session lookup by token, logout, revocation, verify limit per IP, cleanup.
-- As in 002, beh_app gets no new table privilege: it calls SECURITY DEFINER functions, and the
-- owner-only policies below match one session (`app.session_id`), one user (`app.session_user`) or
-- rows older than a cutoff (`app.purge_before`). Every function clears what it set before it exits.

create function current_session_id() returns bytea
  language sql stable
  as $$ select decode(nullif(current_setting('app.session_id', true), ''), 'hex') $$;

create function current_session_user() returns uuid
  language sql stable
  as $$ select nullif(current_setting('app.session_user', true), '')::uuid $$;

create function current_purge_before() returns timestamptz
  language sql stable
  as $$ select nullif(current_setting('app.purge_before', true), '')::timestamptz $$;

create policy session_lookup on sessions for select to beh_owner
  using (id = current_session_id() or user_id = current_session_user());
create policy session_touch on sessions for update to beh_owner
  using (id = current_session_id()) with check (id = current_session_id());
create policy session_revoke on sessions for delete to beh_owner
  using (id = current_session_id() or user_id = current_session_user());
create policy session_lookup on users for select to beh_owner
  using (id = current_session_user());
create policy session_lookup on tenants for select to beh_owner
  using (id = (select u.tenant_id from users u where u.id = current_session_user()));

create function auth_session_clear() returns void
  language sql
  as $$ select set_config('app.session_id', '', true), set_config('app.session_user', '', true) $$;

-- Resolves a session and records activity. Rejected (no row) when idle for more than 30 minutes,
-- older than its 12-hour expiry, or when the user or bank is disabled; the first two delete the
-- session, the last deletes every session of that user. Exactly 30:00 idle is still valid.
create function auth_session_touch(p_id bytea, p_now timestamptz)
  returns table (user_id uuid, tenant_id uuid, role user_role, branch_id uuid)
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
      return next;
    else
      delete from sessions where user_id = s.user_id;
    end if;
  end if;
  perform auth_session_clear();
end $$;

create function auth_session_end(p_id bytea) returns void
  language plpgsql security definer
  set search_path = public, pg_temp
as $$
begin
  perform set_config('app.session_id', encode(p_id, 'hex'), true);
  delete from sessions where id = p_id;
  perform auth_session_clear();
end $$;

-- Disabling a user or a bank revokes its sessions at once, so re-enabling later does not revive
-- them. Whatever tenant context the caller has (none, or another bank on an owner path), the
-- function scopes itself to the disabled bank or user and then restores the caller's setting.
create function auth_revoke_on_disable() returns trigger
  language plpgsql security definer
  set search_path = public, pg_temp
as $$
declare
  v_tenant text := coalesce(current_setting('app.tenant_id', true), '');
  v_user text := coalesce(current_setting('app.session_user', true), '');
begin
  if tg_table_name = 'tenants' then
    perform set_config('app.tenant_id', new.id::text, true);
    delete from sessions where tenant_id = new.id;
    perform set_config('app.tenant_id', v_tenant, true);
  else
    perform set_config('app.session_user', new.id::text, true);
    delete from sessions where user_id = new.id;
    perform set_config('app.session_user', v_user, true);
  end if;
  return null;
end $$;
create trigger users_revoke_sessions after update of active on users
  for each row when (old.active and not new.active) execute function auth_revoke_on_disable();
create trigger tenants_revoke_sessions after update of active on tenants
  for each row when (old.active and not new.active) execute function auth_revoke_on_disable();

-- Verify attempts per client (IPv4 address or IPv6 /64): 30 per rolling 15 minutes, 1.5 times the
-- 20 codes an address may request, so a shared branch NAT still has room for typos.
create table otp_verify_hits (
  id bigint generated always as identity primary key,
  ip inet not null,
  created_at timestamptz not null
);
create index otp_verify_hits_ip_idx on otp_verify_hits (ip, created_at);
create index otp_verify_hits_created_idx on otp_verify_hits (created_at);
create index otp_challenges_created_idx on otp_challenges (created_at);

alter table otp_verify_hits enable row level security;
alter table otp_verify_hits force row level security;
create policy login_ip on otp_verify_hits to beh_owner
  using (ip = current_login_ip()) with check (ip = current_login_ip());

create function auth_verify_limit(p_ip inet, p_now timestamptz) returns int
  language plpgsql security definer
  set search_path = public, pg_temp
as $$
declare
  v_ip inet := case when family(p_ip) = 6 then network(set_masklen(p_ip, 64))::inet else p_ip end;
  v_n int;
  v_oldest timestamptz;
  v_wait int := 0;
begin
  perform set_config('app.login_ip', v_ip::text, true);
  perform pg_advisory_xact_lock(hashtextextended('otp:v:' || v_ip::text, 0));
  select count(*), min(created_at) into v_n, v_oldest from otp_verify_hits
    where ip = v_ip and created_at > p_now - interval '15 minutes';
  if v_n >= 30 then
    v_wait := greatest(1, ceil(extract(epoch from v_oldest + interval '15 minutes' - p_now)));
  else
    insert into otp_verify_hits (ip, created_at) values (v_ip, p_now);
  end if;
  perform auth_clear_login();
  return v_wait;
end $$;

-- Cleanup: every insert into either table deletes up to 100 rows of both that are more than
-- 24 hours older than the newest inserted row. Each request inserts at most one row and removes
-- up to 100, so the backlog cannot grow; the created_at indexes keep it O(100 log n).
create policy purge_read on otp_challenges for select to beh_owner
  using (created_at < current_purge_before());
create policy purge on otp_challenges for delete to beh_owner
  using (created_at < current_purge_before());
create policy purge_read on otp_verify_hits for select to beh_owner
  using (created_at < current_purge_before());
create policy purge on otp_verify_hits for delete to beh_owner
  using (created_at < current_purge_before());

create function auth_purge() returns trigger
  language plpgsql security definer
  set search_path = public, pg_temp
as $$
declare
  v_before timestamptz;
begin
  select max(created_at) - interval '24 hours' into v_before from inserted;
  perform set_config('app.purge_before', v_before::text, true);
  delete from otp_challenges where id in (
    select id from otp_challenges where created_at < v_before order by created_at limit 100);
  delete from otp_verify_hits where id in (
    select id from otp_verify_hits where created_at < v_before order by created_at limit 100);
  perform set_config('app.purge_before', '', true);
  return null;
end $$;
create trigger otp_challenges_purge after insert on otp_challenges
  referencing new table as inserted for each statement execute function auth_purge();
create trigger otp_verify_hits_purge after insert on otp_verify_hits
  referencing new table as inserted for each statement execute function auth_purge();

revoke all on function auth_session_clear() from public;
revoke all on function auth_session_touch(bytea, timestamptz) from public;
revoke all on function auth_session_end(bytea) from public;
revoke all on function auth_revoke_on_disable() from public;
revoke all on function auth_verify_limit(inet, timestamptz) from public;
revoke all on function auth_purge() from public;
-- 002 left the app a read grant on sessions; every lookup now goes through the functions above.
revoke select on sessions from beh_app;
grant execute on function auth_session_touch(bytea, timestamptz) to beh_app;
grant execute on function auth_session_end(bytea) to beh_app;
grant execute on function auth_verify_limit(inet, timestamptz) to beh_app;
