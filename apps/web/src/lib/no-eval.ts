// FIX-28 (D2-15): imported first by main.tsx, so zod's eval probe is off before any schema of
// @beh/shared is built (ES modules evaluate their imports in order). See packages/shared/src/csp.ts.
import { zodWithoutEval } from '@beh/shared/csp';

zodWithoutEval();
