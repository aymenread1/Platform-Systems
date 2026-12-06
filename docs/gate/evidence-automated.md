# Quality gate — automated evidence (T-27)

> 2026-12-01 (AST, UTC+3) · branch `feat/T-27-quality-gate` · HEAD `edd2335` (working tree: only the test tooling listed at the end) · thresholds from `docs/QUALITY.md` (أ/ب/ج)
> Machine: Windows 11 Pro, i7-10700 (8C/16T), 31.7 GB, Node 26.13.1, PostgreSQL 16 local, k6 v2.4.0. Everything ran on one machine (not a production-like environment).
> Rule applied: nothing is PASS without a command run here and its output. Raw outputs: `docs/gate/raw/`.

## Summary

| #   | Check                                    | Threshold (QUALITY.md)                | Result                                                                                                             | Verdict                     |
| --- | ---------------------------------------- | ------------------------------------- | ------------------------------------------------------------------------------------------------------------------ | --------------------------- |
| 1   | `npm run lint`                           | Biome + tsc errors = 0                | exit 0, 414 files                                                                                                  | PASS                        |
| 1   | `npm run build`                          | builds                                | exit 0                                                                                                             | PASS                        |
| 1   | `npm run test:cov`                       | all pass; branch ≥ 95/80/60 % by risk | 1161/1161 pass; all files 99.14 % branch; 0 of 135 files under threshold                                           | PASS                        |
| 2   | `npx playwright test` + axe              | axe 0 serious/critical                | 46/46 pass; axe in 25 calls / 14 specs at 360 + 1280 px (Chromium only)                                            | PASS                        |
| 3   | `npm audit` (prod and full)              | high/critical = 0; (ج)5 «clean»       | 0 high, 0 critical, 2 moderate (uuid via exceljs)                                                                  | PASS (أ) / FAIL strict (ج)5 |
| 4   | gitleaks history + tree; `.env` tracking | no committed secret                   | 4 history hits = test fixtures; `.env` untracked, never committed                                                  | PASS                        |
| 5   | Initial JS gzip                          | < 100 KB                              | 44.6 KiB (but served uncompressed: 141 KiB on the wire)                                                            | PASS                        |
| 6   | Lighthouse LCP (mobile, slow 4G)         | < 2.5 s                               | sign-in 2.11 s; trainee home 3.25 s; manager reports 2.80 s (medians of 3); a11y 100                               | FAIL (2 of 3 pages)         |
| 7   | OWASP ZAP baseline                       | no High alerts                        | Java/ZAP install needs admin (UAC) → exit 1603                                                                     | NOT RUN                     |
| 8   | Soak 200 VUs × 60 min                    | p95 < 300 ms, errors < 1 %, no leak   | p95 11.3 ms; 0 errors of 261,817; RSS 204 → 232 MB (+0.107 MB/min after min 20); connections ≤ 10                  | PASS                        |
| 9   | Ramp-to-break                            | record p95 > 300 ms / errors > 1 %    | p95 > 300 ms between 300 and 400 no-think VUs (~1,250 req/s); 0 × 5xx up to 1,000 VUs; 201s = rows; recovery 5.1 s | measured                    |
| 10  | EXPLAIN ANALYZE (NFR-02 size)            | < 300 ms; no O(n²) on hot paths       | heaviest 106.7 ms (trainee search); users list = seq scan 14 ms                                                    | measured                    |
| 11  | Restore drill at HEAD                    | successful documented restore         | beh_dev → beh_test, total 851 ms, checks ok                                                                        | PASS                        |
| 12  | Ops readiness                            | —                                     | CI never ran; no down migrations; no README / OpenAPI / user guide / CHANGELOG / version; no app rollback plan     | facts                       |

## 1. Lint, build, unit + integration tests with coverage

**`npm run lint`** — 2026-12-01 07:46 — exit 0. `Checked 414 files … No fixes applied.`, then `tsc --noEmit` ×3 workspaces and `tsc -p tests` clean. → **PASS** (Biome/tsc errors = 0). Raw: `raw/lint.txt`.

**`npm run build`** — 07:46 — exit 0, `✓ built in 177ms` (Vite). → **PASS**.

**`npm run test:cov`** — started 07:46:2x, duration 813.7 s — exit 0.

```
ℹ tests 1161   ℹ suites 3   ℹ pass 1161   ℹ fail 0   ℹ cancelled 0   ℹ skipped 0   ℹ todo 0
ℹ all files | line 99.99 | branch 99.14 | funcs 98.64
```

