import {
  LAGGARDS_SHOWN,
  type ReportBranch,
  type ReportExportQuery,
  type ReportSort,
  type TraineeQuery,
} from '@beh/shared';
import type { TransactionSql } from 'postgres';
import { likePattern } from '../users/repo.ts';

// FR-15 / FR-16. Every function runs inside the caller's tenant transaction (inTenant), so RLS
// limits each query to the session's bank. The measures come from report_rows (015), which reads
// only the branches it is given; the service decides those branches from the session.

export interface Period {
  from: Date | null;
  to: Date | null;
}

/** The branches a manager is assigned to, by name. O(k log k) for k assignments. */
export function managerBranches(tx: TransactionSql, userId: string): Promise<ReportBranch[]> {
  return tx<ReportBranch[]>`
    select b.id, b.name, b.archived_at is not null as archived
    from branch_managers m join branches b on b.id = m.branch_id
    where m.user_id = ${userId} order by b.name, b.id`;
}

/** Every branch of the bank (archived ones too: their trainees keep their history). */
export function bankBranches(tx: TransactionSql): Promise<ReportBranch[]> {
  return tx<ReportBranch[]>`
    select id, name, archived_at is not null as archived from branches order by name, id`;
}

/** One trainee's measures as JSON, rounded for display; flags from the unrounded values. */
const measures = (tx: TransactionSql) => tx`
  'id', x.user_id, 'fullName', x.full_name, 'branchName', x.branch_name,
  'completion', round(x.completion, 1), 'average', round(x.average, 1),
  'lowCompletion', x.low_completion, 'lowAverage', x.low_average`;

/** Laggards: lowest completion first, then lowest average, then name. */
const LAG_ORDER = (tx: TransactionSql, x: 'x' | 'r' = 'x') =>
  tx`${tx(x)}.completion nulls first, ${tx(x)}.average nulls last, ${tx(x)}.full_name, ${tx(x)}.user_id`;

const levels = (tx: TransactionSql, column: 'before_level' | 'after_level') => tx`
  jsonb_build_object(
    'A2', count(*) filter (where ${tx(column)} = 'A2'),
    'B1', count(*) filter (where ${tx(column)} = 'B1'),
    'B2', count(*) filter (where ${tx(column)} = 'B2'),
    'C1', count(*) filter (where ${tx(column)} = 'C1'),
    'none', count(*) filter (where ${tx(column)} is null))`;

export interface SummaryRow {
  trainees: number;
  completion: number | null;
  average: number | null;
  before: Record<string, number>;
  after: Record<string, number>;
  laggards: number;
  shown: unknown[];
}

/**
 * The FR-15 measures of the trainees of `branches`, in one statement: totals, both level
 * distributions, the laggard count and the first 20 laggards (lowest completion first). An empty
 * scope gives 0 trainees and null averages (avg of no rows), never a division by zero.
 */
export async function summary(
  tx: TransactionSql,
  branches: readonly string[],
  p: Period,
): Promise<SummaryRow> {
  const [row] = await tx<SummaryRow[]>`
    with r as (select * from report_rows(${branches}::uuid[], ${p.from}, ${p.to}))
    select count(*)::int as trainees,
           round(avg(r.completion), 1)::float8 as completion,
           round(avg(r.average), 1)::float8 as average,
           ${levels(tx, 'before_level')} as before, ${levels(tx, 'after_level')} as after,
           count(*) filter (where r.low_completion or r.low_average)::int as laggards,
           (select coalesce(jsonb_agg(jsonb_build_object(${measures(tx)}) order by ${LAG_ORDER(tx)}), '[]')
              from (select * from r where r.low_completion or r.low_average
                    order by ${LAG_ORDER(tx, 'r')} limit ${LAGGARDS_SHOWN}) x) as shown
    from r`;
  return row as SummaryRow;
}

const SORT_COLUMN: Readonly<Record<ReportSort, string>> = {
  name: 'full_name',
  branch: 'branch_name',
  completion: 'completion',
  average: 'average',
  before: 'before_level',
  after: 'after_level',
};

/**
 * One page of trainees matching the search, sorted by a whitelisted column (empty values last,
 * then name and id so the order is total), and the number of matches. One statement.
 */
/** WHERE clause of the search (name, e-mail or employee number contain `q`, literally). */
const searchWhere = (tx: TransactionSql, q: string | undefined) => {
  const pat = q ? likePattern(q) : null;
  return pat
    ? tx`where r.full_name ilike ${pat} or r.email ilike ${pat} or r.employee_no ilike ${pat}`
    : tx``;
};

export async function trainees(
  tx: TransactionSql,
  branches: readonly string[],
  p: Period,
  q: TraineeQuery,
): Promise<{ total: number; items: unknown[] }> {
  const dir = q.dir === 'desc' ? tx`desc` : tx`asc`;
  const order = (x: 'x' | 'r') =>
    tx`${tx(x)}.${tx(SORT_COLUMN[q.sort])} ${dir} nulls last, ${tx(x)}.full_name, ${tx(x)}.user_id`;
  const [row] = await tx<Array<{ total: number; items: unknown[] }>>`
    with r as (
      select * from report_rows(${branches}::uuid[], ${p.from}, ${p.to}) r ${searchWhere(tx, q.q)}
    )
    select (select count(*)::int from r) as total,
           (select coalesce(jsonb_agg(jsonb_build_object(${measures(tx)}, 'email', x.email,
                      'employeeNo', x.employee_no, 'before', x.before_level,
                      'after', x.after_level) order by ${order('x')}), '[]')
              from (select * from r order by ${order('r')}
                    limit ${q.page_size} offset ${(q.page - 1) * q.page_size}) x) as items`;
  return row as { total: number; items: unknown[] };
}

export interface ExportRow {
  id: string;
  full_name: string;
  email: string;
  employee_no: string | null;
  branch_name: string;
  completion: number | null;
  average: number | null;
  before_level: string | null;
  after_level: string | null;
  low_completion: boolean;
  low_average: boolean;
}

/**
 * FR-17: the rows of the trainee table for the same filter, search and sort, with no paging — at
 * most `limit` of them (the caller asks for one more than it allows, to tell "too many"). Same
 * rounding and the same total order as `trainees`. One statement.
 */
export function exportRows(
  tx: TransactionSql,
  branches: readonly string[],
  p: Period,
  q: Pick<ReportExportQuery, 'q' | 'sort' | 'dir'>,
  limit: number,
): Promise<ExportRow[]> {
  const dir = q.dir === 'desc' ? tx`desc` : tx`asc`;
  return tx<ExportRow[]>`
    select r.user_id as id, r.full_name, r.email, r.employee_no, r.branch_name,
           round(r.completion, 1)::float8 as completion, round(r.average, 1)::float8 as average,
           r.before_level, r.after_level, r.low_completion, r.low_average
    from report_rows(${branches}::uuid[], ${p.from}, ${p.to}) r ${searchWhere(tx, q.q)}
    order by r.${tx(SORT_COLUMN[q.sort])} ${dir} nulls last, r.full_name, r.user_id
    limit ${limit}`;
}
