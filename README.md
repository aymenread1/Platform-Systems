# Banking English Hub

منصة SaaS متعددة البنوك لتدريب موظفي الصفوف الأمامية في البنوك السعودية على الإنجليزية المصرفية.
تشمل: تحديد المستوى (CEFR)، الوحدات والاختبارات القصيرة، بطاقات المفردات، محاكي الكاونتر، التقييم الختامي، الشهادات القابلة للتحقق علنًا، تقارير المدراء مع التصدير، وإدارة البنوك والفروع والمستخدمين. الواجهة بالعربية (RTL) افتراضيًا مع تبديل دائم إلى English.

> الحالة: النسخة 1.0.0 · الأصل: النموذج الأولي في `legacy/banking-english-hub.html` · الهوية: نواة الابتكار.
> قواعد العمل غير القابلة للتفاوض في [CLAUDE.md](CLAUDE.md).

## الأدوار

| الدور (في الواجهة) | الرمز في النظام  | يرى                                                                      |
| ------------------ | ---------------- | ------------------------------------------------------------------------ |
| متدرّب              | `trainee`        | الرئيسية، التحديد، الوحدات، المفردات، المحاكي، العبارات، الاختبار الختامي |
| مدير فرع           | `manager`        | لوحة الفرع، التقارير (فروعه فقط)                                         |
| مسؤول البنك        | `bank_admin`     | الفروع، المستخدمون، الاستيراد، التقارير (البنك كله)                       |
| مسؤول المنصة       | `platform_admin` | البنوك، المحتوى (واجهة سجل التدقيق قيد الإعداد)                           |

الدليل الكامل بحسب الدور: [docs/USER-GUIDE.md](docs/USER-GUIDE.md).

## المتطلبات

- Node.js LTS (الحد الأدنى `>=24` كما في `engines`).
- PostgreSQL 16 محليًا (بدون Docker) مع الأدوار:
  - `beh_owner`: مالك قاعدتي `beh_dev` و`beh_test`، وينفّذ الترحيلات والمهام التشغيلية.
  - `beh_app`: دور تشغيل التطبيق، بخاصية `NOBYPASSRLS` (العزل بين البنوك بسياسات RLS).
- خادم SMTP لإرسال رمز الدخول (محليًا يُستخدم Mailpit على `127.0.0.1:1025`) ويستعمله الاختبار أيضًا.
- Chromium لتوليد PDF (يُثبَّت مع Playwright: `npx playwright install chromium`)، أو مسار ثنائي عبر `PDF_CHROMIUM_PATH`.
- لاختبار الحمل فقط: ثنائي `k6` في `PATH` (أو المتغير `K6`).
- للمهام التشغيلية: أدوات `pg_dump` و`pg_restore` بنفس الإصدار الرئيسي للخادم (`PG_BIN_DIR`).

## الإعداد

```
npm install
cp .env.example .env      # ثم املأ القيم بنفسك؛ الملف لا يُرفع إلى المستودع
npm run db:migrate
npm run db:seed
npm run dev
```

`.env.example` يحتوي أسماء المتغيرات فقط بلا قيم، ويُحمَّل `.env` تلقائيًا عبر `--env-file` في Node (بلا dotenv). لا تضع أسرارًا في الكود أو المستودع. المتغيرات:

