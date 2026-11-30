// T-24 (FR-23, critical): the erasure request. After DELETE no column of any table holds the old
// email, name or employee number (except the certificate's holder_name snapshot, A-05); the verify
// page still shows the certificate valid under the original name; the person cannot sign in and
// their sessions are gone; attempts and results stay (detached); the seat is freed; the user is
// gone from every admin path; nobody else's rows change (fast-check).
import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { ANONYMIZED_NAME, userListSchema } from '@beh/shared';
import fc from 'fast-check';
import type { FastifyInstance } from 'fastify';
import * as a from './admin-helpers.ts';
import * as d from './data-helpers.ts';
import * as h from './helpers.ts';

const dbs = h.openDbs();
let server: FastifyInstance;
let ids: Record<h.UserKey, string>;
let adminToken: string;

before(async () => {
  await h.prepare(dbs);
  await h.ensureContent(dbs);
  server = await a.buildServer(dbs);
});
beforeEach(async () => {
  await h.reset(dbs);
  ids = await h.seed(dbs);
  adminToken = await a.seeded(dbs, ids, 'admin');
});
after(async () => {
  await h.reset(dbs);
  await server.close();
  await dbs.db.end();
  await dbs.owner.end();
});

const needles = (p: d.Person) => [p.email, p.name, p.employeeNo];

test('FR-23: anonymise — no text column of any table keeps the email, name or employee number', async () => {
  const p = await d.fullTrainee(dbs, h.BANK_A, ids.admin);
  const before = await d.scan(dbs, needles(p));
  for (const t of ['users.email', 'users.full_name', 'users.employee_no', 'otp_challenges.email']) {
    assert.ok(
      before.some((x) => x.startsWith(`${t}:`)),
      `seeded ${t}`,
    );
  }
  assert.ok(before.some((x) => x.startsWith('import_rows.')));
  const res = await d.erase(server, p.id, adminToken, p.email);
  assert.equal(res.statusCode, 204, res.body);
  assert.equal(res.body, '');
  assert.deepEqual(await d.scan(dbs, needles(p)), [`certificates.holder_name:${p.name}`]);
});

test('FR-23: anonymise — the user row, what is deleted and what is kept (detached)', async () => {
  const p = await d.fullTrainee(dbs, h.BANK_A, ids.admin);
  assert.equal((await d.erase(server, p.id, adminToken, p.email)).statusCode, 204);
  const [u] = await h.unrestricted(
    dbs,
    ['users'],
    (tx) => tx`select * from users where id = ${p.id}`,
  );
  assert.deepEqual(
    [u?.full_name, u?.email, u?.employee_no, u?.active, u?.role, u?.anonymized_at?.getTime()],
    [ANONYMIZED_NAME, `deleted-${p.id}@invalid`, null, false, 'trainee', a.CLOCK],
  );
  assert.deepEqual(await d.userRows(dbs, p.id), {
    branch_managers: 0,
    certificates: 1,
    final_attempts: 1,
    final_resets: 1,
    placement_attempts: 1,
    privacy_acks: 0,
    quiz_attempts: 1,
    report_results: 2,
    scenario_attempts: 1,
    scenario_runs: 1, // the submitted run its attempt points to; the open one is gone
    sessions: 0,
    unit_completions: 1,
    vocab_boxes: 0,
  });
  assert.equal(await h.countRows(dbs, 'scenario_run_picks'), 0);
  assert.equal(await h.countRows(dbs, 'import_rows'), 0);
  assert.equal(await h.countRows(dbs, 'imports'), 1, 'the preview itself stays (counts only)');
  const rows = await a.auditRows(dbs, 'data.erase');
  assert.deepEqual(
    rows.map((r) => [r.tenant_id, r.actor_id, r.target, r.meta]),
    [[h.BANK_A, ids.admin, `user:${p.id}`, {}]],
  );
});

test('FR-23 / A-05: the verify page still shows the certificate valid under the original name', async () => {
  const p = await d.fullTrainee(dbs, h.BANK_A, ids.admin);
  assert.equal((await d.erase(server, p.id, adminToken, p.email)).statusCode, 204);
  const res = await server.inject({ method: 'GET', url: `/verify/${p.verifyToken}` });
  assert.equal(res.statusCode, 200);
  assert.ok(res.body.includes('الشهادة صالحة'));
  assert.ok(res.body.includes(p.name));
  assert.equal(res.body.includes(ANONYMIZED_NAME), false);
});

test('FR-23: anonymise — the person cannot sign in again and the old session is dead', async () => {
  const p = await d.fullTrainee(dbs, h.BANK_A, ids.admin);
  assert.equal((await d.call(server, 'GET', '/api/v1/me', p.sessionToken)).statusCode, 200);
  assert.equal((await d.erase(server, p.id, adminToken, p.email)).statusCode, 204);
  assert.equal(await h.sessionRow(dbs, p.sessionToken), undefined);
  assert.equal((await d.call(server, 'GET', '/api/v1/me', p.sessionToken)).statusCode, 401);
  a.mailbox.clear();
  for (const email of [p.email, `deleted-${p.id}@invalid`, h.USERS.trainee.email]) {
    const res = await server.inject({
      method: 'POST',
      url: '/api/v1/auth/otp/request',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ email }),
      remoteAddress: '203.0.113.77',
    });
    assert.ok([202, 422].includes(res.statusCode), `${email}: ${res.statusCode}`);
  }
  await new Promise((r) => setImmediate(r));
  // the control (a live trainee) gets a code; neither address of the erased person does
  assert.deepEqual([...a.mailbox.keys()], [h.USERS.trainee.email]);
});