Branch coverage per file (135 files: `apps/server/src/**`, `packages/shared/src/**`, `apps/web/src/lib/**`; `server.ts`, `migrate-cli.ts`, `seed-cli.ts` excluded by the script). Risk of each file = risk of its FR in SRS §3 (module → FR: auth FR-01/02, tenants FR-04, branches FR-05 medium, users FR-06, imports FR-07, placement FR-08, units FR-09, vocab FR-10 medium, scenarios FR-11, phrases FR-12 low, home FR-14 medium, reports FR-15/16/17, final FR-18, certificates FR-19/20, content FR-21, audit FR-22, privacy + data-requests FR-23; `db/content-seed.ts` FR-24 medium; other `db/`, `ops/`, `pdf/` and cross-cutting `app/security/rate-limit/overload/config/problem/health/log.ts` treated as critical; `packages/shared` schemas by name, critical by default; `apps/web/src/lib/*` treated as critical except speech/i18n). Full table: `raw/coverage-by-file.json`; raw report: `raw/test-cov-summary.txt`.

| Risk     | Files | Lowest branch %                          | Threshold | Files under threshold |
| -------- | ----- | ---------------------------------------- | --------- | --------------------- |
| critical | 117   | 95.56 (`modules/certificates/routes.ts`) | 95%       | 0                     |
| medium   | 11    | 84.62 (`modules/home/service.ts`)        | 80%       | 0                     |
| low      | 7     | 96.15 (`modules/phrases/service.ts`)     | 60%       | 0                     |

Files below 100% branch: content-seed.ts 93.55 (FR-24 medium), home/service.ts 84.62 (medium), certificates/routes.ts 95.56, tenants/routes.ts 96.15, phrases/service.ts 96.15 (low), users/routes.ts 96.30, imports/xlsx.ts 96.43, auth/limits.ts 96.55, imports/zip.ts 96.55, pdf/renderer.ts 96.88, imports/service.ts 96.97, imports/repo.ts 97.14, imports/routes.ts 97.14, web/lib/final.ts 97.14, branches/routes.ts 97.44 (medium), ops/pg-tools.ts 97.50, content/service.ts 97.56, users/service.ts 97.78, rate-limit.ts 97.92, web/lib/download.ts 98.11, ops/retention.ts 98.65.
Note: if `db/content-seed.ts` were counted as critical (it lives in `db/`) it would be under 95% (93.55%). It seeds content from the prototype (FR-24, medium).
Observation in the test log: `MaxListenersExceededWarning: … 11 close listeners added to [Response]` (3 occurrences, around the FR-02 security-header tests). No test failed.

→ **PASS** (1161/1161, no file under its risk threshold).

## 2. End-to-end (Playwright) and accessibility (axe)

**`npx playwright test`** — 08:00:05 — exit 0 — `46 passed (32.7s)`, chromium only, production build (`NODE_ENV=production`) on `beh_test`.
axe: `tests/e2e/support.ts › expectAccessible` (tags wcag2a/2aa/21a/21aa/22aa; fails on any serious/critical) is called 25 times in 14 spec files, at 360 and 1280 px; all those tests passed. Raw: `raw/e2e-summary.txt`.
→ **PASS** (0 serious/critical axe violations on the covered screens). Only Chromium was run (QUALITY: last two versions of Chrome, Edge, Safari, Firefox — not covered by this run). Manual keyboard review: not part of this automated pass.

## 3. Dependency audit

`npm audit --omit=dev --json` and `npm audit --json` — 07:46:39 — exit 1 (findings present):

```
prod {"info":0,"low":0,"moderate":2,"high":0,"critical":0,"total":2}
full {"info":0,"low":0,"moderate":2,"high":0,"critical":0,"total":2}
exceljs moderate (direct) via uuid — fix: exceljs 3.4.0 (SemVer major, downgrade path)
uuid    moderate — GHSA-w5hq-g745-h8pq "Missing buffer bounds check in v3/v5/v6 when buf is provided" (<11.1.1)
```

→ high/critical = 0 → **PASS** against the (أ) threshold. Exit criterion 5 says "`npm audit` clean": 2 moderate remain → **FAIL** on a strict reading of (ج)5. Raw: `raw/npm-audit-prod.json`, `raw/npm-audit-full.json`.

## 4. Secret scan

