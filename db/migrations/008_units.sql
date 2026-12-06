-- T-09 / FR-09: unit quiz attempts and unit completions.
--
-- quiz_attempts: every graded attempt (FR-09 keeps them all). `answers` stores, per answer, the
--   question id, the exact content version graded and the chosen index, and `unit_version` the
--   unit version shown, so a later edit (T-23) never changes a stored attempt. `correct` and
--   `total` are stored as graded; the app role can neither update nor delete a row.
-- unit_completions: one row per (user, unit), written by the first attempt that reaches the
--   threshold («وحدة مكتملة»: ⌈⅔⌉ of the questions right). The app inserts it with ON CONFLICT DO
--   NOTHING and has no UPDATE or DELETE, so completion is permanent: a weaker later attempt never
--   removes it.
-- Idempotency (one row per submission) is enforced by the service under a per-user advisory lock;
-- UNIQUE (user_id, idem_key) is the database backstop.

create table quiz_attempts (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  user_id uuid not null,
  unit_id uuid not null references content_items (id),
  unit_version int not null check (unit_version >= 1),
  answers jsonb not null check (jsonb_typeof(answers) = 'array'
                                and jsonb_array_length(answers) between 1 and 20
                                and octet_length(answers::text) <= 4096),
  correct int not null check (correct >= 0),
  total int not null check (total between 1 and 20),
  idem_key uuid not null,
  created_at timestamptz not null default now(),
  check (correct <= total),
  -- the attempt belongs to a user of the same bank
  foreign key (tenant_id, user_id) references users (tenant_id, id),
  unique (user_id, idem_key)
);
create index quiz_attempts_user_idx on quiz_attempts (tenant_id, user_id, unit_id, created_at);

create table unit_completions (
  tenant_id uuid not null,
  user_id uuid not null,
  unit_id uuid not null references content_items (id),
  -- the attempt that completed the unit
  attempt_id uuid not null references quiz_attempts (id),
  completed_at timestamptz not null default now(),
  primary key (user_id, unit_id),
  foreign key (tenant_id, user_id) references users (tenant_id, id)
);
create index unit_completions_tenant_idx on unit_completions (tenant_id, user_id);

alter table quiz_attempts enable row level security;
alter table quiz_attempts force row level security;
create policy tenant_isolation on quiz_attempts
  using (tenant_id = current_tenant_id()) with check (tenant_id = current_tenant_id());

alter table unit_completions enable row level security;
alter table unit_completions force row level security;
create policy tenant_isolation on unit_completions
  using (tenant_id = current_tenant_id()) with check (tenant_id = current_tenant_id());

grant select, insert on quiz_attempts, unit_completions to beh_app;
