import { type Tenant, tenantCreateSchema, tenantUpdateSchema } from '@beh/shared';
import { useState } from 'preact/hooks';
import {
  createTenant,
  loadTenants,
  seatText,
  setTenantActive,
  updateTenant,
} from '../lib/admin.ts';
import { checkForm, FIELD_TEXT, toInt } from '../lib/form.ts';
import { ErrorSummary, FieldList, type FieldSpec, FormCard, ListState } from '../ui/form.tsx';
import { useLoad, useSubmit } from '../ui/use-admin.ts';
import '../styles/admin.css';

const NAME_FIELDS: FieldSpec[] = [
  { key: 'nameAr', label: 'اسم البنك بالعربية' },
  { key: 'nameEn', label: 'اسم البنك بالإنجليزية', dir: 'ltr' },
];
const SEATS_FIELD: FieldSpec = {
  key: 'seatLimit',
  label: 'حد المقاعد',
  dir: 'ltr',
  inputMode: 'numeric',
};
const CREATE_FIELDS: FieldSpec[] = [
  ...NAME_FIELDS,
  { key: 'slug', label: 'المعرّف (slug)', dir: 'ltr', hint: 'مثال: riyad-bank' },
  SEATS_FIELD,
  {
    key: 'adminEmail',
    label: 'بريد أول مسؤول للبنك',
    dir: 'ltr',
    inputMode: 'email',
    hint: 'يدخل المسؤول برمز يصله على هذا البريد.',
  },
];
const EDIT_FIELDS: FieldSpec[] = [...NAME_FIELDS, SEATS_FIELD];

const TEXT = {
  nameAr: FIELD_TEXT.nameAr,
  nameEn: FIELD_TEXT.nameEn,
  slug: FIELD_TEXT.slug,
  seatLimit: FIELD_TEXT.seatLimit,
  adminEmail: FIELD_TEXT.email,
};
const EMPTY = { nameAr: '', nameEn: '', slug: '', adminEmail: '', seatLimit: '' };

/** FR-04: a new bank and its first bank_admin (who signs in with the email code). */
function CreateTenant({ onDone }: { onDone: (t: Tenant) => void }) {
  const [v, setV] = useState(EMPTY);
  const form = useSubmit();
  const submit = async (e: Event) => {
    e.preventDefault();
    const input = { ...v, seatLimit: toInt(v.seatLimit) };
    const t = await form.run(checkForm(tenantCreateSchema, input, TEXT), createTenant);
    if (!t) return;
    setV(EMPTY);
    onDone(t);
  };
  return (
    <FormCard title="إضافة بنك" onSubmit={submit}>
      <ErrorSummary errors={form.errors} message={form.message} prefix="t" seq={form.seq} />
      <FieldList
        prefix="t"
        specs={CREATE_FIELDS}
        values={v}
        errors={form.errors}
        onInput={(k, value) => setV({ ...v, [k]: value })}
      />
      <button type="submit" class="btn" aria-disabled={form.busy}>
        {form.busy ? 'جارٍ الإضافة…' : 'إضافة البنك'}
      </button>
    </FormCard>
  );
}

/** Names and seat limit of one bank (the slug is permanent). */
function EditTenant({ tenant, onDone }: { tenant: Tenant; onDone: (t: Tenant | null) => void }) {
  const [v, setV] = useState({
    nameAr: tenant.nameAr,
    nameEn: tenant.nameEn,
    seatLimit: String(tenant.seatLimit),
  });
  const form = useSubmit();
  const submit = async (e: Event) => {
    e.preventDefault();
    const input = { ...v, seatLimit: toInt(v.seatLimit) };
    const t = await form.run(checkForm(tenantUpdateSchema, input, TEXT), (body) =>
      updateTenant(tenant.id, body),
    );
    if (t) onDone(t);
  };
  return (
    <FormCard title={`تعديل ${tenant.nameAr}`} onSubmit={submit}>
      <ErrorSummary errors={form.errors} message={form.message} prefix="e" seq={form.seq} />
      <FieldList
        prefix="e"
        specs={EDIT_FIELDS}
        values={v}
        errors={form.errors}
        onInput={(k, value) => setV({ ...v, [k]: value })}
      />
      <div class="row">
        <button type="submit" class="btn" aria-disabled={form.busy}>
          حفظ
        </button>
        <button type="button" class="btn ghost" onClick={() => onDone(null)}>
          إلغاء
        </button>
      </div>
    </FormCard>
  );
}

function TenantCard(p: { tenant: Tenant; onEdit: () => void; onToggle: () => void }) {
  const t = p.tenant;
  const seats = seatText(t.seatsUsed, t.seatLimit);
  const verb = t.active ? 'تعطيل' : 'تفعيل';
  return (
    <li class="card item">
      <div class="item-main">
        <strong>{t.nameAr}</strong>
        <bdi class="en muted" dir="ltr">
          {t.nameEn} · {t.slug}
        </bdi>
        <span class={seats.full ? 'pill warn' : 'pill'}>{seats.text}</span>
        <span class={t.active ? 'pill ok' : 'pill off'}>{t.active ? 'نشط' : 'معطّل'}</span>
      </div>
      <div class="row">
        <button type="button" class="btn ghost" onClick={p.onEdit} aria-label={`تعديل ${t.nameAr}`}>
          تعديل
        </button>
        <button
          type="button"
          class="btn ghost"
          onClick={p.onToggle}
          aria-label={`${verb} ${t.nameAr}`}
        >
          {verb}
        </button>
      </div>
    </li>
  );
}

/** FR-04 (platform_admin): banks, seats in use, create, edit, disable and enable. */
export function Tenants() {
  const { data, error, reload } = useLoad(loadTenants);
  const [editing, setEditing] = useState<string | null>(null);
  const [notice, setNotice] = useState('');
  const toggle = async (t: Tenant) => {
    const res = await setTenantActive(t.id, !t.active);
    const verb = res.ok && res.value.active ? 'فُعّل' : 'عُطّل';
    setNotice(res.ok ? `${verb} ${t.nameAr}.` : 'تعذّر تغيير حالة البنك.');
    void reload();
  };
  const done = (t: Tenant | null, verb = 'حُفظ') => {
    setEditing(null);
    if (t) setNotice(`${verb} ${t.nameAr}.`);
    void reload();
  };
  const items = data?.items ?? [];
  const row = (t: Tenant) =>
    editing === t.id ? (
      <li key={t.id}>
        <EditTenant tenant={t} onDone={(x) => done(x)} />
      </li>
    ) : (
      <TenantCard
        key={t.id}
        tenant={t}
        onEdit={() => setEditing(t.id)}
        onToggle={() => void toggle(t)}
      />
    );
  return (
    <div class="admin">
      <p class="msg ok" role="status">
        {notice}
      </p>
      <CreateTenant onDone={(t) => done(t, 'أُضيف')} />
      <ListState
        loading={!data}
        error={error}
        empty={data && !items.length ? 'لا توجد بنوك بعد.' : null}
      />
      {items.length > 0 && (
        <ul class="items" aria-label="البنوك">
          {items.map(row)}
        </ul>
      )}
    </div>
  );
}
