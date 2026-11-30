import {
  type Branch,
  branchInputSchema,
  branchListSchema,
  branchManagersSchema,
  branchSchema,
  uuidSchema,
} from '@beh/shared';
import type { FastifyInstance, FastifyRequest, RouteShorthandOptions } from 'fastify';
import type { TransactionSql } from 'postgres';
import { sendProblem } from '../../problem.ts';
import { audit } from '../audit/service.ts';
import { currentSession, inTenant, NotFoundError, requireRole } from '../auth/session.ts';
import * as users from '../users/repo.ts';
import * as repo from './repo.ts';

function idOf(req: FastifyRequest): string {
  const id = uuidSchema.safeParse((req.params as { id?: unknown }).id);
  if (!id.success) throw new NotFoundError();
  return id.data;
}

/** The active branch after a write, from the same transaction. */
async function reload(tx: TransactionSql, id: string): Promise<Branch> {
  const b = (await repo.listActive(tx)).find((x) => x.id === id);
  if (!b) throw new NotFoundError();
  return branchSchema.parse(b);
}

/**
 * FR-05, bank_admin of the session's bank only:
 * GET  /api/v1/admin/branches — active branches with trainees and managers.
 * POST /api/v1/admin/branches {name, code?} — 201 · 409 BRANCH_NAME_TAKEN (archived names count).
 * PUT  /api/v1/admin/branches/:id {name, code?} — 404 unknown, other bank's or archived.
 * POST /api/v1/admin/branches/:id/archive — never deletes (decision: always archive, so reports
 *   keep every branch); hidden from lists and from new assignments afterwards.
 * PUT  /api/v1/admin/branches/:id/managers {userIds} — replaces the managers; each id must be an
 *   active manager of this bank (422 otherwise).
 */
export function registerBranches(app: FastifyInstance): void {
  const guard = { preHandler: requireRole('bank_admin'), bodyLimit: 8192 };
  const target = (id: string) => `branch:${id}`;

  app.get('/api/v1/admin/branches', guard, async (req) =>
    branchListSchema.parse({ items: await inTenant(req, repo.listActive) }),
  );

  app.post('/api/v1/admin/branches', guard, async (req, reply) => {
    const body = branchInputSchema.safeParse(req.body);
    if (!body.success) return sendProblem(reply, 422);
    const tenantId = currentSession(req).tenantId as string;
    const out = await inTenant(req, async (tx) => {
      const id = await repo.insert(tx, tenantId, body.data);
      await audit(tx, req, { action: 'branch.create', target: target(id) });
      return reload(tx, id);
    });
    return reply.code(201).send(out);
  });

  app.put('/api/v1/admin/branches/:id', guard, async (req, reply) => {
    const id = idOf(req);
    const body = branchInputSchema.safeParse(req.body);
    if (!body.success) return sendProblem(reply, 422);
    return inTenant(req, async (tx) => {
      if (!(await repo.update(tx, id, body.data))) throw new NotFoundError();
      await audit(tx, req, { action: 'branch.update', target: target(id) });
      return reload(tx, id);
    });
  });

  app.post('/api/v1/admin/branches/:id/archive', guard, async (req, reply) => {
    const id = idOf(req);
    await inTenant(req, async (tx) => {
      if (!(await repo.archive(tx, id, req.server.sessionDeps.now()))) throw new NotFoundError();
      await audit(tx, req, { action: 'branch.archive', target: target(id) });
    });
    return reply.code(204).send();
  });

  registerManagers(app, guard);
}

/** PUT /api/v1/admin/branches/:id/managers (see registerBranches). */
function registerManagers(app: FastifyInstance, guard: RouteShorthandOptions): void {
  const target = (id: string) => `branch:${id}`;
  app.put('/api/v1/admin/branches/:id/managers', guard, async (req, reply) => {
    const id = idOf(req);
    const body = branchManagersSchema.safeParse(req.body);
    if (!body.success) return sendProblem(reply, 422);
    const ids = body.data.userIds;
    const tenantId = currentSession(req).tenantId as string;
    const out = await inTenant(req, async (tx) => {
      // Locked like every user write of the bank, so a concurrent demotion or disable either runs
      // first (and the id is refused here) or after (and removes the new row).
      await users.lockBank(tx);
      if (!(await repo.isActive(tx, id))) throw new NotFoundError();
      if ((await repo.countManagers(tx, ids)) !== ids.length) return null;
      await repo.setManagers(tx, tenantId, id, ids);
      await audit(tx, req, {
        action: 'branch.managers',
        target: target(id),
        meta: { managers: ids.length },
      });
      return reload(tx, id);
    });
    return out ?? sendProblem(reply, 422);
  });
}
