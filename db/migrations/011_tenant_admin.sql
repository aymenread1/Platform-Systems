-- T-13 / FR-04: banks are created, listed, edited and disabled by a platform admin.
-- T-14 / FR-06: the seat limit (active trainees <= seat_limit) holds on every write path.
--
-- Privilege choice (FR-04): beh_app still has no INSERT on tenants and cannot change seat_limit or
-- active (001). A platform admin has no bank, so every platform write goes through one SECURITY
-- DEFINER function per action. Each one checks the caller's session itself (session_trusted, role
-- platform_admin; the caller passes only the session id), sets app.tenant_id to the one bank it
-- touches, so the ordinary tenant_isolation policies still scope the owner, hard-codes the role of
-- the first user to bank_admin (no input can name platform_admin), and writes its own audit row in
-- the same transaction. The only cross-bank read is the bank list, behind a function-scoped flag
-- (app.platform_reader) on tenants alone; seat usage is counted bank by bank under app.tenant_id.

create function platform_admin_of(p_session bytea, p_now timestamptz) returns uuid
  language plpgsql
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
  return s.user_id;
end $$;

-- Active trainees of one bank; the caller has set app.tenant_id to that bank. O(log n + k).
create index users_active_trainees_idx on users (tenant_id) where role = 'trainee' and active;
create function tenant_seats_used(p_tenant uuid) returns int
  language sql stable
  set search_path = public, pg_temp
  as $$ select count(*)::int from users where tenant_id = p_tenant and role = 'trainee' and active $$;

create policy platform_read on tenants for select to beh_owner
  using (current_setting('app.platform_reader', true) = 'on');

create function platform_tenant_create(
  p_session bytea, p_now timestamptz, p_ip inet, p_slug text, p_name_ar text, p_name_en text,
  p_seat_limit int, p_admin_email citext
) returns uuid
  language plpgsql security definer
  set search_path = public, pg_temp
as $$
declare
  v_actor uuid := platform_admin_of(p_session, p_now);
  v_id uuid := gen_random_uuid();
  v_admin uuid;
begin
  perform set_config('app.tenant_id', v_id::text, true);
  insert into tenants (id, slug, name_ar, name_en, seat_limit)
    values (v_id, p_slug, p_name_ar, p_name_en, p_seat_limit);
  insert into users (tenant_id, email, full_name, role)
    values (v_id, p_admin_email, 'مسؤول البنك', 'bank_admin') returning id into v_admin;
  perform set_config('app.tenant_id', '', true);
  insert into audit_log (tenant_id, actor_id, action, target, ip, meta)
    values (null, v_actor, 'tenant.create', 'tenant:' || v_id, p_ip,
            jsonb_build_object('seatLimit', p_seat_limit, 'adminId', v_admin::text));
  return v_id;
end $$;

-- Every bank, oldest first, with its active trainees. O(b · (log n + k)) for b banks.
create function platform_tenant_list(p_session bytea, p_now timestamptz)
  returns table (id uuid, slug text, name_ar text, name_en text, seat_limit int, active boolean,
                 created_at timestamptz, seats_used int)
  language plpgsql security definer
  set search_path = public, pg_temp
as $$
#variable_conflict use_column
declare
  t record;
begin
  perform platform_admin_of(p_session, p_now);
  perform set_config('app.platform_reader', 'on', true);
  for t in select * from tenants order by tenants.created_at, tenants.id loop
    perform set_config('app.tenant_id', t.id::text, true);
    id := t.id; slug := t.slug; name_ar := t.name_ar; name_en := t.name_en;
    seat_limit := t.seat_limit; active := t.active; created_at := t.created_at;
    seats_used := tenant_seats_used(t.id);
    return next;
  end loop;
  perform set_config('app.tenant_id', '', true);
  perform set_config('app.platform_reader', '', true);
end $$;

-- Names and seat limit. Returns false for an unknown bank. A limit below the active trainees is
-- refused (23514 tenants_seat_usage): the bank row is locked first, as every trainee write does.
create function platform_tenant_update(
  p_session bytea, p_now timestamptz, p_ip inet, p_id uuid, p_name_ar text, p_name_en text,
  p_seat_limit int
) returns boolean
  language plpgsql security definer
  set search_path = public, pg_temp
