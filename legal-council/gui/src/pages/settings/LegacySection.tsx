import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import toast from 'react-hot-toast';
import {
  getBrowserStorage,
  listStorageKeys,
  resetBrowserData,
  selectResetKeys,
  type KeyValueStorage,
} from '@/lib/browser-storage';
import { ConfirmDialog, ErrorNotice } from '@/components/ui';
import { Database, Trash2 } from 'lucide-react';

/** Browser data from earlier versions: a scoped reset only. */
export default function LegacySection() {
  const { t } = useTranslation();
  const storage: KeyValueStorage | undefined = getBrowserStorage();
  const [resetOpen, setResetOpen] = useState(false);
  const [resetKeys, setResetKeys] = useState<string[]>([]);
  const [legacyError, setLegacyError] = useState<unknown>(null);

  const openReset = () => {
    setLegacyError(null);
    setResetKeys(storage ? selectResetKeys(listStorageKeys(storage)) : []);
    setResetOpen(true);
  };

  const confirmReset = () => {
    if (!storage) return;
    try {
      resetBrowserData(storage);
      toast.success(t('settings.legacy.resetDone'));
      // Reload so the store is rebuilt from defaults. The API token is memory-only and the reload
      // drops it, but the tab's GUI key is not one of the listed entries and stays, so the page
      // fetches the token again and remains connected.
      window.location.reload();
    } catch {
      setLegacyError(new Error(t('settings.legacy.resetFailed')));
    }
  };

  return (
    <section
      className="legal-card border-accent-danger/20 space-y-4"
      aria-labelledby="legacy-title"
    >
      <div className="flex items-center gap-2">
        <Database className="w-5 h-5 text-accent-warning" aria-hidden="true" />
        <h2 id="legacy-title" className="text-sm font-semibold text-gray-100">
          {t('settings.legacy.title')}
        </h2>
      </div>
      <p className="text-xs text-gray-400">{t('settings.legacy.lead')}</p>
      <ErrorNotice error={legacyError} />
      <button type="button" onClick={openReset} className="legal-btn-danger gap-1.5">
        <Trash2 className="w-4 h-4" aria-hidden="true" />
        {t('settings.legacy.reset')}
      </button>
      <ResetDialog
        open={resetOpen}
        keys={resetKeys}
        onCancel={() => setResetOpen(false)}
        onConfirm={confirmReset}
      />
    </section>
  );
}

/** Lists the keys the reset removes. Confirm is disabled when there are none. */
function ResetDialog({
  open,
  keys,
  onCancel,
  onConfirm,
}: {
  open: boolean;
  keys: string[];
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const { t } = useTranslation();
  return (
    <ConfirmDialog
      open={open}
      title={t('settings.legacy.resetTitle')}
      onCancel={onCancel}
      onConfirm={onConfirm}
      confirmLabel={t('settings.legacy.resetConfirm')}
      confirmDisabled={keys.length === 0}
    >
      <p>{t('settings.legacy.resetBody')}</p>
      {keys.length === 0 ? (
        <p className="text-xs text-gray-500">{t('settings.legacy.resetNothing')}</p>
      ) : (
        <ul className="list-disc pl-5 font-mono text-xs space-y-1 text-gray-300 break-all">
          {keys.map((key) => (
            <li key={key}>{key}</li>
          ))}
        </ul>
      )}
    </ConfirmDialog>
  );
}
