import {
  periodBounds,
  type ReportBranch,
  type ReportFilter,
  type ReportSummary,
  reportSummarySchema,
  type TraineePage,
  type TraineeQuery,
  traineePageSchema,
} from '@beh/shared';
import type { TransactionSql } from 'postgres';
import { NotFoundError, type Session } from '../auth/session.ts';
import * as repo from './repo.ts';

export interface Scope {
  /** The branches the caller may see (the filter's choices). */
  branches: ReportBranch[];
  /** The branches this report covers: one chosen branch, or all of `branches`. */
  ids: string[];
}

/**
 * Whose data a report covers (FR-15 / FR-16): a manager only the branches assigned to them, a bank
 * admin the whole bank. A `branch` outside those — another bank's (hidden by RLS), another
 * manager's, or unknown — is 404, the same answer for all three. One query. O(b) for b branches.
 */
export async function scope(
  tx: TransactionSql,
  session: Session,
  branch: string | undefined,
): Promise<Scope> {
  const branches =
    session.role === 'manager'
      ? await repo.managerBranches(tx, session.userId)
      : await repo.bankBranches(tx);
  if (branch === undefined) return { branches, ids: branches.map((b) => b.id) };
  if (!branches.some((b) => b.id === branch)) throw new NotFoundError();
  return { branches, ids: [branch] };
}

/** FR-15 / FR-16 summary: two queries (scope, measures). */
export async function summary(
  tx: TransactionSql,
  session: Session,
  f: ReportFilter,
): Promise<ReportSummary> {
  const s = await scope(tx, session, f.branch);
  const row = await repo.summary(tx, s.ids, periodBounds(f));
  return reportSummarySchema.parse({
    branches: s.branches,
    trainees: row.trainees,
    completion: row.completion,
    average: row.average,
    levels: { before: row.before, after: row.after },
    laggards: { total: row.laggards, items: row.shown },
  });
}

/** FR-16 trainee table: two queries (scope, page with its total). */
export async function trainees(
  tx: TransactionSql,
  session: Session,
  q: TraineeQuery,
): Promise<TraineePage> {
  const s = await scope(tx, session, q.branch);
  const page = await repo.trainees(tx, s.ids, periodBounds(q), q);
  return traineePageSchema.parse({ ...page, page: q.page, pageSize: q.page_size });
}
