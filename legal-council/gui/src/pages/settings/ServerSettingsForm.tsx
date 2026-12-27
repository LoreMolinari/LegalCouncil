import { useEffect, useState, type InputHTMLAttributes } from 'react';
import { useTranslation } from 'react-i18next';
import { useStore } from '@/lib/store';
import { api, type SettingsConfig, type SettingsPatch, type SettingsView } from '@/lib/api';
import { fieldErrorMessage, fieldsWithErrors } from '@/lib/field-errors';
import { useAsyncAction } from '@/hooks/useAsyncAction';
import { ErrorNotice, FieldError } from '@/components/ui';
import { Save } from 'lucide-react';
import toast from 'react-hot-toast';

type FormState = {
  cost_cap_multiplier: string;
  global_budget_usd: string;
};

function toForm(config: SettingsConfig): FormState {
  return {
    cost_cap_multiplier: String(config.cost_cap_multiplier),
    global_budget_usd: String(config.global_budget_usd),
  };
}

const SETTINGS_KEYS = ['global_budget_usd', 'cost_cap_multiplier'];

/** Only the fields whose value differs from the stored settings, converted for the server. */
function changedFields(form: FormState, stored: FormState): SettingsPatch {
  const patch: SettingsPatch = {};
  if (form.cost_cap_multiplier !== stored.cost_cap_multiplier)
    patch.cost_cap_multiplier = Number(form.cost_cap_multiplier);
  if (form.global_budget_usd !== stored.global_budget_usd)
    patch.global_budget_usd = Number(form.global_budget_usd);
  return patch;
}

/** The fields of `next` that differ from `stored`: the drafts. */
function draftsOf(next: FormState, stored: FormState): Partial<FormState> {
  return Object.fromEntries(
    Object.entries(next).filter(([k, v]) => stored[k as keyof FormState] !== v),
  );
}

/**
 * The numeric engine settings, edited as drafts and saved with the button. Drafts survive other
 * saves (the engine fields, a provider key), so a response from those does not wipe what the user
 * has typed here.
 */
export default function ServerSettingsForm({
  view,
  onSaved,
}: {
  view: SettingsView;
  onSaved: (view: SettingsView) => void;
}) {
  const { t } = useTranslation();
  const connected = useStore((s) => s.connection === 'connected');
  const apiToken = useStore((s) => s.apiToken);
  const [drafts, setDrafts] = useState<Partial<FormState>>({});
  const saveAction = useAsyncAction();
  const stored = toForm(view.config);
  const form: FormState = { ...stored, ...drafts };
  // Only fields that differ from the stored settings are drafts.
  const setForm = (next: FormState) => setDrafts(draftsOf(next, stored));

  // Another server or token: start again from its settings.
  useEffect(() => setDrafts({}), [connected, apiToken]);

  const saveSettings = async () => {
    const patch = changedFields(form, stored);
    if (Object.keys(patch).length === 0) {
      toast(t('settings.serverSettings.saved'));
      return;
    }
    // On failure the typed values stay; the server changed nothing on validation failure.
    await saveAction.run(async () => {
      onSaved(await api.putSettings(patch));
      setDrafts({});
      toast.success(t('settings.serverSettings.saved'));
    });
  };

  return (
    <form
      className="space-y-4"
      onSubmit={(e) => {
        e.preventDefault();
        void saveSettings();
      }}
    >
      <SettingFields form={form} setForm={setForm} error={saveAction.error} />
      {saveAction.error != null &&
        fieldsWithErrors(saveAction.error, SETTINGS_KEYS).length === 0 && (
          <ErrorNotice error={saveAction.error} />
        )}
      <div className="flex justify-end">
        <button type="submit" disabled={saveAction.busy} className="legal-btn-primary gap-2">
          <Save className="w-4 h-4" aria-hidden="true" />
          {saveAction.busy ? t('common.loading') : t('settings.serverSettings.save')}
        </button>
      </div>
    </form>
  );
}

function SettingFields({
  form,
  setForm,
  error,
}: {
  form: FormState;
  setForm: (next: FormState) => void;
  error: unknown;
}) {
  const { t } = useTranslation();
  const msg = (key: keyof FormState) => fieldErrorMessage(error, key);
  return (
    <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
      <SettingField
        id="set-budget"
        label={t('settings.serverSettings.globalBudget')}
        hint={t('settings.serverSettings.globalBudgetHint')}
        type="number"
        step="1"
        min={0}
        max={10000}
        value={form.global_budget_usd}
        onChange={(v) => setForm({ ...form, global_budget_usd: v })}
        error={msg('global_budget_usd')}
      />
      <SettingField
        id="set-cap"
        label={t('settings.serverSettings.costCapMultiplier')}
        hint={t('settings.serverSettings.costCapMultiplierHint')}
        type="number"
        step="0.1"
        min={0}
        value={form.cost_cap_multiplier}
        onChange={(v) => setForm({ ...form, cost_cap_multiplier: v })}
        error={msg('cost_cap_multiplier')}
      />
    </div>
  );
}

type SettingFieldProps = {
  id: string;
  label: string;
  hint?: string;
  value: string;
  onChange: (value: string) => void;
  /** The server message for this field, or null. */
  error: string | null;
} & Pick<InputHTMLAttributes<HTMLInputElement>, 'type' | 'step' | 'min' | 'max'>;

/** One labelled input. The error, when there is one, replaces the hint as the description. */
function SettingField({ id, label, hint, value, onChange, error, ...input }: SettingFieldProps) {
  const describedBy = error ? `${id}-error` : hint ? `${id}-hint` : undefined;
  return (
    <div className="space-y-1.5">
      <label htmlFor={id} className="text-xs text-gray-400">
        {label}
      </label>
      <input
        id={id}
        {...input}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="legal-input font-mono"
        aria-describedby={describedBy}
        aria-invalid={error !== null}
      />
      {hint && (
        <p id={`${id}-hint`} className="text-xs text-gray-500">
          {hint}
        </p>
      )}
      <FieldError id={`${id}-error`} message={error} />
    </div>
  );
}
