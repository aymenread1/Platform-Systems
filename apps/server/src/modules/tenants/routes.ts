import {
  type Tenant,
  tenantCreateSchema,
  tenantListSchema,
  tenantSchema,
  tenantUpdateSchema,
  uuidSchema,
} from '@beh/shared';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Sql } from 'postgres';
import { sendProblem } from '../../problem.ts';
import { clientKey } from '../auth/service.ts';
import { currentSession, NotFoundError, requireRole } from '../auth/session.ts';
import * as repo from './repo.ts';

const toTenant = (r: repo.TenantRow): Tenant => ({
  id: r.id,
  slug: r.slug,
  nameAr: r.name_ar,
  nameEn: r.name_en,
  seatLimit: r.seat_limit,
  active: r.active,
  createdAt: r.created_at.toISOString(),
  seatsUsed: r.seats_used,
});

const actor = (req: FastifyRequest): repo.Actor => ({
  session: currentSession(req).id,
  now: req.server.sessionDeps.now(),
  ip: clientKey(req.ip),
});

/** The bank by id as listed; a malformed or unknown id is 404. O(b). */
async function find(sql: Sql, req: FastifyRequest, id: string): Promise<Tenant> {
  const row = (await repo.list(sql, actor(req))).find((t) => t.id === id);
  if (!row) throw new NotFoundError();
  return tenantSchema.parse(toTenant(row));
}

function idOf(req: FastifyRequest): string {
  const id = uuidSchema.safeParse((req.params as { id?: unknown }).id);
  if (!id.success) throw new NotFoundError();
  return id.data;
}

/**
 * FR-04, platform_admin only (the database checks the session again):
 * GET  /api/v1/platform/tenants — every bank with seats in use.
 * POST /api/v1/platform/tenants {nameAr, nameEn, slug, adminEmail, seatLimit} — 201 the bank, with
 *   its first bank_admin; 409 SLUG_TAKEN / EMAIL_TAKEN (never says which bank holds the email).
 * PUT  /api/v1/platform/tenants/:id {nameAr, nameEn, seatLimit} — 409 SEATS_BELOW_USAGE.
 * POST /api/v1/platform/tenants/:id/disable | /enable — a disabled bank cannot sign in and its
 *   sessions end at once; its data stays. 422 bad body · 404 unknown id.
 */
export function registerTenants(app: FastifyInstance, deps: { sql: Sql }): void {
  const guard = { preHandler: requireRole('platform_admin'), bodyLimit: 4096 };
  const { sql } = deps;

  app.get('/api/v1/platform/tenants', guard, async (req) => {
    const rows = await repo.list(sql, actor(req));
    return tenantListSchema.parse({ items: rows.map(toTenant) });
  });

  app.post('/api/v1/platform/tenants', guard, async (req, reply) => {
    const body = tenantCreateSchema.safeParse(req.body);
    if (!body.success) return sendProblem(reply, 422);
    const id = await repo.create(sql, actor(req), body.data);
    return reply.code(201).send(await find(sql, req, id));
  });

  app.put('/api/v1/platform/tenants/:id', guard, async (req, reply) => {
    const id = idOf(req);
    const body = tenantUpdateSchema.safeParse(req.body);
    if (!body.success) return sendProblem(reply, 422);
    if (!(await repo.update(sql, actor(req), id, body.data))) throw new NotFoundError();
    return find(sql, req, id);
  });

  for (const [path, active] of [
    ['disable', false],
    ['enable', true],
  ] as const) {
    app.post(`/api/v1/platform/tenants/:id/${path}`, guard, async (req) => {
      const id = idOf(req);
      if (!(await repo.setActive(sql, actor(req), id, active))) throw new NotFoundError();
      return find(sql, req, id);
    });
  }
}
