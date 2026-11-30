// T-07 / FR-24 (medium): the content seed is idempotent and complete; the app role can only read
// content, and never sees drafts.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { CONTENT_KINDS } from '@beh/shared';
import type { Sql } from 'postgres';
import { contentId, readSeed, seedContent } from '../../apps/server/src/db/content-seed.ts';
import { EXPECTED, VALID } from '../unit/content-fixtures.ts';
import * as h from './helpers.ts';

const dbs = h.openDbs();
const { db, owner } = dbs;

before(() => h.prepare(dbs));
after(async () => {
  await h.ensureContent(dbs);
  await db.end();
  await owner.end();
});

const dump = async (sql: Sql) => ({
  items: await sql`select * from content_items order by id`,
  versions: await sql`select * from content_versions order by item_id, version`,
});

test('FR-24: seeding twice gives identical rows (full table dumps) and adds nothing the 2nd time', async () => {
  // Attempts, completions (T-09), vocabulary boxes and simulator attempts (T-10, T-11) reference
  // content items, so they go too (test database only).
  await owner`truncate content_versions, content_items, quiz_attempts, unit_completions,
                       vocab_boxes, scenario_attempts, scenario_run_picks, scenario_runs`;
  const items = await readSeed();
  assert.equal(await seedContent(owner, items), items.length);
  const first = await dump(owner);
  assert.equal(await seedContent(owner, items), 0);
  assert.deepEqual(await dump(owner), first);
  assert.equal(first.items.length, items.length);
  assert.equal(first.versions.length, items.length);
  assert.ok(
    first.versions.every((v) => v.version === 1 && v.status === 'published' && v.published_at),
  );
  assert.equal(await h.ensureContent(dbs), 0, 'the shared helper is a no-op now');
});

test('FR-24: counts by kind in the database — 10 units, 4 scenarios with 4 steps each', async () => {
  await h.ensureContent(dbs);
  const rows = await db`select kind::text, count(*)::int as n from content_published group by kind`;
  const counts = Object.fromEntries(CONTENT_KINDS.map((k) => [k, 0]));
  for (const r of rows) counts[String(r.kind)] = Number(r.n);
  assert.deepEqual(counts, EXPECTED);
  const per = await db`select count(*)::int as n from content_items s
    join content_items st on st.parent_id = s.id where s.kind = 'scenario' group by s.id`;
  assert.deepEqual(
    per.map((r) => r.n),
    [4, 4, 4, 4],
  );
  const [fx] = await db`select body from content_published where id = ${contentId('scenario:fx')}`;
  assert.equal(fx?.body.slug, 'fx');
});

test('FR-24: re-seeding leaves a later editor version alone', async () => {
  await h.ensureContent(dbs);
  const id = contentId('unit:1');
  const draft = { ...VALID.unit, title_en: 'Edited' };
  await owner`insert into content_versions (item_id, version, status, body)
              values (${id}, 2, 'draft', ${owner.json(draft)})`;
  try {
    assert.equal(await h.ensureContent(dbs), 0);
    const rows =
      await owner`select version, status from content_versions where item_id = ${id} order by version`;
    assert.deepEqual(
      rows.map((r) => [r.version, r.status]),
      [
        [1, 'published'],
        [2, 'draft'],
      ],
    );
  } finally {
    await owner`delete from content_versions where item_id = ${id} and version = 2`;
  }
});

test('FR-21: the app role holds only SELECT on content_items and the two views, none on versions', async () => {
  const grants = await owner`select table_name::text, privilege_type::text
    from information_schema.role_table_grants
    where grantee = 'beh_app' and table_name like 'content%'
    order by 1, 2`;
  assert.deepEqual(
    grants.map((g) => `${g.table_name}:${g.privilege_type}`),
    ['content_items:SELECT', 'content_published:SELECT', 'content_released:SELECT'],
  );
});

test('FR-21: negative — every write (and any direct read of versions) by the app role is refused', async () => {
  await h.ensureContent(dbs);
  const id = contentId('unit:1');
  const body = db.json(VALID.unit);
  const writes: Array<[string, () => Promise<unknown>]> = [
    [
      'insert item',
      () =>
        db`insert into content_items (id, kind, position) values (gen_random_uuid(), 'unit', 99)`,
    ],
    ['update item', () => db`update content_items set position = 2 where id = ${id}`],
    ['delete item', () => db`delete from content_items where id = ${id}`],
    [
      'insert version',
      () =>
        db`insert into content_versions (item_id, version, status, body) values (${id}, 2, 'draft', ${body})`,
    ],
    ['update version', () => db`update content_versions set body = ${body} where item_id = ${id}`],
    ['delete version', () => db`delete from content_versions where item_id = ${id}`],
    ['truncate', () => db`truncate content_versions`],
    ['read versions directly', () => db`select body from content_versions limit 1`],
  ];
  for (const [name, write] of writes) {
    await assert.rejects(write(), { code: '42501' }, name);
  }
  for (const view of ['content_published', 'content_released']) {
    await assert.rejects(
      db`update ${db(view)} set body = ${body} where id = ${id}`,
      /permission denied|cannot update view/,
      view,
    );
  }
  const [row] = await owner`select count(*)::int as n from content_versions where item_id = ${id}`;
  assert.equal(row?.n, 1, 'nothing changed');
});

/** Test-only cleanup of a scratch item: the owner lifts the delete guard inside one transaction. */
async function purge(id: string) {
  await owner.begin(async (tx) => {
    await tx`alter table content_versions disable trigger content_versions_guard`;
    await tx`delete from content_versions where item_id = ${id}`;
    await tx`delete from content_items where id = ${id}`;
    await tx`alter table content_versions enable trigger content_versions_guard`;
  });
}

const addVersion = (id: string, version: number, status: string, term: string) =>
  owner`insert into content_versions (item_id, version, status, body)
        values (${id}, ${version}, ${status}, ${owner.json({ ...VALID.term, term })})`;

test('FR-21: the app role reads published and archived versions but never a draft', async () => {
  const id = contentId('test:visibility');
  await owner`insert into content_items (id, kind, position) values (${id}, 'term', 999)`;
  try {
    await addVersion(id, 1, 'published', 'v1');
    await owner`update content_versions set status = 'archived' where item_id = ${id}`;
    await addVersion(id, 2, 'published', 'v2');
    await addVersion(id, 3, 'draft', 'v3');
    const seen = await db`select version, status::text, body ->> 'term' as term
                          from content_released where id = ${id} order by version`;
    assert.deepEqual(
      seen.map((r) => [r.version, r.status, r.term]),
      [
        [1, 'archived', 'v1'],
        [2, 'published', 'v2'],
      ],
    );
    const pub = await db`select version from content_published where id = ${id}`;
    assert.deepEqual(
      pub.map((r) => r.version),
      [2],
    );
    const [n] = await db`select count(*)::int as n from content_released where status = 'draft'`;
    assert.equal(n?.n, 0, 'no draft of any item is visible to the app');
  } finally {
    await purge(id);
  }
});
