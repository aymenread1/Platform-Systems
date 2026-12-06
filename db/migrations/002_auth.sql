-- T-02 / FR-01: OTP challenges and sessions.
-- The app role (beh_app) never touches otp_challenges directly and cannot insert sessions: it can
-- only call auth_request_otp() and auth_verify_otp(). Those SECURITY DEFINER functions run as the
-- owner, set a function-scoped `app.login_email` / `app.login_ip`, and the login policies below
-- apply to the owner role only, matching that one email (and one IP for counting).

create function current_login_email() returns citext
  language sql stable
  as $$ select nullif(current_setting('app.login_email', true), '')::citext $$;

create function current_login_ip() returns inet
  language sql stable
  as $$ select nullif(current_setting('app.login_ip', true), '')::inet $$;

create table otp_challenges (
  id bigint generated always as identity primary key,
  email citext not null check (char_length(email) between 6 and 254),
  code_hash bytea not null check (octet_length(code_hash) = 32),
  requested_ip inet not null,
  created_at timestamptz not null,
  expires_at timestamptz not null,
  attempts smallint not null default 0 check (attempts between 0 and 5),
  used_at timestamptz,
  check (expires_at > created_at)
);
create index otp_challenges_email_idx on otp_challenges (email, created_at);
create index otp_challenges_ip_idx on otp_challenges (requested_ip, created_at);

alter table otp_challenges enable row level security;
alter table otp_challenges force row level security;
create policy login_email on otp_challenges to beh_owner
  using (email = current_login_email()) with check (email = current_login_email());
create policy login_ip on otp_challenges for select to beh_owner
  using (requested_ip = current_login_ip());

-- id is sha256(token); the token itself is only ever in the cookie.
create table sessions (
  id bytea primary key check (octet_length(id) = 32),
  user_id uuid not null references users (id),
  tenant_id uuid references tenants (id),
  created_at timestamptz not null,
  last_seen_at timestamptz not null,
  expires_at timestamptz not null,
  check (expires_at > created_at)
);
create index sessions_user_idx on sessions (user_id);

alter table sessions enable row level security;
alter table sessions force row level security;
create policy tenant_isolation on sessions
  using (tenant_id = current_tenant_id()) with check (tenant_id = current_tenant_id());
create policy login_insert on sessions for insert to beh_owner
  with check (exists (
    select 1 from users u
    where u.id = sessions.user_id
      and u.tenant_id is not distinct from sessions.tenant_id
      and u.email = current_login_email()));

create policy login_lookup on users for select to beh_owner
  using (email = current_login_email());
create policy login_lookup on tenants for select to beh_owner
  using (id = (select u.tenant_id from users u where u.email = current_login_email()));

-- Login settings are transaction-local; each function clears them before its single exit, so they
-- also end at the function boundary when the caller wraps the call in a larger transaction.
create function auth_clear_login() returns void
  language sql
  as $$ select set_config('app.login_email', '', true), set_config('app.login_ip', '', true) $$;

-- Issues a challenge unless a limit is hit (3 per email, 20 per IP, rolling 15 minutes).
-- Returns retry_after > 0 when limited; otherwise 0 and whether a mail should be sent.
-- IPv6 clients are counted per /64 so rotating addresses inside one allocation does not help.
create function auth_request_otp(p_email citext, p_ip inet, p_hash bytea, p_now timestamptz)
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
  perform pg_advisory_xact_lock(hashtextextended('otp:e:' || p_email, 0));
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

-- Checks the newest challenge for the email (insertion order). A wrong code is counted; a right
-- one is burned, and if the user and bank are active a session is created. Returns the role or null.
create function auth_verify_otp(
  p_email citext, p_hash bytea, p_now timestamptz, p_session_id bytea, p_session_expires timestamptz
) returns user_role
  language plpgsql security definer
  set search_path = public, pg_temp
as $$
declare
  c otp_challenges%rowtype;
  u record;
  v_role user_role;
begin
  perform set_config('app.login_email', p_email, true);
  perform pg_advisory_xact_lock(hashtextextended('otp:e:' || p_email, 0));
  select * into c from otp_challenges where email = p_email order by id desc limit 1 for update;
  if found and c.used_at is null and c.attempts < 5 and c.expires_at >= p_now then
    if c.code_hash <> p_hash then
      update otp_challenges set attempts = attempts + 1 where id = c.id;
    else
      update otp_challenges set used_at = p_now where id = c.id;
      select u2.id, u2.tenant_id, u2.role into u
        from users u2 left join tenants t on t.id = u2.tenant_id
        where u2.email = p_email and u2.active and (u2.tenant_id is null or t.active);
      if found then
        insert into sessions (id, user_id, tenant_id, created_at, last_seen_at, expires_at)
          values (p_session_id, u.id, u.tenant_id, p_now, p_now, p_session_expires);
        v_role := u.role;
      end if;
    end if;
  end if;
  perform auth_clear_login();
  return v_role;
end $$;

revoke all on function auth_clear_login() from public;
revoke all on function auth_request_otp(citext, inet, bytea, timestamptz) from public;
revoke all on function auth_verify_otp(citext, bytea, timestamptz, bytea, timestamptz) from public;
grant execute on function auth_request_otp(citext, inet, bytea, timestamptz) to beh_app;
grant execute on function auth_verify_otp(citext, bytea, timestamptz, bytea, timestamptz) to beh_app;
-- Read-only for the app; session lookup by token arrives with T-03.
grant select on sessions to beh_app;
