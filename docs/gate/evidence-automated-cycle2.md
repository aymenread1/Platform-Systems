# Quality gate — automated evidence, cycle 2 (T-27)

> 2026-12-03 (AST, UTC+3), 17:00–18:56 · branch `feat/T-27-quality-gate` · HEAD `437bf8a`, clean working tree (only this file and `raw/cycle2/` added) · thresholds from `docs/QUALITY.md` (أ/ب/ج) · method of `evidence-automated.md` (cycle 1), re-run from scratch.
> Machine: Windows 11 Pro, i7-10700 (8C/16T), 31.7 GB, Node 26.13.1, PostgreSQL 16 local, k6 at `C:/Program Files/k6/k6.exe`. Everything on one machine (not a production-like environment).
> Rule: nothing is PASS without a command run in this pass and its output. Raw outputs: `docs/gate/raw/cycle2/` (all outputs of the aborted earlier cycle-2 attempt were deleted first and replaced).
> Before starting: no `node`/`k6` process had a command line in this repository, so nothing was stopped. Two unrelated stale `tail -F …/scratchpad/full.log | grep` processes from 2026-12-01 (not node/k6, not started by this pass) were left alone.

## Summary

| #   | Check                                        | Threshold (QUALITY.md)                | Result                                                                                                                 | Verdict                                 |
| --- | -------------------------------------------- | ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- | --------------------------------------- |
| 1   | `npm run lint` (Biome, tsc ×4, check-length) | errors = 0                            | exit 0, 492 files; check-length 210 files, 0 over                                                                      | PASS                                    |
| 1   | `npm run build`                              | builds                                | exit 0 (Vite + precompress)                                                                                            | PASS                                    |
| 1   | `npm run test:cov`                           | all pass; branch ≥ 95/80/60 % by risk | 1363/1363 pass, 0 fail/skip; all files branch 99.20 %; 0 of 139 files under threshold                                  | PASS                                    |
| 1   | `npm run test:e2e` (every browser project)   | all pass; axe 0 serious/critical      | chromium 55/55, webkit 54/54, msedge 54/54; firefox cannot launch (`spawn UNKNOWN`)                                    | PASS (3 engines) / Firefox not runnable |
| 1   | `scripts/check-openapi.ts`                   | spec = registered routes              | `openapi ok: 65 routes documented`, exit 0                                                                             | PASS                                    |
| 2   | `npm audit` prod + full                      | high/critical = 0; (ج)5 «clean»       | 0 vulnerabilities of any severity (prod and full)                                                                      | PASS                                    |
| 2   | gitleaks 8.30.1 history + tree               | no committed secret                   | history 48 commits, 5 hits = test fixtures; tree 7 = same 5 + 2 in untracked `.env`                                    | PASS                                    |
| 2   | Initial JS on the wire                       | < 100 KB gzip                         | br 41,273 B / gzip 47,382 B (index + shell), served with `content-encoding`                                            | PASS                                    |
| 3   | Lighthouse LCP, mobile slow 4G, median of 3  | < 2.5 s                               | sign-in 1.66 s · trainee home 2.43 s · manager reports 2.41 s · platform audit 2.33 s; a11y 100 all                    | PASS (4/4)                              |
| 4   | ZAP baseline (prod build, 127.0.0.1)         | no High                               | High 0 · Medium 0 · Low 0 · Informational 1                                                                            | PASS                                    |
| 5   | k6 200 VUs × 60 min (load ≥ 30 + soak ≥ 60)  | p95 < 300 ms, errors < 1 %, no leak   | API p95 10.38 ms; 0 × 5xx of 261,892; RSS 208.6 → 230.6 MB (+0.042 MB/min after min 17); connections 6–9               | PASS                                    |
| 5   | k6 stress 400 VUs × 10 min                   | thresholds of the stress scenario     | p95 10.49 ms (all requests); 0 × 5xx of 93,648; 1 × 429; connections ≤ 11                                              | PASS                                    |
| 5   | Ramp-to-break, no think time, to 1,000 VUs   | record break point / mode / recovery  | p95 > 300 ms between 300 and 400 VUs (~1,240 req/s); 0 × 5xx/503/timeouts; 201s = rows (98,564); recovery 5.09 s       | measured                                |
| 6   | EXPLAIN ANALYZE at 10k users / 500k attempts | < 300 ms; no O(n²) on hot paths       | heaviest 132.8 ms (trainee search); all < 300 ms                                                                       | PASS                                    |
| 7   | Restore drill (ops:backup → ops:restore)     | documented restore succeeds           | backup 717 ms; restore into `beh_test` total 928 ms, checks ok; negative refused; `docs/ops/rollback-drill.md` present | PASS                                    |
| 8   | Docs / release facts                         | —                                     | README, OpenAPI, USER-GUIDE, CHANGELOG, CI present; **no `version` in package.json**; CI never ran (no remote)         | facts (1 gap)                           |