gitleaks 8.30.1, installed with `winget install --id Gitleaks.Gitleaks -e --source winget` (official source, installer hash verified).

- History: `gitleaks git --redact --report-format json .` — 07:47 — `35 commits scanned … leaks found: 4`. All 4 are `generic-api-key` hits on test fixtures: `tests/unit/cert-keys.test.ts:114` (a sample verify token for the log-redaction test), `tests/unit/units-grade.test.ts:132`, `tests/unit/web-units.test.ts:23`, `tests/unit/web-placement.test.ts:24` (fixed UUID idempotency keys). Reviewed: not secrets.
- Working tree: `gitleaks dir --redact .` — `leaks found: 1977`: 1971 in `tests/load/.data/sessions.json` (git-ignored; live session tokens of the `beh_test` load seed — a file from an earlier run dated 03:10 was present before this pass; run.ts deletes it at the end of each run), 2 in `.env` (git-ignored, expected), 4 the same test fixtures.
- `git ls-files .env` → empty (not tracked); `git check-ignore -v .env` → `.gitignore:4:.env`; `git log --all -- .env` → no commits.

→ **PASS** (no secret in tracked files or history). Raw: `raw/gitleaks-history.json`, `raw/gitleaks-summary.txt`.

## 5. Bundle size

From the build above, `apps/web/dist/index.html` loads one script and one stylesheet. gzip -9 measured with Node zlib (`raw/bundle-size.txt`):

```
initial index-TjMZKIQe.js   144,472 B raw → 45,651 B gzip (44.6 KiB)   (Vite reports 46.07 kB)
initial index-uQBOirP3.css  1,927 B gzip
all JS chunks gzip total    107,436 B (lazy chunks; signed-in pages add e.g. shell-*.js 1.6 kB)
```

→ initial JS gzip 44.6 KiB < 100 KB → **PASS**.
Fact found by Lighthouse: the production server sends `index-*.js` **uncompressed** (`content-length: 144472`, no `content-encoding` even with `Accept-Encoding: gzip, br`; Lighthouse transfer size 145,204 B). Compression is not done by the app; it would have to be done by the reverse proxy (not specified in RUNBOOK).

## 6. Lighthouse

`npx lighthouse@12` (12.8.2), default mobile preset = simulated slow 4G (150 ms RTT, 1.6 Mbps, 4× CPU), connected with `--port` to Playwright's `chrome-headless-shell` 159.0.8154.6 (chrome-launcher could not spawn Chrome itself here: `spawn UNKNOWN`). Target: production build (`NODE_ENV=production`, built SPA) on `http://localhost:3103`, `beh_test` with the load seed (2,000 users). Signed-in pages via `--extra-headers` with a seeded `__Host-sid` session cookie. 3 runs each, 08:05–08:08.

| Page                         | Perf  | A11y | Best practices | LCP (3 runs)         | FCP     | TBT      | CLS   |
| ---------------------------- | ----- | ---- | -------------- | -------------------- | ------- | -------- | ----- |
| Sign-in `/`                  | 96–98 | 100  | 93             | 2.27 / 2.11 / 2.11 s | ~2.0 s  | 40–76 ms | 0     |
| Trainee home `/` (signed in) | 91    | 100  | 96             | 3.25 / 3.25 / 3.33 s | ~1.96 s | 24–33 ms | 0.002 |
| Manager reports `/#/reports` | 94    | 100  | 96             | 2.80 / 2.80 / 2.80 s | ~1.96 s | 21–44 ms | 0.018 |

LCP element: sign-in `<p class="lede">`; trainee home `<p class="en home-pod-en">`; reports `<p class="lede">`. Lighthouse findings: render-blocking resources (Google Fonts CSS) est. savings 450–600 ms; best-practices: a 401 on `/api/v1/me` logged in the console on the sign-in page, and an "Issues panel" entry on all pages.
→ LCP < 2.5 s: sign-in **PASS** (median 2.11 s); trainee home **FAIL** (median 3.25 s); manager reports **FAIL** (median 2.80 s). Raw: `raw/lighthouse-summary.json`.
Note: an earlier attempt connected to port 9222 reached an unidentified Chromium 157 instance already listening there (not started by this pass); its results (sign-in 2.3 s, home 2.7 s, reports 3.0 s) were discarded and the runs above were made on a browser started for this purpose.

## 7. DAST — OWASP ZAP baseline

**NOT RUN.** ZAP needs Java, and neither could be installed without administrator approval:

