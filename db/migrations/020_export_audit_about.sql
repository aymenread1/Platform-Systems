-- T-24 review (FR-23): the access export also lists the audit events ABOUT the person — those
-- whose target is `user:<id>` or their certificate (`certificate:<id>`), done by someone else
-- (an admin's edit, disable, final reset, revocation, export). Only action, target, time and
-- meta: never the actor id or the actor's IP, which are another person's data. Same cap and
-- newest-first cut as `auditEvents` (018). Body otherwise as in 018.

-- One bank's events about the targets, by target then id: O(k log n) for k targets.
create index audit_log_target_idx on audit_log (tenant_id, target, id);

-- {list, truncated} of the newest p_cap events about p_user (owner rights, bank already set).
create function audit_about(p_user uuid, p_cap int) returns jsonb
  language sql stable
  set search_path = public, pg_temp
as $$
  with targets as (
    select 'user:' || p_user as t
    union all
    select 'certificate:' || c.id from certificates c where c.user_id = p_user
  ),
  newest as (
    select l.id, l.action, l.target, l.at, l.meta from audit_log l
    where l.tenant_id = current_tenant_id() and l.target in (select t from targets)
    order by l.id desc limit p_cap + 1
  ),
  kept as (select * from newest order by id desc limit p_cap)
  select jsonb_build_object(
    'list', (select coalesce(jsonb_agg(jsonb_build_object(
               'action', k.action, 'target', k.target, 'at', iso_utc(k.at), 'meta', k.meta)
             order by k.id), '[]') from kept k),
    'truncated', (select count(*) > p_cap from newest))
$$;

create or replace function user_export_private(p_session bytea, p_now timestamptz, p_user uuid,
                                               p_cap int)
  returns jsonb
  language plpgsql security definer
  set search_path = public, pg_temp
as $$
declare
  v_email citext;
  v_out jsonb;
  v_audit jsonb;
  v_about jsonb;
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
  v_about := audit_about(p_user, p_cap);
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
    'auditTruncated', v_n > p_cap,
    'auditAbout', v_about -> 'list',
    'auditAboutTruncated', (v_about ->> 'truncated')::boolean);
  perform auth_clear_login();
  return v_out;
end $$;

revoke all on function audit_about(uuid, int) from public;
