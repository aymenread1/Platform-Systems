import { type Branch, type User, userInputSchema } from '@beh/shared';
import { useState } from 'preact/hooks';
import { USERS as T } from '../i18n/users.ts';
import { createUser, ROLE_TEXT, updateUser } from '../lib/admin.ts';
import { checkForm, FIELD_TEXT, orNull } from '../lib/form.ts';
import { fill } from '../lib/i18n.ts';
import { ErrorSummary, FieldList, type FieldSpec, FormCard } from '../ui/form.tsx';
import { useSubmit } from '../ui/use-admin.ts';

/** The field messages, read on each submit (so in the current language). */
const text = () => ({
  fullName: FIELD_TEXT.fullName,
  email: FIELD_TEXT.email,
  role: FIELD_TEXT.role,
  branchId: FIELD_TEXT.branchId,
  employeeNo: FIELD_TEXT.employeeNo,
});

/** The form's values from a user being edited, or empty for a new one. */
const initial = (u?: User): Record<string, string> => ({
  fullName: u?.fullName ?? '',
  email: u?.email ?? '',
  role: u?.role ?? 'trainee',
  branchId: u?.branchId ?? '',
  employeeNo: u?.employeeNo ?? '',
});

/**
 * The fields; the branch list holds the active branches, and a user kept in an archived branch
 * gets it as an extra option so editing other fields does not move them. O(branches).
 */
function fields(branches: readonly Branch[], user?: User): FieldSpec[] {
  const options: Array<readonly [string, string]> = [
    ['', T.noBranch],
    ...branches.map((b) => [b.id, b.name] as const),
  ];
  if (user?.branchId && !branches.some((b) => b.id === user.branchId)) {
    options.push([user.branchId, fill(T.archivedBranch, { name: user.branchName ?? '' })]);
  }
  return [
    { key: 'fullName', label: T.fullName },
    { key: 'email', label: T.email, dir: 'ltr', inputMode: 'email' },
    { key: 'role', label: T.role, options: Object.entries(ROLE_TEXT) },
    { key: 'branchId', label: T.branch, options },
    { key: 'employeeNo', label: T.employeeNo, dir: 'ltr' },
  ];
}

interface Props {
  user?: User;
  branches: readonly Branch[];
  onDone: (u: User | null) => void;
}

/** FR-06 add (no `user`) or edit. The server re-checks every rule (seats, branch, last admin). */
export function UserForm({ user, branches, onDone }: Props) {
  const [v, setV] = useState(initial(user));
  const form = useSubmit();
  const prefix = user ? 'ue' : 'un';
  const submit = async (e: Event) => {
    e.preventDefault();
    const body = {
      ...v,
      branchId: orNull(v.branchId ?? ''),
      employeeNo: orNull(v.employeeNo ?? ''),
    };
    const id = user?.id;
    const out = await form.run(checkForm(userInputSchema, body, text()), (u) =>
      id ? updateUser(id, u) : createUser(u),
    );
    if (!out) return;
    if (!user) setV(initial());
    onDone(out);
  };
  return (
    <FormCard
      title={user ? fill(T.editName, { name: user.fullName }) : T.addTitle}
      onSubmit={submit}
    >
      <ErrorSummary errors={form.errors} message={form.message} prefix={prefix} seq={form.seq} />
      <FieldList
        prefix={prefix}
        specs={fields(branches, user)}
        values={v}
        errors={form.errors}
        onInput={(k, value) => setV({ ...v, [k]: value })}
      />
      <div class="row">
        <button type="submit" class="btn" aria-disabled={form.busy}>
          {user ? T.save : T.addSubmit}
        </button>
        {user && (
          <button type="button" class="btn ghost" onClick={() => onDone(null)}>
            {T.cancel}
          </button>
        )}
      </div>
    </FormCard>
  );
}
