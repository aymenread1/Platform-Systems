# ARCHITECTURE — منصة Banking English Hub

> الحالة: معتمد · التاريخ: 2026-11-26

## البديلان المدروسان

|             | أ) خادم واحد (Monolith) + Preact SPA **← الموصى به**                                   | ب) صفحات من الخادم + htmx                                                                 |
| ----------- | -------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| الوصف       | Fastify يقدّم الواجهة البرمجية والملفات الثابتة للواجهة المبنية بـ Vite + Preact        | Fastify يعرض HTML من الخادم، وhtmx يستبدل أجزاء الصفحة                                    |
| نقل النموذج | مباشر: دوال القوالب الحالية (`home()`, `sim()`…) تتحول إلى مكونات Preact تقريبًا كما هي | إعادة كتابة كل عرض كقالب خادمي، والتفاعلات (قلب البطاقة، المحاكي) تحتاج JS يدوي على أي حال |
| حجم JS      | Preact ≈ 4KB + الكود ≈ 40–60KB، أي ضمن 100KB                                           | htmx ≈ 14KB + JS تفاعلي                                                                   |
| التعقيد     | مستودع واحد، وعملية نشر واحدة                                                          | مستودع واحد، وعملية نشر واحدة                                                             |

**القرار:** (أ)، لأن تجربة المتدرب تفاعلية جدًا (اختبارات، بطاقات، محاكي)، ولأن النموذج مكتوب أصلًا كقوالب في المتصفح. انظر `adr/0001`.

## مخطط المكونات

```
 المتصفح (Preact SPA, RTL)                       صفحة التحقق العامة (HTML من الخادم)
        │  HTTPS, cookie session                          │
        ▼                                                 ▼
 ┌──────────────────────── Fastify (Node LTS, TS) ────────────────────────┐
 │ auth (OTP, sessions) │ tenancy guard │ rate-limit │ Zod validation      │
 │ modules: users·branches·import │ learning (placement, units, vocab,     │
 │ sim, final) │ reports·export │ certificates │ content │ audit           │
 │ pdf-worker (Chromium, تزامن ≤ 2)                                        │
 └───────────────┬────────────────────────────────────────┬───────────────┘
                 ▼                                        ▼
        PostgreSQL 16 (RLS by tenant)              SMTP (OTP mail)
        داخل المملكة + نسخ احتياطي مشفّر
```
نسخة واحدة من التطبيق تكفي 200 مستخدم متزامن. يمكن تشغيل نسختين خلف موزع حمل دون تغيير، لأن الجلسات محفوظة في قاعدة البيانات.

## هيكل المجلدات

```
/apps/server   Fastify: src/modules/<module>/{routes,service,repo,schema}.ts
/apps/web      Vite + Preact: src/views/*, src/ui/*, styles من النموذج
/packages/shared  مخططات Zod المشتركة وأنواع TS
/db/migrations    SQL مرقّم (001_init.sql ...)
/db/seed          نقل محتوى النموذج (FR-24)
/tests/{unit,integration,e2e,load}
/legacy/banking-english-hub.html   النموذج الأصلي، للمرجع فقط
```

## مخطط قاعدة البيانات

كل جدول خاص ببنك يحمل `tenant_id` وتُفعّل عليه سياسة RLS:
`USING (tenant_id = current_setting('app.tenant_id')::uuid)`.
التطبيق يتصل بدور لا يملك `BYPASSRLS`، ويضبط `app.tenant_id` في بداية كل معاملة.

