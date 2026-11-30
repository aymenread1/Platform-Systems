-- T-07 / FR-24, FR-21 (model): global training content with immutable published versions.
--
-- content_items: one row per thing (unit, phrase, quiz/placement/final question, scenario, step,
--   term). Kind and parent never change; position orders siblings.
-- content_versions: the versioned body, PK (item_id, version). Attempts (T-08+) reference
--   (item_id, version), so editing a published question (T-23) inserts version n+1 and archives n:
--   the old body stays as it was and historic scores never change.
--   Status: draft → published → archived, or draft → archived. A body changes only while draft;
--   only drafts can be deleted. At most one published version per item (partial unique index).
-- Content is shared by every bank, so there is no tenant RLS. beh_app may only SELECT, through the
-- content_published / content_released views, which leave drafts out (archived bodies stay
-- readable so in-flight and old attempts can be graded). Writes come from the owner: the seed
-- (FR-24) and, later, the platform content editor through reviewed SECURITY DEFINER functions
-- (T-23).
-- Full validation is the Zod schema per kind in packages/shared; the trigger below is the cheap
-- backstop for the FR-21 limits so no write path can store an out-of-range question.

create type content_kind as enum
  ('unit', 'phrase', 'quiz_q', 'placement_q', 'final_q', 'scenario', 'step', 'term');
create type content_status as enum ('draft', 'published', 'archived');

create table content_items (
  id uuid primary key,
  kind content_kind not null,
  parent_id uuid references content_items (id),
  position int not null check (position between 1 and 10000),
  created_at timestamptz not null default now()
);
create index content_items_kind_parent_idx on content_items (kind, parent_id, position);

create table content_versions (
  item_id uuid not null references content_items (id),
  version int not null check (version >= 1),
  status content_status not null,
  body jsonb not null check (jsonb_typeof(body) = 'object' and octet_length(body::text) <= 16384),
  created_at timestamptz not null default now(),
  published_at timestamptz,
  primary key (item_id, version)
);
create unique index content_versions_one_published_idx
  on content_versions (item_id) where status = 'published';
create index content_versions_status_idx on content_versions (status, item_id);

-- Parent kind must match the child kind; kind and parent are fixed once inserted.
create function content_items_guard() returns trigger
  language plpgsql
as $$
declare
  v_parent content_kind;
  v_want content_kind := case new.kind when 'phrase' then 'unit' when 'quiz_q' then 'unit'
                                       when 'step' then 'scenario' end;
begin
  if tg_op = 'UPDATE' and (new.kind <> old.kind or new.parent_id is distinct from old.parent_id
                           or new.id <> old.id) then
    raise exception 'content item kind and parent are immutable' using errcode = '23514';
  end if;
  select kind into v_parent from content_items where id = new.parent_id;
  if v_want is distinct from v_parent then
    raise exception 'parent of a % must be %', new.kind, coalesce(v_want::text, 'none')
      using errcode = '23514';
  end if;
  return new;
end $$;
create trigger content_items_guard before insert or update on content_items
  for each row execute function content_items_guard();

create function content_text_ok(p jsonb, p_key text, p_max int) returns boolean
  language sql immutable
  as $$ select jsonb_typeof(p -> p_key) = 'string'
               and char_length(p ->> p_key) between 1 and p_max $$;

-- FR-21 limits per kind: question text 1–500, 2–6 options of 1–300, correct in range, weight 1–5;
-- step options carry an A-08 grade 0–2.
create function content_body_ok(p_kind content_kind, b jsonb) returns boolean
  language plpgsql immutable
as $$
declare
  n int := case when jsonb_typeof(b -> 'options') = 'array'
                then jsonb_array_length(b -> 'options') else 0 end;
