import type { Role } from '@beh/shared';
import { messages } from './i18n.ts';

export interface Tab {
  /** Hash route, e.g. `units` for `#/units`. */
  key: string;
  label: string;
}

const NAV = messages(
  {
    home: 'الرئيسية',
    placement: 'تحديد المستوى',
    units: 'الوحدات',
    vocab: 'المفردات',
    sim: 'المحاكي',
    phrases: 'العبارات',
    final: 'الاختبار الختامي',
    branch: 'لوحة الفرع',
    reports: 'التقارير',
    branches: 'الفروع',
    users: 'المستخدمون',
    import: 'الاستيراد',
    tenants: 'البنوك',
    content: 'المحتوى',
    audit: 'سجل التدقيق',
  },
  {
    home: 'Home',
    placement: 'Placement',
    units: 'Units',
    vocab: 'Vocabulary',
    sim: 'Simulator',
    phrases: 'Phrases',
    final: 'Final assessment',
    branch: 'Branch board',
    reports: 'Reports',
    branches: 'Branches',
    users: 'Users',
    import: 'Import',
    tenants: 'Banks',
    content: 'Content',
    audit: 'Audit log',
  },
);
type NavKey = keyof typeof NAV;

/** A tab whose label is read in the current language each time it is shown. */
const t = (key: NavKey): Tab => ({
  key,
  get label() {
    return NAV[key];
  },
});

/** The sections each role sees, in display order; the first is the role's home. */
export const ROLE_TABS: Readonly<Record<Role, readonly Tab[]>> = {
  trainee: [t('home'), t('placement'), t('units'), t('vocab'), t('sim'), t('phrases'), t('final')],
  manager: [t('branch'), t('reports')],
  bank_admin: [t('branches'), t('users'), t('import'), t('reports')],
  platform_admin: [t('tenants'), t('content'), t('audit')],
};

export const ROLE_LABEL: Readonly<Record<Role, string>> = messages(
  {
    trainee: 'متدرّب',
    manager: 'مدير فرع',
    bank_admin: 'مسؤول البنك',
    platform_admin: 'مسؤول المنصة',
  },
  {
    trainee: 'Trainee',
    manager: 'Branch manager',
    bank_admin: 'Bank admin',
    platform_admin: 'Platform admin',
  },
);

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
