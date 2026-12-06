import { IMPORT_MAX_BYTES, importFileProblem, importPageSchema, uuidSchema } from '@beh/shared';
import multipart from '@fastify/multipart';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { sendProblem } from '../../problem.ts';
import { currentSession, inTenant, NotFoundError, requireRole } from '../auth/session.ts';
import { FileError } from './file-error.ts';
import { IMPORT_RETRY_AFTER_S, UploadGate } from './gate.ts';
import { type ImportRecord, parseFile } from './parse.ts';
import * as repo from './repo.ts';
import * as service from './service.ts';

/** Room for the multipart envelope (boundaries, part headers) around a full-size file. */
const ENVELOPE = 64 * 1024;

function idOf(req: FastifyRequest): string {
  const id = uuidSchema.safeParse((req.params as { id?: unknown }).id);
  if (!id.success) throw new NotFoundError();
  return id.data;
}

const tooLarge = (err: unknown) => (err as { code?: unknown }).code === 'FST_REQ_FILE_TOO_LARGE';

/**
 * Reads the one uploaded file (field `file`) and parses it, or answers: 413 over 5 MiB (refused
 * from Content-Length before reading, else as soon as the stream passes the limit), 422 no file
 * or a refused file (problem type names the reason). Returns null when it answered.
 */
async function readUpload(req: FastifyRequest, reply: FastifyReply) {
  if (Number(req.headers['content-length'] ?? 0) > IMPORT_MAX_BYTES + ENVELOPE) {
    sendProblem(reply, 413);
    return null;
  }
  const file = await req.file();
  if (file?.fieldname !== 'file') {
    sendProblem(reply, 422);
    return null;
  }
  let buf: Buffer;
  try {
    buf = await file.toBuffer();
  } catch (err) {
    if (!tooLarge(err)) throw err;
    sendProblem(reply, 413);
    return null;
  }
  try {
    return await parseFile(file.filename, buf);
  } catch (err) {
    if (!(err instanceof FileError)) throw err;
    sendProblem(reply, 422, importFileProblem(err.code));
    return null;
  }
}

/**
 * FR-07, bank_admin of the session's bank only (another bank's import id → 404):
 * POST /api/v1/admin/imports (multipart, field `file`: .csv or .xlsx ≤ 5 MiB, ≤ 5,000 rows) — 201
 *   with the preview: counts, one page of error rows, new branches, seats. Nothing is written to
 *   users. 413 too large · 422 refused file (`urn:beh:problem:import-<reason>`).
 * GET  /api/v1/admin/imports/:id?offset&limit — another page of the preview.
 * POST /api/v1/admin/imports/:id/commit — applies every valid row or nothing; again → the same
 *   result. 409 IMPORT_EXPIRED / IMPORT_NOTHING / IMPORT_STALE / SEATS_FULL / EMAIL_TAKEN.
 * An upload over the parse limit (one per bank, two per process: gate.ts) → 503 + Retry-After.
 * Retention: every request first sweeps up to 20 lapsed previews of any bank (014), and expires
 * its own bank's lapsed previews in a transaction of its own, so an expired preview's rows are
 * deleted even when the answer is 409 (whose transaction rolls back).
 */
export async function registerImports(app: FastifyInstance): Promise<void> {
  const guard = { preHandler: requireRole('bank_admin'), bodyLimit: 1024 };
  const gate = new UploadGate();
  const retain = async (req: FastifyRequest) => {
    const now = req.server.sessionDeps.now();
    await repo.sweep(req.server.sessionDeps.sql, now);
    await inTenant(req, (tx) => repo.expire(tx, now));
  };
  await app.register(async (scope) => {
    await scope.register(multipart, {
      limits: { fileSize: IMPORT_MAX_BYTES, files: 1, fields: 4, headerPairs: 20 },
    });
    const upload = { preHandler: guard.preHandler, config: { rateLimit: 'importUpload' as const } };
    scope.post('/api/v1/admin/imports', upload, async (req, reply) => {
      const bank = currentSession(req).tenantId as string;
      if (!gate.enter(bank)) {
        reply.header('retry-after', String(IMPORT_RETRY_AFTER_S));
        return sendProblem(reply, 503);
      }
      try {
        const records: ImportRecord[] | null = await readUpload(req, reply);
        if (!records) return reply;
        await retain(req);
        const out = await inTenant(req, (tx) => service.upload(tx, req, records));
        return reply.code(201).send(out);
      } finally {
        gate.leave(bank);
      }
    });
  });

  app.get('/api/v1/admin/imports/:id', guard, async (req, reply) => {
    const id = idOf(req);
    const page = importPageSchema.safeParse(req.query);
    if (!page.success) return sendProblem(reply, 422);
    await retain(req);
    return inTenant(req, async (tx) => service.preview(tx, await service.load(tx, id), page.data));
  });

  app.post('/api/v1/admin/imports/:id/commit', guard, async (req) => {
    const id = idOf(req);
    await retain(req);
    return inTenant(req, (tx) => service.commit(tx, req, id));
  });
}
