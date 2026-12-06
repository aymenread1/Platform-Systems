import {
  type AuditAction,
  type AuditListResponse,
  auditActionSchema,
  auditListResponseSchema,
  type Tenant,
} from '@beh/shared';
import { call, type FetchLike } from './api.ts';
import type { Outcome } from './auth.ts';
import { formatDate, getLocale } from './i18n.ts';

// FR-22 (FIX-11): the platform admin's audit log client. The server checks the role and every
// query value (auditQuerySchema); this module only builds the query and keeps the keyset pages.

export const AUDIT_ACTIONS: readonly AuditAction[] = auditActionSchema.options;
export const AUDIT_SIZES = [25, 50, 100] as const;

export interface AuditFilter {
  tenant: string;
  action: '' | AuditAction;
  limit: number;
}
export const FIRST_AUDIT: AuditFilter = { tenant: '', action: '', limit: 50 };

/** The list query string; empty filters are left out, `before` only past the first page. O(1). */
export function auditQuery(f: AuditFilter, before: string | null): string {
  const p = new URLSearchParams();
  if (before) p.set('before', before);
  p.set('limit', String(f.limit));
  if (f.tenant) p.set('tenant', f.tenant);
  if (f.action) p.set('action', f.action);
  return p.toString();
}

export const loadAudit = (
  f: AuditFilter,
  before: string | null,
  fetchImpl?: FetchLike,
): Promise<Outcome<AuditListResponse>> =>
  call(`/platform/audit?${auditQuery(f, before)}`, auditListResponseSchema, {}, fetchImpl);

/**
 * Keyset paging: the `before` cursor of every page from the newest to the one shown (null for the
 * newest). Older pushes the answer's nextBefore; newer pops. O(1) per step.
 */
export type Cursors = readonly (string | null)[];
export const FIRST_PAGE: Cursors = [null];
export const older = (c: Cursors, nextBefore: string | null): Cursors =>
  nextBefore ? [...c, nextBefore] : c;
export const newer = (c: Cursors): Cursors => (c.length > 1 ? c.slice(0, -1) : c);
export const current = (c: Cursors): string | null => c.at(-1) ?? null;

/** «اسم البنك · slug» in the interface language, so banks of one name stay apart. O(1). */
export const bankName = (t: Pick<Tenant, 'nameAr' | 'nameEn' | 'slug'>): string =>
  `${getLocale() === 'en' ? t.nameEn : t.nameAr} · ${t.slug}`;

/** An event's time, Riyadh time, Gregorian with Latin digits in both languages. */
export const formatAt = (iso: string): string =>
  formatDate(new Date(iso), {
    dateStyle: 'medium',
    timeStyle: 'medium',
    timeZone: 'Asia/Riyadh',
  });
