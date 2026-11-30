import {
  CONTENT_BODY_LIMIT,
  type ContentKind,
  contentCreateSchema,
  contentKindSchema,
  contentListQuerySchema,
  contentListSchema,
  contentPublishSchema,
  contentReorderSchema,
  contentSaveSchema,
  uuidSchema,
} from '@beh/shared';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { sendProblem } from '../../problem.ts';
import { clientKey } from '../auth/service.ts';
import { currentSession, NotFoundError, requireRole } from '../auth/session.ts';
import * as repo from './repo.ts';
import * as service from './service.ts';

const actor = (req: FastifyRequest): repo.Actor => ({
  session: currentSession(req).id,
  now: req.server.sessionDeps.now(),
  ip: clientKey(req.ip),
});

/** The :kind segment; an unknown kind is 404 like any unknown path. */
function kindOf(req: FastifyRequest): ContentKind {
  const kind = contentKindSchema.safeParse((req.params as { kind?: unknown }).kind);
  if (!kind.success) throw new NotFoundError();
  return kind.data;
}

function idOf(req: FastifyRequest): string {
  const id = uuidSchema.safeParse((req.params as { id?: unknown }).id);
  if (!id.success) throw new NotFoundError();
  return id.data;
}

/** ?version=n (1–6 digits); absent → newest; malformed → 404 like an unknown version. */
function versionOf(req: FastifyRequest): number | undefined {
  const v = (req.query as { version?: unknown }).version;
  if (v === undefined) return undefined;
  if (typeof v !== 'string' || !/^[1-9][0-9]{0,5}$/.test(v)) throw new NotFoundError();
  return Number(v);
}

/**
 * FR-21, platform_admin only (the database checks the session again), under /api/v1/platform:
 * GET    /content/:kind?status&parent&offset&limit — one page of items with their latest state.
 * POST   /content/:kind {parentId, body} — 201 a new draft (v1) · 404 parent unfit for the kind.
 * GET    /content/:kind/:id?version= — that version in full (answers included) + learner preview.
 * PUT    /content/:kind/:id {body} — saves the draft; a published item gets draft n+1.
 * DELETE /content/:kind/:id — deletes the draft (a never-published item goes with it). 204.
 * POST   /content/:kind/:id/archive — archives the item and its children.
 * PUT    /content/:kind/order {parentId, ids} — new sibling order. 204.
 * POST   /content/publish {id, version} — publishes the draft, archiving the previous version.
 * 422 bad body (any FR-21 limit) · 404 unknown kind/id/version · 409 a content rule (type says).
 */
export function registerContent(app: FastifyInstance): void {
  registerItems(app);
  registerActions(app);
}

const guard = { preHandler: requireRole('platform_admin'), bodyLimit: CONTENT_BODY_LIMIT };
const base = '/api/v1/platform/content';
const found = <T>(x: T | undefined | null): T => {
  if (x === undefined || x === null) throw new NotFoundError();
  return x;
};

/** List, create, read, save. */
function registerItems(app: FastifyInstance): void {
  const { sql } = app.sessionDeps;

  app.get(`${base}/:kind`, guard, async (req, reply) => {
    const kind = kindOf(req);
    const q = contentListQuerySchema.safeParse(req.query);
    if (!q.success) return sendProblem(reply, 422);
    return contentListSchema.parse(await service.list(sql, actor(req), kind, q.data));
  });

  app.post(`${base}/:kind`, guard, async (req, reply) => {
    const kind = kindOf(req);
    const input = contentCreateSchema.safeParse(req.body);
    const body = input.success ? service.checkBody(kind, input.data.body) : null;
    if (!input.success || !body) return sendProblem(reply, 422);
    const id = found(await repo.create(sql, actor(req), kind, input.data.parentId, body));
    return reply.code(201).send(await service.detail(sql, actor(req), kind, id));
  });

  app.get(`${base}/:kind/:id`, guard, async (req) => {
    const kind = kindOf(req);
    return found(await service.detail(sql, actor(req), kind, idOf(req), versionOf(req)));
  });

  app.put(`${base}/:kind/:id`, guard, async (req, reply) => {
    const kind = kindOf(req);
    const id = idOf(req);
    const input = contentSaveSchema.safeParse(req.body);
    const body = input.success ? service.checkBody(kind, input.data.body) : null;
    if (!body) return sendProblem(reply, 422);
    const version = found(await repo.save(sql, actor(req), kind, id, body));
    return service.detail(sql, actor(req), kind, id, version);
  });
}

/** Delete, archive, reorder, publish. */
function registerActions(app: FastifyInstance): void {
  const { sql } = app.sessionDeps;

  app.delete(`${base}/:kind/:id`, guard, async (req, reply) => {
    found(await repo.remove(sql, actor(req), kindOf(req), idOf(req)));
    return reply.code(204).send();
  });

  app.post(`${base}/:kind/:id/archive`, guard, async (req) => {
    const kind = kindOf(req);
    const id = idOf(req);
    found(await repo.archive(sql, actor(req), kind, id));
    return service.detail(sql, actor(req), kind, id);
  });

  app.put(`${base}/:kind/order`, guard, async (req, reply) => {
    const kind = kindOf(req);
    const input = contentReorderSchema.safeParse(req.body);
    if (!input.success) return sendProblem(reply, 422);
    const { parentId, ids } = input.data;
    if (!(await repo.reorder(sql, actor(req), kind, parentId, ids))) return sendProblem(reply, 422);
    return reply.code(204).send();
  });

  app.post(`${base}/publish`, guard, async (req, reply) => {
    const input = contentPublishSchema.safeParse(req.body);
    if (!input.success) return sendProblem(reply, 422);
    return found(await service.publish(sql, actor(req), input.data.id, input.data.version));
  });
}