- `winget install --id Microsoft.OpenJDK.21 -e --source winget …` (07:47) → `The installer will request to run as administrator` → `Installer failed with exit code: 1603` (the UAC prompt was not approved).
- `winget install --id ZAP.ZAP -e --source winget …` → installs its dependency `EclipseAdoptium.Temurin.17.JRE` first → `Installer failed with exit code: 1603` → winget exit 16. ZAP itself not installed.
- No Docker on the machine (CLAUDE.md: no Docker).

Exit criterion 5 (ZAP baseline with no High alerts) therefore has **no evidence**. Headers seen on the production build (`curl -sI http://localhost:3103/`): CSP `default-src 'self'; script-src 'self'; … frame-ancestors 'none'`, `x-content-type-options: nosniff`, `referrer-policy: no-referrer`, `x-frame-options: DENY`, `strict-transport-security: max-age=31536000; includeSubDomains`. This is not a substitute for the scan.

## 8. Soak test — 200 VUs for 60 minutes

Command (08:08:24 → 09:10:45): `K6="C:/Program Files/k6/k6.exe" LOAD_SCRIPT=tests/load/k6-gate.js LOAD_SCENARIOS=soak LOAD_OUT_DIR=docs/gate/raw npm run test:load` — build, load seed (5 banks, 2,000 users, 74,100 attempts), production server (`NODE_ENV=production`, pool 10) on `beh_test`, then k6: 1 min ramp, **60 min at 200 VUs**, 30 s ramp-down, the realistic `k6.js` mix (think time 1–8 s). Exit 0.

Sampler: `node --env-file=.env tests/load/monitor.ts docs/gate/raw/soak-monitor.csv 63` (every 60 s: server working set found by its command line, `pg_stat_activity` count for `beh_test`, insert counters). It started 2 minutes into the run (the first version looked the process up by port, which is not visible from this shell; fixed and restarted).

```
http_reqs 261,817 (70.6/s) · iterations 61,323 · checks 105,462/105,462 (100%)
http_req_duration{kind:api}    p50 3.19 ms · p95 11.34 ms · p99 18.10 ms · max 88.4 ms   ✓ p(95)<300
http_req_duration{kind:export} p95 429.4 ms · max 526.5 ms                             ✓ p(95)<5000
server_errors 0 of 261,817 (0.00%) ✓ · limited (429) 0 of 261,817 ✓
```

Resource samples (60, 05:10:17Z → 06:10:05Z): server RSS first 204.0 MB, min 204.0, max 239.1, last 232.1; mean of first 10 samples 217.9 MB, of last 10 228.9 MB; least-squares slope over minutes 20–60 **+0.107 MB/min** (≈ 6 MB/h), values oscillating 224–239 MB. PostgreSQL connections to `beh_test` (all roles, incl. the sampler): 3–10, max 10, no growth.

→ 200 VUs for 60 min: **PASS** (thresholds of NFR-04). Leak: connections flat; RSS plateaued after warm-up with a small upward drift (+0.107 MB/min) that one hour cannot separate from GC noise. Raw: `raw/k6-soak.json`, `raw/k6-soak-summary.txt`, `raw/soak-monitor.csv`.

## 9. Breaking point (ramp-to-break)

Not in docs/perf before (it has 200/400-VU runs with think time and a 1,500-VU flood). Command (09:10:47 → ~09:22): `K6=… LOAD_SCRIPT=tests/load/k6-gate.js LOAD_SCENARIOS=break LOAD_OUT_DIR=docs/gate/raw npm run test:load` — fresh load seed; VUs stepped 50 → 100 → 200 → 300 → 400 → 600 → 800 → 1,000, 80 s per step (10 s ramp + 70 s hold), **no think time**; each iteration: home, units, unit, quiz POST, vocab, vocab rate (1 VU in 10: report summary + trainee list). Then a probe: seconds until 10 consecutive 200s. k6 exit 99 (per-step thresholds crossed — expected for this test). Sampler every 15 s: `raw/break-monitor.csv`.

