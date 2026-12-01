import { importTemplate } from '@beh/shared';
import { useState } from 'preact/hooks';
import { fetchMe } from '../lib/auth.ts';
import { precheck, type UploadOutcome, uploadOutcome } from '../lib/imports.ts';

/** Saves the CSV template (UTF-8 with BOM, so Excel shows Arabic correctly). */
export function downloadTemplate() {
  const url = URL.createObjectURL(new Blob([importTemplate()], { type: 'text/csv;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = 'users-template.csv';
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/**
 * FR-07 upload with progress. fetch() cannot report upload progress, so this one call uses
 * XMLHttpRequest (same origin, the session cookie goes with it). A 401 asks /me once, which
 * returns the app to sign-in through the usual handler.
 */
function send(file: File, onProgress: (pct: number) => void): Promise<UploadOutcome> {
  return new Promise((done) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/v1/admin/imports');
    xhr.responseType = 'json';
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) onProgress(Math.round((e.loaded / e.total) * 100));
    };
    xhr.onload = () => {
      const out = uploadOutcome(
        xhr.status,
        xhr.response,
        xhr.getResponseHeader('retry-after'),
        Date.now(),
      );
      if (!out.ok && out.error?.kind === 'unauthorized') void fetchMe();
      done(out);
    };
    xhr.onerror = () => done(uploadOutcome(0, null, null, Date.now()));
    const form = new FormData();
    form.append('file', file, file.name);
    xhr.send(form);
  });
}

export function useUpload() {
  const [progress, setProgress] = useState<number | null>(null);
  const run = async (file: File): Promise<UploadOutcome> => {
    const early = precheck(file);
    if (early) return early;
    setProgress(0);
    const out = await send(file, setProgress);
    setProgress(null);
    return out;
  };
  return { progress, run };
}
