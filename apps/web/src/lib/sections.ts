import type { Role } from '@beh/shared';
import type { ComponentType } from 'preact';
import { resolveTab } from './router.ts';

/**
 * The first GET of the landing views whose largest paint waits on data (the trainee home), exactly
 * as its lib builds it (checked by tests/unit/web-sections.test.ts), so the prefetched answer is
 * the one the view asks for. Reports and audit paint their largest element (the filter hint, the
 * intro) before any data, so their GET stays where it is: prefetching it only added bytes before
 * that paint (Lighthouse: audit 2.32 → 2.42 s).
 */
export const FIRST_DATA: Readonly<Record<string, string>> = {
  home: '/learn/home',
};

const memo = new Map<string, Promise<ComponentType | null>>();

/**
 * One load per section (views/section-views.ts names the chunks); null when its chunk failed (the view then offers a reload). A failure is
 * not kept, so a later open tries again. O(1).
 */
export function loadSection(
  key: string,
  loader?: () => Promise<ComponentType>,
): Promise<ComponentType | null> | undefined {
  if (!loader) return undefined;
  let p = memo.get(key);
  if (!p) {
    p = loader().then(
      (view) => view,
      () => {
        memo.delete(key);
        return null;
      },
    );
    memo.set(key, p);
  }
  return p;
}

/**
 * Faces the landing view's largest text needs, asked for with its data instead of after the data
 * has rendered: the home's phrase of the day is Montserrat 700.
 */
export const FIRST_FONTS: Readonly<Record<string, readonly string[]>> = {
  home: ['700 19px Montserrat'],
};

export interface PreloadDeps {
  load: (key: string) => unknown;
  prefetch: (path: string) => void;
  font: (spec: string) => void;
}

/**
 * FIX-28 (NFR-11, LCP): as soon as /session names the role, start the landing view's data and its
 * chunk together, instead of chunk → mount → data one after the other.
 */
export function preloadSection(role: Role, hash: string, deps: PreloadDeps): void {
  const key = resolveTab(role, hash).key;
  const path = FIRST_DATA[key];
  if (path) deps.prefetch(path);
  for (const spec of FIRST_FONTS[key] ?? []) deps.font(spec);
  deps.load(key);
}