## 1. Lint, build, tests with coverage, e2e, OpenAPI

**`npm run lint`** — 17:00 — exit 0: `Checked 492 files in 264ms. No fixes applied.`, `tsc --noEmit` ×3 workspaces + `tsc -p tests` clean, `check-length: 210 files, 0 over the limits`. → **PASS**. Raw: `raw/cycle2/lint.txt`.

**`npm run build`** — 17:00 — exit 0, `✓ built in 269ms`, then `scripts/precompress.ts` writes `.br`/`.gz` beside each text asset. → **PASS**. Raw: `raw/cycle2/build.txt`.

**`npm run test:cov`** — 17:00 → 17:14, 828 s — exit 0.

```
ℹ tests 1363   ℹ suites 3   ℹ pass 1363   ℹ fail 0   ℹ cancelled 0   ℹ skipped 0   ℹ todo 0
ℹ duration_ms 824965.4779
ℹ all files | line 99.99 | branch 99.20 | funcs 98.68
```

Per-file branch coverage vs risk (same file → FR → risk mapping as cycle 1; the 4 files new since cycle 1 — `attachment.ts`, `fatal.ts`, `web/src/lib/audit.ts`, `shared/src/index-more.ts` — treated as critical, all at 100 %). Full table: `raw/cycle2/coverage-by-file.json`.

| Risk     | Files | Lowest branch %                          | Threshold | Under threshold |
| -------- | ----- | ---------------------------------------- | --------- | --------------- |
| critical | 120   | 95.83 (`modules/certificates/routes.ts`) | 95 %      | 0               |
| medium   | 12    | 84.62 (`modules/home/service.ts`)        | 80 %      | 0               |
| low      | 7     | 96.15 (`modules/phrases/service.ts`)     | 60 %      | 0               |

Files below 100 %: home/service.ts 84.62 (medium), certificates/routes.ts 95.83, phrases/service.ts 96.15 (low), tenants/routes.ts 96.15, security.ts 96.30, imports/xlsx.ts 96.43, users/routes.ts 96.43, imports/zip.ts 96.55, auth/limits.ts 96.67, pdf/renderer.ts 96.88, imports/service.ts 96.97, imports/repo.ts 97.14, imports/routes.ts 97.14, web/lib/final.ts 97.14, branches/routes.ts 97.50 (medium), ops/pg-tools.ts 97.50, content/service.ts 97.56, users/service.ts 97.83, rate-limit.ts 97.92, web/lib/download.ts 98.18, ops/retention.ts 98.65. `db/content-seed.ts` is now 100 % (93.55 % in cycle 1). The cycle-1 `MaxListenersExceededWarning` no longer appears (the only match is the name of the NFR-11 test that guards against it). → **PASS**. Raw: `raw/cycle2/test-cov-full.txt`.

**`npm run test:e2e`** (`tests/e2e/run-all.ts`: one `playwright test --project` per project, production build on `beh_test`) — 17:15, 190 s — exit 1 because of Firefox only:

```
chromium: passed   55 passed (49.7s)
firefox:  FAILED   50 failed, 2 did not run, 2 passed (22.4s)
webkit:   passed   54 passed (59.9s)
msedge:   passed   54 passed (54.8s)
```

Firefox error (all 50 failures identical): `Error: browserType.launch: spawn UNKNOWN` — `<launching> C:\Users\DELL\AppData\Local\ms-playwright\firefox-1572\firefox\firefox.exe -no-remote -headless -profile …\playwright_firefoxdev_profile-… -juggler-pipe -silent`. The 2 that passed do not open a browser. axe (`expectAccessible`, serious/critical = fail) passed in Chromium, WebKit and Edge. → **PASS** on Chromium, WebKit (Safari engine) and Edge; **Firefox: no evidence on this machine** (the browser binary cannot be spawned). Raw: `raw/cycle2/e2e.txt`.

