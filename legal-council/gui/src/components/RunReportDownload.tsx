import { useState } from 'react';
import { Download } from 'lucide-react';
import toast from 'react-hot-toast';
import { useTranslation } from 'react-i18next';
import { useStore } from '@/lib/store';
import { api } from '@/lib/api';
import { downloadBlob } from '@/lib/format';
import { ErrorNotice } from './ui';

interface Props {
  runId: string;
}

export default function RunReportDownload({ runId }: Props) {
  const { t } = useTranslation();
  const language = useStore((state) => state.language);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  const downloadReport = async () => {
    setBusy(true);
    setError(null);
    try {
      const pdf = await api.exportRunPdf(runId, language);
      downloadBlob(`legal-council-run-${runId}-report.pdf`, pdf);
      toast.success(t('results.exported'));
    } catch (cause) {
      setError(cause);
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <button
        type="button"
        className="legal-btn-secondary"
        onClick={() => void downloadReport()}
        disabled={busy}
        aria-busy={busy}
      >
        <Download className="w-4 h-4" aria-hidden="true" />
        PDF
      </button>
      <ErrorNotice error={error} onRetry={() => void downloadReport()} />
    </>
  );
}