test('FR-23: anonymise — attempts stay for the figures; the person leaves every named report', async () => {
  const p = await d.fullTrainee(dbs, h.BANK_A, ids.admin);
  const rowsBefore = await d.userRows(dbs, p.id);
  const list = async () => {
    const res = await d.call(server, 'GET', '/api/v1/reports/trainees', adminToken);
    assert.equal(res.statusCode, 200, res.body);
    return res.body;
  };
  assert.ok((await list()).includes(p.name));
  assert.equal((await d.erase(server, p.id, adminToken, p.email)).statusCode, 204);
  const after = await d.userRows(dbs, p.id);
  for (const t of ['quiz_attempts', 'scenario_attempts', 'placement_attempts', 'final_attempts']) {
    assert.equal(after[t], rowsBefore[t], t);
  }
  const body = await list();
  assert.equal(body.includes(p.name) || body.includes(ANONYMIZED_NAME), false);
});

test('FR-23 / FR-06: anonymising a trainee frees their seat; the user is gone from admin paths', async () => {
  const bank = await a.bank(dbs, 1);
  const p = await d.fullTrainee(dbs, bank.id, bank.admin);
  const add = () =>
    a.call(
      server,
      'POST',
      '/api/v1/admin/users',
      bank.adminToken,
      a.userBody({ branchId: bank.branch }),
    );
  assert.equal((await add()).statusCode, 409, 'the bank is full');
  assert.equal((await d.erase(server, p.id, bank.adminToken, p.email)).statusCode, 204);
  assert.equal(await a.activeTrainees(dbs, bank.id), 0);
  const list = userListSchema.parse(
    (await a.call(server, 'GET', '/api/v1/admin/users', bank.adminToken)).json(),
  );
  assert.deepEqual(list.seats, { used: 0, limit: 1 });
  assert.equal(
    list.items.some((u) => u.id === p.id),
    false,
  );
  for (const [method, url, body] of [
    ['GET', d.urlUser(p.id), undefined],
    ['PUT', d.urlUser(p.id), a.userBody({ branchId: bank.branch })],
    ['POST', `${d.urlUser(p.id)}/enable`, undefined],
    ['POST', `${d.urlUser(p.id)}/disable`, undefined],
    ['GET', `${d.urlUser(p.id)}/final`, undefined],
    ['POST', `${d.urlUser(p.id)}/final-reset`, undefined],
    ['GET', d.urlExport(p.id), undefined],
  ] as const) {
    const res = await d.call(server, method, url, bank.adminToken, body);
    assert.equal(res.statusCode, 404, `${method} ${url}`);
  }
  assert.equal((await add()).statusCode, 201, 'the freed seat is usable');
});

test('FR-23 / FR-19: the retained certificate can still be revoked after erasure (e.g. fraud found later)', async () => {
  const p = await d.fullTrainee(dbs, h.BANK_A, ids.admin);
  const [cert] = await h.unrestricted(
    dbs,
    ['certificates'],
    (tx) => tx`select id from certificates where user_id = ${p.id}`,
  );
  assert.equal((await d.erase(server, p.id, adminToken, p.email)).statusCode, 204);
  const url = `/api/v1/admin/certificates/${cert?.id}/revoke`;
  const res = await d.call(server, 'POST', url, adminToken, { reason: 'صدرت بالخطأ' });
  assert.equal(res.statusCode, 200, res.body);
  const page = await server.inject({ method: 'GET', url: `/verify/${p.verifyToken}` });
  assert.ok(page.body.includes('ملغاة'));
});

test('FR-23: property — anonymising one person never changes another person’s rows (fast-check)', async () => {
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 0, max: 2 }), async (victim) => {
      const people = [
        await d.fullTrainee(dbs, h.BANK_A, ids.admin),
        await d.fullTrainee(dbs, h.BANK_A, ids.admin),
        await d.fullTrainee(dbs, h.BANK_B, ids.adminB),
      ];
      const v = people[victim] as d.Person;
      const others = people.filter((p) => p !== v);
      const before = await Promise.all(others.map((o) => d.userRows(dbs, o.id)));
      const token = v.bank === h.BANK_A ? adminToken : await a.seeded(dbs, ids, 'adminB');
      assert.equal((await d.erase(server, v.id, token, v.email)).statusCode, 204);
      assert.deepEqual(await Promise.all(others.map((o) => d.userRows(dbs, o.id))), before);
      const hits = await d.scan(dbs, others.flatMap(needles));
      for (const o of others) assert.ok(hits.includes(`users.email:${o.email}`), o.email);
    }),
    { numRuns: 4 },
  );
});