begin
  case p_kind
    when 'unit' then
      return content_text_ok(b, 'title_en', 120) and content_text_ok(b, 'title_ar', 120)
         and content_text_ok(b, 'objectives_ar', 500);
    when 'phrase' then
      return content_text_ok(b, 'en', 300) and content_text_ok(b, 'ar', 300);
    when 'term' then
      return content_text_ok(b, 'term', 100) and content_text_ok(b, 'ar', 200)
         and content_text_ok(b, 'definition', 300);
    when 'scenario' then
      return content_text_ok(b, 'title_en', 120) and b ->> 'level' in ('A2', 'B1', 'B2', 'C1');
    when 'step' then
      return content_text_ok(b, 'prompt', 500) and n between 2 and 6
         and not exists (select 1 from jsonb_array_elements(b -> 'options') o
                         where not content_text_ok(o, 'text', 300)
                            or coalesce(o ->> 'grade', '') not in ('0', '1', '2'));
    else -- quiz_q, placement_q, final_q
      return content_text_ok(b, 'text', 500) and n between 2 and 6
         and not exists (select 1 from jsonb_array_elements(b -> 'options') o
                         where jsonb_typeof(o) <> 'string' or char_length(o #>> '{}') not between 1 and 300)
         and jsonb_typeof(b -> 'correct') = 'number' and (b ->> 'correct') ~ '^[0-9]+$'
         and (b ->> 'correct')::int < n
         and jsonb_typeof(b -> 'weight') = 'number' and b ->> 'weight' in ('1', '2', '3', '4', '5');
  end case;
end $$;

create function content_versions_guard() returns trigger
  language plpgsql
as $$
declare
  v_kind content_kind;
begin
  if tg_op = 'DELETE' then
    if old.status <> 'draft' then
      raise exception 'only draft content versions can be deleted' using errcode = '23514';
    end if;
    return old;
  end if;
  if tg_op = 'INSERT' then
    if new.status = 'archived' then
      raise exception 'a new content version starts as draft or published' using errcode = '23514';
    end if;
    if new.version <> 1 + coalesce((select max(version) from content_versions
                                    where item_id = new.item_id), 0) then
      raise exception 'content versions are numbered 1, 2, 3, …' using errcode = '23514';
    end if;
  else
    if new.item_id <> old.item_id or new.version <> old.version
       or new.created_at <> old.created_at then
      raise exception 'content version identity is immutable' using errcode = '23514';
    end if;
    if old.status <> 'draft' and new.body is distinct from old.body then
      raise exception 'a published or archived body is immutable; add a new version'
        using errcode = '23514';
    end if;
    if new.status <> old.status and not (old.status = 'draft' or
         (old.status = 'published' and new.status = 'archived')) then
      raise exception 'content status % cannot become %', old.status, new.status
        using errcode = '23514';
    end if;
  end if;
  select kind into v_kind from content_items where id = new.item_id;
  if not content_body_ok(v_kind, new.body) then
    raise exception 'content body does not fit kind %', v_kind using errcode = '23514';
  end if;
  if new.status = 'published' and (tg_op = 'INSERT' or old.status = 'draft') then
    new.published_at := now();
  end if;
  return new;
end $$;
create trigger content_versions_guard before insert or update or delete on content_versions
  for each row execute function content_versions_guard();

-- The app role reads content only through these two views, which run with the owner's rights
-- (no RLS is involved, so no policy is added): it never sees a draft and has no write path at all.
-- content_published: the current published version of every item (what listings show).
create view content_published as
  select i.id, i.kind, i.parent_id, i.position, v.version, v.body
  from content_items i join content_versions v on v.item_id = i.id and v.status = 'published';
-- content_released: every published or archived version, to grade an attempt against the exact
-- version it was started with (T-08+), even after a newer version replaced it.
create view content_released as
  select i.id, i.kind, i.parent_id, v.version, v.status, v.body, v.published_at
  from content_items i join content_versions v on v.item_id = i.id and v.status <> 'draft';

grant select on content_items, content_published, content_released to beh_app;