**`node --env-file-if-exists=.env scripts/check-openapi.ts`** — exit 0, `openapi ok: 65 routes documented`. → **PASS**. Raw: `raw/cycle2/check-openapi.txt`. Note: it is not an npm script and not a CI step.

## 2. Dependencies, secrets, bundle

**`npm audit --omit=dev --json` / `npm audit --json`** — exit 0 both: `{"info":0,"low":0,"moderate":0,"high":0,"critical":0,"total":0}` (the cycle-1 uuid/exceljs moderates are gone through the `overrides` entry). → **PASS**, including the strict (ج)5 reading. Raw: `raw/cycle2/npm-audit-{prod,full}.json`.

**gitleaks 8.30.1** (the winget binary of cycle 1: `%LOCALAPPDATA%\Microsoft\WinGet\Packages\Gitleaks.Gitleaks_…\gitleaks.exe`):

- `gitleaks git --redact --report-format json .` → `48 commits scanned … leaks found: 5`, all `generic-api-key` on test fixtures: `tests/unit/error-log.test.ts:12` (new: a fake `tok_…` value for the log-redaction test), `cert-keys.test.ts:114`, `units-grade.test.ts:132`, `web-units.test.ts:23`, `web-placement.test.ts:24` (same 4 as cycle 1). Reviewed: not secrets.
- `gitleaks dir --redact .` → `leaks found: 7`: the same 5 fixtures + 2 in `.env` (lines 11, 14; git-ignored, expected). `tests/load/.data/` absent (no leftover session tokens).
- `git ls-files .env` → empty; `git log --all -- .env` → 0 commits; `git check-ignore -v .env` → `.gitignore:4:.env`.

→ **PASS**. Raw: `raw/cycle2/gitleaks-history.{json,txt}`, `raw/cycle2/gitleaks-tree.{json,txt}` (tree report reduced to rule/file/line, values redacted).

**Initial JS on the wire** — production server (`NODE_ENV=production`, `HOST=127.0.0.1`, port 3201), `curl` with each `Accept-Encoding`:

| Asset (initial, from `index.html`)  | identity  | gzip     | br       |
| ----------------------------------- | --------- | -------- | -------- |
| `index-D-URqkAa.js`                 | 144,746 B | 45,723 B | 39,762 B |
| `shell-XIhhyrA5.js` (modulepreload) | 4,339 B   | 1,659 B  | 1,511 B  |
| **JS total**                        | 149,085 B | 47,382 B | 41,273 B |
| `index-_mgFBAJ2.css`                | 8,898 B   | 2,499 B  | 2,174 B  |

Responses carry `content-encoding: gzip|br` and the matching `content-length` (cycle 1: served uncompressed). → **PASS** (47.4 KB gzip, 41.3 KB br < 100 KB). Raw: `raw/cycle2/bundle-size.txt`.

## 3. Lighthouse

Lighthouse 12.8.2 (npx cache), default mobile preset — simulated slow 4G: RTT 150 ms, 1,638 kbps, request latency 562.5 ms, CPU ×4. Browser: Playwright's `chrome-headless-shell` 159.0.8154.6 started by this pass on free port **9333** with its own profile (nothing attached to 9222), stopped afterwards. Target: production build on `http://localhost:3103` (`HOST=127.0.0.1`) with `beh_test` = load seed (5 banks, 2,000 users, 74,100 attempts) + one platform admin and 2,000 audit rows (400 per bank) added as test data for the audit view. Signed-in pages via `--extra-headers` with a seeded `__Host-sid` cookie (header files in the scratchpad, never in the repo). 3 runs per page, 17:20–17:23.

| Page                            | Perf  | A11y | BP  | LCP (3 runs)         | Median LCP | FCP         | TBT      | CLS    | LCP element                          |
| ------------------------------- | ----- | ---- | --- | -------------------- | ---------- | ----------- | -------- | ------ | ------------------------------------ |
| Sign-in `/`                     | 99    | 100  | 96  | 1.66 / 1.66 / 1.66 s | **1.66 s** | 1.37 s      | 4–16 ms  | 0.031  | `<p class="lede">`                   |
| Trainee home `/`                | 97–98 | 100  | 96  | 2.43 / 2.43 / 2.42 s | **2.43 s** | 1.22–1.37 s | 7–10 ms  | 0.001  | `<p class="en home-pod-en">`         |
| Manager reports `/#/reports`    | 97–98 | 100  | 96  | 2.41 / 2.47 / 2.41 s | **2.41 s** | 1.21 s      | 0–9 ms   | 0.0001 | `<p id="rf-hint">`                   |
| Platform-admin audit `/#/audit` | 98    | 100  | 96  | 2.33 / 2.33 / 2.30 s | **2.33 s** | 1.22–1.36 s | 31–58 ms | 0.0001 | `<p class="msg info">` (audit intro) |