| Step | VUs   | Requests | ≈ req/s | API p50  | API p95      | API p99  | errors (5xx/429/none) |
| ---- | ----- | -------- | ------- | -------- | ------------ | -------- | --------------------- |
| s1   | 50    | 126,644  | 1,583   | 32.4 ms  | 43.4 ms      | 49.0 ms  | 22.64 % (429)         |
| s2   | 100   | 116,658  | 1,458   | 70.6 ms  | 93.2 ms      | 103.4 ms | 18.81 % (429)         |
| s3   | 200   | 105,630  | 1,320   | 152.1 ms | 182.6 ms     | 199.4 ms | 6.46 % (429)          |
| s4   | 300   | 100,678  | 1,258   | 233.0 ms | **281.2 ms** | 313.7 ms | 0.27 % (429)          |
| s5   | 400   | 99,754   | 1,247   | 316.8 ms | **382.4 ms** | 434.4 ms | 0                     |
| s6   | 600   | 92,320   | 1,154   | 519.2 ms | 601.2 ms     | 642.2 ms | 0                     |
| s7   | 800   | 89,074   | 1,113   | 706.5 ms | 887.4 ms     | 979.2 ms | 0                     |
| s8   | 1,000 | 97,804   | 1,223   | 813.0 ms | 933.8 ms     | 1,062 ms | 0                     |

req/s = step count ÷ 80 s. Error composition was measured in a second, short run with per-status counters (`BREAK_STEPS=50,400 BREAK_STEP_SECONDS=40`, 09:23:38): status 200: 78,750 · 201: 8,881 · **429: 12,871** · 409: 0 · 500: 0 · 503: 0 · no response: 0 (`raw/k6-break-status.json`). The 429s are the per-user limits (ADR-0007) hit by one no-think-time VU per session; they fall as VUs grow because each VU gets fewer requests through.

- **Breaking point (p95 > 300 ms): between 300 and 400 no-think-time VUs** (s4 p95 281 ms → s5 382 ms), at a throughput plateau of ~1,250 req/s on this machine (k6, Node and PostgreSQL share 8 cores). By the error criterion (> 1 %): s1–s3 exceed it with 429s only (rate limiting); from s4 on errors ≤ 0.27 %, and 0 at 400–1,000 VUs.
- **Failure mode:** degradation by queueing — latency grows roughly linearly with VUs (p95 934 ms at 1,000 VUs), throughput flat, **0 × 5xx, 0 × 503 shed, 0 timeouts** up to 1,000 VUs. Server RSS peaked at 412.4 MB (from ~216 MB at the start); PostgreSQL connections max 13.
- **Data integrity:** quiz POST: 125,686 sent, **96,801 × 201**, 0 × 503, 0 × no response. In the database (owner, counted inside a rolled-back transaction): `quiz_attempts` rows with `created_at >= 09:10:47` = 97,451, of which 650 are seed rows (5 banks × 130 rows the seed dates "now"), so **96,801 rows written = 96,801 × 201, exactly**; duplicate `(user_id, idem_key)` = 0.
- **Recovery:** `recovery_seconds` = **5.11 s** (the minimum the probe can measure, 10 × 0.5 s); threshold < 60 s; no restart.

Raw: `raw/k6-break.json`, `raw/k6-break-summary.txt`, `raw/break-monitor.csv`, `raw/k6-break-status.json`.

## 10. EXPLAIN ANALYZE of the heaviest queries

Command (08:01:30): `node --env-file=.env tests/load/explain.ts docs/gate/raw/explain.txt` — perf seed of `tests/integration/reports-perf-seed.ts` in `beh_test` (one bank: 10,000 users, 500,000 attempts, 50 branches, `branches` unanalyzed as in the perf test; seed 24.1 s), app role `beh_app` inside the bank transaction (`withTenant`), `EXPLAIN (ANALYZE, BUFFERS)`, second (warm) pass kept. `report_rows*` are plpgsql, so their bodies were also explained with bound parameters.

| Query                                                             | Execution time | Notes from the plan                                                      |
| ----------------------------------------------------------------- | -------------- | ------------------------------------------------------------------------ |
| summary via `report_rows`, whole bank (→ `report_rows_bank`)      | 69.3 ms        | Function Scan, 9,948 rows, shared hit 3,171                              |
| summary via `report_rows`, 1 branch (→ `report_rows_scoped`)      | 7.9 ms         |                                                                          |
| `report_rows_bank` body, whole bank (`enable_seqscan=off`)        | 75.6 ms        | hash/merge joins, CTE `measured` 9,948 rows, index scans, 2,935 hits     |
| `report_rows_scoped` body, 1 branch, 2026-03..09                  | 3.9 ms         | seq scans only on `content_versions` (224 rows) and `content_items` (10) |
| trainee list `/reports/trainees` sort=completion, page 50         | 88.0 ms        | top-N heapsort 487 kB over 9,948 rows                                    |
| trainee list with search `%موظف 12%`                              | 106.7 ms       | filter after the function: 110 kept, 9,838 removed (O(n))                |
| admin users list page 1 (FR-06)                                   | 14.1 ms        | **Seq Scan on users (10,000 rows)** + top-N sort on `created_at`         |
| admin users count (FR-06)                                         | 11.3 ms        | Seq Scan on users (10,000 rows)                                          |
| session lookup `auth_session_touch` (every authenticated request) | 1.13 ms        | 8.3 ms on the cold pass                                                  |

