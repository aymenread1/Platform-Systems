import { useState } from 'preact/hooks';
import {
  DOWNLOAD_TEXT,
  type DownloadedFile,
  downloadErrorText,
  fetchFile,
} from '../lib/download.ts';

/** Hands a fetched file to the browser's download (an object URL freed right after). */
function save(file: DownloadedFile): void {
  const url = URL.createObjectURL(file.blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = file.filename;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

interface Props {
  /** API path under /api/v1. */
  path: string;
  label: string;
  /** Name used if the answer carries none. */
  fallbackName: string;
  ghost?: boolean;
  /** Accessible name when the visible label repeats on the page (e.g. one per user). */
  ariaLabel?: string;
}

/**
 * FR-17 / FR-19: a button that fetches a file and downloads it. While it works the button says so
 * (aria-busy, not clickable twice); a refusal is shown under it (role=alert).
 */
export function DownloadButton(p: Props) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const onClick = async () => {
    if (busy) return;
    setBusy(true);
    setError('');
    const res = await fetchFile(p.path, p.fallbackName);
    setBusy(false);
    if (res.ok) save(res.file);
    else if (res.error.kind !== 'unauthorized') setError(downloadErrorText(res.error));
  };
  return (
    <div class="download">
      <button
        type="button"
        class={p.ghost ? 'btn ghost' : 'btn'}
        aria-busy={busy}
        aria-disabled={busy}
        aria-label={p.ariaLabel}
        onClick={onClick}
      >
        {busy ? DOWNLOAD_TEXT.preparing : p.label}
      </button>
      {error && (
        <p class="msg err" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
