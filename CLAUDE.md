# Banking English Hub — منصة متكاملة

> الحالة: معتمد · 2026-11-26

منصة SaaS متعددة البنوك لتدريب موظفي الصفوف الأمامية في البنوك السعودية على الإنجليزية المصرفية.
تشمل: تحديد المستوى، الوحدات، بطاقات المفردات، محاكي الكاونتر، التقييم الختامي، الشهادات القابلة للتحقق، تقارير المدراء.
الأصل: النموذج الأولي في `legacy/banking-english-hub.html`، بهوية نواة الابتكار.

## التقنيات

Node.js LTS + TypeScript + Fastify · PostgreSQL 16 (RLS لكل بنك) · Zod · Vite + Preact · Biome
الاختبار: `node:test` · fast-check · Playwright · k6

## الأوامر (تُفعّل في T-00)

```
npm run dev            # الخادم + الواجهة (يتطلب PostgreSQL 16 محليًا، انظر أدناه)
npm test               # الوحدات والتكامل
npm run test:cov       # التغطية مع حدود الفروع حسب الخطورة
npm run test:e2e       # Playwright
npm run test:load      # k6 (200 ثم 400 متزامن)
npm run lint           # biome check + tsc --noEmit
npm run build          # بناء الواجهة والخادم
npm run db:migrate && npm run db:seed
```

PostgreSQL محلي (بدون Docker): ثبّت PostgreSQL 16 وأنشئ الأدوار `beh_owner` (مالك قاعدتي `beh_dev` و`beh_test`، ينفّذ الترحيلات) و`beh_app` (دور التشغيل، `NOBYPASSRLS`)، ثم انسخ `.env.example` إلى `.env` واملأ القيم. يُحمَّل `.env` تلقائيًا عبر `--env-file` في Node، بلا dotenv.

## الهيكل والتسمية

- `apps/server/src/modules/<module>/{routes,service,repo,schema}.ts`
- `apps/web/src/{views,ui}` · `packages/shared` (مخططات Zod) · `db/migrations/NNN_name.sql` · `tests/{unit,integration,e2e,load}`
- الملفات بصيغة kebab-case، والأنواع PascalCase، وجداول SQL بصيغة snake_case بالجمع.
- كل اختبار يذكر رقم المتطلب في اسمه، مثل: `FR-08: score 34.5 rounds to 35 → B1`.

## المراجع

[PRD](docs/PRD.md) · [SRS](docs/SRS.md) · [ARCHITECTURE](docs/ARCHITECTURE.md) · [ADR](docs/adr/) · [QUALITY](docs/QUALITY.md) · [PLAN](docs/PLAN.md)

## قواعد غير قابلة للتفاوض

1. لا تعطيل ولا تخطّي لأي اختبار، ولا تخفيض لحدود التغطية.
2. لا اعتمادية إنتاج جديدة دون سطر في `docs/adr/0005-dependencies.md`.
3. لا أسرار في الكود أو المستودع. كلها في متغيرات البيئة، و`.env.example` يحتوي أسماء المتغيرات فقط.
4. عمق الاختبار حسب الخطورة في `docs/QUALITY.md` (ب) إلزامي لكل مهمة.
5. كل تصحيح للدرجات والإجابات يتم على الخادم، والإجابات الصحيحة لا تُرسل إلى المتصفح.
6. كل استعلام خاص ببنك يمر عبر معاملة ضُبط فيها `app.tenant_id`. ممنوع استخدام دور قاعدة بيانات يملك BYPASSRLS في التطبيق.
7. كل نقطة جديدة في الواجهة البرمجية تحتاج اختبارًا سلبيًا عابرًا للبنوك واختبار صلاحيات.
8. لا إطلاق قبل اجتياز بوابة الجودة (`quality-gate`).
