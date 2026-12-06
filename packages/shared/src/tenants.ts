import { z } from 'zod';
import { emailSchema } from './auth.ts';
import { hasNoNullByte, NULL_BYTE } from './text.ts';

/** Problem types of the 409 answers of the admin endpoints (FR-04, FR-05, FR-06). */
export const SLUG_TAKEN = 'urn:beh:problem:slug-taken';
/**
 * The email is already registered. Same answer whichever bank (this one or another) holds it, so
 * the reply never reveals another bank's users.
 */
export const EMAIL_TAKEN = 'urn:beh:problem:email-taken';
export const SEATS_FULL = 'urn:beh:problem:seats-full';
export const SEATS_BELOW_USAGE = 'urn:beh:problem:seats-below-usage';
export const BRANCH_NAME_TAKEN = 'urn:beh:problem:branch-name-taken';
export const LAST_ADMIN = 'urn:beh:problem:last-admin';

/**
 * FR-04/05/06/07 text fields: trimmed, then `min`–`max` characters. U+0000 is
 * refused: PostgreSQL text cannot hold it, so it would otherwise reach SQL as a 500 (gate cycle 2
 * M3: FR-07 import cells and every JSON body).
 */
export const textField = (min: number, max: number) =>
  z.string().trim().min(min).max(max).refine(hasNoNullByte, NULL_BYTE);

export const SEAT_LIMIT_MAX = 100_000;
export const slugSchema = z.string().regex(/^[a-z0-9-]{3,40}$/);
export const seatLimitSchema = z.number().int().min(1).max(SEAT_LIMIT_MAX);

/** POST /platform/tenants: the bank and its first bank_admin (the role is fixed by the server). */
export const tenantCreateSchema = z.strictObject({
  nameAr: textField(2, 120),
  nameEn: textField(2, 120),
  slug: slugSchema,
  adminEmail: emailSchema,
  seatLimit: seatLimitSchema,
});
export type TenantCreate = z.infer<typeof tenantCreateSchema>;

/** PUT /platform/tenants/:id: names and seat limit (the slug is permanent). */
export const tenantUpdateSchema = z.strictObject({
  nameAr: textField(2, 120),
  nameEn: textField(2, 120),
  seatLimit: seatLimitSchema,
});
export type TenantUpdate = z.infer<typeof tenantUpdateSchema>;

export const tenantSchema = z.strictObject({
  id: z.uuid(),
  slug: z.string(),
  nameAr: z.string(),
  nameEn: z.string(),
  seatLimit: z.number().int(),
  active: z.boolean(),
  createdAt: z.string(),
  /** Active trainees, the seats in use. */
  seatsUsed: z.number().int(),
});
export type Tenant = z.infer<typeof tenantSchema>;
export const tenantListSchema = z.strictObject({ items: z.array(tenantSchema) });
export type TenantList = z.infer<typeof tenantListSchema>;
