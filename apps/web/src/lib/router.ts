import type { Role } from '@beh/shared';

export interface Tab {
  /** Hash route, e.g. `units` for `#/units`. */
  key: string;
  label: string;
}

const t = (key: string, label: string): Tab => ({ key, label });

/** The sections each role sees, in display order; the first is the role's home. */
export const ROLE_TABS: Readonly<Record<Role, readonly Tab[]>> = {
  trainee: [
    t('home', 'الرئيسية'),
    t('placement', 'تحديد المستوى'),
    t('units', 'الوحدات'),
    t('vocab', 'المفردات'),
    t('sim', 'المحاكي'),
    t('phrases', 'العبارات'),
    t('final', 'الاختبار الختامي'),
  ],
  manager: [t('branch', 'لوحة الفرع'), t('reports', 'التقارير')],
  bank_admin: [
    t('branches', 'الفروع'),
    t('users', 'المستخدمون'),
    t('import', 'الاستيراد'),
    t('reports', 'التقارير'),
  ],
  platform_admin: [t('tenants', 'البنوك'), t('content', 'المحتوى'), t('audit', 'سجل التدقيق')],
};

export const ROLE_LABEL: Readonly<Record<Role, string>> = {
  trainee: 'متدرّب',
  manager: 'مدير فرع',
  bank_admin: 'مسؤول البنك',
  platform_admin: 'مسؤول المنصة',
};

/** `#/units` or `#units` → `units`; anything else → ''. O(n) in the hash length. */
export function hashKey(hash: string): string {
  const m = /^#\/?([a-z]{1,20})$/.exec(hash);
  return m?.[1] ?? '';
}

/**
 * The tab a hash selects for `role`: a key outside the role's tabs (another role's page, a typo,
 * an empty hash) falls back to the role's home. Never grants anything: the server still checks.
 * O(tabs).
 */
export function resolveTab(role: Role, hash: string): Tab {
  const tabs = ROLE_TABS[role];
  const key = hashKey(hash);
  return tabs.find((tab) => tab.key === key) ?? (tabs[0] as Tab);
}

export const hrefFor = (tab: Tab) => `#/${tab.key}`;