Console errors (`errors-in-console`): **0 on every run** (cycle 1: a 401 on `/api/v1/me` on sign-in). Accessibility: 0 failing audits. Best practices: the only failing audit is `inspector-issues` on all pages — one "Content security policy" issue entry with no sub-items. The audit page loaded `/api/v1/platform/audit?limit=50` → 200 (data present).
→ LCP < 2.5 s: **PASS on all 4 pages** (cycle 1: 2 of 3 failed). Margins are thin on trainee home (70 ms) and reports (95 ms). Raw: `raw/cycle2/lighthouse-summary.json` (per run: scores, metrics, LCP element, console errors, failed audits, throttling).

## 4. DAST — OWASP ZAP baseline

ZAP 2.17.1 + Temurin JRE 17.0.21.1 from `%LOCALAPPDATA%\beh-tools\` (installed in FIX-08, see `evidence-zap.md`). Target: production build, `NODE_ENV=production PORT=3201 HOST=127.0.0.1 APP_ORIGIN=PUBLIC_BASE_URL=http://127.0.0.1:3201`, database `beh_dev` (`npm run db:migrate` first applied the pending `029_otp_daily_cap.sql` to `beh_dev`). Listening only on `127.0.0.1:3201` (netstat). Plan: `raw/zap-plan.yaml` with the host set to `127.0.0.1` and the report directory filled in (`raw/cycle2/zap-plan-c2.yaml`): spider, requestor (`/verify/abc`, `/verify/`, `/sign-in`, `/robots.txt`, `/sitemap.xml`), passive scan wait, reports. Command: `java -jar zap-2.17.1.jar -cmd -dir <zaphome> -autorun plan-c2.yaml` — 17:03, 30 s, exit 0, `Automation plan succeeded!`. Server stopped afterwards.

| High | Medium | Low | Informational |
| ---- | ------ | --- | ------------- |
| 0    | 0      | 0   | 1             |

