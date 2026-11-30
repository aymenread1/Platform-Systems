import { z } from 'zod';

/**
 * FR-23: current version of the privacy notice. Raising it makes every user acknowledge again
 * (the server gate compares the newest acknowledged version with this one).
 */
export const PRIVACY_VERSION = 1;

/** problem+json `type` of the 403 every guarded endpoint answers until the notice is acknowledged. */
export const PRIVACY_ACK_REQUIRED = 'urn:beh:problem:privacy-ack-required';

/** POST /api/v1/me/privacy-ack — only the current version is accepted. */
export const privacyAckSchema = z.strictObject({ version: z.literal(PRIVACY_VERSION) });
export type PrivacyAck = z.infer<typeof privacyAckSchema>;

export interface PrivacySection {
  title: string;
  body: string;
}

/** The notice shown on first sign-in (PDPL), version PRIVACY_VERSION. */
export const PRIVACY_NOTICE: { title: string; sections: readonly PrivacySection[] } = {
  title: 'إشعار الخصوصية',
  sections: [
    {
      title: 'من يعالج بياناتك',
      body: 'يشغّل منصةَ Banking English Hub مزوّدُ التدريب لصالح البنك الذي تعمل فيه، والبنك هو الجهة المسؤولة عن بياناتك وفق نظام حماية البيانات الشخصية.',
    },
    {
      title: 'البيانات التي نجمعها',
      body: 'اسمك، وبريدك الإلكتروني، ورقمك الوظيفي، وفرعك، ونتائج تعلّمك (تحديد المستوى، والاختبارات، والتقييم الختامي، والشهادات)، وسجل دخولك (الوقت وعنوان IP).',
    },
    {
      title: 'لماذا نجمعها',
      body: 'لتقديم التدريب لك، وإصدار شهادتك والتحقق منها، وتزويد بنكك بتقارير عن تقدّم موظفيه، وحماية المنصة من الدخول غير المصرّح به. لا نبيع بياناتك ولا نشاركها مع أي جهة غير بنكك.',
    },
    {
      title: 'مدة الاحتفاظ',
      body: 'نحتفظ ببياناتك ما دام حسابك قائمًا ضمن اشتراك البنك. وتُحفظ سجلات الدخول والتدقيق 12 شهرًا على الأقل لأغراض الأمن. وعند حذف بياناتك يبقى سجل الشهادة الصادرة لك حتى يمكن التحقق منها.',
    },
    {
      title: 'حقوقك',
      body: 'لك أن تطلب نسخة من بياناتك أو تصحيحها أو حذفها أو إخفاء هويتك، وذلك عن طريق مسؤول المنصة في بنكك.',
    },
    {
      title: 'مكان حفظ البيانات',
      body: 'تُحفظ بياناتك وتُعالج داخل المملكة العربية السعودية.',
    },
  ],
};
