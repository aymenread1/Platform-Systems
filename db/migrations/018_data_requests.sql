-- T-24 / FR-23 (PDPL): data-subject access (export) and erasure (anonymisation) requests.
--
-- 1. users.anonymized_at: set once, by user_anonymize() only. An anonymised row keeps its id (the
--    attempts, results and certificate still point at it, for the bank's aggregate figures and the
--    5-year verify page, A-05) but no longer identifies anyone: placeholder name, a unique
--    non-routable address (deleted-<id>@invalid), no employee number, disabled. The check below
--    keeps it so on every path (it can never be enabled again or get a number back).
-- 2. user_export_private(): the parts of a trainee's export the app role cannot read itself
--    (sessions, sign-in codes, the audit events they performed). Same checks as every definer
--    function: the caller's session must be a bank admin of the bank set in app.tenant_id.
-- 3. user_anonymize(): the erasure, in the caller's transaction, under the bank row lock that
--    every writer of users takes (seats, last admin), then the user's row lock. Only a trainee can
--    be anonymised (an admin or manager is disabled instead); the caller must repeat the
--    trainee's email. Returns 'done', 'not_found' (unknown, other bank, already anonymised: the
--    same answer, so a second or concurrent request is a no-op), 'not_trainee' or 'mismatch'.
--    Deleted: sign-in codes for the address, sessions (disable trigger, 003), privacy
--    acknowledgements, flash-card boxes, scenario run picks and the runs no attempt refers to, and
--    preview import rows carrying the address. Kept, detached from any identity: attempts, unit
--    completions, report results, final resets, the certificate (holder_name snapshot, FR-23) and
--    the append-only audit log (ids and IPs, 12-month security retention, FR-22).

alter table users add column anonymized_at timestamptz;
alter table users add constraint users_anonymized_check
  check (anonymized_at is null or (not active and employee_no is null and role = 'trainee'));

-- The export reads one user's audit events: O(log n + k) instead of a scan of the bank's log.
create index audit_log_actor_idx on audit_log (tenant_id, actor_id, id);

-- ISO 8601 UTC with milliseconds, as the API writes every other time (Date#toISOString).
create function iso_utc(p timestamptz) returns text
  language sql immutable
  set search_path = public, pg_temp
  as $$ select to_char(p at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') $$;

-- The bank admin of the caller's session, whose bank must be the one set in app.tenant_id.
create function bank_admin_of(p_session bytea, p_now timestamptz) returns uuid
  language plpgsql
  set search_path = public, pg_temp
as $$
declare
  s record;
begin
  select * into s from session_trusted(p_session, p_now);
  perform auth_session_clear();
  if s.user_id is null or s.role <> 'bank_admin' or s.tenant_id is distinct from current_tenant_id() then
    raise exception 'bank admin session required' using errcode = '42501';
  end if;
  return s.user_id;
end $$;

-- {sessions, signInCodes, auditEvents, auditTruncated} of one live user of the bank, or null.
-- At most p_cap audit events (the newest), oldest first. O(log n + k).
create function user_export_private(p_session bytea, p_now timestamptz, p_user uuid, p_cap int)
  returns jsonb
  language plpgsql security definer
  set search_path = public, pg_temp
as $$
declare
  v_email citext;
  v_out jsonb;
  v_audit jsonb;
  v_n int;
begin
  perform bank_admin_of(p_session, p_now);
  if p_cap is null or p_cap not between 1 and 100000 then
    raise exception 'cap out of range' using errcode = '22023';
  end if;
  select email into v_email from users where id = p_user and anonymized_at is null;
  if not found then
    return null;
  end if;
  select coalesce(jsonb_agg(jsonb_build_object(
           'action', a.action, 'target', a.target, 'ip', abbrev(a.ip), 'at', iso_utc(a.at),
           'meta', a.meta) order by a.id), '[]'), count(*)
    into v_audit, v_n
    from (select * from audit_log l where l.tenant_id = current_tenant_id() and l.actor_id = p_user
          order by l.id desc limit p_cap + 1) a;
  if v_n > p_cap then
    v_audit := v_audit - 0;
  end if;
  perform set_config('app.login_email', v_email::text, true);
  v_out := jsonb_build_object(
    'sessions', (select coalesce(jsonb_agg(jsonb_build_object(
        'createdAt', iso_utc(s.created_at), 'lastSeenAt', iso_utc(s.last_seen_at),
        'expiresAt', iso_utc(s.expires_at)) order by s.created_at), '[]')
      from sessions s where s.user_id = p_user),
    'signInCodes', (select coalesce(jsonb_agg(jsonb_build_object(
        'createdAt', iso_utc(c.created_at), 'expiresAt', iso_utc(c.expires_at),
        'usedAt', iso_utc(c.used_at), 'attempts', c.attempts,
        'requestedIp', abbrev(c.requested_ip)) order by c.id), '[]')
      from otp_challenges c where c.email = v_email),
    'auditEvents', v_audit,
    'auditTruncated', v_n > p_cap);
  perform auth_clear_login();
  return v_out;
end $$;

-- See 3. above. Called inside the app's tenant transaction for the admin's bank.
create function user_anonymize(p_session bytea, p_now timestamptz, p_ip inet, p_user uuid,
                               p_confirm citext)
  returns text
  language plpgsql security definer
  set search_path = public, pg_temp
as $$
declare
  v_actor uuid := bank_admin_of(p_session, p_now);
  u users%rowtype;
begin
  perform 1 from tenants where id = current_tenant_id() for no key update;
  select * into u from users where id = p_user and anonymized_at is null for update;
  if not found then
    return 'not_found';
  elsif u.role <> 'trainee' then
    return 'not_trainee';
  elsif p_confirm is distinct from u.email then
    return 'mismatch';
  end if;
  perform set_config('app.login_email', u.email::text, true);
  delete from otp_challenges where email = u.email;
  perform auth_clear_login();
  delete from import_rows where lower(email) = lower(u.email::text);
  delete from privacy_acks where user_id = p_user;
  delete from vocab_boxes where user_id = p_user;
  delete from scenario_run_picks where run_id in (select id from scenario_runs where user_id = p_user);
  delete from scenario_runs r where r.user_id = p_user
    and not exists (select 1 from scenario_attempts a where a.run_id = r.id);
  delete from branch_managers where user_id = p_user;
  update users set full_name = 'متدرب محذوف', email = 'deleted-' || p_user || '@invalid',
                   employee_no = null, active = false, anonymized_at = p_now
    where id = p_user;
  insert into audit_log (tenant_id, actor_id, action, target, ip)
    values (current_tenant_id(), v_actor, 'data.erase', 'user:' || p_user, p_ip);
  return 'done';
end $$;

revoke all on function iso_utc(timestamptz) from public;
revoke all on function bank_admin_of(bytea, timestamptz) from public;
revoke all on function user_export_private(bytea, timestamptz, uuid, int) from public;
revoke all on function user_anonymize(bytea, timestamptz, inet, uuid, citext) from public;
grant execute on function user_export_private(bytea, timestamptz, uuid, int) to beh_app;
grant execute on function user_anonymize(bytea, timestamptz, inet, uuid, citext) to beh_app;
grant execute on function iso_utc(timestamptz) to beh_app;
