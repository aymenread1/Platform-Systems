import {
  completionPercent,
  type Home,
  levelSchema,
  nextStep,
  parseContentBody,
  phraseOfDayIndex,
} from '@beh/shared';
import type { TransactionSql } from 'postgres';
import type { PhraseIndex } from '../phrases/service.ts';
import * as placement from '../placement/repo.ts';
import * as units from '../units/repo.ts';

function withUnit(unitId: string, published: units.ContentRow[]): Home['next'] {
  const unit = published.find((u) => u.id === unitId) as units.ContentRow;
  const body = parseContentBody('unit', unit.body);
  return {
    kind: 'unit',
    unitId,
    title_en: body.title_en,
    title_ar: body.title_ar,
    position: unit.position,
  };
}

/**
 * FR-14: the trainee's home, read for the session's own user inside the tenant transaction.
 * Level: the first (official) placement attempt. Completion: completed units that are still
 * published ÷ published units. O(u + c + a + p) for u units, c completions, a placement attempts
 * and p phrases (the phrase pool comes from the cached index).
 */
export async function home(
  tx: TransactionSql,
  userId: string,
  now: Date,
  index: PhraseIndex,
): Promise<Home> {
  const published = await units.publishedUnits(tx);
  const completed = new Set((await units.completionsOf(tx, userId)).map((c) => c.unit_id));
  const first = (await placement.attemptsOf(tx, userId))[0];
  const list = published.map((u) => ({ id: u.id, completed: completed.has(u.id) }));
  const done = list.filter((u) => u.completed).length;
  const step = nextStep(first !== undefined, list);
  const phrases = await index.all(tx);
  const at = phraseOfDayIndex(now, phrases.length);
  return {
    level: first ? { level: levelSchema.parse(first.level), score: Number(first.score) } : null,
    completion: { done, total: list.length, percent: completionPercent(done, list.length) },
    next: step.kind === 'unit' ? withUnit(step.unitId, published) : step,
    phraseOfDay: at === null ? null : (phrases[at] ?? null),
  };
}
