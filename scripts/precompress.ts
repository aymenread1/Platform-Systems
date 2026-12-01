// NFR-11: build-time compression of the built web app (node:zlib only, no dependency). For each
// text asset it writes <file>.br (quality 11) and <file>.gz (level 9) beside it; the server serves
// them by Accept-Encoding (@fastify/static preCompressed). woff2/png are already compressed, and a
// copy that saves nothing is not written (the server then falls back to the plain file).
//   node scripts/precompress.ts apps/web/dist
import { readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { brotliCompressSync, constants, gzipSync } from 'node:zlib';

const TEXT = new Set(['.js', '.css', '.html', '.svg', '.json', '.txt', '.webmanifest']);
/** Below this a compressed copy cannot pay for its own headers. */
const MIN_BYTES = 1024;

async function compressFile(file: string): Promise<void> {
  const raw = await readFile(file);
  if (raw.length < MIN_BYTES) return;
  const br = brotliCompressSync(raw, {
    params: {
      [constants.BROTLI_PARAM_QUALITY]: constants.BROTLI_MAX_QUALITY,
      [constants.BROTLI_PARAM_SIZE_HINT]: raw.length,
    },
  });
  const gz = gzipSync(raw, { level: 9 });
  if (br.length < raw.length) await writeFile(`${file}.br`, br);
  if (gz.length < raw.length) await writeFile(`${file}.gz`, gz);
}

/** Compresses every text file under `dir` (recursively). O(total bytes). */
export async function precompress(dir: string): Promise<void> {
  const entries = await readdir(dir, { withFileTypes: true, recursive: true });
  const files = entries
    .filter((e) => e.isFile() && TEXT.has(path.extname(e.name)))
    .map((e) => path.join(e.parentPath, e.name));
  await Promise.all(files.map(compressFile));
}

if (import.meta.main) {
  const dir = process.argv[2];
  if (!dir) throw new Error('usage: node scripts/precompress.ts <dir>');
  await precompress(path.resolve(dir));
}
