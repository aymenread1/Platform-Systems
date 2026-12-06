import {
  normalizeSearch,
  type PhraseHit,
  type PhraseList,
  type PhraseQuery,
  parseContentBody,
} from '@beh/shared';
import type { TransactionSql } from 'postgres';
import * as units from '../units/repo.ts';
import * as repo from './repo.ts';

interface Entry {
  hit: PhraseHit;
  /** normalizeSearch(en) and normalizeSearch(ar), computed once per cache build. */
  en: string;
  ar: string;
}

interface Snapshot {
  stamp: string;
  unitList: PhraseList['units'];
  entries: Entry[];
}

/**
 * FR-12: the published phrases (≤ 500) held in memory with their normalised text, so a search is
 * a scan with no read of the phrases themselves. Content is global, so one snapshot serves every
 * bank. Invalidation: each request reads contentStamp (one cheap aggregate query) and rebuilds
 * when it differs from the snapshot's, so a publish shows on the very next request, in every
 * process, with no signal to deliver.
 */
export class PhraseIndex {
  private snap: Snapshot | undefined;
  /** How many times the snapshot was rebuilt (tests read it to prove the cache is used). */
  builds = 0;

  /** The current snapshot, rebuilt when the content changed. O(1) unchanged, else O(p log p). */
  private async current(tx: TransactionSql): Promise<Snapshot> {
    const stamp = await repo.contentStamp(tx);
    if (this.snap?.stamp === stamp) return this.snap;
    this.snap = await this.build(tx, stamp);
    this.builds++;
    return this.snap;
  }

  private async build(tx: TransactionSql, stamp: string): Promise<Snapshot> {
    const published = await units.publishedUnits(tx);
    const rank = new Map(published.map((u, i) => [u.id, i]));
    const rows = (await repo.publishedPhrases(tx))
      .filter((p) => rank.has(p.parent_id))
      .sort(
        (a, b) =>
          (rank.get(a.parent_id) as number) - (rank.get(b.parent_id) as number) ||
          a.position - b.position ||
          (a.id < b.id ? -1 : 1),
      );
    const entries = rows.map((r) => {
      const body = parseContentBody('phrase', r.body);
      const hit = { id: r.id, unitId: r.parent_id, en: body.en, ar: body.ar };
      return { hit, en: normalizeSearch(body.en), ar: normalizeSearch(body.ar) };
    });
    const unitList = published.map((u) => {
      const b = parseContentBody('unit', u.body);
      return { id: u.id, title_en: b.title_en, title_ar: b.title_ar };
    });
    return { stamp, unitList, entries };
  }

  /** Every published phrase in course order (the pool of «عبارة اليوم»). */
  async all(tx: TransactionSql): Promise<PhraseHit[]> {
    return (await this.current(tx)).entries.map((e) => e.hit);
  }

  /**
   * The phrases whose English or Arabic text contains the normalised query, optionally of one
   * unit, in course order; undefined when `unit` is not a published unit. O(p × L) for p phrases
   * of length L (≤ 500 × ~300 characters).
   */
  async search(tx: TransactionSql, query: PhraseQuery): Promise<PhraseList | undefined> {
    const snap = await this.current(tx);
    const { unit } = query;
    if (unit && !snap.unitList.some((u) => u.id === unit)) return undefined;
    const needle = normalizeSearch(query.q);
    const phrases = snap.entries
      .filter(
        (e) => (!unit || e.hit.unitId === unit) && (e.en.includes(needle) || e.ar.includes(needle)),
      )
      .map((e) => e.hit);
    return { units: snap.unitList, phrases };
  }
}
