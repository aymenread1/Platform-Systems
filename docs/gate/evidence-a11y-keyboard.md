# Quality gate — keyboard review and browser matrix (FIX-10, D-16)

> 2026-12-01 · branch `feat/T-27-quality-gate` (working tree) · Windows 11 Pro, Node 26.13.1, Playwright 1.65 · thresholds: QUALITY (أ) usability «WCAG 2.2 AA … with a manual keyboard review» and compatibility «last two versions of Chrome, Edge, Safari and Firefox».

## 1. Browser matrix (`npm run test:e2e` → `tests/e2e/run-all.ts`)

Each project runs in its own `playwright test --project` invocation (fresh global setup and server). Chromium runs every spec; the others run every spec except `certificate.spec.ts` (the reference image of the server's own Chromium PDF page, not drawn by a user's browser).

| Project  | Engine / version                             | Specs                     | Result here  | Notes                                                                                                                                                                                                                                                                                                                                                            |
| -------- | -------------------------------------------- | ------------------------- | ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| chromium | Chromium (Playwright 1.65 build)             | all (incl. axe, keyboard) | PASS 55/55   |                                                                                                                                                                                                                                                                                                                                                                  |
| msedge   | Microsoft Edge 158 (channel `msedge`)        | all but certificate image | PASS 54/54   | installed on this machine                                                                                                                                                                                                                                                                                                                                        |
| webkit   | WebKit 27.2 (Safari's engine, Windows build) | all but certificate image | PASS 54/54   | through HTTPS (`tests/e2e/tls-proxy.ts`): WebKit keeps no `Secure` cookie from `http://localhost`, and the session cookie is `__Host-sid; Secure` (as in production behind TLS)                                                                                                                                                                                  |
| firefox  | Firefox 159 (Playwright build)               | all but certificate image | NOT RUN HERE | the browser cannot start in this sandboxed session: Windows refuses its side-by-side activation (`Dependent Assembly mozglue … could not be found`, Application event log, SideBySide) — also after `npx playwright install --force firefox`. The project is configured and part of `npm run test:e2e`; it must pass on the gate machine or in CI before release |

Cross-browser defects found and fixed in product code:

- **PDF downloads were empty in Microsoft Edge (FR-17 report PDF, FR-19 certificate)**: Edge 158 answers the page's `fetch()` with an empty 204 when the response is a PDF that carries `Content-Disposition`, or when the URL ends in `.pdf`. A PDF the page fetches (`Sec-Fetch-Dest: empty`) now names itself in `X-Filename` (`apps/server/src/attachment.ts`, read by `apps/web/src/lib/download.ts`), and the certificate button uses `GET /api/v1/learn/certificate/file` (same handler; `.pdf` path kept). Other requests keep `attachment`.

- **Date filter (FR-16) ignored typed dates where the browser has no date picker** (`apps/web/src/views/report-summary.tsx` `DateField`): it listened to `change` only; a text-fallback date field fires `change` only on blur. Now `input` (same value once a date is complete).
- **Focus not visible on the date field's calendar button in Chromium/Edge** (WCAG 2.4.7, `apps/web/src/styles/base.css`): with focus on that inner button the field matched neither `:focus` nor `:focus-visible`; the field now gets the same 3 px ring through `:focus-within`.
- **Language switch kept focus only where a click focuses buttons** (`apps/web/src/ui/top-bar.tsx`): Safari does not focus a clicked button; the switch now keeps focus explicitly after changing the language.

Test-environment adaptations (not product defects): WebKit's downloads are cancelled when its artifacts folder path has non-ASCII characters (this repository's folder is Arabic) → WebKit `outputDir` in the OS temp folder; Playwright cannot grant clipboard permissions in WebKit → the copy spec records the page's own `writeText` there; WebKit does not reuse a `preload as=fetch` response → two `/session` requests there (one elsewhere).

## 2. Keyboard review (`tests/e2e/keyboard.spec.ts`, every project)

Automated walk with the keyboard only (Tab, Shift+Tab, Enter, Space, Escape; no mouse call):

| Flow              | Pages walked                                                                                                                   | Checks on every Tab stop                                                                                                                                                                                                                                               | Result                        |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------- |
| Trainee core flow | sign-in (email, code), privacy notice, home, placement, units, vocabulary, simulator, phrases, final; units again at 360 × 640 | visible focus indicator (outline ≥ 2 px or box shadow) — 2.4.7; not entirely hidden by other content, e.g. the sticky tab bar (a point of the element is topmost) — 2.4.11; every visible control reached; Tab leaves the page (no trap) — 2.1.2; Shift+Tab steps back | PASS (Chromium, Edge, WebKit) |
| Manager reports   | branch dashboard, reports (filters, table, sort headers, export buttons); reports at 360 × 640                                 | as above; sort by Enter and by Space (`aria-sort` changes)                                                                                                                                                                                                             | PASS (Chromium, Edge, WebKit) |
| Modal dialog      | users → «حذف بيانات … وإخفاء هويته»                                                                                            | focus stays inside the open dialog; Escape closes it and focus returns to the opening button; nothing erased                                                                                                                                                           | PASS (Chromium, Edge, WebKit) |

WebKit note: Safari's Tab skips links unless the user enables «Press Tab to highlight each item» (or uses Option+Tab), which Playwright's WebKit build cannot set; there the walk covers every other control and tab-bar links are focused by script, then opened with Enter.

## 3. Manual checklist (to sign)

The automated walk above covers the items marked «auto». The remaining items need a person with a real screen reader and a Mac/iPhone; they are not claimed here.

| #   | Item                                                                                         | How                        | Status                        |
| --- | -------------------------------------------------------------------------------------------- | -------------------------- | ----------------------------- |
| 1   | Every control reachable and operable by keyboard                                             | auto (§2)                  | pass (Chromium, Edge, WebKit) |
| 2   | Focus always visible                                                                         | auto (§2)                  | pass                          |
| 3   | Focus never hidden by sticky content (2.4.11)                                                | auto (§2), 1280 and 360 px | pass                          |
| 4   | No keyboard trap; dialogs close with Escape                                                  | auto (§2)                  | pass                          |
| 5   | Logical focus order in RTL (right to left, top to bottom)                                    | manual                     | open                          |
| 6   | Screen reader (NVDA + Firefox, VoiceOver + Safari) announces names, states and live messages | manual                     | open                          |
| 7   | Safari on macOS with «Press Tab to highlight each item», and iOS Safari with a keyboard      | manual                     | open                          |

Reviewer: ______________ · Date: ______________ · Signature: ______________