as $$
declare
  v_actor uuid := platform_admin_of(p_session, p_now);
begin
  perform set_config('app.tenant_id', p_id::text, true);
  perform 1 from tenants where id = p_id for no key update;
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
  insert into audit_log (tenant_id, actor_id, action, target, ip, meta)
    values (null, v_actor, 'tenant.update', 'tenant:' || p_id, p_ip,
            jsonb_build_object('seatLimit', p_seat_limit));
  return true;
end $$;

-- Disable (sessions revoked by the 003 trigger; data kept) or enable. False for an unknown bank.
create function platform_tenant_set_active(
  p_session bytea, p_now timestamptz, p_ip inet, p_id uuid, p_active boolean
) returns boolean
  language plpgsql security definer
  set search_path = public, pg_temp
as $$
declare
  v_actor uuid := platform_admin_of(p_session, p_now);
  v_found boolean;
begin
  perform set_config('app.tenant_id', p_id::text, true);
  update tenants set active = p_active where id = p_id;
  v_found := found;
  perform set_config('app.tenant_id', '', true);
  if v_found then
    insert into audit_log (tenant_id, actor_id, action, target, ip)
      values (null, v_actor, case when p_active then 'tenant.enable' else 'tenant.disable' end,
              'tenant:' || p_id, p_ip);
  end if;
  return v_found;
end $$;

-- FR-06 seat limit on every path (API, import, owner scripts): a row that becomes an active
-- trainee locks its bank row, then counts. Concurrent writers of one bank queue on that lock and
-- each counts after the previous one committed (READ COMMITTED takes a new snapshot per
-- statement), so n-1 used + 10 parallel creates gives exactly one success.
create function users_seat_guard() returns trigger
  language plpgsql security definer
  set search_path = public, pg_temp
as $$
declare
  v_tenant text := coalesce(current_setting('app.tenant_id', true), '');
  v_limit int;
  v_used int;
begin
  perform set_config('app.tenant_id', new.tenant_id::text, true);
  select seat_limit into v_limit from tenants where id = new.tenant_id for no key update;
  v_used := (select count(*) from users u where u.tenant_id = new.tenant_id
               and u.role = 'trainee' and u.active and u.id <> new.id);
  perform set_config('app.tenant_id', v_tenant, true);
  if v_used >= v_limit then
    raise exception 'seat limit reached' using errcode = '23514', constraint = 'users_seat_limit';
  end if;
  return new;
end $$;
create trigger users_seat_insert before insert on users
  for each row when (new.role = 'trainee' and new.active) execute function users_seat_guard();
create trigger users_seat_update before update of role, active, tenant_id on users
  for each row when (new.role = 'trainee' and new.active
                     and (old.role <> 'trainee' or not old.active or old.tenant_id <> new.tenant_id))
  execute function users_seat_guard();

revoke all on function platform_admin_of(bytea, timestamptz) from public;
revoke all on function tenant_seats_used(uuid) from public;
revoke all on function platform_tenant_create(bytea, timestamptz, inet, text, text, text, int, citext) from public;
revoke all on function platform_tenant_list(bytea, timestamptz) from public;
revoke all on function platform_tenant_update(bytea, timestamptz, inet, uuid, text, text, int) from public;
revoke all on function platform_tenant_set_active(bytea, timestamptz, inet, uuid, boolean) from public;
revoke all on function users_seat_guard() from public;
grant execute on function tenant_seats_used(uuid) to beh_app;
grant execute on function platform_tenant_create(bytea, timestamptz, inet, text, text, text, int, citext) to beh_app;
grant execute on function platform_tenant_list(bytea, timestamptz) to beh_app;
grant execute on function platform_tenant_update(bytea, timestamptz, inet, uuid, text, text, int) to beh_app;
grant execute on function platform_tenant_set_active(bytea, timestamptz, inet, uuid, boolean) to beh_app;
