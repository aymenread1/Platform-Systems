# ADR-0005 ميزانية اعتماديات الإنتاج
> الحالة: معتمد · 2026-11-26

| الاعتمادية | لماذا لا تكفي المكتبة القياسية | الحجم التقريبي | الصيانة |
|---|---|---|---|
| fastify + @fastify/cookie, @fastify/rate-limit, @fastify/static, @fastify/multipart | خادم HTTP بالتحقق والحدود والرفع | صغيرة | نشطة (OpenJS) |
| postgres (porsager) | بروتوكول PostgreSQL غير موجود في Node | ~70KB، بلا اعتماديات | نشطة |
| zod | مخطط تحقق واحد للخادم والواجهة | ~60KB | نشطة |
| preact | مكونات الواجهة | ~4KB gzip | نشطة |
| nodemailer | SMTP مع TLS وDKIM | بلا اعتماديات | نشطة |
| exceljs | قراءة XLSX وكتابتها (FR-07, FR-17) | كبير (~1MB على الخادم فقط) | نشطة. البديل SheetJS ترخيصه مقيّد |
| qrcode | رمز QR على الشهادة | صغير | مستقرة |
| playwright-core | PDF عربي (ADR-0004) | يحتاج Chromium | نشطة (Microsoft) |

أي اعتمادية إنتاج إضافية تحتاج سطرًا هنا قبل دمجها. `npm audit` بلا ثغرات عالية أو حرجة شرط في CI.
