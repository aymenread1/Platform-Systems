// T-21 / T-22: what a test can check in a PDF Chromium printed, without a PDF library — the page
// count and size, the embedded fonts, the document title (UTF-16 in the info dictionary, logical
// order) and every character the text layer can produce (the ToUnicode maps of the embedded fonts:
// Skia maps each shaped Arabic glyph to its presentation form, e.g. U+FECB for an initial ع).
import { inflateSync } from 'node:zlib';
import { buildApp } from '../../apps/server/src/app.ts';
import {
  PDF_LIMITS,
  type PdfEngine,
  type PdfJob,
  type PdfLimits,
  type PdfRenderer,
} from '../../apps/server/src/pdf/renderer.ts';
import * as h from './helpers.ts';
import type * as p from './placement-helpers.ts';

export interface PdfInfo {
  pages: number;
  /** [width, height] of the first page, in points. */
  size: [number, number];
  fonts: string[];
  title: string;
  /** Characters of all ToUnicode maps (each glyph's text). */
  glyphText: Set<string>;
}

function streams(buf: Buffer): string[] {
  const s = buf.toString('latin1');
  const out: string[] = [];
  for (const m of s.matchAll(/(?<!end)stream\r?\n/g)) {
    const start = (m.index as number) + m[0].length;
    const end = s.indexOf('endstream', start);
    const dict = s.slice(s.lastIndexOf('<<', m.index), m.index);
    if (!dict.includes('/FlateDecode')) continue;
    out.push(inflateSync(buf.subarray(start, end)).toString('latin1'));
  }
  return out;
}

const utf16 = (hex: string) =>
  String.fromCodePoint(...(hex.match(/.{4}/g) ?? []).map((x) => Number.parseInt(x, 16)));

/** O(file size). */
export function pdfInfo(buf: Buffer): PdfInfo {
  const s = buf.toString('latin1');
  const box = /\/MediaBox \[0 0 ([0-9.]+) ([0-9.]+)\]/.exec(s);
  const glyphText = new Set<string>();
  for (const cmap of streams(buf).filter(
    (x) => x.includes('beginbfchar') || x.includes('bfrange'),
  )) {
    for (const m of cmap.matchAll(/<([0-9A-F]{4})> <([0-9A-F]{4,})>/g))
      glyphText.add(utf16(m[2] as string));
    for (const m of cmap.matchAll(/<([0-9A-F]{4})> <([0-9A-F]{4})> <([0-9A-F]{4})>/g)) {
      const [lo, hi, dst] = [m[1], m[2], m[3]].map((x) => Number.parseInt(x as string, 16));
      for (let i = 0; i <= (hi as number) - (lo as number); i++) {
        glyphText.add(String.fromCodePoint((dst as number) + i));
      }
    }
  }
  return {
    pages: (s.match(/\/Type \/Page\b/g) ?? []).length,
    size: [Number(box?.[1]), Number(box?.[2])],
    fonts: [
      ...new Set(
        [...s.matchAll(/\/BaseFont \/[A-Z]{6}\+([A-Za-z-]+)/g)].map((m) => m[1] as string),
      ),
    ],
    title: utf16(/\/Title <FEFF([0-9A-F]*)>/.exec(s)?.[1] ?? ''),
    glyphText,
  };
}

/** Arabic presentation forms (shaped glyphs) back to their letters: «ﻋ» → «ع». */
export const letters = (text: Iterable<string>) =>
  new Set([...text].flatMap((t) => [...t.normalize('NFKC')]));

/** T-25: the shared queue's limits without the per-bank cap (for tests of the queue itself). */
export const QUEUE_ONLY: PdfLimits = { ...PDF_LIMITS, perOwner: Number.MAX_SAFE_INTEGER };

/** A promise and its resolve / reject (Promise.withResolvers is not in the tests' lib). */
export function deferred<T>() {
  let resolve: (v: T) => void = () => undefined;
  let reject: (e: unknown) => void = () => undefined;
  const promise = new Promise<T>((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  return { promise, resolve, reject };
}

/** A browser whose renders wait for `gate` and record the HTML they were given. */
export function gatedEngine() {
  const state = { html: [] as string[], running: 0, peak: 0, gate: deferred<void>() };
  const launch = async (): Promise<PdfEngine> => ({
    onDisconnect: () => undefined,
    close: async () => undefined,
    render: async (job: PdfJob) => {
      state.html.push(job.html);
      state.running += 1;
      state.peak = Math.max(state.peak, state.running);
      await state.gate.promise;
      state.running -= 1;
      return Buffer.from('%PDF-1.4 fake');
    },
  });
  return { state, launch };
}

/** The app with a given PDF renderer and verify-link origin. */
export function buildServer(dbs: h.Dbs, clock: p.Clock, pdf?: PdfRenderer) {
  return buildApp({
    sql: dbs.db,
    rateLimits: h.UNLIMITED,
    auth: {
      hmacKey: Buffer.alloc(32, 7),
      certKeys: { current: Buffer.alloc(32, 9) },
      mailer: { sendOtp: async () => {} },
      now: () => new Date(clock.now),
    },
    publicBaseUrl: 'https://hub.example.sa',
    ...(pdf ? { pdf } : {}),
  });
}
