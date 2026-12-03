# Quality gate — cycle 2 low items (FIX-28: D2-14 … D2-20)

> 2026-12-03 (AST, UTC+3) · branch `feat/T-27-quality-gate` · base HEAD `af5b06c`, changes left uncommitted in the working tree · same machine and method as `evidence-automated-cycle2.md` (Windows 11, i7-10700, Node 26.13.1, PostgreSQL 16 local, k6 at `C:/Program Files/k6/k6.exe`).
> Rule: nothing is PASS without a command run in this pass and its output. Raw outputs: `docs/gate/raw/cycle2-lows/`.
> D2-21 (git tag `v1.0.0`) is not done here: it needs the remote (FIX-22).

## Summary

| Item  | What                                      | Result                                                                                                                                                  | Verdict                    |
| ----- | ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------- |
| D2-14 | LCP margins (target ≤ 2.3 s, median of 3) | sign-in 1.66 → **1.63 s** · trainee home 2.45 → **2.28 s** · manager reports 2.45 → **2.23 s** · platform audit 2.32 → **2.09 s**                       | PASS                       |
| D2-15 | CSP entry in Chrome's Issues panel        | cause: zod's JIT probe `new Function('')` (eval violation of `script-src 'self'`); fixed at the source, CSP unchanged; `inspector-issues` passes on 4/4 | PASS                       |
| D2-16 | RSS after the ramp-to-break               | idle 134.4 MB → peak 410.9 MB at 1,000 VUs → 285.9 MB 95 s after the load → **153.4 MB** from 3 min 25 s on (baseline + 19 MB), flat to the end         | PASS (returns to baseline) |
| D2-17 | Audit list at volume                      | 2,500,000 audit rows (2,000,000 in one bank); worst case 164.1 ms (bank + action, deep page) → **0.14 ms** with migration 030                           | PASS                       |
| D2-18 | `HOST` default                            | kept `0.0.0.0` (containers behind a load balancer, RUNBOOK §1), documented; startup logs `listen address` with host, port and scope                     | PASS                       |
| D2-19 | ZAP HTML report                           | `docs/gate/raw/cycle2/zap-baseline.html` stored, excluded in `biome.json` like cycle 1's                                                                | PASS                       |
| D2-20 | gitleaks clean with a reviewed allowlist  | `.gitleaksignore` (5 fixtures × history + tree fingerprints); history 50 commits **no leaks**; tracked/untracked-not-ignored tree **no leaks**          | PASS                       |

## D2-15 — the CSP issue

Identified with the DevTools protocol (`Audits.enable` → `Audits.issueAdded`, Playwright Chromium, production build on `127.0.0.1:3211`):

```
code: ContentSecurityPolicyIssue
violatedDirective: script-src · contentSecurityPolicyViolationType: kEvalViolation · isReportOnly: false
sourceCodeLocation: /assets/index-D-URqkAa.js line 0 column 19291
```

The column is in zod 4.6.7's `allowsEval` probe (`new F("")` in `zod/v4/core/util.js`), run when the first object schema is built; a second `new Function` compiles the fast parser on the first parse. Both are blocked by `script-src 'self'` and zod falls back, but Chrome records the eval violation on every page. zod reads `globalConfig.jitless` when each object schema is built, so the flag must be set before `@beh/shared` evaluates:

- `packages/shared/src/csp.ts` → `zodWithoutEval()` (`config({ jitless: true })`), exported as `@beh/shared/csp` (no schemas evaluated by that import).
- `apps/web/src/lib/no-eval.ts` calls it; it is the first import of `apps/web/src/main.tsx`. The server keeps the JIT (no CSP applies to it). The CSP in `security.ts` is unchanged (no `'unsafe-eval'`).

Tests (failing first): `tests/unit/zod-no-eval.test.ts` — a `Function` construct counter while importing no-eval then `@beh/shared` and parsing twice: **2 constructions without the fix, 0 with it**. `tests/e2e/health.spec.ts` "NFR-10: the page raises no CSP violation" — a `securitypolicyviolation` listener installed before load; empty list. After the fix the CDP probe returns `[]` and Lighthouse `inspector-issues` passes on every page (best practices 100).

## D2-14 — LCP

Lighthouse 12.8.2, default mobile preset (simulated slow 4G, CPU ×4), Playwright's `chrome-headless-shell` started on its own port **9344** (nothing on 9222), production build on `localhost:3213` with `beh_test` = load seed (5 banks, 2,000 users, 74,100 attempts) + one platform admin + 2,000 audit rows; signed-in pages through `--extra-headers` cookie files in the scratchpad (never in the repository). 3 runs per page.

What dominated: Lantern's LCP was bound by the bytes and request levels before the LCP paint, and the LCP paint itself waited on web fonts discovered late:

