import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import toast from 'react-hot-toast';
import { api, ApiError, type RunView } from '@/lib/api';
import { useAsyncAction } from '@/hooks/useAsyncAction';
import { forgetShared } from '@/lib/shared-reads';
import { ConfirmDialog, ErrorNotice } from '@/components/ui';
import { Trash2 } from 'lucide-react';

/** Delete the case, after a confirmation that lists what goes with it. Blocked while a run executes. */
export default function DeleteCaseSection({
  caseId,
  runs,
  documentCount,
}: {
  caseId: string;
  runs: RunView[];
  documentCount: number;
}) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [deleteOpen, setDeleteOpen] = useState(false);
  const remove = useAsyncAction();

  const confirmDelete = async () => {
    await remove.run(async () => {
      await api.deleteCase(caseId);
      forgetShared('cases');
      forgetShared(`documents:${caseId}`);
      toast.success(t('caseDetail.delete.deleted'));
      navigate('/cases');
    });
  };

  return (
    <>
      <section
        className="legal-card border-accent-danger/20 space-y-3"
        aria-labelledby="delete-case-title"
      >
        <h2 id="delete-case-title" className="text-sm font-semibold text-accent-danger">
          {t('caseDetail.delete.button')}
        </h2>
        <p className="text-xs text-gray-400">{t('caseDetail.delete.body')}</p>
        <button
          type="button"
          onClick={() => {
            remove.reset();
            setDeleteOpen(true);
          }}
          className="legal-btn-danger gap-1.5"
        >
          <Trash2 className="w-4 h-4" aria-hidden="true" />
          {t('caseDetail.delete.button')}
        </button>
      </section>

      <DeleteCaseDialog
        open={deleteOpen}
        onCancel={() => setDeleteOpen(false)}
        onConfirm={() => void confirmDelete()}
        busy={remove.busy}
        error={remove.error}
        runs={runs}
        documentCount={documentCount}
      />
    </>
  );
}

/** Confirmation that lists what goes with the case. Blocked while a run is running. */
function DeleteCaseDialog({
  open,
  onCancel,
  onConfirm,
  busy,
  error,
  runs,
  documentCount,
}: {
  open: boolean;
  onCancel: () => void;
  onConfirm: () => void;
  busy: boolean;
  error: unknown;
  runs: RunView[];
  documentCount: number;
}) {
  const { t } = useTranslation();
  const running = runs.some((r) => r.status === 'running');
  const conflict = error instanceof ApiError && error.code === 'conflict';
  return (
    <ConfirmDialog
      open={open}
      title={t('caseDetail.delete.title')}
      onCancel={onCancel}
      onConfirm={onConfirm}
      confirmLabel={t('caseDetail.delete.confirm')}
      confirmDisabled={running}
      busy={busy}
    >
      <p>{t('caseDetail.delete.body')}</p>
      <p className="font-medium text-gray-200">{t('caseDetail.delete.willRemove')}</p>
      <ul className="list-disc pl-5 space-y-1 text-xs">
        <li>{t('caseDetail.delete.documents', { count: documentCount })}</li>
        <li>{t('caseDetail.delete.dossier')}</li>
        <li>{t('caseDetail.delete.insights')}</li>
        <li>{t('caseDetail.delete.runs', { count: runs.length })}</li>
      </ul>
      {(running || conflict) && (
        <p role="alert" className="text-xs text-accent-danger">
          {t('caseDetail.delete.blockedRun')}
        </p>
      )}
      {error != null && !conflict && <ErrorNotice error={error} />}
    </ConfirmDialog>
  );
}
