import { useTranslation } from 'react-i18next';
import { AlertTriangle } from 'lucide-react';

export default function DisclaimerBanner() {
  const { t } = useTranslation();

  return (
    <div className="bg-legal-950/80 border-b border-legal-800/50 backdrop-blur-sm">
      <div className="max-w-7xl mx-auto px-4 py-2.5 flex items-center justify-between">
        <div className="flex items-start gap-2 text-xs text-legal-300 flex-1">
          <AlertTriangle className="w-4 h-4 mt-0.5 flex-shrink-0 text-legal-400" />
          <p>{t('disclaimer.banner')}</p>
        </div>
      </div>
    </div>
  );
}