| الجدول                          | الأعمدة الرئيسية                                                                                                                                                                                                                                                                                           | القيود والفهارس                                                                                                                                                                                                                    |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| tenants                         | id uuid PK, slug, name_ar, name_en, seat_limit int, active bool                                                                                                                                                                                                                                           | UNIQUE(slug), CHECK(seat_limit BETWEEN 1 AND 100000)                                                                                                                                                                               |
| branches                        | id, tenant_id FK, name, code, archived_at                                                                                                                                                                                                                                                                 | UNIQUE(tenant_id, name)                                                                                                                                                                                                            |
| users                           | id, tenant_id FK NULL (NULL لمشرف المنصة فقط), email citext, full_name, role enum, branch_id FK, employee_no, active, created_at                                                                                                                                                                          | UNIQUE(email), INDEX(tenant_id, branch_id), CHECK(role<>'trainee' OR branch_id IS NOT NULL)                                                                                                                                        |
| branch_managers                 | user_id, branch_id, tenant_id                                                                                                                                                                                                                                                                             | PK(user_id, branch_id)                                                                                                                                                                                                             |
| otp_challenges                  | id, email, code_hash, expires_at, attempts smallint, used_at                                                                                                                                                                                                                                              | INDEX(email, created_at)                                                                                                                                                                                                           |
| sessions                        | id (hash of token) PK, user_id, tenant_id, last_seen_at, expires_at                                                                                                                                                                                                                                       | INDEX(user_id)                                                                                                                                                                                                                     |
| privacy_acks                    | user_id, version, acked_at                                                                                                                                                                                                                                                                                | PK(user_id, version)                                                                                                                                                                                                               |
| content_items, content_versions | content_items(id, kind enum(unit, phrase, quiz_q, placement_q, final_q, scenario, step, term), parent_id, position) · content_versions(item_id, version, status enum(draft, published, archived), body jsonb, published_at). خيارات الخطوة داخل body الخطوة بمعرّف UUID ثابت لكل خيار (لا نوع option مستقل) | PK(item_id, version)، فهرس فريد جزئي «نسخة منشورة واحدة لكل عنصر»، body غير قابل للتعديل بعد النشر (trigger). beh_app يقرأ فقط عبر content_published وcontent_released (بلا المسودات)                                               |
| placement_attempts              | id, tenant_id, user_id, answers jsonb, score numeric(5,2), level, idem_key, created_at                                                                                                                                                                                                                    | UNIQUE(user_id, idem_key), INDEX(tenant_id, user_id, created_at)                                                                                                                                                                   |
| quiz_attempts                   | id, tenant_id, user_id, unit_id, unit_version, answers, correct, total, idem_key, created_at                                                                                                                                                                                                              | INDEX(tenant_id, user_id)                                                                                                                                                                                                          |
| unit_completions                | tenant_id, user_id, unit_id, attempt_id, completed_at                                                                                                                                                                                                                                                     | PK(user_id, unit_id)                                                                                                                                                                                                               |
| vocab_boxes                     | tenant_id, user_id, term_id, box smallint, reviewed_at (T-10: كسر التعادل في اختيار البطاقة التالية)                                                                                                                                                                                                      | PK(user_id, term_id), CHECK(box BETWEEN 0 AND 3)                                                                                                                                                                                   |
| scenario_attempts               | id, tenant_id, user_id, scenario_id, scenario_version, picks jsonb (خطوة، نسخة، خيار، درجة), points, max_points, score numeric(5,2), idem_key, created_at                                                                                                                                                 | INDEX(tenant_id, user_id)                                                                                                                                                                                                          |
| scenario_runs                   | id, tenant_id, user_id, scenario_id, scenario_version, steps jsonb (خطوة، نسخة), status (open/abandoned/submitted), created_at                                                                                                                                                                            | فهرس فريد جزئي: جولة مفتوحة واحدة لكل (user_id, scenario_id)، والجولة المغلقة لا تتغير (trigger)                                                                                                                                    |
| scenario_run_picks              | tenant_id, run_id, step_id, step_version, option_id, grade, created_at                                                                                                                                                                                                                                    | PK(run_id, step_id): اختيار واحد لكل خطوة، ولا UPDATE ولا DELETE                                                                                                                                                                     |
| final_attempts                  | id, tenant_id, user_id, question_ids uuid[], started_at, deadline_at, submitted_at, score numeric(5,2), level                                                                                                                                                                                             | INDEX(tenant_id, user_id)، فهرس جزئي للمُرسلة (tenant_id, user_id, submitted_at, id) INCLUDE(level)، CHECK: مفتوحة بلا درجة ولا مستوى أو مُرسلة بهما. أُنشئ في 015 فارغًا للتقارير، وتضيف T-19 صلاحيات الكتابة                            |
| report_results                  | tenant_id, user_id, item_id (وحدة أو موقف), kind (quiz/scenario), pct numeric, attempt_id, attempt_at                                                                                                                                                                                                     | PK(user_id, item_id)، INDEX(tenant_id, user_id, attempt_at) INCLUDE(pct). النتيجة الرسمية (آخر محاولة، ثم الأكبر id) يكتبها مشغّل AFTER INSERT على quiz_attempts وscenario_attempts بصلاحية المالك؛ beh_app يقرأ فقط (015، T-17/T-18) |
| certificates                    | id, tenant_id, user_id, program, serial, verify_token_hash, holder_name, level, issued_at, revoked_at, revoke_reason                                                                                                                                                                                      | UNIQUE(user_id, program), UNIQUE(serial), UNIQUE(verify_token_hash)                                                                                                                                                                |
| imports, import_rows            | imports(id, tenant_id, created_by, status pending/committed/expired, total, valid, invalid, seats_needed, new_branches text[], created_at, expires_at (ساعة), committed_at, result jsonb) · import_rows(import_id, tenant_id, row_no, full_name, email, role, branch, employee_no, reasons text[])        | RLS لكل بنك، PK(import_id, row_no)، فهرس جزئي لصفوف الأخطاء، الصفوف تُحذف بعد التأكيد أو انتهاء الصلاحية (T-15/T-16)، ومسح محدود عبر البنوك imports_sweep وحد 3 معاينات معلقة لكل بنك (014)                                           |
| audit_log                       | id bigserial, tenant_id NULL, actor_id, action, target, ip inet, at, meta jsonb                                                                                                                                                                                                                           | INDEX(tenant_id, at). صلاحية INSERT فقط لدور التطبيق                                                                                                                                                                                |

