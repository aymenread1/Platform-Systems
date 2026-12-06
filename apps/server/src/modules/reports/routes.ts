import { PassThrough } from 'node:stream';
import {
  EXPORT_TOO_LARGE,
  type ReportExportQuery,
  reportExportQuerySchema,
  reportFilterSchema,
  traineeQuerySchema,
} from '@beh/shared';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { attachmentHeaders } from '../../attachment.ts';
import type { PdfRenderer } from '../../pdf/renderer.ts';
import { sendProblem } from '../../problem.ts';
import { audit } from '../audit/service.ts';
import { holdExportSlot } from '../auth/limits.ts';
import { currentSession, inTenant, requireRole } from '../auth/session.ts';
import { type ExportDoc, exportDoc, stamp, writeXlsx } from './export.ts';
import { reportHtml } from './export-pdf.ts';
import * as service from './service.ts';

const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

/** FR-17 audit: the filters and the row count; never the search text (it may be a name). */
function auditExport(req: FastifyRequest, q: ReportExportQuery, rows: number) {
  const meta = {
    format: q.format,
    rows,
    branch: q.branch ?? null,
    from: q.from ?? null,
    to: q.to ?? null,
    sort: q.sort,
    dir: q.dir,
    search: q.q !== undefined && q.q !== '',
  };
  return inTenant(req, (tx) =>
    audit(tx, req, { action: 'report.export', target: 'report:trainees', meta }),
  );
}

/** 422 EXPORT_TOO_LARGE with the format's row cap, so the page can say which way out to take. */
const tooLarge = (reply: FastifyReply, maxRows: number) =>
  reply
    .code(422)
    .type('application/problem+json')
    .send({ type: EXPORT_TOO_LARGE, title: 'Unprocessable Content', status: 422, maxRows });

/** Sends the file: the PDF once rendered, the workbook streamed as ExcelJS writes it. */
async function sendExport(
  req: FastifyRequest,
  reply: FastifyReply,
  pdf: PdfRenderer,
  d: ExportDoc,
  q: ReportExportQuery,
  audited: () => Promise<void>,
  bank: string,
) {
  const name = `trainees-${stamp(d.generatedAt).slice(0, 10)}.${q.format}`;
  // The attachment headers go on only once there is a file: a 503 (renderer busy) carries none.
  const attach = () => attachmentHeaders(req, reply, name).header('cache-control', 'no-store');
  if (q.format === 'pdf') {
    const job = { html: reportHtml(d), landscape: true, pageNumbers: true };
    const file = await pdf.render(job, bank);
    attach();
    await audited();
    return reply.type('application/pdf').send(file);
  }
  await audited();
  attach();
  const out = new PassThrough();
  writeXlsx(d, out).catch((err: unknown) => out.destroy(err as Error));
  return reply.type(XLSX).send(out);
}

/**
 * FR-15 / FR-16, manager (own branches only) and bank_admin (the bank); trainee and platform_admin
 * → 403 (A-04: the platform admin sees no trainee's data).
 * GET /api/v1/reports/summary?branch&from&to — KPIs, level distributions, laggards.
 * GET /api/v1/reports/trainees?branch&from&to&q&sort&dir&page&page_size — one sorted page.
 * 422: a malformed or unknown parameter, a half, reversed or > 366-day period, a sort outside the
 * whitelist, page_size outside 10–100. 404: a branch the caller may not see (any bank).
 * Two queries per request after the session lookup (ARCHITECTURE hot path 3: ≤ 3).
 * GET /api/v1/reports/export?format=xlsx|pdf&branch&from&to&q&sort&dir (FR-17) — the trainee table
 * for the same filters and scope as a file: XLSX ≤ 10,000 rows, PDF ≤ 2,000 (more → 422
 * EXPORT_TOO_LARGE with maxRows); one export per session at a time and 60 per bank a minute (429),
 * audited
 * (filters and row count), PDF renderer busy → 503 + Retry-After.
 */
export function registerReports(app: FastifyInstance, pdf: PdfRenderer): void {
  const guard = { preHandler: requireRole('manager', 'bank_admin') };

  app.get('/api/v1/reports/summary', guard, async (req, reply) => {
    const f = reportFilterSchema.safeParse(req.query);
    if (!f.success) return sendProblem(reply, 422);
    const session = currentSession(req);
    return inTenant(req, (tx) => service.summary(tx, session, f.data));
  });

  app.get('/api/v1/reports/trainees', guard, async (req, reply) => {
    const q = traineeQuerySchema.safeParse(req.query);
    if (!q.success) return sendProblem(reply, 422);
    const session = currentSession(req);
    return inTenant(req, (tx) => service.trainees(tx, session, q.data));
  });

  const exporting = { ...guard, config: { rateLimit: 'exportTenant' as const } };
  app.get('/api/v1/reports/export', exporting, async (req, reply) => {
    const q = reportExportQuerySchema.safeParse(req.query);
    if (!q.success) return sendProblem(reply, 422);
    const session = currentSession(req);
    if (!holdExportSlot(req, reply, session)) return reply;
    const now = req.server.sessionDeps.now();
    const d = await inTenant(req, (tx) => exportDoc(tx, session, q.data, now));
    if ('tooLarge' in d) return tooLarge(reply, d.tooLarge);
    const audited = () => auditExport(req, q.data, d.rows.length);
    return sendExport(req, reply, pdf, d, q.data, audited, session.tenantId as string);
  });
}
