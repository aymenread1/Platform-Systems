-- T-10 / FR-10: vocabulary boxes; T-11 / FR-11: counter-simulator attempts.
--
-- vocab_boxes: one row per (user, term) the trainee has rated. `box` ∈ [0, 3] («أعرفها» →
--   min(box + 1, 3), «لا أعرفها» → 0) is computed by the database in one INSERT … ON CONFLICT DO
--   UPDATE, so two devices rating at once never lose an update. `reviewed_at` is the time of the
--   last rating: it breaks ties when choosing the next card (least recently reviewed first) and
--   keeps the card just rated from coming straight back. The app role may update only `box` and
--   `reviewed_at`, never move a row to another user or bank.
-- scenario_attempts: every graded run of a scenario (A-08 keeps them all; the latest is the
--   official one for reports). `picks` stores, per step, the step id, the exact content version
--   graded, the chosen option and its grade, so a later edit (T-23) never changes a stored attempt.
--   `points` / `max_points` are the A-08 sum and 2 × steps, `score` the rounded percent. The app
--   role can neither update nor delete a row.
-- Idempotency (one row per submission) is enforced by the service under a per-user advisory lock;
-- UNIQUE (user_id, idem_key) is the database backstop.

create table vocab_boxes (
  tenant_id uuid not null,
  user_id uuid not null,
  term_id uuid not null references content_items (id),
  box smallint not null check (box between 0 and 3),
  reviewed_at timestamptz not null default now(),
  primary key (user_id, term_id),
  foreign key (tenant_id, user_id) references users (tenant_id, id)
);
create index vocab_boxes_tenant_idx on vocab_boxes (tenant_id, user_id);

create table scenario_attempts (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  user_id uuid not null,
  scenario_id uuid not null references content_items (id),
  scenario_version int not null check (scenario_version >= 1),
  picks jsonb not null check (jsonb_typeof(picks) = 'array'
                              and jsonb_array_length(picks) between 1 and 20
                              and octet_length(picks::text) <= 8192),
  points int not null check (points >= 0),
  max_points int not null check (max_points between 2 and 40 and max_points % 2 = 0),
  score numeric(5,2) not null check (score between 0 and 100),
  idem_key uuid not null,
  created_at timestamptz not null default now(),
  check (points <= max_points),
  foreign key (tenant_id, user_id) references users (tenant_id, id),
  unique (user_id, idem_key)
);
create index scenario_attempts_user_idx
  on scenario_attempts (tenant_id, user_id, scenario_id, created_at);

alter table vocab_boxes enable row level security;
alter table vocab_boxes force row level security;
create policy tenant_isolation on vocab_boxes
  using (tenant_id = current_tenant_id()) with check (tenant_id = current_tenant_id());

alter table scenario_attempts enable row level security;
alter table scenario_attempts force row level security;
create policy tenant_isolation on scenario_attempts
  using (tenant_id = current_tenant_id()) with check (tenant_id = current_tenant_id());

grant select, insert on vocab_boxes, scenario_attempts to beh_app;
grant update (box, reviewed_at) on vocab_boxes to beh_app;
