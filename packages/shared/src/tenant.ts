import { z } from 'zod';

/** A bank (tenant) id: a UUID, normalised to lower case. */
export const tenantIdSchema = z.uuid().transform((s) => s.toLowerCase());
