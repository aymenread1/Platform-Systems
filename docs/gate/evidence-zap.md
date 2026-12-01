# دليل FIX-08: فحص OWASP ZAP الأساسي

> التاريخ: 2026-12-01 · الفحص على نسخة محلية فقط (`http://localhost:3201`، قاعدة `beh_dev`)، بلا تصديق (spider غير مصدَّق).

## الأدوات

| الأداة                         | النسخة                         | المصدر والتحقق                                                                                                                                     |
| ----------------------------- | ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| OWASP ZAP (Crossplatform zip) | 2.17.1 (pscanrules release 79) | github.com/zaproxy/zaproxy/releases/tag/v2.17.1، SHA-256 `128968bed4afebc7bc4d6170d34d31927f69e2b52913b164450c8567eef7100e` مطابق لما ينشره GitHub |
| Eclipse Temurin JRE           | 17.0.21.1+2 (zip، x64)         | api.adoptium.net / github.com/adoptium، SHA-256 `739d8f2fd286dc2736d55cc8c9260980baefd275ad48cda242335bb0f08e0795` مطابق لـ Adoptium               |

التثبيت بلا صلاحيات مدير: فك الضغط في `%LOCALAPPDATA%\beh-tools\{jre,zap}` خارج المستودع.

## الأمر

التطبيق: `NODE_ENV=production PORT=3201 APP_ORIGIN=http://localhost:3201 PUBLIC_BASE_URL=http://localhost:3201 TRUST_PROXY=127.0.0.1,::1 node --env-file-if-exists=.env apps/server/src/server.ts` بعد `npm run build`.
الفحص: `zap.bat -cmd -dir <home> -autorun docs/gate/raw/zap-plan.yaml` (spider ثم requestor لـ `/verify/abc` و`/verify/` و`/sign-in` و`/robots.txt` و`/sitemap.xml` ثم passiveScan-wait ثم تقارير json/html/md). هذا يعادل baseline (زحف + قواعد سلبية، بلا هجوم نشط).

## النتائج

| الخطورة       | العدد |
| ------------- | ----- |
| High          | 0     |
| Medium        | 0     |
| Low           | 0     |
| Informational | 0     |

لا توجد تنبيهات، فلا شيء يُصنَّف «مشكلة حقيقية» أو «إيجابي كاذب». ZAP وجد 14 رابطًا (11 نقطة نهاية)، 85% منها 2xx و14% منها 4xx (`/verify/*` للرمز غير الصالح يعيد 404 كما هو مصمَّم).

## ملاحظات وحدود

- `/sign-in` صفحة SPA تعيد صفحة `/` نفسها (200)، فهي مغطاة.
- `/verify/abc` رمز غير صالح (404). لم يُفحص رد رمز صالح لأن الفحص بلا بيانات شهادة. صفحة التحقق الصالحة مغطاة باختبارات التكامل لا بـ ZAP.
- الفحص سلبي فقط؛ لا spider AJAX ولا فحص نشط، ولا فحص لمسارات `/api` المصدَّقة.
- ZAP حذّر من أن الإضافات قديمة (لا تحقق من التحديثات لأكثر من 3 أشهر، بلا اتصال بالسوق)، وأن ملف Firefox غير متاح (لا يؤثر في spider التقليدي).
- ربط الخادم بـ `0.0.0.0` في `apps/server/src/server.ts` سطر 82 (لا متغير HOST)؛ أُوقف الخادم فور انتهاء الفحص. توصية: متغير `HOST` اختياري للتشغيل المحلي.
- الملفات الخام: `docs/gate/raw/zap-baseline.{html,json,md}` و`zap-plan.yaml`.
