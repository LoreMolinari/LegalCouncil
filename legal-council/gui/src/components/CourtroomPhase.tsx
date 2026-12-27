import { useTranslation } from 'react-i18next';
import { Terminal } from 'lucide-react';
import CourtroomPhaseEntries from './CourtroomPhaseEntries';
import CourtroomPhaseNav from './CourtroomPhaseNav';
import CourtroomPhaseControls from './CourtroomPhaseControls';
import type { TranscriptEntry } from '@/lib/api';

export default function CourtroomPhase({
  observedPhases,
  activePhase,
  activePhaseIndex,
  phaseGroups,
  reducedMotion,
  onPinPhase,
  latestSpeaker,
  phaseLabel,
  entryName,
}: {
  observedPhases: string[];
  activePhase: string | null;
  activePhaseIndex: number;
  phaseGroups: Map<string, TranscriptEntry[]>;
  reducedMotion: boolean;
  onPinPhase: (phase: string | null) => void;
  latestSpeaker: string | null;
  phaseLabel: (id: string) => string;
  entryName: (seatId: string) => string;
}) {
  const { t } = useTranslation();
  if (observedPhases.length === 0 || !activePhase) return null;
  return (
    <div className="legal-card p-4 space-y-4">
      <h4 className="text-xs font-semibold text-gray-400 flex items-center gap-2">
        <Terminal className="w-3.5 h-3.5" aria-hidden="true" />
        {t('room.detail.proceeding')}
      </h4>
      <CourtroomPhaseNav
        observedPhases={observedPhases}
        activePhase={activePhase}
        phaseGroups={phaseGroups}
        reducedMotion={reducedMotion}
        onPinPhase={onPinPhase}
        phaseLabel={phaseLabel}
      />
      <div className="flex items-center justify-between gap-2">
        <h5 className="text-sm font-semibold text-gray-100">
          {t('room.detail.phase', { name: phaseLabel(activePhase) })}
        </h5>
        <CourtroomPhaseControls
          activePhaseIndex={activePhaseIndex}
          observedPhases={observedPhases}
          onPrev={() => onPinPhase(observedPhases[activePhaseIndex - 1])}
          onNext={() => onPinPhase(observedPhases[activePhaseIndex + 1])}
        />
      </div>
      <CourtroomPhaseEntries
        activePhase={activePhase}
        phaseGroups={phaseGroups}
        latestSpeaker={latestSpeaker}
        entryName={entryName}
      />
    </div>
  );
}
