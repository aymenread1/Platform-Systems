import { CERTIFICATE_REVOKED, revokeResultSchema, revokeSchema, uuidSchema } from '@beh/shared';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { attachmentHeaders } from '../../attachment.ts';
import type { PdfRenderer } from '../../pdf/renderer.ts';
import { sendProblem } from '../../problem.ts';
import { WindowLimiter } from '../../rate-limit.ts';
import { audit } from '../audit/service.ts';
import { holdExportSlot } from '../auth/limits.ts';
import { rateKey } from '../auth/service.ts';
import { currentSession, inTenant, NotFoundError, requireRole } from '../auth/session.ts';
import { certificateHtml } from './pdf.ts';
import * as repo from './repo.ts';
import * as service from './service.ts';
import { type CertKeys, tokenHash } from './token.ts';
import { limitedPage, unknownPage, VERIFY_CSS, verifiedPage } from './verify-page.ts';

/** FR-20: 30 verifications per minute per client address. */
export const VERIFY_LIMIT = 30;
export const VERIFY_WINDOW_MS = 60_000;

function idOf(req: FastifyRequest): string {
  const id = uuidSchema.safeParse((req.params as { id?: unknown }).id);
  if (!id.success) throw new NotFoundError();
  return id.data;
}

const html = (reply: FastifyReply, status: number, body: string) =>
  reply
    .code(status)
    .type('text/html; charset=utf-8')
    .header('cache-control', 'no-store')
    .send(body);

/**
 * GET /verify/* (FR-20), public, outside /api. The token is whatever follows /verify/ (a
 * wildcard, so no length or slash makes the router fall back to the SPA): it is always hashed and
 * looked up once, so an unknown, malformed or well-formed token takes the same path and time and
 * gets the same 404 page. 30 per minute per IP, then 429 with Retry-After.
 */
function registerVerify(app: FastifyInstance): void {
  const limiter = new WindowLimiter(VERIFY_LIMIT, VERIFY_WINDOW_MS);
  app.get('/verify.css', async (_req, reply) =>
    reply
      .type('text/css; charset=utf-8')
      .header('cache-control', 'public, max-age=3600')
      .send(VERIFY_CSS),
  );
  app.get('/verify/*', async (req, reply) => {
    const now = req.server.sessionDeps.now().getTime();
    const wait = limiter.hit(rateKey(req.ip), now);
    if (wait > 0) return html(reply.header('retry-after', String(wait)), 429, limitedPage());
    const token = String((req.params as Record<string, string>)['*']).slice(0, 512);
    const row = await repo.verify(req.server.sessionDeps.sql, tokenHash(token));
    return row ? html(reply, 200, verifiedPage(row)) : html(reply, 404, unknownPage());
  });
}

/**
 * GET /api/v1/learn/certificate.pdf (FR-19 / T-21, trainee): the own certificate as an A4 PDF with
 * a QR code of the verify URL. No certificate → 404; revoked → 409 CERTIFICATE_REVOKED (the
 * record stays readable, but no fresh copy of a revoked certificate is handed out); renderer busy
 * → 503 + Retry-After. The download is audited after the file is made (certificate id and serial).
 * GET /api/v1/learn/certificate/file is the same file (FIX-10): Microsoft Edge takes over any
 * fetched URL ending in «.pdf» and the page's fetch() receives an empty 204, so the page uses
 * this path; the .pdf path stays for links and existing clients.
 */
export const CERTIFICATE_PDF_PATHS = [
  '/api/v1/learn/certificate.pdf',
  '/api/v1/learn/certificate/file',
];

function registerCertificatePdf(app: FastifyInstance, deps: CertificateDeps): void {
  for (const path of CERTIFICATE_PDF_PATHS) registerCertificatePdfAt(app, deps, path);
}

