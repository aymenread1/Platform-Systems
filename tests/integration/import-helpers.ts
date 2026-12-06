// T-15 / T-16 (FR-07): shared fixtures of the import tests — multipart uploads, CSV files of
// generated rows, and reads of what was really stored (owner connection).
import { randomUUID } from 'node:crypto';
import { IMPORT_COLUMNS } from '@beh/shared';
import type { FastifyInstance } from 'fastify';
import { withTenant } from '../../apps/server/src/db/tenant.ts';
import type * as h from './helpers.ts';

export const URL = '/api/v1/admin/imports';

/** A multipart/form-data body with one file part (`field`, default `file`). */
export function multipart(filename: string, data: Buffer, field = 'file') {
  const boundary = `----beh${randomUUID()}`;
  const head = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="${field}"; filename="${filename}"\r\n` +
      'Content-Type: application/octet-stream\r\n\r\n',
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
  return {
    payload: Buffer.concat([head, data, tail]),
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}

/** POST /admin/imports with `data` as the file `filename`. */
export function upload(
  server: FastifyInstance,
  token: string | undefined,
  filename: string,
  data: Buffer,
  field?: string,
) {
  const body = multipart(filename, data, field);
  const headers: Record<string, string> = { 'content-type': body.contentType };
  if (token) headers.cookie = `__Host-sid=${token}`;
  return server.inject({ method: 'POST', url: URL, headers, payload: body.payload });
}

export type Row = Partial<Record<(typeof IMPORT_COLUMNS)[number], string>>;

/** A valid trainee row with a fresh address, in the given branch. */
export const row = (branch: string, over: Row = {}): Row => ({
  full_name: 'سارة أحمد',
  email: `${randomUUID()}@imp.test`,
  role: 'trainee',
  branch,
  employee_no: '10234',
  ...over,
});

const quote = (s: string) => (/[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);

/** A CSV file (header + rows), LF or CRLF, with or without BOM. */
export function csv(rows: readonly Row[], opts: { bom?: boolean; eol?: string } = {}): Buffer {
  const eol = opts.eol ?? '\n';
  const lines = [
    IMPORT_COLUMNS.join(','),
    ...rows.map((r) => IMPORT_COLUMNS.map((c) => quote(r[c] ?? '')).join(',')),
  ];
  return Buffer.from(`${opts.bom ? '﻿' : ''}${lines.join(eol)}${eol}`, 'utf8');
}

/** Users of a bank as stored (owner). */
export function usersOf(dbs: h.Dbs, bank: string) {
  return withTenant(
    dbs.owner,
    bank,
    (tx) => tx<
      Array<{
        email: string;
        full_name: string;
        role: string;
        branch: string | null;
        employee_no: string | null;
      }>
    >`
      select u.email::text as email, u.full_name, u.role::text as role, b.name as branch, u.employee_no
      from users u left join branches b on b.id = u.branch_id order by u.email`,
  );
}

export async function countIn(dbs: h.Dbs, bank: string, table: string): Promise<number> {
  const [r] = await withTenant(
    dbs.owner,
    bank,
    (tx) => tx`select count(*)::int as n from ${tx(table)}`,
  );
  return Number(r?.n);
}
