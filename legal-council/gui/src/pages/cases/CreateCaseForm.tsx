import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api, ROLES_BY_PROCEDURE, type Case, type ProcedureType, type Role } from '@/lib/api';
import { fieldErrorMessage, fieldsWithErrors } from '@/lib/field-errors';
import { forgetShared } from '@/lib/shared-reads';
import { useAsyncAction } from '@/hooks/useAsyncAction';
import { ErrorNotice, FieldError } from '@/components/ui';
import { Plus } from 'lucide-react';
import toast from 'react-hot-toast';

const PROCEDURES: ProcedureType[] = ['civil', 'penal'];
const FORM_FIELDS = ['name', 'procedure_type', 'role', 'proceeding_start_date'] as const;
type FormField = (typeof FORM_FIELDS)[number];

/** Procedure type and role for the create form; the role list follows the type. */
function useProcedureRole() {
  const [procedure, setProcedure] = useState<ProcedureType>('civil');
  const [role, setRole] = useState<Role>('attore');
  const changeProcedure = (next: ProcedureType) => {
    setProcedure(next);
    if (!ROLES_BY_PROCEDURE[next].includes(role)) setRole(ROLES_BY_PROCEDURE[next][0]);
  };
  return { procedure, changeProcedure, roles: ROLES_BY_PROCEDURE[procedure], role, setRole };
}

interface ProcedureSelectsProps {
  procedure: ProcedureType;
  changeProcedure: (next: ProcedureType) => void;
  roles: readonly Role[];
  role: Role;
  setRole: (role: Role) => void;
  fieldError: (field: FormField) => string | null;
}

function ProcedureSelects({
  procedure,
  changeProcedure,
  roles,
  role,
  setRole,
  fieldError,
}: ProcedureSelectsProps) {
  const { t } = useTranslation();
  return (
    <>
      <div className="space-y-1.5">
        <label htmlFor="case-procedure" className="text-xs text-gray-400">
          {t('cases.form.procedure')}
        </label>
        <select
          id="case-procedure"
          value={procedure}
          onChange={(e) => changeProcedure(e.target.value as ProcedureType)}
          className="legal-input"
          aria-describedby={fieldError('procedure_type') ? 'case-procedure-error' : undefined}
          aria-invalid={fieldError('procedure_type') !== null}
        >
          {PROCEDURES.map((p) => (
            <option key={p} value={p}>
              {t(`cases.procedureType.${p}`)}
            </option>
          ))}
        </select>
        <FieldError id="case-procedure-error" message={fieldError('procedure_type')} />
      </div>
      <div className="space-y-1.5">
        <label htmlFor="case-role" className="text-xs text-gray-400">
          {t('cases.form.role')}
        </label>
        <select
          id="case-role"
          value={role}
          onChange={(e) => setRole(e.target.value as Role)}
          className="legal-input"
          aria-describedby={fieldError('role') ? 'case-role-error' : undefined}
          aria-invalid={fieldError('role') !== null}
        >
          {roles.map((r) => (
            <option key={r} value={r}>
              {t(`cases.roles.${r}`)}
            </option>
          ))}
        </select>
        <FieldError id="case-role-error" message={fieldError('role')} />
      </div>
    </>
  );
}

interface StartDateFieldProps {
  value: string;
  onChange: (value: string) => void;
  error: string | null;
}

function StartDateField({ value, onChange, error }: StartDateFieldProps) {
  const { t } = useTranslation();
  return (
    <div className="space-y-1.5 sm:col-span-2">
      <label htmlFor="case-start" className="text-xs text-gray-400">
        {t('cases.form.startDate')}
      </label>
      <input
        id="case-start"
        type="date"
        required
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="legal-input w-56 font-mono"
        aria-describedby={error ? 'case-start-error' : 'case-start-hint'}
        aria-invalid={error !== null}
      />
      <p id="case-start-hint" className="text-xs text-gray-500">
        {t('cases.form.startDateHint')}
      </p>
      <FieldError id="case-start-error" message={error} />
    </div>
  );
}

interface NameFieldProps {
  value: string;
  onChange: (value: string) => void;
  error: string | null;
}

function NameField({ value, onChange, error }: NameFieldProps) {
  const { t } = useTranslation();
  return (
    <div className="space-y-1.5">
      <label htmlFor="case-name" className="text-xs text-gray-400">
        {t('cases.form.name')}
      </label>
      <input
        id="case-name"
        type="text"
        maxLength={120}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="legal-input"
        placeholder={t('cases.form.namePlaceholder')}
        aria-describedby={error ? 'case-name-error' : 'case-name-hint'}
        aria-invalid={error !== null}
      />
      <p id="case-name-hint" className="text-xs text-gray-500">
        {t('cases.form.nameHint')}
      </p>
      <FieldError id="case-name-error" message={error} />
    </div>
  );
}

interface CreateCaseFormProps {
  onCancel: () => void;
  onCreated: (created: Case) => void;
}

function FormActions({
  busy,
  canSubmit,
  onCancel,
}: {
  busy: boolean;
  canSubmit: boolean;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex gap-3 justify-end">
      <button type="button" onClick={onCancel} className="legal-btn-secondary">
        {t('cases.form.cancel')}
      </button>
      <button
        type="submit"
        disabled={busy || !canSubmit}
        className="legal-btn-primary gap-2 disabled:opacity-50"
      >
        <Plus className="w-4 h-4" aria-hidden="true" />
        {busy ? t('cases.form.submitting') : t('cases.form.submit')}
      </button>
    </div>
  );
}

export default function CreateCaseForm({ onCancel, onCreated }: CreateCaseFormProps) {
  const { t } = useTranslation();
  const [name, setName] = useState('');
  const { procedure, changeProcedure, roles, role, setRole } = useProcedureRole();
  const [startDate, setStartDate] = useState('');
  const submitAction = useAsyncAction();
  const fieldError = (field: FormField): string | null =>
    fieldErrorMessage(submitAction.error, field);

  const submit = () =>
    void submitAction.run(async () => {
      const created = await api.createCase({
        name: name.trim() || undefined,
        procedure_type: procedure,
        role,
        proceeding_start_date: startDate,
      });
      forgetShared('cases');
      toast.success(t('cases.form.created'));
      onCreated(created);
    });

  return (
    <form
      className="legal-card space-y-4"
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
      noValidate
    >
      <h2 className="text-sm font-semibold text-gray-100">{t('cases.form.title')}</h2>
      <NameField value={name} onChange={setName} error={fieldError('name')} />
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <ProcedureSelects
          procedure={procedure}
          changeProcedure={changeProcedure}
          roles={roles}
          role={role}
          setRole={setRole}
          fieldError={fieldError}
        />
        <StartDateField
          value={startDate}
          onChange={setStartDate}
          error={fieldError('proceeding_start_date')}
        />
      </div>
      {submitAction.error != null &&
        fieldsWithErrors(submitAction.error, FORM_FIELDS).length === 0 && (
          <ErrorNotice error={submitAction.error} />
        )}
      <FormActions busy={submitAction.busy} canSubmit={Boolean(startDate)} onCancel={onCancel} />
    </form>
  );
}