| المتغير                                             | الغرض                                                                                                                                                                                                        |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `PORT`                                              | منفذ الخادم (فارغ = 3000)                                                                                                                                                                                    |
| `HOST`                                              | عنوان الاستماع (IP أو اسم مضيف)؛ فارغ = `0.0.0.0` (كل الواجهات: حاوية خلف موازن حمل على جهاز آخر، RUNBOOK §1)، و`127.0.0.1` حين يكون الوكيل على الجهاز نفسه؛ يُسجَّل العنوان ونطاقه عند الإقلاع (`listen address`) |
| `DATABASE_URL`                                      | اتصال التطبيق بدور `beh_app`                                                                                                                                                                                 |
| `MIGRATION_DATABASE_URL`                            | اتصال المالك `beh_owner` للترحيلات والمهام التشغيلية                                                                                                                                                          |
| `TEST_DATABASE_URL` / `TEST_MIGRATION_DATABASE_URL` | قاعدة الاختبار `beh_test` (يجب أن ينتهي اسمها بـ `_test`)                                                                                                                                                     |
| `OTP_HMAC_KEY`                                      | مفتاح رموز الدخول، 32 بايتًا عشوائية على الأقل                                                                                                                                                                 |
| `CERT_VERIFY_KEY` / `CERT_VERIFY_KEY_PREVIOUS`      | مفتاح روابط التحقق من الشهادات (مستقل عن السابق) والمفتاح السابق عند التدوير                                                                                                                                 |
| `SMTP_URL` / `MAIL_FROM`                            | البريد الصادر لرموز الدخول                                                                                                                                                                                   |
| `TEST_SMTP_URL` / `TEST_MAILPIT_URL`                | Mailpit للاختبارات                                                                                                                                                                                            |
| `TRUST_PROXY`                                       | الوكلاء الموثوقون لـ `X-Forwarded-For` أو `none`؛ إلزامي في الإنتاج                                                                                                                                            |
| `APP_ORIGIN`                                        | الأصول المسموح لها بطلبات الكتابة (فحص CSRF)                                                                                                                                                                  |
| `PUBLIC_BASE_URL`                                   | أصل روابط التحقق المطبوعة في رمز QR على الشهادة                                                                                                                                                              |
| `PDF_CHROMIUM_PATH`                                 | ثنائي Chromium لتوليد PDF                                                                                                                                                                                    |
| `BACKUP_KEY`                                        | مفتاح تشفير النسخ الاحتياطية (32 بايتًا بصيغة base64)                                                                                                                                                          |
| `RESTORE_DATABASE_URL`                              | قاعدة فارغة تُكتب فيها الاستعادة (بدور المالك)                                                                                                                                                                 |
| `PG_BIN_DIR`                                        | مجلد `pg_dump` و`pg_restore`                                                                                                                                                                                 |
| `AUDIT_RETENTION_MONTHS`                            | احتفاظ سجل التدقيق بالأشهر: من 12 (الافتراضي) إلى 120                                                                                                                                                          |

صيغ القيم محليًا (أمثلة للشكل فقط، وكلمات المرور من عندك): روابط قاعدة البيانات بصيغة `postgres://<الدور>:<كلمة المرور>@localhost:5432/<القاعدة>` (`beh_dev` للتطوير و`beh_test` للاختبار)؛ و`SMTP_URL` و`TEST_SMTP_URL` لـ Mailpit بصيغة `smtp://localhost:1025`، و`TEST_MAILPIT_URL` بصيغة `http://localhost:8025`؛ و`APP_ORIGIN` مثل `http://localhost:5173`؛ و`MAIL_FROM` بصيغة `الاسم <العنوان>`. المفاتيح (`OTP_HMAC_KEY`، `CERT_VERIFY_KEY`، `BACKUP_KEY`) تُولَّد عشوائيًا: `node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"` (لكل مفتاح قيمة مستقلة). لا شيء في الاختبارات أو السكربتات يقرأ `.env.example`.

## أوامر npm

كلها من جذر المستودع (`package.json`):

| الأمر                        | ما يفعله                                                                                                                  |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `npm run dev`               | يشغّل الخادم (وضع المراقبة) وخادم Vite للواجهة معًا؛ يتطلب PostgreSQL محليًا                                                 |
| `npm run build`             | يبني الواجهة (Vite) مع الضغط المسبق br/gz للأصول                                                                           |
| `npm test`                  | اختبارات الوحدات والتكامل بـ `node:test` على قاعدة `beh_test`                                                             |
| `npm run test:cov`          | الاختبارات نفسها مع التغطية وحدود الفروع حسب الخطورة                                                                       |
| `npm run test:e2e`          | Playwright من طرف إلى طرف مع axe ولوحة المفاتيح على Chromium وFirefox وWebKit (وEdge إن كان مثبتًا)، كل متصفح بتشغيل مستقل |
| `npm run test:e2e:chromium` | Playwright على Chromium وحده (للتطوير السريع)                                                                             |
| `npm run test:load`         | حمل k6: 200 مستخدم متزامن ثم إجهاد 400 (يبني ويبذر قاعدة اختبار ويشغّل الخادم محليًا)                                       |
| `npm run lint`              | `biome check` مع `tsc --noEmit` لكل الحزم والاختبارات، وفحص طول الدوال (50) والملفات (300) `scripts/check-length.ts`       |
| `npm run db:migrate`        | يطبّق ترحيلات `db/migrations/NNN_name.sql` بدور المالك                                                                      |
| `npm run db:seed`           | يبذر المحتوى (من النموذج الأولي) بشكل متكرر آمن                                                                            |
| `npm run ops:backup`        | نسخة احتياطية منطقية مشفرة AES-256-GCM (انظر التشغيل أدناه)                                                               |
| `npm run ops:restore`       | استعادة نسخة مشفرة إلى قاعدة فارغة جديدة                                                                                  |
| `npm run ops:retention`     | الاحتفاظ والحذف المجدول: تقسيم سجل التدقيق والتنظيف                                                                        |