Informational: "Modern Web Application" (10109, 2 instances — the SPA; not a finding). 16 URLs found, 12 endpoints; 60 % 2xx, 40 % 4xx (invalid `/verify/*` → 404 and unknown `/api` → problem+json, as designed). ZAP's own log: add-ons not updated for > 3 months and no Firefox profile (does not affect the traditional spider). Same limits as cycle 1: passive only, unauthenticated, no AJAX spider, no `/api` authenticated paths. → **PASS** (no High). Raw: `raw/cycle2/zap-baseline.{json,md}`, `raw/cycle2/zap-run.txt` (the HTML report stays in `%LOCALAPPDATA%beh-tools
eport-c2`: Biome cannot parse ZAP's template HTML and only the cycle-1 copy is excluded in `biome.json`).

## 5. Load, soak, stress, ramp-to-break (k6)

All three runs: `npm run test:load` (`tests/load/run.ts`): build, fresh load seed in `beh_test` (5 banks, 2,000 users, 74,100 attempts), production server (`NODE_ENV=production`, pool 10) — on port **3000** (the `PORT` of `.env` wins over run.ts's 3102 default), then k6. Sampler `tests/load/monitor.ts` (server RSS by command line, `pg_stat_activity` count for `beh_test`, insert counters). Runs strictly one after another, nothing else running.

### 5a. 200 VUs for 60 minutes (load ≥ 30 min and soak ≥ 60 min in one run)

`K6=… LOAD_SCRIPT=tests/load/k6-gate.js LOAD_SCENARIOS=soak LOAD_OUT_DIR=docs/gate/raw/cycle2 npm run test:load` — 17:24:30 → 18:26:41, exit 0. 1 min ramp, **60 min at 200 VUs**, 30 s ramp-down, the realistic `k6.js` mix with think time.

```
http_reqs 261,892 (70.7/s) · iterations 61,340 · checks 105,727/105,732 (99.99 %)
http_req_duration{kind:api}    p50 3.17 ms · p95 10.38 ms · p99 15.31 ms · max 219.6 ms   ✓ p(95)<300
http_req_duration{kind:export} p95 432.7 ms · p99 514.3 ms · max 641.9 ms                ✓ p(95)<5000
server_errors (5xx or no response) 0 of 261,892 ✓ · limited (429) 3 of 261,892 (0.001 %) ✓
```

The 5 failed checks: `run graded` 2 of 3,814, `pdf 200 or 422` 2 of 262, `xlsx 200` 1 of 545; 0 × 5xx and 0 × no response, so these are 4xx (3 of them the 429s). Data integrity: `quiz stored` (201) = **8,335** = `quiz_attempts` inserts during the run (66,835 − 58,500 seed rows).

Resources (`raw/cycle2/soak-monitor.csv`, every 60 s, 58 samples 14:28:12Z → 15:26:00Z; the sampler started 3.7 min into the run because its start-up wait polled port 3102 and was restarted by hand): server RSS first 208.6 MB, max 234.8, last 230.6; mean of first 10 samples 218.2 MB, of last 10 228.1 MB; least-squares slope from minute 17 to the end **+0.042 MB/min** (≈ 2.5 MB/h; cycle 1 +0.107). PostgreSQL connections to `beh_test`: 6–9, flat.
→ **PASS** (NFR-04 thresholds; no leak signal: connections flat, RSS plateaued). Raw: `raw/cycle2/k6-soak.json`, `raw/cycle2/k6-soak-summary.txt`.

### 5b. Stress — 400 VUs for 10 minutes

`K6=… STRESS_DURATION=10m LOAD_SCENARIOS=stress LOAD_OUT_DIR=docs/gate/raw/cycle2 npm run test:load` (script `tests/load/k6.js`) — 18:28 → 18:41:30, exit 0. 1 min ramp, **10 min at 400 VUs**, 30 s ramp-down, same mix.

```
http_reqs 93,648 (133.1/s) · iterations 21,916 · checks 37,701/37,705 (99.98 %)
http_req_duration (all) p50 2.86 ms · p95 10.49 ms · p99 16.87 ms · max 620.0 ms
http_req_duration{kind:export} p95 429.0 ms ✓ · server_errors 0 ✓ · limited 1 of 93,648 ✓
```

(The stress scenario has no `{kind:api}` threshold, so k6 kept no API-only sub-metric; the all-request p95 includes exports.) Failed checks: `run graded` 3, `xlsx 200` 1 (no 5xx). Integrity: `quiz stored` 2,925 = rows written 2,925, duplicate `(user_id, idem_key)` 0. Resources (every 15 s): RSS 168.8 → max 246.7 MB, last 233.5; connections ≤ 11. → **PASS**. Raw: `raw/cycle2/k6-stress.json`, `raw/cycle2/k6-stress-summary.txt`, `raw/cycle2/stress-monitor.csv`.

### 5c. Ramp-to-break (no think time, up to 1,000 VUs)

`K6=… LOAD_SCRIPT=tests/load/k6-gate.js LOAD_SCENARIOS=break LOAD_OUT_DIR=docs/gate/raw/cycle2 npm run test:load` — 18:43 → 18:55:10; k6 exit 99 (per-step thresholds crossed — expected for this test). Steps 50 → 1,000 VUs, 80 s each (10 s ramp + 70 s hold); iteration: home, units, unit, quiz POST, vocab, vocab rate (1 VU in 10: report summary + trainee list); then the recovery probe.

| Step | VUs   | Requests | ≈ req/s | API p50 ms | API p95 ms | API p99 ms | errors (5xx/429/none) |
| ---- | ----- | -------- | ------- | ---------- | ---------- | ---------- | --------------------- |
| s1   | 50    | 123,622  | 1,545   | 33.4       | 42.8       | 48.1       | 22.18 % (429)         |
| s2   | 100   | 117,934  | 1,474   | 73.0       | 88.4       | 98.0       | 18.73 % (429)         |
| s3   | 200   | 107,208  | 1,340   | 152.7      | 175.1      | 187.7      | 7.00 % (429)          |
| s4   | 300   | 100,182  | 1,252   | 239.5      | **275.6**  | 293.8      | 0.26 % (429)          |
| s5   | 400   | 99,090   | 1,239   | 320.7      | **388.1**  | 418.4      | 0.00 %                |
| s6   | 600   | 97,916   | 1,224   | 490.5      | 546.2      | 590.6      | 0.00 %                |
| s7   | 800   | 97,258   | 1,216   | 663.5      | 725.4      | 786.0      | 0.00 %                |
| s8   | 1,000 | 97,890   | 1,224   | 833.3      | 944.0      | 1,010.0    | 0.00 %                |

Status counters for the whole run: 200 × 685,279 · 201 × 98,564 · **429 × 57,267** · 409 × 0 · 500 × 0 · 503 × 0 · no response × 0. The 429s are the per-user limits (ADR-0007) hit by no-think-time VUs; they fall as each VU gets fewer requests through.

- **Breaking point (p95 > 300 ms): between 300 and 400 no-think-time VUs** (s4 275.6 ms → s5 388.1 ms) at a throughput plateau of ~1,240 req/s on this machine (k6, Node and PostgreSQL share 8 cores). By errors > 1 %: s1–s3 only, all 429 (rate limiting); ≤ 0.26 % from s4, 0 from 400 VUs on.
- **Failure mode:** graceful degradation by queueing — latency grows ~linearly with VUs (p95 944 ms at 1,000 VUs), throughput flat, **0 × 5xx, 0 × 503 shed, 0 timeouts**. Server RSS 210 MB → 412.4 MB at the end of s8 (still 412 MB at the last sample; the server is stopped by run.ts right after, so post-load release was not observed); PostgreSQL connections 11–12 (pool 10 + sampler).
- **Data integrity:** quiz POST 127,221 sent, **98,564 × 201**, 0 × 503, 0 × no response. Database (owner, inside a rolled-back transaction): `quiz_attempts` 157,064 rows − 58,500 seed rows = **98,564 written = 98,564 × 201, exactly**; duplicate `(user_id, idem_key)` = **0**.
- **Recovery:** `recovery_seconds` = **5.09 s** (the probe's floor, 10 × 0.5 s) < 60 s, no restart.

Raw: `raw/cycle2/k6-break.json`, `raw/cycle2/k6-break-summary.txt`, `raw/cycle2/break-monitor.csv`.

## 6. EXPLAIN ANALYZE at worst-case volume

`node --env-file=.env tests/load/explain.ts docs/gate/raw/cycle2/explain.txt` — 17:23:29, 29 s, exit 0. Perf seed of `tests/integration/reports-perf-seed.ts` in `beh_test` (one bank: **10,000 users, 500,000 attempts**, 50 branches), app role `beh_app` inside `withTenant`, `EXPLAIN (ANALYZE, BUFFERS)`, warm (second) pass kept; `beh_test` reset afterwards.

| Query (hot path)                                          | Execution | Plan notes                                                          | Big-O (ARCHITECTURE.md §perf)                    |
| --------------------------------------------------------- | --------- | ------------------------------------------------------------------- | ------------------------------------------------ |
| summary via `report_rows`, whole bank                     | 90.8 ms   | Function Scan, 9,948 rows                                           | O(t + c + r + p), one pass, no per-trainee query |
| summary via `report_rows`, 1 branch (scoped)              | 12.4 ms   | 199 rows                                                            | O(s + c_s + r_s + p_s), scope pushed down        |
| `report_rows_bank` body (`enable_seqscan=off`)            | 99.2 ms   | hash/merge joins, quicksort 1.7 MB                                  | as above                                         |
| `report_rows_scoped` body, 1 branch, 2026-03..09          | 29.8 ms   | seq scans only on `content_versions` (224) and `content_items` (10) | as above                                         |
| trainee list `/reports/trainees` sort=completion, page 50 | 113.9 ms  | top-N heapsort 482 kB over 9,948 rows                               | O(n log k), k = page size                        |
| trainee list with search `%موظف 12%`                      | 132.8 ms  | filter after the function: 110 kept, 9,838 removed                  | O(n) scan of the bank's rows                     |
| admin users list page 1 + count (FR-06)                   | 18.1 ms   | **Seq Scan on users (10,000)** + top-N sort                         | O(n) per page (no index on the sort key)         |
| admin users count (FR-06)                                 | 15.8 ms   | Seq Scan on users (10,000)                                          | O(n)                                             |
| session lookup `auth_session_touch` (every request)       | 0.45 ms   | 5.9 ms on the cold pass                                             | O(1) by primary key                              |

All < 300 ms; no O(n²) plan on a hot path; grading O(questions ≤ 20) and import O(n) with a Set are code-level (ARCHITECTURE.md 2, 5) and not SQL. Raw plans: `raw/cycle2/explain.txt`.
Gap: the platform-admin audit query (`/platform/audit`, keyset paging) is not in `explain.ts` and was not explained at volume.

## 7. Restore drill

RUNBOOK §8 / `docs/ops/restore-drill.md`, 17:24:16, fresh 32-byte `BACKUP_KEY` generated in memory (never written), `PG_BIN_DIR=C:/Program Files/PostgreSQL/16/bin`, `RESTORE_DATABASE_URL` = owner URL of `beh_test`:

```
npm run ops:backup -- --out <file>             exit 0, wall 1,439 ms
{"bytes":305794,"ms":717,"database":"beh_dev","rows":483}
npm run ops:restore -- --file <file> --wipe    exit 0, wall 1,636 ms
{"target":"beh_test","ms":{"verify":15,"restore":839,"check":75,"total":928},"pending":[],"result":"ok"}
negative: same restore without --wipe          exit 1
restore failed: OpsError: target beh_test is not empty: pass --wipe (scratch databases only)
```

The backup file was deleted after the drill. `docs/ops/rollback-drill.md` exists (81 lines, FIX-07; procedure in `docs/ops/rollback.md`). → **PASS**. Raw: `raw/cycle2/restore-drill.txt`. Still local only (no PITR or cloud restore).

## 8. Docs and release facts

| Item           | Fact                                                                                                                                                                                                                                                                                                                                                                                                 |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| README.md      | Present (149 lines).                                                                                                                                                                                                                                                                                                                                                                                 |
| OpenAPI        | `docs/api/openapi.json` present (240 KB); `check-openapi.ts` → 65 routes, in sync.                                                                                                                                                                                                                                                                                                                   |
| User guide     | `docs/USER-GUIDE.md` present (160 lines).                                                                                                                                                                                                                                                                                                                                                            |
| CHANGELOG.md   | Present (Keep a Changelog, `[1.0.0] - 2026-12-01`); its `[Unreleased]` still says «FIX-01 إلى FIX-09 قيد التنفيذ».                                                                                                                                                                                                                                                                                   |
| SemVer version | **No `"version"` field** in `package.json` (nor in `apps/server`, `apps/web`, `packages/shared`); no git tags — the CHANGELOG's 1.0.0 is not reflected in the package.                                                                                                                                                                                                                               |
| CI workflow    | `.github/workflows/ci.yml` present (lint, migrate, test:cov, build, `playwright install --with-deps chromium`, `npm run test:e2e`, `npm audit --audit-level=high --omit=dev`). `git remote -v` → none: **never run**. It installs only Chromium but `test:e2e` runs every project (Firefox, WebKit) — that step would likely fail in CI as written (not verified). `check-openapi` is not a CI step. |
| Migrations     | 30 forward-only files (000–029); no down scripts (rollback is by restore, `rollback.md`).                                                                                                                                                                                                                                                                                                            |

## Gaps and notes for the gate

1. **Firefox e2e: not runnable here** — `browserType.launch: spawn UNKNOWN` for `firefox-1572\firefox\firefox.exe`; 50 of 54 Firefox tests fail at launch. No Firefox evidence.
2. **No `version` in package.json** (CHANGELOG says 1.0.0); CHANGELOG `[Unreleased]` is stale.
3. **CI never ran**; its e2e step installs only Chromium while `test:e2e` runs all projects (probable CI failure); `check-openapi` not wired into CI or npm scripts.
4. Lighthouse margins thin on trainee home (2.43 s) and reports (2.41 s); best-practices `inspector-issues` (one CSP issue entry) on every page.
5. Ramp-to-break: RSS reached 412 MB at 1,000 VUs and post-load release was not observed (server stopped by run.ts). No 5xx at any step.
6. Audit-log query at volume not covered by `explain.ts`.
7. Single-machine measurements; ZAP passive and unauthenticated only.

## State left behind

`beh_test`: migrated (029 applied by the load seed) with the load data set of the last k6 run; integration/e2e setups reset it. `beh_dev`: migration 029 applied (was pending), otherwise unchanged (read-only for backup and ZAP). All servers, the headless shell, ZAP and samplers started by this pass were stopped; `tests/load/.data/` removed by run.ts. No product code, tests or tooling changed; no commit.
