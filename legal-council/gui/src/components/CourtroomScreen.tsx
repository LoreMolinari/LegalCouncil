import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { useCourtroomState } from '@/hooks/useCourtroomState';
import { KEEP } from '@/hooks/useRunPolling';
import CourtroomHeader from './CourtroomHeader';
import CourtroomTable from './CourtroomTable';
import CourtroomPhase from './CourtroomPhase';
import CourtroomTranscript from './CourtroomTranscript';
import ViewToggle from './ViewToggle';
import ExportAllBanner from './ExportAllBanner';
import { phaseLabel, entryName } from '@/lib/courtroom-ui';
import type { TranscriptEntry } from '@/lib/api';

export default function CourtroomScreen({
  runId,
  embedded = false,
}: {
  runId: string;
  embedded?: boolean;
}) {
  const { t } = useTranslation();
  const state = useCourtroomState(runId);
  const [viewKey, setViewKey] = useState<'table' | 'transcript'>('table');
  const filteredEntries = state.selectedSubRun
    ? (state.polling.entriesBySubRun[state.selectedSubRun] ?? [])
    : [];

  return (
    <div className="space-y-4">
      <CourtroomHeader
        run={state.run}
        subRunIds={state.subRunIds}
        selectedSubRun={state.selectedSubRun}
        selectSubRun={state.selectSubRun}
        canStop={state.canStop}
        stopping={state.stopping}
        stopRequested={state.stopRequested}
        stopError={state.stopError}
        isStale={state.isStale}
        isPending={state.isPending}
        embedded={embedded}
        polling={state.polling}
        stop={state.stop}
        t={t}
      />
      <ViewToggle view={viewKey} setView={setViewKey} reducedMotion={state.reducedMotion} t={t} />
      {viewKey === 'table' && !state.isPending && (
        <TableView state={state} t={t} filteredEntries={filteredEntries} />
      )}
      {viewKey === 'transcript' && !state.isPending && (
        <CourtroomTranscript
          filteredEntries={filteredEntries}
          latestSpeaker={state.latestSpeaker}
          entryName={(sid) => entryName(sid, state.polling.seats, t)}
        />
      )}
      {!state.isPending && state.selectedSubRun && filteredEntries.length === KEEP && (
        <ExportAllBanner runId={runId} />
      )}
    </div>
  );
}

function TableView({
  state,
  t,
  filteredEntries,
}: {
  state: ReturnType<typeof useCourtroomState>;
  t: TFunction;
  filteredEntries: TranscriptEntry[];
}) {
  return (
    <div className="space-y-4">
      <CourtroomTable
        visibleSeats={state.visibleSeats}
        latestSpeaker={state.latestSpeaker}
        filteredEntries={filteredEntries}
        focusedSeatId={state.focusedSeatId}
        focusedSeat={state.focusedSeat}
        focusedEntries={state.focusedEntries}
        reducedMotion={state.reducedMotion}
        phaseLabel={(id) => phaseLabel(id, t)}
        entryName={(sid) => entryName(sid, state.polling.seats, t)}
        onSeatClick={state.setFocusedSeatId}
        onCloseFocused={() => state.setFocusedSeatId(null)}
      />
      {state.observedPhases.length > 0 && state.activePhase && (
        <CourtroomPhase
          observedPhases={state.observedPhases}
          activePhase={state.activePhase}
          activePhaseIndex={state.activePhaseIndex}
          phaseGroups={state.phaseGroups}
          reducedMotion={state.reducedMotion}
          onPinPhase={state.setPinnedPhase}
          latestSpeaker={state.latestSpeaker}
          phaseLabel={(id) => phaseLabel(id, t)}
          entryName={(sid) => entryName(sid, state.polling.seats, t)}
        />
      )}
    </div>
  );
}
