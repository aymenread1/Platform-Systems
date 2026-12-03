import { z } from 'zod';

/**
 * Gate cycle 2 M3 / delta L1: U+0000 is refused in every request string that reaches PostgreSQL
 * text or jsonb, which cannot hold it (it would otherwise surface as a 500).
 */
export const hasNoNullByte = (s: string): boolean => !s.includes('\u0000');
export const NULL_BYTE = 'null byte';

/** A request string without U+0000 (add `.trim()`, `.min()` and `.max()` as the field needs). */
export const pgString = () => z.string().refine(hasNoNullByte, NULL_BYTE);
