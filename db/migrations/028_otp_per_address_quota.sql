-- FIX-05 / gate D-25 (FR-01, ASVS 2.2.1): no targeted lockout of a known email from one address.
-- Before, the 3 codes per 15 minutes were counted per email whoever asked: a stranger could take
-- all 3, burn the newest with 5 wrong guesses, and the holder could not get a code for 15 minutes.
-- Now the FR-01 quota of 3 is counted per (email, client address), so the holder's own address
-- always gets a fresh code (the newest, with its own 5 attempts), under a ceiling of 10 codes per
-- email per 15 minutes whatever the address, which bounds the mail sent and the brute force
-- (≤ 10 codes × 5 wrong guesses per email per window; ≤ 3 × 5 from one address). The 20 requests
-- per address, the 10-minute life, the 5 attempts per code and the newest-code rule are unchanged.
-- Residual risk: an attacker holding 4 or more addresses (IPv6: /64s) can still fill the ceiling
-- (the audit_login_bursts signal of 024 shows it). As in 002 / 026 otherwise.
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
  v_deliver boolean := false;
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
  if v_by_pair >= 3 or v_by_email >= 10 or v_by_ip >= 20 then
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
