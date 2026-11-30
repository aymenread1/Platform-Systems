import {
  BRANCH_NAME_TAKEN,
  EMAIL_TAKEN,
  FINAL_CERTIFIED,
  SEATS_BELOW_USAGE,
  SEATS_FULL,
  SLUG_TAKEN,
} from '@beh/shared';

/** A business rule refused the write; the error handler answers 409 with `type`. */
export class ConflictError extends Error {
  readonly type: string;
  constructor(type: string) {
    super(type);
    this.type = type;
    this.name = 'ConflictError';
  }
}

/** Which database constraint means which 409 (unique 23505, check 23514 raised by 011). */
const BY_CONSTRAINT: ReadonlyMap<string, string> = new Map([
  ['users_email_key', EMAIL_TAKEN],
  ['tenants_slug_key', SLUG_TAKEN],
  ['branches_tenant_id_name_key', BRANCH_NAME_TAKEN],
  ['users_seat_limit', SEATS_FULL],
  ['tenants_seat_usage', SEATS_BELOW_USAGE],
  // T-20: a second certificate of a trainee for the programme (FR-19 backstop of the lock)
  ['certificates_user_id_program_key', FINAL_CERTIFIED],
]);

/**
 * The problem type of a refused write, or null for any other error. Only known constraints are
 * mapped: the reply names the rule, never the row (no other bank, no other user). O(1).
 */
export function conflictType(err: unknown): string | null {
  if (err instanceof ConflictError) return err.type;
  const e = err as { code?: unknown; constraint_name?: unknown } | null;
  if (!e || (e.code !== '23505' && e.code !== '23514')) return null;
  return BY_CONSTRAINT.get(String(e.constraint_name)) ?? null;
}
