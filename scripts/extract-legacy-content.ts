// T-07 / FR-24: one-off extractor from legacy/banking-english-hub.html to db/seed/content.json.
//   node scripts/extract-legacy-content.ts && npx biome format --write db/seed/content.json
// Reads UNITS, GLOSS, PLACE and SCEN with the strict literal reader (nothing is executed). TEAM
// (demo staff and scores) is deliberately never read. tests/unit/content-seed.test.ts re-runs the
// extraction and fails if the committed JSON drifts from the prototype.
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import type { ContentSeedItem } from '@beh/shared';
import { contentId, parseSeed } from '../apps/server/src/db/content-seed.ts';
import { type Literal, readConst } from './js-literal.ts';

export const legacyFile = fileURLToPath(
  new URL('../legacy/banking-english-hub.html', import.meta.url),
);
export const seedFile = fileURLToPath(new URL('../db/seed/content.json', import.meta.url));

const list = (v: Literal | undefined): Literal[] => {
  if (!Array.isArray(v)) throw new TypeError('expected an array');
  return v;
};
const rec = (v: Literal | undefined): Record<string, Literal> => {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) throw new TypeError('expected {}');
  return v;
};

type Item = ContentSeedItem;
const item = (
  key: string,
  kind: Item['kind'],
  parent: string | null,
  position: number,
  body: unknown,
) => ({ key, kind, parent, position, body }) satisfies Item;

/** [text, options, correct, weight?, listen?] → a question body. */
function question(q: Literal[], weight: number | undefined): Record<string, unknown> {
  const [text, options, correct, w, listen] = q;
  const body: Record<string, unknown> = { text, options: list(options), correct };
  body.weight = weight ?? w;
  if (listen !== undefined) body.listen = listen;
  return body;
}

function units(src: string): Item[] {
  return list(readConst(src, 'UNITS')).flatMap((u, i) => {
    const unit = rec(u);
    const key = `unit:${i + 1}`;
    return [
      item(key, 'unit', null, i + 1, { title_en: unit.t, title_ar: unit.a, objectives_ar: unit.o }),
      ...list(unit.p).map((p, j) => {
        const [en, ar] = list(p);
        return item(`${key}/phrase:${j + 1}`, 'phrase', key, j + 1, { en, ar });
      }),
      ...list(unit.q).map((q, j) =>
        item(`${key}/quiz:${j + 1}`, 'quiz_q', key, j + 1, question(list(q), 1)),
      ),
    ];
  });
}

function scenarios(src: string): Item[] {
  return list(readConst(src, 'SCEN')).flatMap((s, i) => {
    const scen = rec(s);
    const key = `scenario:${String(scen.id)}`;
    const head = { slug: scen.id, title_en: scen.t, title_ar: scen.a, level: scen.lvl };
    return [
      item(key, 'scenario', null, i + 1, head),
      ...list(scen.steps).map((st, j) => {
        const [prompt, opts] = list(st);
        const stepKey = `${key}/step:${j + 1}`;
        const options = list(opts).map((o, k) => {
          const [text, grade, feedback_ar] = list(o);
          return { id: contentId(`${stepKey}/option:${k + 1}`), text, grade, feedback_ar };
        });
        return item(stepKey, 'step', key, j + 1, { prompt, options });
      }),
    ];
  });
}

/** Every importable item of the prototype, validated against the content schemas. */
export function extract(src: string): ContentSeedItem[] {
  const terms = list(readConst(src, 'GLOSS')).map((g, i) => {
    const [term, ar, definition] = list(g);
    return item(`term:${i + 1}`, 'term', null, i + 1, { term, ar, definition });
  });
  const placement = list(readConst(src, 'PLACE')).map((q, i) =>
    item(`placement:${i + 1}`, 'placement_q', null, i + 1, question(list(q), undefined)),
  );
  return parseSeed([...units(src), ...terms, ...placement, ...scenarios(src)]);
}

if (import.meta.main) {
  const items = extract(await readFile(legacyFile, 'utf8'));
  await writeFile(seedFile, `${JSON.stringify(items, null, 2)}\n`);
  console.log(`wrote ${items.length} items to ${seedFile}`);
}
