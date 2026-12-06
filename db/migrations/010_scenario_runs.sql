-- T-11 review fix / FR-11, A-08, CLAUDE.md rule 5: per-step feedback is bound to a server-side run.
--
-- Before this, the per-step check was stateless, so a trainee could ask for the grade of every
-- option and then submit a perfect run. Now:
-- scenario_runs: one play of a scenario by one trainee, with the exact step versions it was
--   started on (`steps`: [{stepId, version}]). At most one open run per (user, scenario); starting
--   a new one abandons the old. A run ends 'submitted' (graded into scenario_attempts) or
--   'abandoned'; a closed run never changes again (trigger), and the app may update only `status`.
-- scenario_run_picks: the frozen pick of each checked step, written before its grade is revealed.
--   PK (run_id, step_id) allows one pick per step; the app can neither update nor delete it.
-- scenario_attempts.run_id: the run an attempt graded (unique), so a run is graded at most once.

create table scenario_runs (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  user_id uuid not null,
  scenario_id uuid not null references content_items (id),
  scenario_version int not null check (scenario_version >= 1),
  steps jsonb not null check (jsonb_typeof(steps) = 'array'
                              and jsonb_array_length(steps) between 1 and 20
                              and octet_length(steps::text) <= 4096),
  status text not null default 'open' check (status in ('open', 'abandoned', 'submitted')),
  created_at timestamptz not null default now(),
  foreign key (tenant_id, user_id) references users (tenant_id, id),
  unique (tenant_id, id)
);
create unique index scenario_runs_one_open on scenario_runs (user_id, scenario_id)
  where status = 'open';
create index scenario_runs_tenant_idx on scenario_runs (tenant_id, user_id);

create function scenario_runs_guard() returns trigger
  language plpgsql
as $$
begin
  if old.status <> 'open' or new.status = 'open' then
    raise exception 'a closed scenario run cannot change' using errcode = '23514';
  end if;
  return new;
end $$;
create trigger scenario_runs_guard before update on scenario_runs
  for each row execute function scenario_runs_guard();

create table scenario_run_picks (
  tenant_id uuid not null,
  run_id uuid not null,
  step_id uuid not null references content_items (id),
  step_version int not null check (step_version >= 1),
  option_id uuid not null,
  grade smallint not null check (grade between 0 and 2),
  created_at timestamptz not null default now(),
  primary key (run_id, step_id),
  -- the pick belongs to a run of the same bank
  foreign key (tenant_id, run_id) references scenario_runs (tenant_id, id)
);

alter table scenario_attempts add column run_id uuid unique references scenario_runs (id);

alter table scenario_runs enable row level security;
alter table scenario_runs force row level security;
create policy tenant_isolation on scenario_runs
  using (tenant_id = current_tenant_id()) with check (tenant_id = current_tenant_id());

alter table scenario_run_picks enable row level security;
alter table scenario_run_picks force row level security;
create policy tenant_isolation on scenario_run_picks
  using (tenant_id = current_tenant_id()) with check (tenant_id = current_tenant_id());

grant select, insert on scenario_runs, scenario_run_picks to beh_app;
grant update (status) on scenario_runs to beh_app;
