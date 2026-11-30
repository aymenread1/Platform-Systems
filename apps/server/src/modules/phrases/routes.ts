import { phraseListSchema, phraseQuerySchema } from '@beh/shared';
import type { FastifyInstance } from 'fastify';
import { sendProblem } from '../../problem.ts';
import { inTenant, NotFoundError, requireRole } from '../auth/session.ts';
import type { PhraseIndex } from './service.ts';

/**
 * FR-12, trainee, manager and bank admin:
 * GET /api/v1/learn/phrases?q=&unit= — the published phrases whose English or Arabic text
 *   contains `q` (case, hamza forms, tashkeel and tatweel ignored; `q` over 100 characters is cut
 *   to 100, not refused), optionally of one unit. 200 with the units and the matches ·
 *   422 a malformed unit id, an unknown query parameter or a repeated one · 404 a well-formed id
 *   that is not a published unit.
 */
export function registerPhrases(app: FastifyInstance, index: PhraseIndex): void {
  const guard = { preHandler: requireRole('trainee', 'manager', 'bank_admin') };

  app.get('/api/v1/learn/phrases', guard, async (req, reply) => {
    const query = phraseQuerySchema.safeParse(req.query);
    if (!query.success) return sendProblem(reply, 422);
    const out = await inTenant(req, (tx) => index.search(tx, query.data));
    if (!out) throw new NotFoundError();
    return phraseListSchema.parse(out);
  });
}