## نقاط الواجهة البرمجية (`/api/v1`)

| Method       | Path                                                                                                                                           | الصلاحية                      |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------- |
| POST         | /auth/otp/request                                                                                                                              | عام (مع حد للطلبات)          |
| POST         | /auth/otp/verify                                                                                                                               | عام (مع حد للطلبات)          |
| POST         | /auth/logout                                                                                                                                   | أي مستخدم مسجل               |
| GET          | /me                                                                                                                                            | أي مستخدم مسجل               |
| POST         | /me/privacy-ack                                                                                                                                | أي مستخدم مسجل               |
| GET          | /learn/home                                                                                                                                    | trainee                      |
| GET / POST   | /learn/placement · /learn/placement/attempts                                                                                                   | trainee                      |
| GET          | /learn/units · /learn/units/:id                                                                                                                | trainee                      |
| POST         | /learn/units/:id/quiz-attempts                                                                                                                 | trainee                      |
| GET / PUT    | /learn/vocab · /learn/vocab/:termId                                                                                                            | trainee                      |
| GET / POST   | /learn/scenarios · /learn/scenarios/:id · /learn/scenarios/:id/attempts                                                                        | trainee                      |
| POST         | /learn/scenarios/:id/runs · /learn/scenarios/:id/runs/:runId/steps/:stepId/check (يحفظ الاختيار قبل إظهار درجته، مرة واحدة لكل خطوة؛ ADR-0006)  | trainee                      |
| POST         | /learn/final/start · /learn/final/:attemptId/submit                                                                                            | trainee                      |
| GET          | /learn/phrases?q=&unit=                                                                                                                        | trainee, manager, bank_admin |
| GET          | /learn/certificate · /learn/certificate.pdf                                                                                                    | trainee                      |
| GET          | /reports/summary?branch=&from=&to=                                                                                                             | manager (فروعه), bank_admin  |
| GET          | /reports/trainees?…                                                                                                                            | manager (فروعه), bank_admin  |
| GET          | /reports/export?format=xlsx\|pdf&…                                                                                                             | manager (فروعه), bank_admin  |
| CRUD         | /admin/branches                                                                                                                                | bank_admin                   |
| CRUD         | /admin/users                                                                                                                                   | bank_admin                   |
| POST         | /admin/imports (رفع ومعاينة، multipart) · GET /admin/imports/:id?offset&limit (صفحة أخطاء) · POST /admin/imports/:id/commit (ذري، متساوي الأثر) | bank_admin                   |
| POST         | /admin/users/:id/final-reset                                                                                                                   | bank_admin                   |
| POST         | /admin/certificates/:id/revoke                                                                                                                 | bank_admin                   |
| GET / DELETE | /admin/users/:id/data-export · /admin/users/:id (إخفاء الهوية)                                                                                 | bank_admin                   |
| CRUD         | /platform/tenants                                                                                                                              | platform_admin               |
| CRUD         | /platform/content/:kind · POST /platform/content/publish                                                                                       | platform_admin               |
| GET          | /platform/audit                                                                                                                                | platform_admin               |
| GET          | /verify/:token (HTML، خارج /api)                                                                                                               | عام (مع حد للطلبات)          |

