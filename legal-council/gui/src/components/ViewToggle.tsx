export default function ViewToggle({
  view,
  setView,
  reducedMotion,
  t,
}: {
  view: 'table' | 'transcript';
  setView: (v: 'table' | 'transcript') => void;
  reducedMotion: boolean;
  t: (k: string) => string;
}) {
  return (
    <div className="flex rounded-lg border border-dark-border overflow-hidden">
      <ViewButton
        view={view}
        setView={setView}
        label={t('room.detail.viewTable')}
        value="table"
        reducedMotion={reducedMotion}
      />
      <ViewButton
        view={view}
        setView={setView}
        label={t('room.detail.viewTranscript')}
        value="transcript"
        reducedMotion={reducedMotion}
      />
    </div>
  );
}

function ViewButton({
  view,
  setView,
  label,
  value,
  reducedMotion,
}: {
  view: 'table' | 'transcript';
  setView: (v: 'table' | 'transcript') => void;
  label: string;
  value: 'table' | 'transcript';
  reducedMotion: boolean;
}) {
  return (
    <button
      type="button"
      onClick={() => setView(value)}
      className={`px-3 py-1 text-xs font-medium ${reducedMotion ? '' : 'transition-colors'} ${
        view === value ? 'bg-dark-elevated text-white' : 'text-gray-400 hover:text-white'
      }`}
      aria-pressed={view === value}
    >
      {label}
    </button>
  );
}
