import {
  type ContentBody,
  parseContentBody,
  type ScenarioDetail,
  type ScenarioList,
  type ScenarioSummary,
  toPublic,
} from '@beh/shared';
import type { TransactionSql } from 'postgres';
import * as repo from './repo.ts';

interface Step {
  id: string;
  version: number;
  body: ContentBody<'step'>;
}

/** The scenario's published steps with their full (private) bodies, validated. O(n). */
export async function loadSteps(tx: TransactionSql, scenarioId: string): Promise<Step[]> {
  return (await repo.stepsOf(tx, scenarioId)).map((r) => ({
    id: r.id,
    version: r.version,
    body: parseContentBody('step', r.body),
  }));
}

type Progress = Pick<ScenarioSummary, 'attempts' | 'best' | 'last'>;
const NO_PROGRESS: Progress = { attempts: 0, best: null, last: null };

async function progressByScenario(tx: TransactionSql, userId: string) {
  const out = new Map<string, Progress>();
  for (const p of await repo.progressOf(tx, userId)) {
    out.set(p.scenario_id, {
      attempts: p.attempts,
      best: p.best_score,
      last: { percent: p.last_score, at: p.last_at.toISOString() },
    });
  }
  return out;
}

function summary(row: repo.ScenarioRow, progress: Progress | undefined): ScenarioSummary {
  return {
    id: row.id,
    version: row.version,
    position: row.position,
    ...parseContentBody('scenario', row.body),
    stepCount: row.step_count,
    ...(progress ?? NO_PROGRESS),
  };
}

/** GET list: every published scenario by level with the trainee's own progress. O(s + a). */
export async function list(tx: TransactionSql, userId: string): Promise<ScenarioList> {
  const progress = await progressByScenario(tx, userId);
  const rows = await repo.publishedScenarios(tx);
  return { scenarios: rows.map((s) => summary(s, progress.get(s.id))) };
}

/** GET one: the scenario and its steps without grades or feedback; undefined when unpublished. */
export async function detail(
  tx: TransactionSql,
  userId: string,
  scenarioId: string,
): Promise<ScenarioDetail | undefined> {
  const row = await repo.publishedScenario(tx, scenarioId);
  if (!row) return undefined;
  const progress = await progressByScenario(tx, userId);
  const steps = (await loadSteps(tx, scenarioId)).map((s) => ({
    id: s.id,
    version: s.version,
    ...toPublic('step', s.body),
  }));
  return { ...summary(row, progress.get(scenarioId)), steps };
}
