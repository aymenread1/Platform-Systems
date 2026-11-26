-- T-01 / FR-03: banks, branches, users, branch managers with forced row-level security.
-- The app role (beh_app, NOBYPASSRLS) sees only rows of the tenant set by
-- `set_config('app.tenant_id', <uuid>, true)` in the current transaction. Unset = no rows.

create extension if not exists citext;

create type user_role as enum ('trainee', 'manager', 'bank_admin', 'platform_admin');

create function current_tenant_id() returns uuid
  language sql stable
  as $$ select nullif(current_setting('app.tenant_id', true), '')::uuid $$;

create table tenants (
  id uuid primary key default gen_random_uuid(),
  slug text not null unique check (slug ~ '^[a-z0-9-]{3,40}$'),
  name_ar text not null check (char_length(name_ar) between 2 and 120),
  name_en text not null check (char_length(name_en) between 2 and 120),
  seat_limit int not null check (seat_limit between 1 and 100000),
  active boolean not null default true,
  created_at timestamptz not null default now()
);

create table branches (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants (id),
  name text not null check (char_length(name) between 2 and 120),
  code text check (code ~ '^[A-Za-z0-9_-]{1,20}$'),
  archived_at timestamptz,
  unique (tenant_id, name),
  unique (tenant_id, id)
);

create table users (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid references tenants (id),
  email citext not null unique check (char_length(email) between 6 and 254),
  full_name text not null check (char_length(full_name) between 2 and 100),
  role user_role not null,
  branch_id uuid,
  employee_no text check (char_length(employee_no) between 1 and 30),
  active boolean not null default true,
  created_at timestamptz not null default now(),
  unique (tenant_id, id),
  -- a branch must belong to the same bank as the user
  foreign key (tenant_id, branch_id) references branches (tenant_id, id),
  check ((role = 'platform_admin') = (tenant_id is null)),
  check (role <> 'trainee' or branch_id is not null)
);
create index users_tenant_branch_idx on users (tenant_id, branch_id);

create table branch_managers (
  user_id uuid not null,
  branch_id uuid not null,
  tenant_id uuid not null,
  primary key (user_id, branch_id),
  foreign key (tenant_id, user_id) references users (tenant_id, id),
  foreign key (tenant_id, branch_id) references branches (tenant_id, id)
);
create index branch_managers_branch_idx on branch_managers (tenant_id, branch_id);

alter table tenants enable row level security;
alter table tenants force row level security;
create policy tenant_isolation on tenants
  using (id = current_tenant_id()) with check (id = current_tenant_id());

alter table branches enable row level security;
alter table branches force row level security;
create policy tenant_isolation on branches
  using (tenant_id = current_tenant_id()) with check (tenant_id = current_tenant_id());

alter table users enable row level security;
alter table users force row level security;
create policy tenant_isolation on users
  using (tenant_id = current_tenant_id()) with check (tenant_id = current_tenant_id());

alter table branch_managers enable row level security;
alter table branch_managers force row level security;
create policy tenant_isolation on branch_managers
  using (tenant_id = current_tenant_id()) with check (tenant_id = current_tenant_id());

-- Banks are created and their seats/status changed only by the platform path (T-13), not the app role.
grant select, update (name_ar, name_en) on tenants to beh_app;
grant select, insert, update on branches, users to beh_app;
grant select, insert, delete on branch_managers to beh_app;