- Trainee home: the LCP element (`p.en.home-pod-en`, the phrase of the day) waited on a chain session → home chunk → `/learn/home` → render → **Montserrat 600** (requested only after the data rendered, the last request before LCP).
- Every page: Arabic text pulled the IBM Plex _Latin_ 400/700 faces (39 KB) only for spaces and digits.
- Reports and audit: their LCP elements (filter hint, audit intro) paint before any data; a data prefetch tried in between only added bytes before that paint (audit 2.32 → 2.42 s, run `after1`) and was dropped for them.

Changes (each measured, raw per run: `raw/cycle2-lows/lighthouse-{before,after1..after4}.json`):

1. `apps/web/src/lib/sections.ts` + `views/section-views.ts`: once `/session` names the role, `preloadSection` starts the landing view's chunk, and for the home its first GET (`prefetch('/learn/home')`, consumed once by the view within 10 s, `lib/api.ts`) and its LCP face (`document.fonts.load('700 19px Montserrat')`), instead of chunk → mount → data → paint → font.
2. Plex Latin faces removed (`fonts.css`, the two woff2 files); `--ar` falls back to Montserrat (the brand's Latin face) for Latin glyphs inside Arabic text. Montserrat 400 preloaded with the HTML (used on every page now), like the Arabic 400 face.
3. `.home-pod-en` uses Montserrat 700 (loaded by the shell anyway) instead of a 600 face fetched only for that line (visible change: the phrase of the day is one weight heavier).

| Page                            | Before (3 runs)         | Median | After (3 runs)          | Median     | LCP element                  |
| ------------------------------- | ----------------------- | ------ | ----------------------- | ---------- | ---------------------------- |
| Sign-in `/`                     | 1.607 / 1.660 / 1.665 s | 1.66 s | 1.700 / 1.631 / 1.630 s | **1.63 s** | `<p class="lede">`           |
| Trainee home `/`                | 2.445 / 2.426 / 2.467 s | 2.45 s | 2.286 / 2.198 / 2.276 s | **2.28 s** | `<p class="en home-pod-en">` |
| Manager reports `/#/reports`    | 2.452 / 2.440 / 2.457 s | 2.45 s | 2.233 / 2.229 / 2.234 s | **2.23 s** | `<p id="rf-hint">`           |
| Platform-admin audit `/#/audit` | 2.324 / 2.318 / 2.338 s | 2.32 s | 2.086 / 2.084 / 2.240 s | **2.09 s** | `<p class="msg info">`       |

"Before" = HEAD with only the D2-15 fix built in (it reproduces cycle 2: 1.66 / 2.43 / 2.41 / 2.33 s). After: performance 98–100, accessibility 100, best practices 100, console errors 0, `inspector-issues` pass, CLS ≤ 0.033, TBT ≤ 4 ms on every run. Initial JS 47.07 KB gzip (index + shell; was 45.81 + shell): the section map moved from the shell chunk into the entry. The home margin is the thinnest (2.28 s, one run 2.20 s). Intermediate runs: `after2` (fonts only) home 2.43 / reports 2.16 / audit 2.13; `after3` (+ Montserrat 400 preload, 600 face fetched with the data) home 2.35.

Tests: `tests/unit/web-sections.test.ts` (12: prefetch used once, not for another path or a POST, BVA 9,999 / 10,000 ms TTL, 401 handed over as is, FIRST_DATA equals the home's own GET, preload per role × hash incl. a trainee asking for `#/audit`, section load memoised and a failed chunk retried); `tests/unit/web-delivery.test.ts` (5 faces, no Plex Latin, `--ar` falls back to Montserrat); `tests/e2e/health.spec.ts` (Montserrat 400 preloaded in the built HTML).

## D2-17 — platform audit list at volume

`tests/load/explain-audit.ts` (called by `tests/load/explain.ts`): one `insert … select generate_series` as the owner — **2,500,000 audit rows** over the last 30 days (2,000,000 for the perf bank as in NFR-02, 500,000 over 4 other banks), actions from a hash of the row number (independent of the bank; 1 in 20,000 is the rare `tenant.disable`); seed 85–91 s. The query is audit_list()'s own (005), run the way the SECURITY DEFINER function runs it (owner, `app.audit_reader = on`, values bound), `EXPLAIN (ANALYZE, BUFFERS)`, warm pass kept. `node --env-file=.env tests/load/explain.ts docs/gate/raw/cycle2-lows/explain-{before,after}.txt`.

| Platform audit list, limit 50                | Before 030       | After 030        |
| -------------------------------------------- | ---------------- | ---------------- |
| no filter, page 1                            | 0.120 ms         | 0.100 ms         |
| no filter, deep page (before = middle id)    | 0.095 ms         | 0.070 ms         |
| bank with 2,000,000 rows, page 1 / deep page | 0.081 / 0.101 ms | 0.095 / 0.091 ms |
| bank with 125,000 rows, page 1               | 0.162 ms         | 0.115 ms         |
| common action, page 1                        | 0.147 ms         | 0.128 ms         |
| rare action, page 1                          | 0.809 ms         | 0.279 ms         |
| big bank + rare action, page 1               | 0.286 ms         | 0.208 ms         |
| small bank + rare action, page 1             | 0.230 ms         | 0.093 ms         |
| **small bank + common action, deep page**    | **164.094 ms**   | **0.139 ms**     |

Before: the bank + action filter took a Bitmap Heap Scan of every row of the bank on the (tenant_id, id) index (62,438 rows, 18,851 buffers read), then a top-N sort — O(rows of the bank). Migration `db/migrations/030_audit_tenant_action_idx.sql` adds `audit_log (tenant_id, action, id)` on the partitioned parent (every partition, present and future): after, an Index Scan Backward with all three conditions in the Index Cond under a Merge Append, no Sort node — O(limit). The other paths were already index scans backward on (id), (tenant_id, id) or (action, id). The other hot paths of `explain.ts` are unchanged (heaviest 125.2 ms, trainee search). Test (failing first, 3 of 4 failed before 030): `tests/integration/audit-list-index.test.ts` — the index on the parent and every partition, also on one created later by `audit_partition_ensure`, the plan for bank + action (Index Scan Backward on `…_tenant_id_action_id_idx`, Index Cond on tenant, action and id, no Sort node), and `audit_list()` through the app role paging 500 rows by keyset newest first, identical to a direct query, with a bank admin's session refused.

## D2-18 — `HOST`

Decision: **keep `0.0.0.0` as the default.** RUNBOOK §1 deploys the app as a container service (≥ 2 instances) behind a load balancer that is not on the same host; a container listening on its loopback would be unreachable from it. Exposure is limited by the platform (the container port reachable only from the load balancer's private network / security group), now said explicitly in RUNBOOK §3. `127.0.0.1` stays the documented value for a proxy on the same host. To make the bind never silent, the server logs after `listen()`:

```
{"level":30,…,"host":"127.0.0.1","port":3211,"scope":"loopback","msg":"listen address"}
```

`listenScope()` in `apps/server/src/config.ts` → `all-interfaces` (0.0.0.0, ::), `loopback` (127.0.0.0/8, ::1, localhost) or `specific`. Tests: `tests/unit/config.test.ts` +10 (scope table incl. BVA 127.255.255.254 loopback / 128.0.0.1 specific, and unset HOST → 0.0.0.0 → all-interfaces). Docs: README, RUNBOOK §3, `.env.example` comment.

## D2-19 — ZAP HTML

`%LOCALAPPDATA%\beh-tools\report-c2\zap-baseline.html` (25,818 B, cycle-2 run of 17:03) copied to `docs/gate/raw/cycle2/zap-baseline.html` (checked: no cookie, session or password strings) and excluded in `biome.json` next to cycle 1's `docs/gate/raw/zap-baseline.html`.

## D2-20 — gitleaks

gitleaks 8.30.1 (winget binary of cycle 1/2). `.gitleaksignore` lists the 5 reviewed fixtures, each with a comment saying why it is a fixture, both as history fingerprints (`commit:file:rule:line`) and tree fingerprints (`file:rule:line`; `web-placement.test.ts` is line 24 in the commit that added it, 23 today):

- `gitleaks git --redact .` → `50 commits scanned … no leaks found` (`raw/cycle2-lows/gitleaks-history.txt`).
- Tree: the tracked and untracked-but-not-ignored files (`git ls-files -co --exclude-standard`, 0 × `.env`) copied to a scratch directory and scanned with `gitleaks dir --redact .` → `no leaks found` (`raw/cycle2-lows/gitleaks-tree-tracked.txt`). A plain `gitleaks dir .` on the working directory still reports 2 findings, both in the git-ignored, never-committed `.env` (lines 11, 14) — expected, not in the repository.

## D2-16 — memory after the ramp-to-break

Method (`raw/cycle2-lows/break-memory.csv`, `raw/cycle2-lows/k6-break.json`): a production server on `beh_test` started by this pass on port 3214 with run.ts's settings (`NODE_ENV=production`, pool 10, `TRUST_PROXY=127.0.0.1,::1`), `tests/load/monitor.ts` every 15 s from start, then `BASE_URL=http://localhost:3214 LOAD_SCRIPT=tests/load/k6-gate.js LOAD_SCENARIOS=break npm run test:load` (run.ts's remote mode: fresh load seed, k6 only, so run.ts does not stop the server), then the server kept up **5 min 20 s** after k6 ended before it was stopped. 16:50:01 server up · 16:51:01 load start (seed, then k6) · 17:02:16 k6 end (exit 99, per-step thresholds crossed as expected) · 17:07:36 stop.

| Phase                                  | Server RSS (MB)           | Private (MB) | PG connections |
| -------------------------------------- | ------------------------- | ------------ | -------------- |
| idle before the load (4 samples)       | 169.4 → 134.4             | 134.4        | 2–3            |
| steps s1–s4 (50–300 VUs)               | 206–243                   | 207–245      | 11–12          |
| steps s5–s8 (400–1,000 VUs)            | 273–410.9 (peak 17:01:28) | up to 418.5  | 11             |
| 0–80 s after the load (17:02:16–03:35) | 410.5                     | 418.4        | 11             |
| 95 s – 3 min after                     | 285.9                     | 290.8        | 11             |
| 3 min 25 s – 5 min 16 s after          | **153.4**                 | 155.3        | 11             |

→ Memory **returns to baseline**: two major collections after the load (−125 MB at +95 s, −132 MB at +3 min 25 s) bring RSS to 153.4 MB, 19 MB (14 %) above the idle 134.4 MB, and it stays flat for the last 2 min. No leak signal. The pool keeps its 10 idle connections (+ the sampler). The k6 run itself reproduces cycle 2: API p95 per step 42.5 / 84.8 / 195.5 / **264.9** / **365.6** / 537.1 / 757.0 / 914.8 ms (50 → 1,000 VUs; break point between 300 and 400 VUs), 845,106 requests, 0 × 5xx, 0 × 503, 0 × no response, 58,088 × 429 (per-user limits), quiz 201 × 98,678, `recovery_seconds` 5.07 s. Still one machine (k6, Node and PostgreSQL share 8 cores); FIX-20 repeats this on staging.

## Full checks

| Check                   | Result                                                                                                                                                                                                                                                                                                           | Raw                                 |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------- |
| `npm run lint`          | exit 0 (Biome, `tsc --noEmit` ×3 + tests, check-length 0 over)                                                                                                                                                                                                                                                   | `raw/cycle2-lows/lint.txt`          |
| `npm run test:cov`      | `ℹ tests 1390 · ℹ pass 1390 · ℹ fail 0 · ℹ cancelled 0 · ℹ skipped 0`; all files branch 99.21 %; new files (`config.ts`, `api.ts`, `sections.ts`, `no-eval.ts`, `csp.ts`) 100 %; lowest per file unchanged from cycle 2 (`home/service.ts` 84.62, medium; critical ≥ 95.83) → 0 files under their risk threshold | `raw/cycle2-lows/test-cov.txt`      |
| `npm run test:e2e`      | chromium **56/56**, msedge **55/55**, webkit **55/55** (`--workers=2`), firefox not runnable (`browserType.launch: spawn UNKNOWN`, as in cycle 2)                                                                                                                                                                | `raw/cycle2-lows/e2e*.txt`          |
| `npm run build`         | exit 0; initial JS 47.07 KB gzip                                                                                                                                                                                                                                                                                 | `raw/cycle2-lows/build.txt`         |
| `npm run check:openapi` | `openapi ok: 65 routes documented`, exit 0                                                                                                                                                                                                                                                                       | `raw/cycle2-lows/check-openapi.txt` |

E2E notes. (1) The first full `npm run test:e2e` had WebKit 41/55: 2–3 Playwright worker processes died with `FATAL ERROR: Zone Allocation failed - process out of memory` (V8 could not reserve memory; the machine had 7.8 GB of commit left, other applications holding most of it), taking their WebKit pages down. With `--workers=2` WebKit passes 55/55 (no test changed for that). (2) Two WebKit-only failures were real and are fixed: after sign-out, a request still in flight answered 401 and turned «سجّلت الخروج بنجاح» into «انتهت جلستك» — `app.tsx` now ignores the session-ended handler once the sign-in page is shown (the existing FR-01/FR-23 test is the failing test); and `sign-in.spec.ts` paused the fake clock before the sign-in form had rendered, so a render queued on a timer never ran — it now waits for the email field before `clock.pauseAt` (same assertions). Both surfaced because the zod non-JIT path made WebKit's first render a little later.

## State left behind

`beh_test`: migrated to 030, reset by the test suites. `beh_dev`: `npm run db:migrate` applied `030_audit_tenant_action_idx.sql`. All servers, the headless shell, k6 and samplers started by this pass were stopped; `tests/load/.data/` removed. No commit.
