import { userInputSchema, userListSchema, userQuerySchema, uuidSchema } from '@beh/shared';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { sendProblem } from '../../problem.ts';
import {
  currentSession,
  inTenant,
  loadInTenant,
  NotFoundError,
  requireRole,
} from '../auth/session.ts';
import * as repo from './repo.ts';
import * as service from './service.ts';

function idOf(req: FastifyRequest): string {
  const id = uuidSchema.safeParse((req.params as { id?: unknown }).id);
  if (!id.success) throw new NotFoundError();
  return id.data;
}

/**
 * FR-06, bank_admin of the session's bank only (another bank's id → 404, same body as unknown):
 * GET  /api/v1/admin/users?q&branch&role&active&offset&limit — a page (≤ 100) and the seats.
 * GET  /api/v1/admin/users/:id
 * POST /api/v1/admin/users {fullName, email, role, branchId?, employeeNo?} — 201.
 * PUT  /api/v1/admin/users/:id (same body) — full replacement of the editable fields.
 * POST /api/v1/admin/users/:id/disable | /enable — disable ends the user's sessions at once.
 * 422 bad body (role platform_admin, a tenant field, a trainee without branch, a branch that is not
 * active here) · 409 SEATS_FULL / EMAIL_TAKEN (whatever bank holds it) / LAST_ADMIN.
 */
export function registerUsers(app: FastifyInstance): void {
  const guard = { preHandler: requireRole('bank_admin'), bodyLimit: 4096 };

  const search = { ...guard, config: { rateLimit: 'userSearch' as const } };
  app.get('/api/v1/admin/users', search, async (req, reply) => {
    const q = userQuerySchema.safeParse(req.query);
    if (!q.success) return sendProblem(reply, 422);
    const out = await inTenant(req, async (tx) => {
      const { rows, total } = await repo.list(tx, q.data);
      return { items: rows.map(service.toUser), total, seats: await repo.seats(tx) };
    });
    return userListSchema.parse({ ...out, offset: q.data.offset, limit: q.data.limit });
  });

  app.get('/api/v1/admin/users/:id', guard, async (req) =>
    service.toUser(await loadInTenant(req, idOf(req), repo.get)),
  );

  app.post('/api/v1/admin/users', guard, async (req, reply) => {
    const body = userInputSchema.safeParse(req.body);
    if (!body.success) return sendProblem(reply, 422);
    const tenantId = currentSession(req).tenantId as string;
    const user = await inTenant(req, (tx) => service.create(tx, req, tenantId, body.data));
    return user ? reply.code(201).send(user) : sendProblem(reply, 422);
  });

  app.put('/api/v1/admin/users/:id', guard, async (req, reply) => {
    const id = idOf(req);
    const body = userInputSchema.safeParse(req.body);
    if (!body.success) return sendProblem(reply, 422);
    const user = await inTenant(req, (tx) => service.update(tx, req, id, body.data));
    return user ?? sendProblem(reply, 422);
  });

  for (const [path, active] of [
    ['disable', false],
    ['enable', true],
  ] as const) {
    app.post(`/api/v1/admin/users/:id/${path}`, guard, async (req) => {
      const id = idOf(req);
      return inTenant(req, (tx) => service.setActive(tx, req, id, active));
    });
  }
}
