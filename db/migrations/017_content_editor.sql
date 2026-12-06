-- T-23 / FR-21: the platform content editor. beh_app keeps SELECT only on content (006); every
-- editor action is one SECURITY DEFINER function that checks the platform admin session
-- (platform_admin_of, 011), locks the item, applies the rule and writes its audit row (ids only) in
-- the same transaction; the 006 triggers still hold. One draft (new index) and one published
-- version per item: saving fills the draft or adds draft n+1; publishing archives version n first,
-- so attempts on (item, n) keep grading against n. Publish rules: the body is exactly the one the
-- server validated (CONTENT_STALE), the parent is published, caps placement_q ≤ 50, quiz_q per unit
-- ≤ 20, steps per scenario ≤ 20, step option ids distinct UUIDs; archive keeps ≥ 20 published
-- final_q. Caps are counted under an advisory lock per (kind, parent).

create unique index content_versions_one_draft_idx
  on content_versions (item_id) where status = 'draft';

create function content_refuse(p_constraint text) returns void
  language plpgsql
as $$
begin
  raise exception 'content rule %', p_constraint using errcode = '23514', constraint = p_constraint;
end $$;

-- The item of `p_kind` locked for this transaction, or null (unknown id or another kind).
create function content_lock(p_id uuid, p_kind content_kind) returns content_items
  language sql
  set search_path = public, pg_temp
  as $$ select * from content_items where id = p_id and kind = p_kind for update $$;

create function content_scope_lock(p_kind content_kind, p_parent uuid) returns void
  language sql
  set search_path = public, pg_temp
  as $$ select pg_advisory_xact_lock(hashtextextended(
          'content:' || p_kind::text || ':' || coalesce(p_parent::text, ''), 0)) $$;

create function content_audit(p_actor uuid, p_ip inet, p_action text, p_id uuid, p_meta jsonb)
  returns void
  language sql
  set search_path = public, pg_temp
  as $$ insert into audit_log (tenant_id, actor_id, action, target, ip, meta)
        values (null, p_actor, p_action, 'content:' || p_id, p_ip, p_meta) $$;

create function content_cap(p_kind content_kind) returns int
  language sql immutable
  as $$ select case p_kind when 'placement_q' then 50 when 'quiz_q' then 20 when 'step' then 20 end $$;

create function content_published_count(p_kind content_kind, p_parent uuid) returns int
  language sql stable
  set search_path = public, pg_temp
  as $$ select count(*)::int from content_published
        where kind = p_kind and parent_id is not distinct from p_parent $$;

-- Step options: ids present, UUID-shaped and distinct within the step.
create function content_step_ids_ok(b jsonb) returns boolean
  language sql immutable
  as $$ select count(*) = count(distinct o ->> 'id')
               and bool_and(coalesce(o ->> 'id', '') ~
                 '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')
        from jsonb_array_elements(b -> 'options') o $$;

