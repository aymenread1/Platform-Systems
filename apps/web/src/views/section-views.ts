import type { ComponentType } from 'preact';
import { prefetch } from '../lib/api.ts';
import { loadSection, type PreloadDeps } from '../lib/sections.ts';

/** Built sections, each its own chunk, fetched the first time its tab opens (or is preloaded). */
export const VIEWS: Readonly<Record<string, () => Promise<ComponentType>>> = {
  home: () => import('./home.tsx').then((m) => m.Home),
  placement: () => import('./placement.tsx').then((m) => m.Placement),
  units: () => import('./units.tsx').then((m) => m.Units),
  vocab: () => import('./vocab.tsx').then((m) => m.Vocab),
  phrases: () => import('./phrases.tsx').then((m) => m.Phrases),
  sim: () => import('./simulator.tsx').then((m) => m.Simulator),
  final: () => import('./final.tsx').then((m) => m.Final),
  tenants: () => import('./tenants.tsx').then((m) => m.Tenants),
  content: () => import('./content.tsx').then((m) => m.Content),
  branches: () => import('./branches.tsx').then((m) => m.Branches),
  users: () => import('./users.tsx').then((m) => m.Users),
  import: () => import('./imports.tsx').then((m) => m.Imports),
  branch: () => import('./reports.tsx').then((m) => m.BranchBoard),
  reports: () => import('./reports.tsx').then((m) => m.Reports),
  audit: () => import('./audit.tsx').then((m) => m.Audit),
};

/** The section's view, loaded once (lib/sections.ts loadSection). */
export const openSection = (key: string) => loadSection(key, VIEWS[key]);

/** What preloadSection starts once /session has answered: the view's chunk, first GET and face. */
export const PRELOAD: PreloadDeps = {
  load: openSection,
  prefetch,
  // A face that fails to load falls back to the next family of --en, exactly as CSS would.
  font: (spec) => void document.fonts.load(spec).then(undefined, () => []),
};