All under 300 ms at the NFR-02 size. Raw plans: `raw/explain.txt`.

## 11. Restore drill (re-run at HEAD)

Per RUNBOOK §8 / restore-drill.md, 08:01:23, fresh 32-byte `BACKUP_KEY` (generated in memory, never written to the repo), `PG_BIN_DIR=C:/Program Files/PostgreSQL/16/bin`:

- `node --env-file=.env scripts/backup.ts --out <scratchpad>/gate-080123.behbak` (what `npm run ops:backup` runs) → `{"bytes":302197,"ms":510,"database":"beh_dev","rows":480}`
- restore into `beh_test` (`RESTORE_DATABASE_URL` = owner URL of `beh_test`) with `--wipe` → `{"target":"beh_test","ms":{"verify":14,"restore":762,"check":75,"total":851},"pending":[],"result":"ok"}`
- negative: same restore without `--wipe` → `restore failed: OpsError: target beh_test is not empty: pass --wipe (scratch databases only)`.

A first attempt hit a stale backup file left in the scratchpad by an earlier session (`backup file already exists`, then `authentication failed: wrong key or the file was changed` on that old file) — both correct refusals. → **PASS** (restore 851 ms; row counts, RLS, roles and migrations checks ok). Raw: `raw/restore-drill.txt`. Still local only: PITR and a cloud restore not exercised.

## 12. Ops readiness — facts

| Item                    | Fact                                                                                                                                                                                                                      |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| CI workflow             | Present: `.github/workflows/ci.yml` (Postgres 16 + Mailpit services; lint, migrate, test:cov, build, e2e, `npm audit --audit-level=high --omit=dev`). `git remote -v` → none: **it has never run.**                       |
| Migrations reversible   | 27 forward-only files `db/migrations/000–026`; **no down/rollback scripts.**                                                                                                                                              |
| Health endpoint         | `GET /api/v1/health` → `{"status":"ok","db":"up"}` (observed on the production build).                                                                                                                                    |
| Structured logs         | Fastify `logger: true` (pino) in `server.ts`: one JSON object per line (`{"level":30,"time":…,"pid":…,"reqId":…,"req":{…}}` observed). No cookie / `__Host-sid` value in the 490 lines logged during the Lighthouse runs. |
| Rollback plan           | RUNBOOK has a database restore procedure (§8-ج) and an RTO budget. **No application/deployment rollback procedure.** Not exercised (no deployment exists: RUNBOOK §0 «النشر على سحابة داخل المملكة — لم يُنفَّذ»).           |
| README.md               | **Absent.**                                                                                                                                                                                                               |
| OpenAPI / API reference | **Absent** (no openapi/swagger file or route; endpoints are listed in `docs/ARCHITECTURE.md`).                                                                                                                            |
| Arabic user guide       | **Absent.**                                                                                                                                                                                                               |
| CHANGELOG.md            | **Absent.**                                                                                                                                                                                                               |
| SemVer version          | **Absent**: no `"version"` in `package.json`, `apps/server`, `apps/web` or `packages/shared`; no git tags.                                                                                                                |

## Test tooling added in this pass (test code only; no product code changed)

- `tests/load/k6-gate.js` — `soak` (k6.js mix, `SOAK_DURATION`, default 60m) and `break` (stepwise no-think VUs, per-step tags and thresholds, status counters, recovery probe).
- `tests/load/run.ts` — two env switches: `LOAD_SCRIPT` (default `tests/load/k6.js`) and `LOAD_OUT_DIR` (default `docs/perf`); defaults unchanged.
- `tests/load/monitor.ts` — read-only CSV sampler (server RSS/private bytes, `pg_stat_activity` count, insert counters).
- `tests/load/explain.ts` — EXPLAIN ANALYZE on the perf seed (resets `beh_test` afterwards).
