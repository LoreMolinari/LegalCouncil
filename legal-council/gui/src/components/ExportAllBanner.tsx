import { useTranslation } from 'react-i18next';
import toast from 'react-hot-toast';
import { useAsyncAction } from '@/hooks/useAsyncAction';
import { api } from '@/lib/api';
import { downloadText } from '@/lib/format';
import { ErrorNotice } from './ui';

export default function ExportAllBanner({ runId }: { runId: string }) {
  const { t } = useTranslation();
  const action = useAsyncAction();
  const exportAll = () =>
    action.run(async () => {
      const { text } = await api.exportRun(runId, 'json');
      downloadText(`legal-council-run-${runId}.json`, text, 'application/json');
      toast.success(t('results.exported'));
    });

  return (
    <div className="text-center text-xs text-gray-500 py-2">
      {t('room.detail.retainedTail')}
      <button
        type="button"
        onClick={() => void exportAll()}
        disabled={action.busy}
        aria-busy={action.busy}
        className="ml-1 text-gray-400 underline hover:text-white"
      >
        {t('room.detail.exportAll')}
      </button>
      <ErrorNotice error={action.error} onRetry={() => void exportAll()} />
    </div>
  );
}