## الاختبار

```
npm test                       # الوحدات والتكامل
npm run test:cov               # مع التغطية (يستغرق نحو 9 دقائق)
npm run test:e2e               # Playwright على كل المتصفحات (tests/e2e/run-all.ts)؛ أول مرة: npx playwright install chromium firefox webkit
npm run test:load              # k6؛ متغيرات LOAD_SCENARIOS وLOAD_DURATION وK6 موثقة في tests/load/run.ts
npm run lint                   # Biome + tsc (الخطأ صفر شرط)
```

- الاختبارات تعمل على `beh_test` فقط وترفض أي قاعدة لا ينتهي اسمها بـ `_test`.
- لا تُشغَّل مجموعتان من الاختبارات معًا على القاعدة نفسها (`--test-concurrency=1`).
- كل اختبار يذكر رقم المتطلب في اسمه، مثل: `FR-08: score 34.5 rounds to 35 → B1`.
- عمق الاختبار حسب الخطورة في [docs/QUALITY.md](docs/QUALITY.md)؛ وأدلة بوابة الجودة في [docs/gate/](docs/gate/).

## التشغيل (النسخ والاستعادة والاحتفاظ)

تُنفَّذ بدور المالك (`beh_owner`) فقط. التفاصيل والجدولة والتحقق في [docs/ops/RUNBOOK.md](docs/ops/RUNBOOK.md).

```
# نسخة احتياطية مشفرة (يومية)
npm run ops:backup -- --out beh-YYYYMMDD.behbak

# استعادة إلى قاعدة فارغة جديدة داخل المملكة (تتطلب تأكيد اسم القاعدة)
npm run ops:restore -- --file beh-YYYYMMDD.behbak --confirm <new db name>

# الاحتفاظ بسجل التدقيق وتقسيمه؛ جرّب أولًا بلا أثر
npm run ops:retention -- --dry-run
npm run ops:retention
```

تجربة الاستعادة المقاسة: [docs/ops/restore-drill.md](docs/ops/restore-drill.md).

## الواجهة البرمجية

JSON تحت `/api/v1`، والأخطاء بصيغة `application/problem+json` (RFC 9457). الوصف الكامل لكل المسارات والأدوار ورموز الاستجابة في [docs/api/openapi.json](docs/api/openapi.json)، وهو JSON متوافق مع YAML بلا حاجة لمحلل YAML. التحقق من تطابقه مع المسارات المسجّلة فعليًا: `node scripts/check-openapi.ts` (لا يحتاج قاعدة بيانات).

## بنية المستودع

```
apps/server/src/modules/<module>/{routes,service,repo,...}.ts   الخادم (Fastify + TypeScript)
apps/web/src/{views,ui,lib,i18n}                                الواجهة (Vite + Preact)
packages/shared                                                 مخططات Zod المشتركة
db/migrations/NNN_name.sql                                      الترحيلات
scripts/                                                        أوامر التشغيل والبناء
tests/{unit,integration,e2e,load}                               الاختبارات
docs/                                                           الوثائق (أدناه)
legacy/                                                         النموذج الأولي الأصلي
```

التقنيات: Node.js + TypeScript + Fastify · PostgreSQL 16 (RLS لكل بنك) · Zod · Vite + Preact · Biome. الاختبار: `node:test` وfast-check وPlaywright وk6.

## الوثائق

- [PRD](docs/PRD.md): وثيقة المنتج.
- [SRS](docs/SRS.md): المتطلبات ومصفوفة التتبع.
- [ARCHITECTURE](docs/ARCHITECTURE.md): البنية والمسارات والجداول.
- [قرارات المعمارية (ADR)](docs/adr/): المكدس، العزل بين البنوك (RLS)، المصادقة، PDF، الاعتماديات، تشغيل المحاكي، حدود الطلبات.
- [QUALITY](docs/QUALITY.md): معايير الجودة وعمق الاختبار.
- [PLAN](docs/PLAN.md): تقسيم العمل والحالة.
- [RELEASE-REPORT](docs/RELEASE-REPORT.md): تقرير بوابة الجودة.
- [RUNBOOK](docs/ops/RUNBOOK.md): النشر والتشغيل والنسخ والمراقبة.
- [PDPL-records](docs/PDPL-records.md): سجل أنشطة المعالجة (مسودة تحتاج مراجعة قانونية).
- [USER-GUIDE](docs/USER-GUIDE.md): دليل المستخدم بحسب الدور.
- [OpenAPI](docs/api/openapi.json) · [CHANGELOG](CHANGELOG.md).
