-- T-13 / T-14 review fixes (FR-04, FR-06, FR-22).
-- 1. A changed email ends the user's sessions at once (the sign-in identity changed), using the
--    same revocation function as a disable (003). citext comparison: a change of case is not a
--    change of address.
-- 2. platform_tenant_update also logs which fields changed (nameAr, nameEn, seatLimit, as a
--    dot-joined list; names themselves are not copied into the log). Body otherwise as in 011.

create trigger users_revoke_sessions_email after update of email on users
  for each row when (old.email is distinct from new.email) execute function auth_revoke_on_disable();

create or replace function platform_tenant_update(
  p_session bytea, p_now timestamptz, p_ip inet, p_id uuid, p_name_ar text, p_name_en text,
  p_seat_limit int
) returns boolean
  language plpgsql security definer
  set search_path = public, pg_temp
as $$
declare
  v_actor uuid := platform_admin_of(p_session, p_now);
  t tenants%rowtype;
  v_fields text;
begin
  perform set_config('app.tenant_id', p_id::text, true);
  select * into t from tenants where id = p_id for no key update;
  if not found then
    perform set_config('app.tenant_id', '', true);
    return false;
  end if;
  if tenant_seats_used(p_id) > p_seat_limit then
    raise exception 'seat limit below usage' using errcode = '23514', constraint = 'tenants_seat_usage';
  end if;
  update tenants set name_ar = p_name_ar, name_en = p_name_en, seat_limit = p_seat_limit
    where id = p_id;
  perform set_config('app.tenant_id', '', true);
  v_fields := concat_ws('.',
    case when t.name_ar is distinct from p_name_ar then 'nameAr' end,
    case when t.name_en is distinct from p_name_en then 'nameEn' end,
    case when t.seat_limit is distinct from p_seat_limit then 'seatLimit' end);
  insert into audit_log (tenant_id, actor_id, action, target, ip, meta)
    values (null, v_actor, 'tenant.update', 'tenant:' || p_id, p_ip,
            jsonb_build_object('seatLimit', p_seat_limit, 'fields', v_fields));
  return true;
end $$;