-- A new item at the end of its siblings, with version 1 as a draft. Returns the id; null when
-- the parent is not an item of the kind this kind needs (none for a top-level kind).
create function platform_content_create(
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
    select v_id, p_kind, p_parent, coalesce(max(position), 0) + 1 from content_items
    where kind = p_kind and parent_id is not distinct from p_parent;
  insert into content_versions (item_id, version, status, body) values (v_id, 1, 'draft', p_body);
  perform content_audit(v_actor, p_ip, 'content.create', v_id,
                        jsonb_build_object('kind', p_kind::text));
  return v_id;
end $$;

-- Saves a body: into the draft, or as draft n+1 of a published item. Null: no such item.
create function platform_content_save(
  p_session bytea, p_now timestamptz, p_ip inet, p_kind content_kind, p_id uuid, p_body jsonb
) returns int
  language plpgsql security definer
  set search_path = public, pg_temp
as $$
declare
  v_actor uuid := platform_admin_of(p_session, p_now);
  v content_versions;
begin
  if (content_lock(p_id, p_kind)).id is null then return null; end if;
  select * into v from content_versions where item_id = p_id order by version desc limit 1;
  if v.status = 'draft' then
    update content_versions set body = p_body where item_id = p_id and version = v.version;
  elsif v.status = 'published' then
    v.version := v.version + 1;
    insert into content_versions (item_id, version, status, body)
      values (p_id, v.version, 'draft', p_body);
  else
    perform content_refuse('content_state');
  end if;
  perform content_audit(v_actor, p_ip, 'content.update', p_id,
                        jsonb_build_object('kind', p_kind::text, 'version', v.version));
  return v.version;
end $$;

-- Deletes the draft; a never-published item (draft v1) goes with it, unless it has children.
create function platform_content_delete(
  p_session bytea, p_now timestamptz, p_ip inet, p_kind content_kind, p_id uuid
) returns int
  language plpgsql security definer
  set search_path = public, pg_temp
as $$
declare
  v_actor uuid := platform_admin_of(p_session, p_now);
  v content_versions;
begin
  if (content_lock(p_id, p_kind)).id is null then return null; end if;
  select * into v from content_versions where item_id = p_id order by version desc limit 1;
  if v.status <> 'draft' then perform content_refuse('content_state'); end if;
  if v.version = 1 and exists (select 1 from content_items where parent_id = p_id) then
    perform content_refuse('content_has_children');
  end if;
  delete from content_versions where item_id = p_id and version = v.version;
  if v.version = 1 then delete from content_items where id = p_id; end if;
  perform content_audit(v_actor, p_ip, 'content.delete', p_id,
                        jsonb_build_object('kind', p_kind::text, 'version', v.version));
  return v.version;
end $$;

-- Publishes draft `p_version` whose body must equal `p_body` (what the server validated); the
-- previous published version is archived first. Null: no such item or version.
create function platform_content_publish(
  p_session bytea, p_now timestamptz, p_ip inet, p_kind content_kind, p_id uuid, p_version int,
  p_body jsonb
) returns int
  language plpgsql security definer
  set search_path = public, pg_temp
as $$
declare
  v_actor uuid := platform_admin_of(p_session, p_now);
  i content_items := content_lock(p_id, p_kind);
  v content_versions;
begin
  if i.id is null then return null; end if;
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
  perform content_scope_lock(p_kind, i.parent_id);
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

-- Archives every live version of the item and of its children (a unit's phrases and quiz, a
-- scenario's steps). Refused when nothing is live, or when it would leave < 20 final questions.
create function platform_content_archive(
  p_session bytea, p_now timestamptz, p_ip inet, p_kind content_kind, p_id uuid
) returns int
  language plpgsql security definer
  set search_path = public, pg_temp
as $$
declare
  v_actor uuid := platform_admin_of(p_session, p_now);
  n int;
begin
  if (content_lock(p_id, p_kind)).id is null then return null; end if;
  if not exists (select 1 from content_versions where item_id = p_id and status <> 'archived') then
    perform content_refuse('content_state');
  end if;
  if p_kind = 'final_q' then
    perform content_scope_lock(p_kind, null);
    if exists (select 1 from content_published where id = p_id)
       and content_published_count('final_q', null) <= 20 then
      perform content_refuse('content_pool');
    end if;
  end if;
  update content_versions set status = 'archived'
    where status <> 'archived'
      and item_id in (select id from content_items where id = p_id or parent_id = p_id);
  get diagnostics n = row_count;
  perform content_audit(v_actor, p_ip, 'content.archive', p_id,
                        jsonb_build_object('kind', p_kind::text, 'versions', n));
  return n;
end $$;

-- Positions 1..n in the order given; `p_ids` must be exactly the siblings. False otherwise.
create function platform_content_reorder(
  p_session bytea, p_now timestamptz, p_ip inet, p_kind content_kind, p_parent uuid, p_ids uuid[]
) returns boolean
  language plpgsql security definer
  set search_path = public, pg_temp
as $$
declare
  v_actor uuid := platform_admin_of(p_session, p_now);
  v_have uuid[];
begin
  perform content_scope_lock(p_kind, p_parent);
  select coalesce(array_agg(id order by id), '{}') into v_have from (
    select id from content_items where kind = p_kind and parent_id is not distinct from p_parent
    for update) s;
  if cardinality(p_ids) = 0 or v_have <> (select array_agg(x order by x) from unnest(p_ids) x) then
    return false;
  end if;
  update content_items c set position = o.n
    from unnest(p_ids) with ordinality as o(id, n) where c.id = o.id;
  perform content_audit(v_actor, p_ip, 'content.reorder', coalesce(p_parent, p_ids[1]),
                        jsonb_build_object('kind', p_kind::text, 'count', cardinality(p_ids)));
  return true;
end $$;

-- One page of the items of a kind (optionally of one parent, of one state), in order, with their
-- latest version, the published one and a short label. O(n) for n items of the kind.
create function platform_content_list(
  p_session bytea, p_now timestamptz, p_kind content_kind, p_status content_status,
  p_parent uuid, p_offset int, p_limit int
) returns table (id uuid, parent_id uuid, "position" int, latest_version int,
                 latest_status content_status, published_version int, label text, total int)
  language plpgsql security definer
  set search_path = public, pg_temp
as $$
#variable_conflict use_column
begin
  perform platform_admin_of(p_session, p_now);
  return query
    with s as (
      select i.id, i.parent_id, i.position, l.version, l.status, l.body,
             (select p.version from content_versions p
              where p.item_id = i.id and p.status = 'published') as pub
      from content_items i
      cross join lateral (select * from content_versions v where v.item_id = i.id
                          order by v.version desc limit 1) l
      where i.kind = p_kind and (p_parent is null or i.parent_id = p_parent)
    )
    select s.id, s.parent_id, s.position, s.version, s.status, s.pub,
           left(coalesce(s.body ->> 'text', s.body ->> 'en', s.body ->> 'term', s.body ->> 'prompt',
                         s.body ->> 'title_en', ''), 120),
           (count(*) over ())::int
    from s
    where p_status is null
       or (p_status = 'draft' and s.status = 'draft')
       or (p_status = 'published' and s.pub is not null)
       or (p_status = 'archived' and s.status = 'archived' and s.pub is null)
    order by s.position, s.id
    offset p_offset limit p_limit;
end $$;

-- Every version of one item (drafts included), newest first; no rows for an unknown id.
create function platform_content_get(p_session bytea, p_now timestamptz, p_id uuid)
  returns table (kind content_kind, parent_id uuid, "position" int, version int,
                 status content_status, body jsonb, created_at timestamptz,
                 published_at timestamptz)
  language plpgsql security definer
  set search_path = public, pg_temp
as $$
#variable_conflict use_column
begin
  perform platform_admin_of(p_session, p_now);
  return query
    select i.kind, i.parent_id, i.position, v.version, v.status, v.body, v.created_at,
           v.published_at
    from content_items i join content_versions v on v.item_id = i.id
    where i.id = p_id order by v.version desc;
end $$;

do $$
declare
  f regprocedure;
begin
  for f in select p.oid::regprocedure from pg_proc p
           where p.pronamespace = 'public'::regnamespace
             and (p.proname like 'platform_content_%' or p.proname in
                  ('content_refuse', 'content_lock', 'content_scope_lock', 'content_audit',
                   'content_published_count')) loop
    execute format('revoke all on function %s from public', f);
    if f::text like 'platform_content_%' then
      execute format('grant execute on function %s to beh_app', f);
    end if;
  end loop;
end $$;
