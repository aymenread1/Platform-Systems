// FIX-10 (FR-17, FR-19, found by the Edge e2e project): a PDF fetched by the page carries its name
// in X-Filename, because Edge turns a fetched PDF with Content-Disposition into an empty 204; any
// other request (and any non-PDF file) keeps Content-Disposition: attachment. Decision table:
// Sec-Fetch-Dest {empty, document, missing} × file {pdf, xlsx, json}.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';
import { attachmentHeaders } from '../../apps/server/src/attachment.ts';
import * as d from '../../apps/web/src/lib/download.ts';

test('FR-17/FR-19: decision table — Sec-Fetch-Dest × file type → X-Filename or attachment', async () => {
  const app = Fastify();
  app.get('/f/:name', async (req, reply) =>
    attachmentHeaders(req, reply, (req.params as { name: string }).name).send('x'),
  );
  for (const dest of ['empty', 'document', undefined]) {
    for (const name of [
      'certificate-IC-BE-2026-000001.pdf',
      'trainees-2026-12-01.xlsx',
      'data-export-1.json',
    ]) {
      const headers = dest ? { 'sec-fetch-dest': dest } : {};
      const res = await app.inject({ method: 'GET', url: `/f/${name}`, headers });
      const viaX = dest === 'empty' && name.endsWith('.pdf');
      assert.equal(res.headers['x-filename'], viaX ? name : undefined, `${dest} ${name}`);
      assert.equal(
        res.headers['content-disposition'],
        viaX ? undefined : `attachment; filename="${name}"`,
        `${dest} ${name}`,
      );
    }
  }
  await app.close();
});

test('FR-17/FR-19: the page saves a fetched PDF under its X-Filename, checked like any name', async () => {
  const answer = (headers: Record<string, string>) => async () =>
    new Response('%PDF-1.4', { status: 200, headers });
  const ok = await d.fetchFile(
    '/x',
    'fallback.pdf',
    answer({ 'x-filename': 'trainees-2026-12-01.pdf' }),
  );
  assert.ok(ok.ok && ok.file.filename === 'trainees-2026-12-01.pdf');
  const evil = await d.fetchFile('/x', 'fallback.pdf', answer({ 'x-filename': '../x.pdf' }));
  assert.ok(evil.ok && evil.file.filename === 'fallback.pdf', 'no paths');
  const both = await d.fetchFile(
    '/x',
    'f.pdf',
    answer({ 'x-filename': 'a.pdf', 'content-disposition': 'attachment; filename="b.pdf"' }),
  );
  assert.ok(both.ok && both.file.filename === 'a.pdf');
});
