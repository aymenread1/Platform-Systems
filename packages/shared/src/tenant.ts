import { z } from 'zod';

/** A row id (UUID), normalised to lower case. */
export const uuidSchema = z.uuid().transform((s) => s.toLowerCase());

/** A bank (tenant) id: a UUID, normalised to lower case. */
export const tenantIdSchema = uuidSchema;
