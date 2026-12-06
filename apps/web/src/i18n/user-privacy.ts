import { messages } from '../lib/i18n.ts';

// FR-25: a user's data export and a trainee's erasure dialog (views/user-privacy.tsx).
export const USER_PRIVACY = messages(
  {
    typeEmail: 'اكتب البريد الإلكتروني للمتدرّب كما هو تمامًا للتأكيد.',
    erased: 'حُذفت بيانات {name} وأُخفيت هويته نهائيًا.',
    title: 'حذف بيانات {name} وإخفاء هويته',
    final: 'هذا الإجراء نهائي ولا يمكن التراجع عنه.',
    effect1: 'يُستبدل الاسم والبريد ويُحذف الرقم الوظيفي، ويُعطَّل الحساب وتنتهي جلساته، ويتحرر مقعده.',
    effect2: 'تُحذف بطاقات المفردات والمحاولات غير المكتملة وإقرار الخصوصية ورموز الدخول.',
    effect3: 'تبقى نتائج الاختبارات في الأرقام الإجمالية دون ما يدل على صاحبها.',
    effect4: 'تبقى الشهادة الصادرة (إن وُجدت) باسمه الأصلي، وتبقى صفحة التحقق منها تعمل.',
    effect5: 'إن طلب المتدرّب نسخة من بياناته فصدّرها قبل الحذف.',
    confirmLabel: 'للتأكيد اكتب البريد الإلكتروني للمتدرّب:',
    eraseNow: 'حذف نهائي',
    cancel: 'إلغاء',
    exportLabel: 'تصدير البيانات',
    exportAria: 'تصدير بيانات {name}',
    erase: 'حذف/إخفاء الهوية',
  },
  {
    typeEmail: "Type the trainee's email address exactly as shown to confirm.",
    erased: 'The data of {name} was erased and their identity permanently anonymised.',
    title: 'Erase the data of {name} and anonymise their identity',
    final: 'This action is final and cannot be undone.',
    effect1:
      'The name and email are replaced and the employee number deleted; the account is disabled, its sessions end and its seat is freed.',
    effect2:
      'Vocabulary cards, unfinished attempts, the privacy acknowledgement and sign-in codes are deleted.',
    effect3: 'Test results stay in the overall figures with nothing that identifies the trainee.',
    effect4:
      'Any certificate already issued keeps the original name, and its verification page keeps working.',
    effect5: 'If the trainee asked for a copy of their data, export it before erasing.',
    confirmLabel: "To confirm, type the trainee's email address:",
    eraseNow: 'Erase permanently',
    cancel: 'Cancel',
    exportLabel: 'Export data',
    exportAria: 'Export the data of {name}',
    erase: 'Erase/anonymise',
  },
);
