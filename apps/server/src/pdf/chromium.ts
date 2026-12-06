import { type BrowserContext, chromium } from 'playwright-core';
import type { PdfEngine, PdfJob } from './renderer.ts';

// ADR-0004: the Playwright adapter of the PDF renderer. Each document gets a fresh browser context
// with JavaScript off and every network request aborted (the HTML is self-contained: inline fonts,
// inline SVG), so a name typed into the platform can neither run script nor reach the network.

/** «page / pages» in the bottom margin, digits only (the margin has no access to the page fonts). */
const FOOTER =
  '<div style="width:100%;font-size:8px;color:#6b6b74;text-align:center;font-family:sans-serif">' +
  '<span class="pageNumber"></span> / <span class="totalPages"></span></div>';

/** Prints `job` in a context that has no script and no network. */
async function print(context: BrowserContext, job: PdfJob): Promise<Buffer> {
  await context.route('**/*', (route) => route.abort());
  const page = await context.newPage();
  await page.setContent(job.html, { waitUntil: 'load' });
  return page.pdf({
    format: 'A4',
    landscape: job.landscape,
    printBackground: true,
    preferCSSPageSize: true,
    displayHeaderFooter: job.pageNumbers,
    headerTemplate: '<span></span>',
    footerTemplate: FOOTER,
  });
}

/**
 * Launches headless Chromium: `executablePath` (PDF_CHROMIUM_PATH, e.g. the system image's
 * Chromium) or else the browser Playwright installed for this version of playwright-core.
 * T-25: always with Chromium's own sandbox (`chromiumSandbox: true`), a second wall around the
 * renderer besides no script and no network. Container note (ADR-0004): the sandbox needs user
 * namespaces, so the image runs as a non-root user with a seccomp profile that allows them (as in
 * Playwright's Docker guide); never turn it off with --no-sandbox. If the platform refuses, the
 * launch fails, renders answer 503 PDF_BUSY and the error is logged.
 */
export async function launchChromium(executablePath?: string): Promise<PdfEngine> {
  const browser = await chromium.launch({
    ...(executablePath ? { executablePath } : {}),
    chromiumSandbox: true,
    args: ['--disable-dev-shm-usage'],
  });
  return {
    onDisconnect: (fn) => {
      browser.once('disconnected', fn);
    },
    close: () => browser.close(),
    render: async (job: PdfJob, signal: AbortSignal) => {
      const context = await browser.newContext({ javaScriptEnabled: false });
      // Closed once: on abort (which makes the pending print reject at once) or when done. A close
      // that fails is not the caller's problem: the print either produced its file or already
      // failed with its own error, which is the one thrown.
      let closing: Promise<unknown> | null = null;
      const shut = () => {
        closing ??= context.close().then(
          () => null,
          (err: unknown) => err,
        );
        return closing;
      };
      signal.addEventListener('abort', shut, { once: true });
      // The deadline may have passed while the context was being created.
      if (signal.aborted) await shut();
      try {
        return await print(context, job);
      } finally {
        signal.removeEventListener('abort', shut);
        await shut();
      }
    },
  };
}
