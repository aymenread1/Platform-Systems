-- T-08 / FR-08: placement test attempts.
--
-- One row per graded attempt. `answers` stores, per answer, the question id, the exact content
-- version that was graded and the chosen index, so a later edit of a question (a new version,
-- T-23) never changes a stored attempt; the score and level are stored as graded and the app role
-- can neither update nor delete a row. The official "before program" result (A-02) is the user's
-- first row; A-02's one retake per 30 days and idempotency are enforced by the service under a
-- per-user advisory lock, and UNIQUE (user_id, idem_key) is the database backstop against a
-- second row for one submission.

create table placement_attempts (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  user_id uuid not null,
  answers jsonb not null check (jsonb_typeof(answers) = 'array'
                                and jsonb_array_length(answers) between 1 and 50
                                and octet_length(answers::text) <= 8192),
  score numeric(5,2) not null check (score between 0 and 100),
  level text not null check (level in ('A2', 'B1', 'B2', 'C1')),
  idem_key uuid not null,
  created_at timestamptz not null default now(),
  -- the attempt belongs to a user of the same bank
  foreign key (tenant_id, user_id) references users (tenant_id, id),
  unique (user_id, idem_key)
);
create index placement_attempts_user_idx on placement_attempts (tenant_id, user_id, created_at);

alter table placement_attempts enable row level security;
alter table placement_attempts force row level security;
create policy tenant_isolation on placement_attempts
  using (tenant_id = current_tenant_id()) with check (tenant_id = current_tenant_id());

grant select, insert on placement_attempts to beh_app;
