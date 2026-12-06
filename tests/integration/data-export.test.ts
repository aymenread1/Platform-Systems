// T-24 (FR-23, critical): the access request. A trainee with a row in every personal-data table →
// every category in the export (and a schema check that no table with a user_id column is left
// out), the file headers, the audit row (ids only), nothing secret (verify token or its hash),
// a fast-check property that no other person's data ever appears, the cap, and the negatives:
// roles 403 (platform_admin too, A-04), another bank / unknown / malformed / anonymised → 404.
import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { type DataExport, dataExportSchema } from '@beh/shared';
import fc from 'fast-check';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { withTenant } from '../../apps/server/src/db/tenant.ts';
import { exportUser } from '../../apps/server/src/modules/data-requests/service.ts';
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

async function exported(id: string, token = adminToken): Promise<DataExport> {
  const res = await d.call(server, 'GET', d.urlExport(id), token);
  assert.equal(res.statusCode, 200, res.body);
  return dataExportSchema.parse(JSON.parse(res.body));
}

test('FR-23: export — every category of a fully seeded trainee is present with their values', async () => {
  const p = await d.fullTrainee(dbs, h.BANK_A, ids.admin);
  const x = await exported(p.id);
  assert.deepEqual(
    [x.subject.id, x.subject.fullName, x.subject.email, x.subject.employeeNo, x.subject.role],
    [p.id, p.name, p.email, p.employeeNo, 'trainee'],
  );
  assert.equal(x.subject.branch?.name, 'الفرع');
  const counts = Object.fromEntries(
    Object.entries(x).flatMap(([k, v]) => (Array.isArray(v) ? [[k, v.length]] : [])),
  );
  assert.deepEqual(counts, {
    privacyAcks: 1,
    placementAttempts: 1,
    quizAttempts: 1,
    unitCompletions: 1,
    vocabBoxes: 1,
    scenarioAttempts: 1,
    scenarioRuns: 2,
    finalAttempts: 1,
    finalResets: 1,
    reportResults: 2,
    managedBranches: 0,
    importRows: 1,
    sessions: 1,
    signInCodes: 1,
    auditEvents: 1,
    auditAbout: 0,
    truncated: 0,
  });
  assert.equal(x.placementAttempts[0]?.level, 'B1');
  assert.equal(x.finalAttempts[0]?.questionIds.length, 4);
  assert.deepEqual(x.finalAttempts[0]?.answers, [0, 1, 0, 1]);
  assert.equal(x.scenarioAttempts[0]?.runId !== null, true);
  assert.equal((x.scenarioRuns[0]?.picks as unknown[] | undefined)?.length, 1);
  assert.deepEqual([x.certificate?.holderName, x.certificate?.level], [p.name, 'B2']);
  assert.match(x.certificate?.serial ?? '', /^IC-BE-\d{4}-\d{6}$/);
  assert.deepEqual([x.importRows[0]?.employeeNo, x.importRows[0]?.rowNo], [p.employeeNo, 2]);
  assert.deepEqual([x.signInCodes[0]?.requestedIp, x.auditEvents[0]?.ip], [p.ip, p.ip]);
  assert.equal(x.auditEvents[0]?.action, 'auth.login.success');
  assert.match(x.sessions[0]?.createdAt ?? '', /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
});

test('FR-23: export — no table with a user_id column is left out of the export (schema guard)', async () => {
  const rows = await dbs.owner`select table_name as t from information_schema.columns
                               where table_schema = 'public' and column_name = 'user_id'`;
  const covered = new Map([
    ['privacy_acks', 'privacyAcks'],
    ['placement_attempts', 'placementAttempts'],
    ['quiz_attempts', 'quizAttempts'],
    ['unit_completions', 'unitCompletions'],
    ['vocab_boxes', 'vocabBoxes'],
    ['scenario_attempts', 'scenarioAttempts'],
    ['scenario_runs', 'scenarioRuns'],
    ['final_attempts', 'finalAttempts'],
    ['final_resets', 'finalResets'],
    ['report_results', 'reportResults'],
    ['certificates', 'certificate'],
    ['branch_managers', 'managedBranches'],
    ['sessions', 'sessions'],
  ]);
  const keys = Object.keys(dataExportSchema.shape);
  for (const r of rows) {
    const key = covered.get(String(r.t));
    assert.ok(key, `table ${r.t} holds user rows but is not mapped to the export`);
    assert.ok(keys.includes(key), key);
  }
});

test('FR-23: export — headers (attachment, JSON, no-store) and one data.export audit row, ids only', async () => {
  const p = await d.fullTrainee(dbs, h.BANK_A, ids.admin);
  const res = await d.call(server, 'GET', d.urlExport(p.id), adminToken);
  assert.equal(res.statusCode, 200);
  assert.equal(
    res.headers['content-disposition'],
    `attachment; filename="data-export-${p.id}.json"`,
  );
  assert.equal(res.headers['content-type'], 'application/json; charset=utf-8');
  assert.equal(res.headers['cache-control'], 'no-store');
  const rows = await a.auditRows(dbs, 'data.export');
  assert.deepEqual(
    rows.map((r) => [r.tenant_id, r.actor_id, r.target, r.meta]),
    [[h.BANK_A, ids.admin, `user:${p.id}`, {}]],
  );
  // nothing that would let the reader forge or re-derive the verify link
  assert.equal(res.body.includes(p.verifyToken), false);
  assert.equal(res.body.includes(h.sha256(p.verifyToken).toString('hex')), false);
  assert.equal(/verify|token|code_hash|codeHash/i.test(res.body), false);
});

test('FR-23: export — audit events about the person: action, target, time, meta; never the actor or IP', async () => {
  const p = await d.fullTrainee(dbs, h.BANK_A, ids.admin);
  const other = await d.fullTrainee(dbs, h.BANK_A, ids.admin);
  const [cert] = await h.unrestricted(
    dbs,
    ['certificates'],
    (tx) => tx`select id from certificates where user_id = ${p.id}`,
  );
  await h.unrestricted(dbs, ['audit_log'], async (tx) => {
    for (const [target, action, meta] of [
      [`user:${p.id}`, 'user.update', { fields: 'fullName' }],
      [`certificate:${cert?.id}`, 'certificate.revoke', {}],
      [`user:${other.id}`, 'user.disable', {}],
    ] as const) {
      await tx`insert into audit_log (tenant_id, actor_id, action, target, ip, meta)
               values (${h.BANK_A}, ${ids.admin}, ${action}, ${target}, '203.0.113.250', ${tx.json(meta)})`;
    }
  });
  const res = await d.call(server, 'GET', d.urlExport(p.id), adminToken);
  const x = dataExportSchema.parse(JSON.parse(res.body));
  assert.deepEqual(
    x.auditAbout.map((e) => [e.action, e.target, e.meta]),
    [
      ['user.update', `user:${p.id}`, { fields: 'fullName' }],
      ['certificate.revoke', `certificate:${cert?.id}`, {}],
    ],
  );
  for (const secret of [ids.admin, '203.0.113.250', other.id]) {
    assert.equal(res.body.includes(secret), false, secret);
  }
});

test('FR-23: export — a manager and a bank admin can be exported too (their branches, their audit)', async () => {
  const [b] = await withTenant(dbs.owner, h.BANK_A, (tx) => tx`select id from branches limit 1`);
  await withTenant(
    dbs.owner,
    h.BANK_A,
    (tx) => tx`insert into branch_managers (user_id, branch_id, tenant_id)
               values (${ids.manager}, ${b?.id}, ${h.BANK_A})`,
  );
  const m = await exported(ids.manager);
  assert.deepEqual(m.managedBranches, [{ id: String(b?.id), name: 'الفرع' }]);
  const self = await exported(ids.admin);
  assert.equal(self.subject.role, 'bank_admin');
  // the admin's own earlier export is one of their audit events
  assert.equal(
    self.auditEvents.some((e) => e.action === 'data.export'),
    true,
  );
});

test('FR-23: property — an export never contains another person’s data (fast-check)', async () => {
  const target = await d.fullTrainee(dbs, h.BANK_A, ids.admin);
  const pool = [
    await d.fullTrainee(dbs, h.BANK_A, ids.admin),
    await d.fullTrainee(dbs, h.BANK_A, ids.admin),
    await d.fullTrainee(dbs, h.BANK_B, ids.adminB),
  ];
  await fc.assert(
    fc.asyncProperty(fc.subarray(pool, { minLength: 1 }), fc.boolean(), async (others, swap) => {
      // either export the target (others must be absent) or one of the others (target absent)
      const subject = swap ? (others[0] as d.Person) : target;
      const rest = [target, ...pool].filter((p) => p.id !== subject.id);
      if (subject.bank !== h.BANK_A) return; // bank B people are only ever "others" here
      const body = JSON.stringify(await exported(subject.id));
      for (const o of rest) {
        for (const v of [o.id, o.email, o.name, o.employeeNo, `"${o.ip}"`]) {
          assert.equal(body.toLowerCase().includes(v.toLowerCase()), false, `${v} leaked`);
        }
      }
      const their = await d.userRows(dbs, rest[0]?.id ?? '');
      assert.ok(
        Object.values(their).some((n) => n > 0),
        'the other person really has rows',
      );
    }),
    { numRuns: 12 },
  );
});

test('FR-23: cap — a list longer than the cap keeps its newest rows and is named in truncated', async () => {
  const p = await d.fullTrainee(dbs, h.BANK_A, ids.admin);
  await h.unrestricted(dbs, ['audit_log'], async (tx) => {
    for (const ip of ['192.0.2.1', '192.0.2.2']) {
      await tx`insert into audit_log (tenant_id, actor_id, action, ip)
               values (${h.BANK_A}, ${p.id}, 'auth.logout', ${ip})`;
      // two events about p by the admin (each export below adds one more: data.export)
      await tx`insert into audit_log (tenant_id, actor_id, action, target)
               values (${h.BANK_A}, ${ids.admin}, 'user.update', ${`user:${p.id}`})`;
    }
  });
  const session = h.sha256(adminToken);
  const req = {
    server: { sessionDeps: { now: () => new Date(a.CLOCK) } },
    session: { id: session, userId: ids.admin, tenantId: h.BANK_A, role: 'bank_admin' },
    ip: '203.0.113.1',
  } as unknown as FastifyRequest;
  for (const [cap, cut, newestIp] of [
    [1, ['scenarioRuns', 'reportResults', 'auditEvents', 'auditAbout'], '192.0.2.2'],
    [2, ['auditEvents', 'auditAbout'], '192.0.2.2'],
    [3, ['auditAbout'], '192.0.2.2'],
  ] as const) {
    const x = await withTenant(dbs.db, h.BANK_A, (tx) => exportUser(tx, req, p.id, cap));
    assert.deepEqual(x.truncated, cut, `cap ${cap}`);
    assert.equal(x.auditEvents.length, Math.min(cap, 3));
    assert.equal(x.auditEvents.at(-1)?.ip, newestIp, 'the newest rows are kept');
    assert.equal(x.auditAbout.length, cap);
    assert.equal(x.auditAbout.at(-1)?.action, cap === 1 ? 'user.update' : 'data.export');
  }
});

test('FR-23: export — trainee, manager, platform_admin → 403 (A-04); no session → 401', async () => {
  const p = await d.fullTrainee(dbs, h.BANK_A, ids.admin);
  for (const key of ['trainee', 'manager', 'platform'] as const) {
    const res = await d.call(server, 'GET', d.urlExport(p.id), await a.seeded(dbs, ids, key));
    assert.equal(res.statusCode, 403, key);
    assert.equal(res.body.includes(p.email), false);
  }
  assert.equal((await d.call(server, 'GET', d.urlExport(p.id))).statusCode, 401);
  assert.equal((await a.auditRows(dbs, 'data.export')).length, 0);
});

test('FR-23: export — other bank, unknown, malformed or injected id → the same 404', async () => {
  const p = await d.fullTrainee(dbs, h.BANK_A, ids.admin);
  const tokenB = await a.seeded(dbs, ids, 'adminB');
  const bodies = new Set<string>();
  for (const [id, token] of [
    [p.id, tokenB],
    [ids.traineeB, adminToken],
    ['00000000-0000-4000-8000-000000000000', adminToken],
    ['not-a-uuid', adminToken],
    [encodeURIComponent("' or '1'='1"), adminToken],
    [encodeURIComponent(`${p.id}' or true--`), adminToken],
  ] as const) {
    const res = await d.call(server, 'GET', d.urlExport(id), token);
    assert.equal(res.statusCode, 404, id);
    bodies.add(res.body);
  }
  assert.equal(bodies.size, 1);
  assert.equal((await a.auditRows(dbs, 'data.export')).length, 0);
});

test('FR-23: export — an anonymised trainee → 404 (nothing is held about a person any more)', async () => {
  const p = await d.fullTrainee(dbs, h.BANK_A, ids.admin);
  assert.equal((await d.erase(server, p.id, adminToken, p.email)).statusCode, 204);
  assert.equal((await d.call(server, 'GET', d.urlExport(p.id), adminToken)).statusCode, 404);
});
