import { z } from 'zod';
import { levelSchema } from './content.ts';
import { phraseHitSchema } from './phrases.ts';

/**
 * T-12 / FR-14: the trainee's home page. The decision logic is here, pure, so the server and the
 * tests share one definition of «الخطوة التالية» and of the completion percentage.
 */

/**
 * Completion percentage of `done` of `total` units, rounded half up in integer arithmetic
 * (⌊(200d + t) / 2t⌋). It never claims more or less than the truth at the ends: 100 only when every
 * unit is done, and at least 1 once one is. 0 units → 0. Throws RangeError for done outside
 * [0, total]. O(1).
 */
export function completionPercent(done: number, total: number): number {
  if (!Number.isSafeInteger(done) || !Number.isSafeInteger(total) || done < 0 || done > total) {
    throw new RangeError('done must be an integer in [0, total]');
  }
  if (total === 0 || done === 0) return 0;
  if (done === total) return 100;
  return Math.min(99, Math.max(1, Math.floor((200 * done + total) / (2 * total))));
}

export interface HomeUnit {
  id: string;
  completed: boolean;
}

export type NextStep =
  | { kind: 'placement' }
  | { kind: 'unit'; unitId: string }
  | { kind: 'simulator' };

/**
 * FR-14 decision table: no placement attempt → placement (whatever the units); else the first
 * incomplete unit in course order; else (every unit complete, or none published) the simulator
 * (the final exam takes this place when it is built, T-13). O(u).
 */
export function nextStep(placed: boolean, units: readonly HomeUnit[]): NextStep {
  if (!placed) return { kind: 'placement' };
  const open = units.find((u) => !u.completed);
  return open ? { kind: 'unit', unitId: open.id } : { kind: 'simulator' };
}

/** Days since 1970-01-01 in Riyadh (UTC+3), the platform's calendar day. O(1). */
export function riyadhDay(now: Date): number {
  return Math.floor((now.getTime() + 3 * 3_600_000) / 86_400_000);
}

/**
 * Index of the phrase of the day among `count` phrases: the Riyadh day number mod count, so the
 * same day gives the same phrase to everyone and every phrase comes round in turn. Null when there
 * are none. O(1).
 */
export function phraseOfDayIndex(now: Date, count: number): number | null {
  if (!Number.isSafeInteger(count) || count < 0) throw new RangeError('count must be ≥ 0');
  return count === 0 ? null : riyadhDay(now) % count;
}

export const homeSchema = z.strictObject({
  /** The level of the first (official) placement attempt, null before any. */
  level: z.strictObject({ level: levelSchema, score: z.int().min(0).max(100) }).nullable(),
  completion: z.strictObject({
    done: z.int().min(0),
    total: z.int().min(0),
    percent: z.int().min(0).max(100),
  }),
  next: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('placement') }),
    z.strictObject({
      kind: z.literal('unit'),
      unitId: z.uuid(),
      title_en: z.string(),
      title_ar: z.string(),
      position: z.int().min(1),
    }),
    z.strictObject({ kind: z.literal('simulator') }),
  ]),
  phraseOfDay: phraseHitSchema.nullable(),
});
export type Home = z.infer<typeof homeSchema>;