## نموذج التهديدات (STRIDE مختصر)

| التهديد                | المثال                                     | الضبط                                                                                                                                                          |
| ---------------------- | ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Spoofing               | تخمين OTP                                  | 6 أرقام، 5 محاولات، صلاحية 10 دقائق، حد للطلبات لكل بريد ولكل IP، ورمز مُجزّأ                                                                                      |
| Tampering              | إرسال درجة من المتصفح                      | التصحيح على الخادم فقط، والإجابات الصحيحة لا تُرسل للمتصفح، والتحقق بـ Zod                                                                                        |
| Repudiation            | إنكار تعديل أو إلغاء شهادة                 | سجل تدقيق للإلحاق فقط                                                                                                                                           |
| Information disclosure | IDOR بين البنوك، وحقن الصيغ في ملفات Excel | RLS + نطاق الفرع في الخدمة + 404 موحد، وتهريب الخلايا                                                                                                           |
| Denial of service      | ملف استيراد ضخم، وإغراق التصدير وPDF       | حدود الحجم والصفوف، وفك ZIP فعلي بحد 20MiB وحد 100,000 خلية، وتحليل استيراد واحد لكل بنك واثنان لكل عملية (503)، ونسختان PDF متزامنتان كحد أقصى، وطابور مع 503 |
| Elevation of privilege | `bank_admin` يمنح `platform_admin`         | قائمة أدوار مسموحة لكل دور، واختبارات سلبية                                                                                                                    |
| CSRF / XSS             | —                                          | `SameSite=Lax` + فحص Origin لطلبات الكتابة، وCSP صارمة، وPreact يهرّب النصوص، ولا يُستخدم `dangerouslySetInnerHTML`                                               |

## المسارات كثيفة الاستخدام (تحليل التعقيد إلزامي)

1. `POST /auth/otp/verify` تعقيده O(1) بفهرس.
2. تصحيح الاختبارات: O(عدد الأسئلة) ≤ 20.
3. `GET /reports/summary`: تجميع SQL بفهارس `(tenant_id, user_id)`، بدون N+1، ≤ 3 استعلامات لكل طلب. (T-17/T-18: استعلامان بعد الجلسة: النطاق، ثم `report_rows` (015) الذي يقرأ `report_results` (≤ مستخدمين × 14 صفًا بدل 500,000 محاولة) والإكمال وأول تحديد مستوى بمسح فهرس واحد لكل منها وربط تجزئة، أي O(t + c + r + p) دون استعلام لكل متدرب؛ والجدول بنفس الدالة مع ترتيب top-N. المقاس على بيانات NFR-02: 10,000 مستخدم و500,000 محاولة في بنك واحد: p95 للملخص ~82–127ms متتابعًا و~169–221ms بعشرة متزامنة، وللجدول ~99–116ms و~151–198ms.)
4. `GET /learn/phrases`: البحث يتم في الذاكرة على ≤ 500 عبارة منشورة، مع ذاكرة مؤقتة تُبطل عند النشر.
5. الاستيراد: O(n) مع مجموعة (Set) للبريد المكرر، وإدراج دفعي، **لا** O(n²). (T-15/T-16: فحص البريد عبر البنوك بمسبار واحد لكل عنوان على الفهرس الفريد، وحد المقاعد يُفحص مرة واحدة لكل جملة إدراج بمشغّل على مستوى الجملة (012) بدل مرة لكل صف. المقاس: 5,000 صف معاينة ~0.35 ث وتأكيد ~0.4 ث.)
6. اختيار البطاقة التالية: O(عدد المفردات) ≤ 200.

## قرارات ADR

- [0001 التقنيات الأساسية](adr/0001-stack.md)
- [0002 تعدد البنوك بـ RLS](adr/0002-multi-tenancy-rls.md)
- [0003 المصادقة بـ OTP والجلسات](adr/0003-auth-otp-sessions.md)
- [0004 توليد PDF عربي](adr/0004-pdf-generation.md)
- [0005 ميزانية الاعتماديات](adr/0005-dependencies.md)
