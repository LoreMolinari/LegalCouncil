import { useTranslation } from 'react-i18next';
import type { Dossier, DossierPatch } from '@/lib/api';
import { fieldErrorMessage } from '@/lib/field-errors';
import { FieldError } from '../ui';
import DossierAiDraft from '../DossierAiDraft';
import { Check, FileEdit, Lock, Pencil, Unlock, X } from 'lucide-react';

export type DossierField = keyof DossierPatch;
export type DossierActionKind = 'save' | 'local' | 'ai' | 'finalize' | 'reopen';
export const DOSSIER_FIELDS: DossierField[] = ['facts', 'issues', 'timeline'];

interface DossierHeaderProps {
  finalized: boolean;
  editing: boolean;
  busy: boolean;
  pending: DossierActionKind | null;
  onStartEditing: () => void;
  onFinalize: () => void;
  onReopen: () => void;
}

export function DossierHeader({
  finalized,
  editing,
  busy,
  pending,
  onStartEditing,
  onFinalize,
  onReopen,
}: DossierHeaderProps) {
  const { t } = useTranslation();
  return (
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div className="flex items-center gap-2">
        <FileEdit className="w-4 h-4 text-accent-primary" aria-hidden="true" />
        <h3 className="text-sm font-semibold text-gray-100">{t('dossier.title')}</h3>
        <span
          className={`legal-badge gap-1 ${finalized ? 'bg-accent-success/10 text-accent-success' : 'bg-gray-700/60 text-gray-300'}`}
        >
          {finalized ? <Lock className="w-3 h-3" aria-hidden="true" /> : null}
          {finalized ? t('dossier.finalized') : t('cases.dossierDraft')}
        </span>
      </div>
      <div className="flex gap-2">
        {!finalized && !editing && (
          <>
            <button
              type="button"
              onClick={onStartEditing}
              className="legal-btn-secondary gap-1.5"
              disabled={busy}
            >
              <Pencil className="w-4 h-4" aria-hidden="true" />
              {t('dossier.edit')}
            </button>
            <button
              type="button"
              onClick={onFinalize}
              disabled={busy}
              className="legal-btn-primary gap-1.5"
            >
              <Lock className="w-4 h-4" aria-hidden="true" />
              {pending === 'finalize' ? t('dossier.finalizing') : t('dossier.finalize')}
            </button>
          </>
        )}
        {finalized && (
          <button
            type="button"
            onClick={onReopen}
            disabled={busy}
            className="legal-btn-secondary gap-1.5"
          >
            <Unlock className="w-4 h-4" aria-hidden="true" />
            {pending === 'reopen' ? t('common.loading') : t('dossier.reopen')}
          </button>
        )}
      </div>
    </div>
  );
}

interface DossierEditFormProps {
  form: DossierPatch;
  onChange: (field: DossierField, value: string) => void;
  busy: boolean;
  saving: boolean;
  actionError: unknown;
  errorField: DossierField | null;
  fieldLabel: Record<DossierField, string>;
  placeholder: Record<DossierField, string>;
  onCancel: () => void;
  onSave: () => void;
}

export function DossierEditForm(props: DossierEditFormProps) {
  const { form, onChange, busy, saving, actionError, errorField, fieldLabel, placeholder } = props;
  const { t } = useTranslation();
  return (
    <form
      className="space-y-4"
      onSubmit={(e) => {
        e.preventDefault();
        props.onSave();
      }}
    >
      {DOSSIER_FIELDS.map((field) => {
        const id = `dossier-${field}`;
        const errId = `${id}-error`;
        return (
          <div key={field} className="space-y-1.5">
            <label htmlFor={id} className="text-xs text-gray-400">
              {fieldLabel[field]}
            </label>
            <textarea
              id={id}
              value={form[field] ?? ''}
              readOnly={saving}
              onChange={(e) => onChange(field, e.target.value)}
              rows={field === 'facts' ? 8 : 4}
              className="legal-input text-sm leading-relaxed"
              placeholder={placeholder[field]}
              aria-invalid={errorField === field}
              aria-describedby={errorField === field ? errId : undefined}
            />
            <FieldError
              id={errId}
              message={errorField === field ? fieldErrorMessage(actionError, field) : null}
            />
          </div>
        );
      })}
      <p className="text-xs text-gray-500">{t('dossier.factsRequired')}</p>
      <div className="flex justify-end gap-2">
        <button
          type="button"
          onClick={props.onCancel}
          className="legal-btn-secondary gap-1.5"
          disabled={busy}
        >
          <X className="w-4 h-4" aria-hidden="true" />
          {t('dossier.cancel')}
        </button>
        <button type="submit" className="legal-btn-primary gap-1.5" disabled={busy}>
          <Check className="w-4 h-4" aria-hidden="true" />
          {saving ? t('dossier.saving') : t('dossier.save')}
        </button>
      </div>
    </form>
  );
}

export function DossierReadView({
  dossier,
  fieldLabel,
}: {
  dossier: Dossier;
  fieldLabel: Record<DossierField, string>;
}) {
  const { t } = useTranslation();
  return (
    <div className="space-y-4">
      {!dossier.facts && !dossier.issues && !dossier.timeline && (
        <p className="text-sm text-gray-500 italic">{t('dossier.empty')}</p>
      )}
      {DOSSIER_FIELDS.map((field) =>
        dossier[field] ? (
          <section key={field} className="legal-card space-y-1.5">
            <h4 className="text-xs font-semibold text-gray-400 uppercase tracking-wide">
              {fieldLabel[field]}
            </h4>
            <p className="text-sm text-gray-300 whitespace-pre-wrap leading-relaxed">
              {dossier[field]}
            </p>
          </section>
        ) : null,
      )}
    </div>
  );
}

interface DossierDraftPanelsProps {
  caseId: string;
  dossier: Dossier;
  destinationKey: string | null;
  providerText: string;
  proxySuggestion: string | null | undefined;
  aiDisabled: boolean;
  busy: boolean;
  pending: DossierActionKind | null;
  onLocalClick: (hasContent: boolean) => void;
  onAiDraft: () => void;
}

export function DossierDraftPanels({
  caseId,
  dossier,
  destinationKey,
  providerText,
  proxySuggestion,
  aiDisabled,
  busy,
  pending,
  onLocalClick,
  onAiDraft,
}: DossierDraftPanelsProps) {
  const { t } = useTranslation();
  const hasContent = Boolean(dossier.facts || dossier.issues || dossier.timeline);
  return (
    <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
      <section className="legal-card space-y-3" aria-labelledby="draft-local-title">
        <h4 id="draft-local-title" className="text-sm font-semibold text-gray-100">
          {t('dossier.draft.localTitle')}
        </h4>
        <p className="text-xs text-gray-400">{t('dossier.draft.localHint')}</p>
        <p className="text-xs text-gray-500">{t('dossier.draft.localReplace')}</p>
        <button
          type="button"
          className="legal-btn-secondary"
          disabled={busy}
          onClick={() => onLocalClick(hasContent)}
        >
          {pending === 'local' ? t('dossier.draft.running') : t('dossier.draft.local')}
        </button>
      </section>
      <DossierAiDraft
        key={JSON.stringify([caseId, destinationKey])}
        destinationKey={destinationKey}
        providerText={providerText}
        proxySuggestion={proxySuggestion}
        disabled={aiDisabled}
        pending={pending === 'ai'}
        onDraft={onAiDraft}
      />
    </div>
  );
}
