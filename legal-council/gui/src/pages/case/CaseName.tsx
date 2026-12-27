import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import toast from 'react-hot-toast';
import { api, type Case } from '@/lib/api';
import { caseTitle } from '@/lib/format';
import { useAsyncAction } from '@/hooks/useAsyncAction';
import { forgetShared } from '@/lib/shared-reads';
import { ErrorNotice } from '@/components/ui';
import { Pencil } from 'lucide-react';

/** The case title, or the rename form in its place. Saves through onRenamed with the server's case. */
export default function CaseName({
  current,
  onRenamed,
}: {
  current: Case;
  onRenamed: (updated: Case) => void;
}) {
  const { t } = useTranslation();
  const [renaming, setRenaming] = useState(false);
  const [nameDraft, setNameDraft] = useState('');
  const rename = useAsyncAction();

  const saveName = async () => {
    const trimmed = nameDraft.trim();
    await rename.run(async () => {
      onRenamed(await api.updateCase(current.id, { name: trimmed === '' ? null : trimmed }));
      forgetShared('cases');
      setRenaming(false);
      toast.success(t('caseDetail.rename.saved'));
    });
  };

  if (renaming) {
    return (
      <RenameForm
        draft={nameDraft}
        onDraft={setNameDraft}
        hasName={current.name !== null}
        busy={rename.busy}
        error={rename.error}
        onSave={() => void saveName()}
        onCancel={() => setRenaming(false)}
      />
    );
  }
  return (
    <div className="flex flex-wrap items-center gap-3">
      <h1 className="text-2xl font-bold text-gray-100 break-all">{caseTitle(current)}</h1>
      <button
        type="button"
        onClick={() => {
          setNameDraft(current.name ?? '');
          rename.reset();
          setRenaming(true);
        }}
        className="legal-btn-secondary px-2.5 py-1 text-xs gap-1.5"
      >
        <Pencil className="w-3.5 h-3.5" aria-hidden="true" />
        {t('caseDetail.rename.edit')}
      </button>
    </div>
  );
}

function RenameForm({
  draft,
  onDraft,
  hasName,
  busy,
  error,
  onSave,
  onCancel,
}: {
  draft: string;
  onDraft: (value: string) => void;
  hasName: boolean;
  busy: boolean;
  error: unknown;
  onSave: () => void;
  onCancel: () => void;
}) {
  const { t } = useTranslation();
  return (
    <form
      className="space-y-2"
      onSubmit={(e) => {
        e.preventDefault();
        void onSave();
      }}
    >
      <label htmlFor="case-rename" className="text-xs text-gray-400">
        {t('caseDetail.rename.label')}
      </label>
      <div className="flex flex-col sm:flex-row gap-2">
        <input
          id="case-rename"
          type="text"
          maxLength={120}
          value={draft}
          onChange={(e) => onDraft(e.target.value)}
          className="legal-input flex-1"
          placeholder={t('cases.form.namePlaceholder')}
          aria-describedby="case-rename-hint"
        />
        <button type="submit" disabled={busy} className="legal-btn-primary gap-1.5">
          {busy ? t('common.loading') : t('caseDetail.rename.save')}
        </button>
        <button type="button" onClick={onCancel} className="legal-btn-secondary">
          {t('common.cancel')}
        </button>
        {hasName && (
          <button type="button" onClick={() => onDraft('')} className="legal-btn-secondary">
            {t('caseDetail.rename.clear')}
          </button>
        )}
      </div>
      <p id="case-rename-hint" className="text-xs text-gray-500">
        {t('caseDetail.rename.hint')}
      </p>
      <ErrorNotice error={error} />
    </form>
  );
}
