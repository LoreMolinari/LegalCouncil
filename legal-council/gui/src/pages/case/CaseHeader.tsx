import { useTranslation } from 'react-i18next';
import { formatDate } from '@/lib/format';
import type { Case } from '@/lib/api';
import CaseName from './CaseName';

/** Case name, id, and the procedure, role and start-date badges. */
export default function CaseHeader({
  current,
  locale,
  onRenamed,
}: {
  current: Case;
  locale: string;
  onRenamed: (updated: Case) => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex-1 min-w-0 space-y-2">
      <CaseName current={current} onRenamed={onRenamed} />
      <p className="text-xs text-gray-500 font-mono">
        {t('cases.caseId')}: {current.id}
      </p>
      <div className="flex flex-wrap gap-2 text-xs">
        <span className="legal-badge bg-legal-800/50 text-legal-300">
          {t(`cases.procedureType.${current.procedure_type}`)}
        </span>
        <span className="legal-badge bg-legal-800/50 text-legal-300">
          {t(`cases.roles.${current.role}`)}
        </span>
        <span className="legal-badge bg-gray-700/60 text-gray-300">
          {t('cases.startDate')}: {formatDate(current.proceeding_start_date, locale)}
        </span>
      </div>
    </div>
  );
}
