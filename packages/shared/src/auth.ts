import { z } from 'zod';

/** FR-01: 6–254 chars, simplified RFC 5322, lowercased. */
export const emailSchema = z
  .email()
  .min(6)
  .max(254)
  .transform((s) => s.toLowerCase());

/** FR-01: exactly six ASCII digits. */
export const otpCodeSchema = z.string().regex(/^[0-9]{6}$/);

export const otpRequestSchema = z.strictObject({ email: emailSchema });
export const otpVerifySchema = z.strictObject({ email: emailSchema, code: otpCodeSchema });

export type OtpRequest = z.infer<typeof otpRequestSchema>;
export type OtpVerify = z.infer<typeof otpVerifySchema>;

/** FR-03: the four roles (db enum user_role). */
export const roleSchema = z.enum(['trainee', 'manager', 'bank_admin', 'platform_admin']);
export type Role = z.infer<typeof roleSchema>;

/** FR-02: the session cookie value, 32 random bytes in base64url. */
export const sessionTokenSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

/** GET /api/v1/me. tenantId is null for platform_admin; privacyAcked is FR-23's current notice. */
export const meResponseSchema = z.strictObject({
  role: roleSchema,
  tenantId: z.uuid().nullable(),
  privacyAcked: z.boolean(),
});
export type MeResponse = z.infer<typeof meResponseSchema>;

/** GET /api/v1/session: /me's answer, or null when signed out (200, not 401). */
export const sessionResponseSchema = z.strictObject({ me: meResponseSchema.nullable() });
export type SessionResponse = z.infer<typeof sessionResponseSchema>;
