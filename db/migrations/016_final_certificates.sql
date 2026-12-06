-- T-19 / T-20 (FR-18, FR-19, FR-20, A-03, A-09): the final assessment and certificates.
--
-- 1. final_attempts (created in 015 for the reports) gets its write path:
--    question_versions: the exact version of each drawn question, parallel to question_ids (whose
--      order is the order shown), so grading never changes when a question is republished.
--    answers: the chosen option per position (null = unanswered), stored at submission.
--    score becomes unbounded numeric: the unrounded weighted percent decides the certificate
--      (69.99… never rounds up to 70). The reports read only level.
--    The app inserts an open attempt and may update it once, to submitted (trigger); it can never
--    delete one. An attempt left open after its deadline + 60 s stays unsubmitted: it counts as
--    one of the 3 attempts (A-03) but has no score and no level (decided in SRS FR-18).
-- 2. final_resets: a bank admin's reset (FR-18) — attempts started before the latest reset no
--    longer count against the 3.
-- 3. certificates (FR-19): one per (user, program). serial IC-BE-YYYY-NNNNNN is assigned by a
--    trigger from certificate_serials (one row per year, incremented under its row lock in the
--    issuing transaction, so a rolled-back issue leaves no gap). verify_token_hash = sha256 of the
--    256-bit verify token; the token itself is never stored. holder_name is a snapshot. The app
--    may update only revoked_at / revoke_reason, once (trigger).
-- 4. certificate_verify(hash) (FR-20): the public verification lookup with no bank session. It
--    returns the public fields only, through an owner policy narrowed to the one hash asked for.

alter table final_attempts alter column score type numeric;
alter table final_attempts
  add column question_versions int[] not null,
  add column answers smallint[],
  add constraint final_attempts_versions_check
    check (cardinality(question_versions) = cardinality(question_ids)),
  add constraint final_attempts_answers_check
    check (answers is null or cardinality(answers) = cardinality(question_ids)),
  add constraint final_attempts_tenant_id_key unique (tenant_id, id);

create function final_attempts_guard() returns trigger
  language plpgsql
as $$
begin
  if old.submitted_at is not null or new.submitted_at is null
     or (new.tenant_id, new.user_id, new.question_ids, new.question_versions, new.started_at,
         new.deadline_at)
        is distinct from
        (old.tenant_id, old.user_id, old.question_ids, old.question_versions, old.started_at,
         old.deadline_at) then
    raise exception 'a final attempt is submitted once and never changes after' using errcode = '23514';
  end if;
  return new;
end $$;
create trigger final_attempts_guard before update on final_attempts
  for each row execute function final_attempts_guard();

grant insert (tenant_id, user_id, question_ids, question_versions, started_at, deadline_at)
  on final_attempts to beh_app;
grant update (submitted_at, score, level, answers) on final_attempts to beh_app;

create table final_resets (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  user_id uuid not null,
  -- the bank admin who reset
  actor_id uuid not null,
  created_at timestamptz not null default now(),
  foreign key (tenant_id, user_id) references users (tenant_id, id),
  foreign key (tenant_id, actor_id) references users (tenant_id, id)
);
create index final_resets_user_idx on final_resets (tenant_id, user_id, created_at);
alter table final_resets enable row level security;
alter table final_resets force row level security;
create policy tenant_isolation on final_resets
  using (tenant_id = current_tenant_id()) with check (tenant_id = current_tenant_id());
grant select, insert (tenant_id, user_id, actor_id, created_at) on final_resets to beh_app;

create table certificate_serials (
  year int primary key check (year between 2000 and 9999),
  last int not null check (last between 1 and 999999)
);

create table certificates (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  user_id uuid not null,
  program text not null check (program = 'banking-english'),
  serial text not null unique check (serial ~ '^IC-BE-[0-9]{4}-[0-9]{6}$'),
  verify_token_hash bytea not null unique check (octet_length(verify_token_hash) = 32),
  holder_name text not null check (char_length(holder_name) between 1 and 200),
  level text not null check (level in ('A2', 'B1', 'B2', 'C1')),
  attempt_id uuid not null,
  issued_at timestamptz not null default now(),
  revoked_at timestamptz,
  revoke_reason text check (char_length(revoke_reason) between 1 and 500),
  check ((revoked_at is null) = (revoke_reason is null)),
  unique (user_id, program),
  foreign key (tenant_id, user_id) references users (tenant_id, id),
  foreign key (tenant_id, attempt_id) references final_attempts (tenant_id, id)
);
create index certificates_tenant_idx on certificates (tenant_id, user_id);

-- Assigns the serial on insert: the year of issue (Riyadh) and the next number of that year.
create function certificates_serial() returns trigger
  language plpgsql security definer
  set search_path = public, pg_temp
as $$
declare
  v_year int := extract(year from new.issued_at at time zone 'Asia/Riyadh')::int;
  v_n int;
begin
  insert into certificate_serials as s (year, last) values (v_year, 1)
    on conflict (year) do update set last = s.last + 1
    returning last into v_n;
  new.serial := format('IC-BE-%s-%s', v_year, lpad(v_n::text, 6, '0'));
  return new;
end $$;
create trigger certificates_serial before insert on certificates
  for each row execute function certificates_serial();

create function certificates_guard() returns trigger
  language plpgsql
as $$
begin
  if old.revoked_at is not null or new.revoked_at is null
     or (new.id, new.tenant_id, new.user_id, new.program, new.serial, new.verify_token_hash,
         new.holder_name, new.level, new.attempt_id, new.issued_at)
        is distinct from
        (old.id, old.tenant_id, old.user_id, old.program, old.serial, old.verify_token_hash,
         old.holder_name, old.level, old.attempt_id, old.issued_at) then
    raise exception 'a certificate is only ever revoked, once' using errcode = '23514';
  end if;
  return new;
end $$;
create trigger certificates_guard before update on certificates
  for each row execute function certificates_guard();

alter table certificates enable row level security;
alter table certificates force row level security;
create policy tenant_isolation on certificates
  using (tenant_id = current_tenant_id()) with check (tenant_id = current_tenant_id());
-- FR-20: the owner (certificate_verify only) sees the one certificate whose hash was asked for.
create policy verify_lookup on certificates for select to beh_owner
  using (verify_token_hash = decode(nullif(current_setting('app.verify_hash', true), ''), 'hex'));
grant select on certificates to beh_app;
grant insert (id, tenant_id, user_id, program, verify_token_hash, holder_name, level, attempt_id,
              issued_at)
  on certificates to beh_app;
grant update (revoked_at, revoke_reason) on certificates to beh_app;

-- FR-20: public fields of the certificate with this token hash; no row when there is none.
-- One index probe on the unique hash whatever the input, so known and unknown tokens cost alike.
create function certificate_verify(p_hash bytea)
  returns table (holder_name text, program text, serial text, issued_at timestamptz,
                 revoked boolean)
  language plpgsql security definer
  set search_path = public, pg_temp
as $$
begin
  perform set_config('app.verify_hash', encode(p_hash, 'hex'), true);
  return query
    select c.holder_name, c.program, c.serial, c.issued_at, c.revoked_at is not null
    from certificates c where c.verify_token_hash = p_hash;
end $$;
revoke all on function certificate_verify(bytea) from public;
grant execute on function certificate_verify(bytea) to beh_app;
