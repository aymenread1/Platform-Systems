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
