import type { FastifyReply, FastifyRequest } from 'fastify';

/**
 * The name of a downloaded file (FR-17, FR-19, FR-23). Normally `Content-Disposition: attachment`.
 * FIX-10: Microsoft Edge hands any PDF that carries a Content-Disposition header to its own PDF
 * handling even when the page fetched it, and the page's fetch() then receives an empty 204, so
 * the download button saved an empty file. For a PDF fetched by the page (Sec-Fetch-Dest: empty,
 * sent by every current browser) the name therefore goes in `X-Filename` instead; the page saves
 * it under that name (apps/web/src/lib/download.ts). Opened any other way (a link, the address
 * bar) the PDF keeps `attachment`, so it is never shown inline from our origin.
 */
export function attachmentHeaders(req: FastifyRequest, reply: FastifyReply, filename: string) {
  const fetched = req.headers['sec-fetch-dest'] === 'empty';
  if (fetched && filename.endsWith('.pdf')) return reply.header('x-filename', filename);
  return reply.header('content-disposition', `attachment; filename="${filename}"`);
}
