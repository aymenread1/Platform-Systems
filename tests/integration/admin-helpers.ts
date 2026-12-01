// T-13 / T-14 (FR-04, FR-05, FR-06): shared fixtures of the bank, branch and user admin tests —
// the server with a captured sign-in code, JSON calls with a session cookie, sessions for users the
// tests create, and reads of what was really stored (owner connection, RLS lifted).
import { randomUUID } from 'node:crypto';
import { PRIVACY_VERSION } from '@beh/shared';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../apps/server/src/app.ts';
import { withTenant } from '../../apps/server/src/db/tenant.ts';
import * as h from './helpers.ts';

export const CLOCK = Date.parse('2026-12-01T08:00:00.000Z');

/** The newest code mailed to each address (the mailer is a stub). */
export const mailbox = new Map<string, string>();

export function buildServer(dbs: h.Dbs): Promise<FastifyInstance> {
  return buildApp({
    sql: dbs.db,
    rateLimits: h.UNLIMITED,
    auth: {
      hmacKey: Buffer.alloc(32, 7),
      certKeys: { current: Buffer.alloc(32, 9) },
      mailer: {
        sendOtp: async (to, code) => {
          mailbox.set(to, code);
        },
      },
      now: () => new Date(CLOCK),
    },
  });
}

type Method = 'GET' | 'POST' | 'PUT';

/** One JSON API call; `payload` strings are sent verbatim (malformed JSON tests). */
export function call(
  server: FastifyInstance,
  method: Method,
  url: string,
  token?: string,
  payload?: unknown,
) {
  const headers: Record<string, string> = token ? { cookie: `__Host-sid=${token}` } : {};
  if (payload === undefined) return server.inject({ method, url, headers });
  headers['content-type'] = 'application/json';
  const body = typeof payload === 'string' ? payload : JSON.stringify(payload);
  return server.inject({ method, url, headers, payload: body });
}

/** A session (privacy notice acknowledged) for a user a test created. */
export async function sessionFor(dbs: h.Dbs, id: string, bank: string | null): Promise<string> {
  await h.unrestricted(
    dbs,
    ['privacy_acks'],
    (tx) => tx`insert into privacy_acks (user_id, tenant_id, version)
               values (${id}, ${bank}, ${PRIVACY_VERSION}) on conflict do nothing`,
  );
  return h.insertSession(dbs, { id, bank }, CLOCK);
}

/** A seeded user's session. */
export const seeded = (dbs: h.Dbs, ids: Record<h.UserKey, string>, key: h.UserKey) =>
  h.insertSession(dbs, { id: ids[key], bank: h.USERS[key].bank }, CLOCK);

export interface Bank {
  id: string;
  branch: string;
  admin: string;
  adminToken: string;
}

/**
 * A bank with `seats` seats, one branch, one bank_admin (signed in) and `trainees` active trainees,
 * inserted as the owner (the platform path is tested on its own).
 */
export async function bank(dbs: h.Dbs, seats: number, trainees = 0): Promise<Bank> {
  const id = randomUUID();
  const out = await withTenant(dbs.owner, id, async (tx) => {
    await tx`insert into tenants (id, slug, name_ar, name_en, seat_limit)
             values (${id}, ${`b-${id.slice(0, 8)}`}, 'بنك', 'Bank', ${seats})`;
    const [b] =
      await tx`insert into branches (tenant_id, name) values (${id}, 'الرئيسي') returning id`;
    const [a] = await tx`insert into users (tenant_id, email, full_name, role)
                         values (${id}, ${`admin-${id}@bank.test`}, 'مسؤول', 'bank_admin') returning id`;
    for (let i = 0; i < trainees; i++) {
      await tx`insert into users (tenant_id, email, full_name, role, branch_id)
               values (${id}, ${`t${i}-${id}@bank.test`}, 'متدرب', 'trainee', ${b?.id})`;
    }
    return { branch: String(b?.id), admin: String(a?.id) };
  });
  return { id, ...out, adminToken: await sessionFor(dbs, out.admin, id) };
}

/** Active trainees of a bank as really stored. */
export async function activeTrainees(dbs: h.Dbs, bankId: string): Promise<number> {
  const [r] = await withTenant(
    dbs.owner,
    bankId,
    (tx) => tx`select count(*)::int as n from users where role = 'trainee' and active`,
  );
  return Number(r?.n);
}

/** Audit rows of `action` (owner, RLS lifted), oldest first. */
export function auditRows(dbs: h.Dbs, action: string) {
  return h.unrestricted(
    dbs,
    ['audit_log'],
    (tx) => tx`select tenant_id, actor_id, action, target, meta from audit_log
               where action = ${action} order by id`,
  );
}

/** A valid user body for POST/PUT /admin/users. */
export const userBody = (over: Record<string, unknown> = {}) => ({
  fullName: 'سارة أحمد',
  email: `${randomUUID()}@bank.test`,
  role: 'trainee',
  branchId: null,
  employeeNo: null,
  ...over,
});

/** Lengths for robust BVA around [min, max]: min−1, min, min+1, max−1, max, max+1. */
export const around = (min: number, max: number) => [min - 1, min, min + 1, max - 1, max, max + 1];
