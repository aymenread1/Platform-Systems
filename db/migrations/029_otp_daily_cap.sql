-- FIX-17 / gate D2-02 (FR-01, ASVS 2.2.1): a cumulative per-email cap over 24 hours, whatever the
-- address. The 15-minute limits of 028 bound one window (≤ 10 codes × 5 wrong guesses per email),
-- but an attacker with several addresses could repeat the window all day (≈ 4,800 guesses per day
-- per email). Now, per email over the last 24 hours (rolling, every address counted):
--   * at most 30 wrong guesses are checked. Once 30 are counted, every verify of that email is
--     refused (even with the right code) without touching any challenge, until the oldest counted
--     guess leaves the window; the guess budget is ≤ 30 per email per day (≈ 30 in 1,000,000);
--   * at most 30 codes are issued. The 31st request (or any request once the 30 wrong guesses are
--     counted) is refused with 429 and Retry-After = when the oldest counted row leaves the window.
-- Every refusal by a daily cap writes an `auth.login.failure` audit row with reason `daily_cap`
-- (repeats inside 15 minutes are folded into one `auth.login.failure_repeat` row, as in 024): the
-- alert for operations (FR-22). Unknown emails are counted the same way (no enumeration). The
-- 15-minute limits, the 10-minute life, the 5 attempts per code and the newest-code rule are
-- unchanged; challenges are kept 24 hours (003 purge, ops retention), which is the window.
create or replace function auth_daily_wait(p_email citext, p_now timestamptz) returns int
  language plpgsql stable
  set search_path = public, pg_temp
as $$
declare
  v_since timestamptz := p_now - interval '24 hours';
  v_codes int; v_codes_oldest timestamptz;
  v_fails int; v_fails_oldest timestamptz;
  v_wait int := 0;
begin
  select count(*), min(created_at), coalesce(sum(attempts), 0),
         min(created_at) filter (where attempts > 0)
    into v_codes, v_codes_oldest, v_fails, v_fails_oldest
    from otp_challenges where email = p_email and created_at > v_since;
  if v_codes >= 30 then
    v_wait := ceil(extract(epoch from v_codes_oldest + interval '24 hours' - p_now));
  end if;
  if v_fails >= 30 then
    v_wait := greatest(v_wait, ceil(extract(epoch from v_fails_oldest + interval '24 hours' - p_now)));
  end if;
  return v_wait;
end $$;
revoke all on function auth_daily_wait(citext, timestamptz) from public;

create or replace function auth_request_otp(p_email citext, p_ip inet, p_hash bytea, p_now timestamptz)
  returns table (retry_after int, deliver boolean)
  language plpgsql security definer
  set search_path = public, pg_temp
as $$
declare
  v_ip inet := case when family(p_ip) = 6 then network(set_masklen(p_ip, 64))::inet else p_ip end;
  v_since timestamptz := p_now - interval '15 minutes';
  v_by_pair int; v_pair_oldest timestamptz;
  v_by_email int; v_email_oldest timestamptz;
  v_by_ip int; v_ip_oldest timestamptz;
  v_wait int := 0;
  v_daily int;
  v_deliver boolean := false;
  u record;
begin
  perform set_config('app.login_email', p_email, true), set_config('app.login_ip', v_ip::text, true);
  -- Fixed order (email, then IP) so concurrent callers cannot deadlock.
  perform pg_advisory_xact_lock(hashtextextended('otp:e:' || lower(p_email::text), 0));
  perform pg_advisory_xact_lock(hashtextextended('otp:i:' || v_ip::text, 0));
  select count(*) filter (where email = p_email and requested_ip = v_ip),
         min(created_at) filter (where email = p_email and requested_ip = v_ip),
         count(*) filter (where email = p_email), min(created_at) filter (where email = p_email),
         count(*) filter (where requested_ip = v_ip), min(created_at) filter (where requested_ip = v_ip)
    into v_by_pair, v_pair_oldest, v_by_email, v_email_oldest, v_by_ip, v_ip_oldest
    from otp_challenges where created_at > v_since;
  if v_by_pair >= 3 then
    v_wait := ceil(extract(epoch from v_pair_oldest + interval '15 minutes' - p_now));
  end if;
  if v_by_email >= 10 then
    v_wait := greatest(v_wait, ceil(extract(epoch from v_email_oldest + interval '15 minutes' - p_now)));
  end if;
  if v_by_ip >= 20 then
    v_wait := greatest(v_wait, ceil(extract(epoch from v_ip_oldest + interval '15 minutes' - p_now)));
  end if;
  v_daily := auth_daily_wait(p_email, p_now);
  if v_daily > 0 then
    select u2.id, u2.tenant_id into u from users u2 where u2.email = p_email;
    perform audit_login(u.tenant_id, u.id, p_email, v_ip, 'daily_cap', p_now);
  end if;
  if v_by_pair >= 3 or v_by_email >= 10 or v_by_ip >= 20 or v_daily > 0 then
    v_wait := greatest(v_wait, v_daily, 1);
  else
    insert into otp_challenges (email, code_hash, requested_ip, created_at, expires_at)
      values (p_email, p_hash, v_ip, p_now, p_now + interval '10 minutes');
    v_deliver := exists (
      select 1 from users u3 left join tenants t on t.id = u3.tenant_id
      where u3.email = p_email and u3.active and (u3.tenant_id is null or t.active));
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
  elsif (select coalesce(sum(attempts), 0) from otp_challenges
          where email = p_email and created_at > p_now - interval '24 hours') >= 30 then
    v_reason := 'daily_cap';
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
