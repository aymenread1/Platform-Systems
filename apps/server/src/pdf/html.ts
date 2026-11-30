import { readFileSync } from 'node:fs';

// Building blocks of the PDF templates: HTML escaping and the platform fonts as inline @font-face
// rules (ADR-0004: nothing is fetched while rendering; see fonts/SOURCE.txt for origin and license).

const ENTITIES: Readonly<Record<string, string>> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

/** Text for an HTML element or a quoted attribute. O(n). */
export const esc = (text: string): string => text.replace(/[&<>"']/g, (c) => ENTITIES[c] as string);

// Unicode ranges from @fontsource 5.3.0 (arabic-*.css and latin-*.css).
const ARABIC =
  'U+0600-06FF,U+0750-077F,U+0870-088E,U+0890-0891,U+0897-08E1,U+08E3-08FF,U+200C-200E,' +
  'U+2010-2011,U+204F,U+2E41,U+FB50-FDFF,U+FE70-FE74,U+FE76-FEFC';
const LATIN =
  'U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,' +
  'U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD';

const FACES: ReadonlyArray<[family: string, weight: number, file: string, range: string]> = [
  ['IBM Plex Sans Arabic', 400, 'ibm-plex-sans-arabic-arabic-400-normal', ARABIC],
  ['IBM Plex Sans Arabic', 700, 'ibm-plex-sans-arabic-arabic-700-normal', ARABIC],
  ['IBM Plex Sans Arabic', 400, 'ibm-plex-sans-arabic-latin-400-normal', LATIN],
  ['IBM Plex Sans Arabic', 700, 'ibm-plex-sans-arabic-latin-700-normal', LATIN],
  ['Montserrat', 600, 'montserrat-latin-600-normal', LATIN],
  ['Montserrat', 700, 'montserrat-latin-700-normal', LATIN],
];

let cached: string | null = null;

/** The @font-face rules with the woff2 files inline (read once, ~250 KB of CSS). */
export function fontFaces(): string {
  if (cached) return cached;
  cached = FACES.map(([family, weight, file, range]) => {
    const data = readFileSync(new URL(`./fonts/${file}.woff2`, import.meta.url)).toString('base64');
    return `@font-face{font-family:'${family}';font-style:normal;font-weight:${weight};font-display:block;src:url(data:font/woff2;base64,${data}) format('woff2');unicode-range:${range}}`;
  }).join('\n');
  return cached;
}

/** The platform identity (apps/web/src/styles/tokens.css, light theme). */
export const BRAND = {
  purple: '#7338c3',
  teal: '#25c0c2',
  ink: '#414042',
  muted: '#6b6b74',
  line: '#e3e1ea',
  lav: '#f4effb',
  beluga: '#f0f1f1',
  ar: "'IBM Plex Sans Arabic', sans-serif",
  en: "'Montserrat', 'IBM Plex Sans Arabic', sans-serif",
} as const;
