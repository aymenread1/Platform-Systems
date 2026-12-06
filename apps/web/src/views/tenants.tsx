import { type Tenant, tenantCreateSchema, tenantUpdateSchema } from '@beh/shared';
import { useState } from 'preact/hooks';
import { TENANTS as T } from '../i18n/tenants.ts';
import {
  createTenant,
  loadTenants,
  seatText,
  setTenantActive,
  updateTenant,
} from '../lib/admin.ts';
import { checkForm, FIELD_TEXT, toInt } from '../lib/form.ts';
import { fill } from '../lib/i18n.ts';
import { ErrorSummary, FieldList, type FieldSpec, FormCard, ListState } from '../ui/form.tsx';
import { useLoad, useSubmit } from '../ui/use-admin.ts';
import '../styles/admin.css';

// Built on each render: the labels follow the interface language.
const nameFields = (): FieldSpec[] => [
  { key: 'nameAr', label: T.nameAr },
  { key: 'nameEn', label: T.nameEn, dir: 'ltr' },
];
const seatsField = (): FieldSpec => ({
  key: 'seatLimit',
  label: T.seatLimit,
  dir: 'ltr',
  inputMode: 'numeric',
});
const createFields = (): FieldSpec[] => [
  ...nameFields(),
  { key: 'slug', label: T.slug, dir: 'ltr', hint: T.slugHint },
  seatsField(),
  {
    key: 'adminEmail',
    label: T.adminEmail,
    dir: 'ltr',
    inputMode: 'email',
    hint: T.adminEmailHint,
  },
];
const editFields = (): FieldSpec[] => [...nameFields(), seatsField()];

const fieldText = () => ({
  nameAr: FIELD_TEXT.nameAr,
  nameEn: FIELD_TEXT.nameEn,
  slug: FIELD_TEXT.slug,
  seatLimit: FIELD_TEXT.seatLimit,
  adminEmail: FIELD_TEXT.email,
});
const EMPTY = { nameAr: '', nameEn: '', slug: '', adminEmail: '', seatLimit: '' };

/** FR-04: a new bank and its first bank_admin (who signs in with the email code). */
function CreateTenant({ onDone }: { onDone: (t: Tenant) => void }) {
  const [v, setV] = useState(EMPTY);
  const form = useSubmit();
  const submit = async (e: Event) => {
    e.preventDefault();
    const input = { ...v, seatLimit: toInt(v.seatLimit) };
    const t = await form.run(checkForm(tenantCreateSchema, input, fieldText()), createTenant);
    if (!t) return;
    setV(EMPTY);
    onDone(t);
  };
  return (
    <FormCard title={T.createTitle} onSubmit={submit}>
      <ErrorSummary errors={form.errors} message={form.message} prefix="t" seq={form.seq} />
      <FieldList
        prefix="t"
        specs={createFields()}
        values={v}
        errors={form.errors}
        onInput={(k, value) => setV({ ...v, [k]: value })}
      />
      <button type="submit" class="btn" aria-disabled={form.busy}>
        {form.busy ? T.adding : T.create}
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
    const t = await form.run(checkForm(tenantUpdateSchema, input, fieldText()), (body) =>
      updateTenant(tenant.id, body),
    );
    if (t) onDone(t);
  };
  return (
    <FormCard title={fill(T.editTitle, { name: tenant.nameAr })} onSubmit={submit}>
      <ErrorSummary errors={form.errors} message={form.message} prefix="e" seq={form.seq} />
      <FieldList
        prefix="e"
        specs={editFields()}
        values={v}
        errors={form.errors}
        onInput={(k, value) => setV({ ...v, [k]: value })}
      />
      <div class="row">
        <button type="submit" class="btn" aria-disabled={form.busy}>
          {T.save}
        </button>
        <button type="button" class="btn ghost" onClick={() => onDone(null)}>
          {T.cancel}
        </button>
      </div>
    </FormCard>
  );
}

function TenantCard(p: { tenant: Tenant; onEdit: () => void; onToggle: () => void }) {
  const t = p.tenant;
  const seats = seatText(t.seatsUsed, t.seatLimit);
  return (
    <li class="card item">
      <div class="item-main">
        <strong>{t.nameAr}</strong>
        <bdi class="en muted" dir="ltr">
          {t.nameEn} · {t.slug}
        </bdi>
        <span class={seats.full ? 'pill warn' : 'pill'}>{seats.text}</span>
        <span class={t.active ? 'pill ok' : 'pill off'}>{t.active ? T.active : T.inactive}</span>
      </div>
      <div class="row">
        <button
          type="button"
          class="btn ghost"
          onClick={p.onEdit}
          aria-label={fill(T.editTitle, { name: t.nameAr })}
        >
          {T.edit}
        </button>
        <button
          type="button"
          class="btn ghost"
          onClick={p.onToggle}
          aria-label={fill(t.active ? T.disableName : T.enableName, { name: t.nameAr })}
        >
          {t.active ? T.disable : T.enable}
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
    const verb = res.ok && res.value.active ? T.enabled : T.disabled;
    setNotice(res.ok ? fill(verb, { name: t.nameAr }) : T.toggleFailed);
    void reload();
  };
  const done = (t: Tenant | null, verb = T.saved) => {
    setEditing(null);
    if (t) setNotice(fill(verb, { name: t.nameAr }));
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
      <CreateTenant onDone={(t) => done(t, T.added)} />
      <ListState loading={!data} error={error} empty={data && !items.length ? T.empty : null} />
      {items.length > 0 && (
        <ul class="items" aria-label={T.list}>
          {items.map(row)}
        </ul>
      )}
    </div>
  );
}
