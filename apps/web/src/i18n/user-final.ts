import { messages } from '../lib/i18n.ts';

// FR-25: a trainee's final assessment and certificate, admin side (views/user-final.tsx).
export const USER_FINAL = messages(
  {
    reasonInvalid: 'اكتب سبب الإلغاء (1–500 حرف).',
    revokedNotice: 'أُلغيت شهادة {name}.',
    reasonLabel: 'سبب الإلغاء',
    revoke: 'إلغاء الشهادة',
    certLine: 'الشهادة {serial} · {level} · {date}',
    revoked: 'ملغاة',
    resetNotice: 'أُعيد تعيين محاولات {name}: {n} محاولات متاحة.',
    loading: 'جارٍ التحميل…',
    attempts: 'التقييم الختامي: استُخدمت {used} من 3 محاولات (المتبقي {left}).',
    reset: 'إعادة تعيين المحاولات',
    noCert: 'لا توجد شهادة.',
  },
  {
    reasonInvalid: 'Enter the reason for revoking (1–500 characters).',
    revokedNotice: 'Certificate of {name} revoked.',
    reasonLabel: 'Reason for revoking',
    revoke: 'Revoke certificate',
    certLine: 'Certificate {serial} · {level} · {date}',
    revoked: 'Revoked',
    resetNotice: 'Attempts of {name} reset: {n} attempts available.',
    loading: 'Loading…',
    attempts: 'Final assessment: {used} of 3 attempts used ({left} left).',
    reset: 'Reset attempts',
    noCert: 'No certificate.',
  },
);
