-- T-15 / T-16 / FR-07: user import. An upload is checked and stored as a preview (imports +
-- import_rows, both under the bank's row-level security); nothing reaches users until a commit,
-- which applies every valid row in one transaction or nothing. A preview may be committed for one
-- hour; its rows (personal data) are deleted once it is committed or expired, only counts remain.

create table imports (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants (id),
  created_by uuid not null,
  status text not null default 'pending' check (status in ('pending', 'committed', 'expired')),
  total int not null check (total between 1 and 5000),
  valid int not null check (valid >= 0),
  invalid int not null check (invalid >= 0),
  seats_needed int not null check (seats_needed >= 0),
  new_branches text[] not null default '{}',
  created_at timestamptz not null,
  expires_at timestamptz not null,
  committed_at timestamptz,
  result jsonb,
  check (valid + invalid = total),
  check (expires_at > created_at),
  check ((status = 'committed') = (committed_at is not null and result is not null)),
  unique (tenant_id, id),
  foreign key (tenant_id, created_by) references users (tenant_id, id)
);
create index imports_pending_idx on imports (tenant_id, expires_at) where status = 'pending';

create table import_rows (
  import_id uuid not null,
  tenant_id uuid not null,
  row_no int not null check (row_no between 2 and 1048576),
  full_name text not null,
  email text not null,
  role text not null,
  branch text,
  employee_no text,
  reasons text[] not null default '{}',
  primary key (import_id, row_no),
  foreign key (tenant_id, import_id) references imports (tenant_id, id) on delete cascade
);
-- Error rows of one preview in row order: O(log n + page).
create index import_rows_errors_idx on import_rows (import_id, row_no)
  where cardinality(reasons) > 0;

alter table imports enable row level security;
alter table imports force row level security;
create policy tenant_isolation on imports
  using (tenant_id = current_tenant_id()) with check (tenant_id = current_tenant_id());
alter table import_rows enable row level security;
alter table import_rows force row level security;
create policy tenant_isolation on import_rows
  using (tenant_id = current_tenant_id()) with check (tenant_id = current_tenant_id());

grant select, insert on imports to beh_app;
grant update (status, committed_at, result) on imports to beh_app;
grant select, insert, delete on import_rows to beh_app;

-- Which of p_emails are registered in any bank (or as a platform admin). The caller learns only
-- that an address is taken, exactly what a refused single create (409 EMAIL_TAKEN) already tells,
-- never which bank holds it. Each lookup goes through the login_lookup policy (002) for that one
-- address, so no wider read of users is opened. app.tenant_id is cleared meanwhile, so only that
-- policy applies and each lookup is one probe of the unique email index (with the bank's policy
-- also active, citext's non-leakproof "=" could not be used under RLS and every lookup scanned the
-- bank's users: O(k · n)). Restored before returning. O(k log n) for k addresses.
create function emails_registered(p_emails citext[]) returns setof citext
  language plpgsql security definer
  set search_path = public, pg_temp
as $$
declare
  v_tenant text := coalesce(current_setting('app.tenant_id', true), '');
  e citext;
begin
  if cardinality(p_emails) > 5000 then
    raise exception 'too many addresses' using errcode = '22023';
  end if;
  perform set_config('app.tenant_id', '', true);
  foreach e in array coalesce(p_emails, '{}') loop
    perform set_config('app.login_email', e::text, true);
    if exists (select 1 from users where email = e) then
      return next e;
    end if;
  end loop;
  perform auth_clear_login();
  perform set_config('app.tenant_id', v_tenant, true);
end $$;
revoke all on function emails_registered(citext[]) from public;
grant execute on function emails_registered(citext[]) to beh_app;

-- FR-06 seat limit for inserts, once per statement instead of once per row: the 011 row trigger
-- counted the bank's active trainees for every inserted row, O(n²) for a 5,000-row import. After
-- the statement, each bank that gained active trainees is locked, then counted (READ COMMITTED
-- takes a new snapshot after the lock, so a concurrent writer's commit is seen). Same error as 011.
-- Updates keep the 011 row trigger (one row each).
create function users_seat_guard_insert() returns trigger
  language plpgsql security definer
  set search_path = public, pg_temp
as $$
declare
  v_tenant text := coalesce(current_setting('app.tenant_id', true), '');
  t uuid;
  v_limit int;
  v_used int;
begin
  for t in select distinct n.tenant_id from new_rows n
           where n.role = 'trainee' and n.active order by 1 loop
    perform set_config('app.tenant_id', t::text, true);
    select seat_limit into v_limit from tenants where id = t for no key update;
    v_used := tenant_seats_used(t);
    if v_used > v_limit then
      perform set_config('app.tenant_id', v_tenant, true);
      raise exception 'seat limit reached' using errcode = '23514', constraint = 'users_seat_limit';
    end if;
  end loop;
  perform set_config('app.tenant_id', v_tenant, true);
  return null;
end $$;
revoke all on function users_seat_guard_insert() from public;

drop trigger users_seat_insert on users;
create trigger users_seat_insert after insert on users
  referencing new table as new_rows
  for each statement execute function users_seat_guard_insert();