function registerCertificatePdfAt(app: FastifyInstance, deps: CertificateDeps, path: string): void {
  app.get(
    path,
    { preHandler: requireRole('trainee'), config: { rateLimit: 'certificatePdfTenant' } },
    async (req, reply) => {
      const session = currentSession(req);
      if (!holdExportSlot(req, reply, session)) return reply;
      const { userId } = session;
      const found = await inTenant(req, (tx) => service.ofHolder(tx, userId, deps.keys));
      if (!found) throw new NotFoundError();
      const c = found.certificate;
      if (c.revoked) return sendProblem(reply, 409, CERTIFICATE_REVOKED);
      const html = await certificateHtml({
        ...c,
        issuedAt: new Date(c.issuedAt),
        verifyUrl: `${deps.publicBaseUrl}${c.verifyPath}`,
      });
      const job = { html, landscape: true, pageNumbers: false };
      const file = await deps.pdf.render(job, session.tenantId ?? undefined);
      const meta = { serial: c.serial };
      await inTenant(req, (tx) =>
        audit(tx, req, { action: 'certificate.download', target: `certificate:${found.id}`, meta }),
      );
      return attachmentHeaders(req, reply, `certificate-${c.serial}.pdf`)
        .type('application/pdf')
        .header('cache-control', 'no-store')
        .send(file);
    },
  );
}

/**
 * FR-19 / FR-18 admin side:
 * GET  /api/v1/learn/certificate (trainee) — the own certificate and verify path, or 404.
 * GET  /api/v1/admin/users/:id/final (bank_admin) — attempts used/left and the certificate.
 * POST /api/v1/admin/users/:id/final-reset (bank_admin) — attempts count again from 0 (audited).
 * POST /api/v1/admin/certificates/:id/revoke {reason} (bank_admin) — 200 · 409 already revoked ·
 *   422 bad reason (audited). Another bank's or a non-trainee's id → 404.
 */
export interface CertificateDeps {
  keys: CertKeys;
  pdf: PdfRenderer;
  /** Origin of the verify links printed in the QR code (PUBLIC_BASE_URL). */
  publicBaseUrl: string;
}

export function registerCertificates(app: FastifyInstance, deps: CertificateDeps): void {
  const { keys } = deps;
  registerVerify(app);
  registerCertificatePdf(app, deps);
  registerCertificateAdmin(app);

  app.get('/api/v1/learn/certificate', { preHandler: requireRole('trainee') }, async (req) => {
    const { userId } = currentSession(req);
    const out = await inTenant(req, (tx) => service.forHolder(tx, userId, keys));
    if (!out) throw new NotFoundError();
    return out;
  });
}

/** The bank admin's final-test view, reset and certificate revocation (FR-19). */
function registerCertificateAdmin(app: FastifyInstance): void {
  const admin = { preHandler: requireRole('bank_admin') };

  app.get('/api/v1/admin/users/:id/final', admin, async (req) => {
    const id = idOf(req);
    const now = req.server.sessionDeps.now();
    const out = await inTenant(req, (tx) => service.adminFinal(tx, id, now));
    if (!out) throw new NotFoundError();
    return out;
  });

  app.post('/api/v1/admin/users/:id/final-reset', { ...admin, bodyLimit: 1024 }, async (req) => {
    const id = idOf(req);
    const { userId, tenantId } = currentSession(req);
    const now = req.server.sessionDeps.now();
    const out = await inTenant(req, async (tx) => {
      const who = { tenantId: tenantId as string, actorId: userId };
      const r = await service.reset(tx, who, id, now);
      if (r) await audit(tx, req, { action: 'final.reset', target: `user:${id}` });
      return r;
    });
    if (!out) throw new NotFoundError();
    return out;
  });

  app.post(
    '/api/v1/admin/certificates/:id/revoke',
    { ...admin, bodyLimit: 4096 },
    async (req, reply) => {
      const id = idOf(req);
      const body = revokeSchema.safeParse(req.body);
      if (!body.success) return sendProblem(reply, 422);
      const now = req.server.sessionDeps.now();
      const out = await inTenant(req, async (tx) => {
        const r = await service.revoke(tx, id, body.data.reason, now);
        if (typeof r !== 'string') {
          const meta = { serial: r.serial };
          await audit(tx, req, { action: 'certificate.revoke', target: `certificate:${id}`, meta });
        }
        return r;
      });
      if (out === 'notFound') throw new NotFoundError();
      if (out === 'revoked') return sendProblem(reply, 409, CERTIFICATE_REVOKED);
      return revokeResultSchema.parse({ id: out.id, serial: out.serial, revoked: true });
    },
  );
}
