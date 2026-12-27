import { useTranslation } from 'react-i18next';
import { ArrowLeft, ArrowRight } from 'lucide-react';

export default function CourtroomPhaseControls({
  activePhaseIndex,
  observedPhases,
  onPrev,
  onNext,
}: {
  activePhaseIndex: number;
  observedPhases: string[];
  onPrev: () => void;
  onNext: () => void;
}) {
  const { t } = useTranslation();

  return (
    <div className="flex gap-1">
      <button
        type="button"
        onClick={onPrev}
        disabled={activePhaseIndex <= 0}
        className="p-2 rounded-md text-gray-400 hover:text-white hover:bg-dark-elevated disabled:opacity-30 disabled:hover:bg-transparent"
        aria-label={t('room.detail.prevPhase')}
      >
        <ArrowLeft className="w-4 h-4" aria-hidden="true" />
      </button>
      <button
        type="button"
        onClick={onNext}
        disabled={activePhaseIndex >= observedPhases.length - 1}
        className="p-2 rounded-md text-gray-400 hover:text-white hover:bg-dark-elevated disabled:opacity-30 disabled:hover:bg-transparent"
        aria-label={t('room.detail.nextPhase')}
      >
        <ArrowRight className="w-4 h-4" aria-hidden="true" />
      </button>
    </div>
  );
}
