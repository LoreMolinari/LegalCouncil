import { useTranslation } from 'react-i18next';
import type { TranscriptEntry } from '@/lib/api';

export default function CourtroomPhaseNav({
  observedPhases,
  activePhase,
  phaseGroups,
  reducedMotion,
  onPinPhase,
  phaseLabel,
}: {
  observedPhases: string[];
  activePhase: string | null;
  phaseGroups: Map<string, TranscriptEntry[]>;
  reducedMotion: boolean;
  onPinPhase: (phase: string | null) => void;
  phaseLabel: (id: string) => string;
}) {
  const { t } = useTranslation();

  return (
    <nav aria-label={t('room.detail.phasesNav')}>
      <ol className="flex gap-2 overflow-x-auto pb-2">
        {observedPhases.map((phaseId, i) => (
          <PhaseNavButton
            key={phaseId}
            phaseId={phaseId}
            index={i}
            isLatest={i === observedPhases.length - 1}
            isSelected={phaseId === activePhase}
            entryCount={phaseGroups.get(phaseId)?.length ?? 0}
            reducedMotion={reducedMotion}
            onClick={() => onPinPhase(phaseId)}
            phaseLabel={phaseLabel}
          />
        ))}
      </ol>
    </nav>
  );
}

function PhaseNavButton({
  phaseId,
  index,
  isLatest,
  isSelected,
  entryCount,
  reducedMotion,
  onClick,
  phaseLabel,
}: {
  phaseId: string;
  index: number;
  isLatest: boolean;
  isSelected: boolean;
  entryCount: number;
  reducedMotion: boolean;
  onClick: () => void;
  phaseLabel: (id: string) => string;
}) {
  const { t } = useTranslation();
  return (
    <li className="shrink-0">
      <button
        type="button"
        onClick={onClick}
        aria-current={isSelected ? 'step' : undefined}
        className={`flex items-center gap-2 rounded-lg border px-3 py-2 text-left text-xs focus:outline-none focus-visible:ring-2 focus-visible:ring-accent-primary ${
          reducedMotion ? '' : 'transition-colors'
        } ${
          isSelected
            ? 'border-accent-primary bg-accent-primary/10 text-white'
            : 'border-dark-border bg-dark-surface text-gray-400 hover:bg-dark-elevated hover:text-gray-200'
        }`}
      >
        <span
          aria-hidden="true"
          className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[10px] font-semibold ${
            isSelected ? 'bg-accent-primary text-white' : 'bg-dark-elevated text-gray-400'
          }`}
        >
          {index + 1}
        </span>
        <span className="font-medium">{phaseLabel(phaseId)}</span>
        <span className="text-[10px] text-gray-500">{entryCount}</span>
        {isLatest && (
          <span
            className="h-1.5 w-1.5 rounded-full bg-accent-warning"
            title={t('room.detail.latest')}
            aria-label={t('room.detail.latest')}
          />
        )}
      </button>
    </li>
  );
}
