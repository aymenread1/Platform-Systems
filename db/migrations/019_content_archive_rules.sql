-- T-23 review fixes (FR-21 with FR-18/FR-19): three editor functions of 017 are replaced.
--
-- 1. Lock order. Every editor function that takes both locks now takes the (kind, parent) scope
--    lock first and the item row lock second, as reorder and create already did (scope lock, then
--    sibling rows). 017's publish and archive locked the item first, so a publish could hold item
--    X and wait for the scope while a reorder held the scope and waited for X: a deadlock (40P01,
--    which the API now answers 503 + Retry-After instead of 500). Kind and parent never change
--    (006 trigger), so reading them before locking is safe.
-- 2. Unit floor: archiving a published unit is refused (content_pool) when it would leave fewer
--    than 7 published units (FINAL_UNITS_REQUIRED), so the final stays reachable for new trainees.
--    Units already completed keep counting for the final however they are archived later (server:
--    final/repo.ts completedUnits counts completions of released units).
-- 3. Position ceiling: a new item goes after its siblings but never past 10,000 (the 006 check):
--    at the ceiling it shares position 10,000 (lists order by position, then id) instead of
--    failing with an unmapped 23514. Reorder positions are 1..n with n ≤ 500 (Zod).

create or replace function platform_content_create(
  p_session bytea, p_now timestamptz, p_ip inet, p_kind content_kind, p_parent uuid, p_body jsonb
) returns uuid
  language plpgsql security definer
  set search_path = public, pg_temp
as $$
declare
  v_actor uuid := platform_admin_of(p_session, p_now);
  v_id uuid := gen_random_uuid();
  v_want content_kind := case p_kind when 'phrase' then 'unit' when 'quiz_q' then 'unit'
                                     when 'step' then 'scenario' end;
begin
  if (v_want is null) <> (p_parent is null) or (p_parent is not null and not exists
      (select 1 from content_items where id = p_parent and kind = v_want)) then
    return null;
  end if;
  perform content_scope_lock(p_kind, p_parent);
  insert into content_items (id, kind, parent_id, position)
    select v_id, p_kind, p_parent, least(coalesce(max(position), 0) + 1, 10000) from content_items
    where kind = p_kind and parent_id is not distinct from p_parent;
  insert into content_versions (item_id, version, status, body) values (v_id, 1, 'draft', p_body);
  perform content_audit(v_actor, p_ip, 'content.create', v_id,
                        jsonb_build_object('kind', p_kind::text));
  return v_id;
end $$;

create or replace function platform_content_publish(
  p_session bytea, p_now timestamptz, p_ip inet, p_kind content_kind, p_id uuid, p_version int,
  p_body jsonb
) returns int
  language plpgsql security definer
  set search_path = public, pg_temp
as $$
declare
  v_actor uuid := platform_admin_of(p_session, p_now);
  i content_items;
  v content_versions;
begin
  select * into i from content_items where id = p_id and kind = p_kind;
  if not found then return null; end if;
  perform content_scope_lock(p_kind, i.parent_id);
  perform content_lock(p_id, p_kind);
  select * into v from content_versions where item_id = p_id and version = p_version;
  if not found then return null; end if;
  if v.status <> 'draft' then perform content_refuse('content_state'); end if;
  if v.body <> p_body then perform content_refuse('content_stale'); end if;
  if p_kind = 'step' and not content_step_ids_ok(v.body) then
    perform content_refuse('content_invalid');
  end if;
  if i.parent_id is not null
     and not exists (select 1 from content_published where id = i.parent_id) then
    perform content_refuse('content_parent_unpublished');
  end if;
  if not exists (select 1 from content_versions where item_id = p_id and status = 'published')
     and content_published_count(p_kind, i.parent_id) >= content_cap(p_kind) then
    perform content_refuse('content_cap');
  end if;
  update content_versions set status = 'archived' where item_id = p_id and status = 'published';
  update content_versions set status = 'published' where item_id = p_id and version = p_version;
  perform content_audit(v_actor, p_ip, 'content.publish', p_id,
                        jsonb_build_object('kind', p_kind::text, 'version', p_version));
  return p_version;
end $$;

-- Minimum published items a kind must keep: the final draws 20 questions; it needs 7 units.
create function content_floor(p_kind content_kind) returns int
  language sql immutable
  as $$ select case p_kind when 'final_q' then 20 when 'unit' then 7 end $$;

create or replace function platform_content_archive(
  p_session bytea, p_now timestamptz, p_ip inet, p_kind content_kind, p_id uuid
) returns int
  language plpgsql security definer
  set search_path = public, pg_temp
as $$
declare
  v_actor uuid := platform_admin_of(p_session, p_now);
  v_parent uuid;
  n int;
begin
  select parent_id into v_parent from content_items where id = p_id and kind = p_kind;
  if not found then return null; end if;
  perform content_scope_lock(p_kind, v_parent);
  perform content_lock(p_id, p_kind);
  if not exists (select 1 from content_versions where item_id = p_id and status <> 'archived') then
    perform content_refuse('content_state');
  end if;
  if exists (select 1 from content_published where id = p_id)
     and content_published_count(p_kind, v_parent) <= content_floor(p_kind) then
    perform content_refuse('content_pool');
  end if;
  update content_versions set status = 'archived'
    where status <> 'archived'
      and item_id in (select id from content_items where id = p_id or parent_id = p_id);
  get diagnostics n = row_count;
  perform content_audit(v_actor, p_ip, 'content.archive', p_id,
                        jsonb_build_object('kind', p_kind::text, 'versions', n));
  return n;
end $$;
