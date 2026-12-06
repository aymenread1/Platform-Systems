// FIX-02 / FIX-03 (QUALITY ب): a deterministic strength-3 covering array, for the worst-case
// tables over more than four variables (FR-04, FR-07, FR-16, FR-17). A full product of k variables
// of 7 values is 7^k rows (7^5 = 16,807, 7^6 = 117,649 API calls); a 3-wise array holds every
// combination of values of ANY three variables in some row, with a few hundred rows. Faults that
// need four or more variables at a chosen value at once are the residual risk; the variables where
// such an interaction is known are crossed in full by the tests themselves.
//
// Greedy (AETG-style, no randomness, so the array and the test names never change between runs):
// take the first uncovered triple, fix its three values, then give every other variable, in order,
// the value that covers most still-uncovered triples with the variables already fixed (ties: the
// lowest value). Repeat until no triple is uncovered. O(rows · k³ · v) for k variables of ≤ v values.

type Triple = readonly [number, number, number];

/** Every (i, j, l) with i < j < l < k. */
function triplesOf(k: number): Triple[] {
  const out: Triple[] = [];
  for (let i = 0; i < k; i++)
    for (let j = i + 1; j < k; j++) for (let l = j + 1; l < k; l++) out.push([i, j, l]);
  return out;
}

const cellOf = (sizes: readonly number[], t: Triple, row: readonly number[]) =>
  ((row[t[0]] as number) * (sizes[t[1]] as number) + (row[t[1]] as number)) *
    (sizes[t[2]] as number) +
  (row[t[2]] as number);

class Coverage {
  readonly triples: Triple[];
  readonly covered: Uint8Array[];
  left: number;
  readonly sizes: readonly number[];
  constructor(sizes: readonly number[]) {
    this.sizes = sizes;
    this.triples = triplesOf(sizes.length);
    this.covered = this.triples.map(
      ([i, j, l]) =>
        new Uint8Array((sizes[i] as number) * (sizes[j] as number) * (sizes[l] as number)),
    );
    this.left = this.covered.reduce((n, c) => n + c.length, 0);
  }

  /** The first uncovered triple as a partial row (-1 = free), or null when all are covered. */
  firstGap(): number[] | null {
    for (const [n, c] of this.covered.entries()) {
      const at = c.indexOf(0);
      if (at < 0) continue;
      const [i, j, l] = this.triples[n] as Triple;
      const row = this.sizes.map(() => -1);
      const sl = this.sizes[l] as number;
      const sj = this.sizes[j] as number;
      row[l] = at % sl;
      row[j] = Math.floor(at / sl) % sj;
      row[i] = Math.floor(at / sl / sj);
      return row;
    }
    return null;
  }

  /** Uncovered triples that `row` (variable `p` set) would cover with the fixed variables. */
  gain(row: readonly number[], p: number): number {
    let n = 0;
    for (const [x, t] of this.triples.entries()) {
      if (!t.includes(p) || t.some((v) => (row[v] as number) < 0)) continue;
      if ((this.covered[x] as Uint8Array)[cellOf(this.sizes, t, row)] === 0) n++;
    }
    return n;
  }

  mark(row: readonly number[]): void {
    for (const [x, t] of this.triples.entries()) {
      const c = this.covered[x] as Uint8Array;
      const at = cellOf(this.sizes, t, row);
      if (c[at] === 0) {
        c[at] = 1;
        this.left--;
      }
    }
  }
}

/** Rows of value indexes (row[p] < sizes[p]) covering every 3-way combination. */
export function coveringArray3(sizes: readonly number[]): number[][] {
  if (sizes.length < 3 || sizes.some((s) => s < 1)) throw new Error('need ≥ 3 variables');
  const cov = new Coverage(sizes);
  const rows: number[][] = [];
  for (let row = cov.firstGap(); row; row = cov.firstGap()) {
    for (let p = 0; p < sizes.length; p++) {
      if ((row[p] as number) >= 0) continue;
      let best = 0;
      let bestGain = -1;
      for (let v = 0; v < (sizes[p] as number); v++) {
        row[p] = v;
        const g = cov.gain(row, p);
        if (g > bestGain) [best, bestGain] = [v, g];
      }
      row[p] = best;
    }
    cov.mark(row);
    rows.push(row);
  }
  return rows;
}

/** 3-way combinations of `sizes` that no row of `rows` holds (0 for a covering array). */
export function missingTriples(rows: readonly (readonly number[])[], sizes: readonly number[]) {
  const cov = new Coverage(sizes);
  for (const r of rows) cov.mark(r);
  return cov.left;
}

/** The array over named value lists: one object per row, each variable set to one of its values. */
export function cover3<T extends Record<string, readonly unknown[]>>(
  values: T,
): Array<{ [K in keyof T]: T[K][number] }> {
  const keys = Object.keys(values) as Array<keyof T>;
  const sizes = keys.map((k) => (values[k] as readonly unknown[]).length);
  return coveringArray3(sizes).map(
    (row) =>
      Object.fromEntries(
        keys.map((k, p) => [k, (values[k] as readonly unknown[])[row[p] as number]]),
      ) as {
        [K in keyof T]: T[K][number];
      },
  );
}
