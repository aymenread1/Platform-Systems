import type { TransactionSql } from 'postgres';

// FR-23. Every query runs inside the admin's tenant transaction (inTenant): RLS limits it to the
// session's bank, so another bank's user matches no row. Each list is the user's rows only
// (`user_id = id`, or the user's own email for preview import rows), newest `cap` rows at most,
// oldest first; numbers are cast so the driver returns JS numbers. Times go out as ISO strings.

type Row = Record<string, unknown>;

const ISO = (tx: TransactionSql, col: string) => tx.unsafe(`iso_utc(${col})`);

/**
 * The live (not anonymised) user with their branch, or undefined. The row is share-locked until
 * the export commits, so a concurrent anonymisation waits and the export sees one person. O(log n).
 */
export async function subject(tx: TransactionSql, id: string): Promise<Row | undefined> {
  const [row] = await tx`
    select u.id, u.full_name as "fullName", u.email::text as email, u.employee_no as "employeeNo",
           u.role::text as role, u.active, ${ISO(tx, 'u.created_at')} as "createdAt",
           case when b.id is null then null
                else jsonb_build_object('id', b.id, 'name', b.name) end as branch
    from users u left join branches b on b.id = u.branch_id
    where u.id = ${id} and u.anonymized_at is null
    for share of u`;
  return row;
}

/**
 * Each query takes the newest `cap + 1` rows; they are given back oldest first, and the extra row
 * only tells the caller that the list was cut. O(log n + cap) on the (…, user_id, …) indexes.
 */
async function newest(rows: Promise<Row[]>): Promise<Row[]> {
  return (await rows).reverse();
}

/** Learning rows: acknowledgements, attempts, completions, flash cards. */
function learningLists(tx: TransactionSql, id: string, n: number) {
  return {
    privacyAcks: newest(tx`
      select version, ${ISO(tx, 'acked_at')} as "ackedAt" from privacy_acks
      where user_id = ${id} order by version desc limit ${n}`),
    placementAttempts: newest(tx`
      select id, answers, score::float8 as score, level, ${ISO(tx, 'created_at')} as at
      from placement_attempts where user_id = ${id} order by created_at desc, id desc limit ${n}`),
    quizAttempts: newest(tx`
      select id, unit_id as "unitId", unit_version as "unitVersion", answers, correct, total,
             ${ISO(tx, 'created_at')} as at
      from quiz_attempts where user_id = ${id} order by created_at desc, id desc limit ${n}`),
    unitCompletions: newest(tx`
      select unit_id as "unitId", attempt_id as "attemptId",
             ${ISO(tx, 'completed_at')} as "completedAt"
      from unit_completions where user_id = ${id} order by completed_at desc, unit_id limit ${n}`),
    vocabBoxes: newest(tx`
      select term_id as "termId", box, ${ISO(tx, 'reviewed_at')} as "reviewedAt"
      from vocab_boxes where user_id = ${id} order by reviewed_at desc, term_id limit ${n}`),
    scenarioAttempts: newest(tx`
      select id, scenario_id as "scenarioId", scenario_version as "scenarioVersion",
             run_id as "runId", picks, points, max_points as "maxPoints",
             score::float8 as score, ${ISO(tx, 'created_at')} as at
      from scenario_attempts where user_id = ${id} order by created_at desc, id desc limit ${n}`),
  };
}

/** Runs, final assessment, results and the rest. */
function otherLists(tx: TransactionSql, id: string, n: number) {
  return {
    scenarioRuns: newest(tx`
      select r.id, r.scenario_id as "scenarioId", r.scenario_version as "scenarioVersion",
             r.status, ${ISO(tx, 'r.created_at')} as "createdAt",
             (select coalesce(jsonb_agg(jsonb_build_object(
                       'stepId', p.step_id, 'stepVersion', p.step_version,
                       'optionId', p.option_id, 'grade', p.grade,
                       'at', iso_utc(p.created_at)) order by p.created_at, p.step_id), '[]')
              from scenario_run_picks p where p.run_id = r.id) as picks
      from scenario_runs r where r.user_id = ${id}
      order by r.created_at desc, r.id desc limit ${n}`),
    finalAttempts: newest(tx`
      select id, question_ids as "questionIds", question_versions as "questionVersions", answers,
             ${ISO(tx, 'started_at')} as "startedAt", ${ISO(tx, 'deadline_at')} as "deadlineAt",
             ${ISO(tx, 'submitted_at')} as "submittedAt", score::float8 as score, level
      from final_attempts where user_id = ${id} order by started_at desc, id desc limit ${n}`),
    finalResets: newest(tx`
      select ${ISO(tx, 'created_at')} as at from final_resets
      where user_id = ${id} order by created_at desc, id desc limit ${n}`),
    reportResults: newest(tx`
      select item_id as "itemId", kind, pct::float8 as pct, attempt_id as "attemptId",
             ${ISO(tx, 'attempt_at')} as at
      from report_results where user_id = ${id} order by attempt_at desc, item_id limit ${n}`),
    managedBranches: newest(tx`
      select b.id, b.name from branch_managers m join branches b on b.id = m.branch_id
      where m.user_id = ${id} order by b.name desc, b.id limit ${n}`),
    importRows: newest(tx`
      select r.import_id as "importId", r.row_no as "rowNo", r.full_name as "fullName", r.email,
             r.employee_no as "employeeNo", r.branch, r.role
      from import_rows r join users u on u.id = ${id}
      where lower(r.email) = lower(u.email::text)
      order by r.import_id desc, r.row_no desc limit ${n}`),
  };
}

/** Every list of the export, each the user's newest `cap + 1` rows. */
export function lists(tx: TransactionSql, id: string, cap: number) {
  return { ...learningLists(tx, id, cap + 1), ...otherLists(tx, id, cap + 1) };
}

/** The certificate without its verify token hash, or null. O(log n). */
export async function certificate(tx: TransactionSql, id: string): Promise<Row | null> {
  const [row] = await tx`
    select serial, program, level, holder_name as "holderName",
           ${ISO(tx, 'issued_at')} as "issuedAt", ${ISO(tx, 'revoked_at')} as "revokedAt",
           revoke_reason as "revokeReason"
    from certificates where user_id = ${id}`;
  return row ?? null;
}

/**
 * Sessions, sign-in codes and audit events (definer function: the app cannot read them). Called
 * after `subject` locked the live user, so the function finds them (it answers null otherwise).
 */
export async function privateParts(
  tx: TransactionSql,
  session: Buffer,
  now: Date,
  id: string,
  cap: number,
): Promise<Row> {
  const [row] = await tx<Array<{ out: Row }>>`
    select user_export_private(${session}, ${now}, ${id}, ${cap}) as out`;
  return (row as { out: Row }).out;
}

/** The erasure (018); its outcome word. */
export async function anonymize(
  tx: TransactionSql,
  session: Buffer,
  now: Date,
  ip: string,
  id: string,
  confirm: string,
): Promise<string> {
  const [row] = await tx<Array<{ out: string }>>`
    select user_anonymize(${session}, ${now}, ${ip}, ${id}, ${confirm}) as out`;
  return (row as { out: string }).out;
}
