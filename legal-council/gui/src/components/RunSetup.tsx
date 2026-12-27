import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  api,
  type CostEstimate as Estimate,
  type Procedure,
  type ProcedureType,
  type RunRequestBody,
  type RunView,
  type SettingsView,
} from '@/lib/api';
import { fieldErrorMessage } from '@/lib/field-errors';
import { useLoad } from '@/hooks/useLoad';
import { useSharedLoad } from '@/hooks/useSharedLoad';
import { useAsyncAction } from '@/hooks/useAsyncAction';
import { EstimateNotice, ErrorNotice, FieldError } from './ui';
import { Loadable } from './Loadable';
import CostEstimate from './CostEstimate';
import { EngineSettingsFields } from './EngineSettingsFields';
import { Play, Calculator } from 'lucide-react';
import toast from 'react-hot-toast';

interface Props {
  caseId: string;
  /** Only procedures of this type apply to the case; the server rejects the others. */
  procedureType: ProcedureType;
  dossierFinalized: boolean;
  onCreated: (run: RunView) => void;
}

const N_RUNS_MIN = 1;
const N_RUNS_MAX = 10;

function buildRunRequest(
  selectedProcedure: string,
  nRuns: string,
  cap: string,
): RunRequestBody | null {
  const n = Number(nRuns);
  if (!selectedProcedure || !Number.isInteger(n) || n < N_RUNS_MIN || n > N_RUNS_MAX) return null;
  const body: RunRequestBody = { procedure_id: selectedProcedure, n_runs: n };
  if (cap.trim() !== '') {
    const value = Number(cap);
    if (!Number.isFinite(value) || value <= 0) return null;
    body.cost_cap_usd = value;
  }
  return body;
}

interface ProcedureFieldProps {
  applicable: Procedure[];
  selectedProcedure: string;
  procedureError: string | null;
  onChange: (value: string) => void;
}

function ProcedureField({
  applicable,
  selectedProcedure,
  procedureError,
  onChange,
}: ProcedureFieldProps) {
  const { t } = useTranslation();
  return (
    <div className="space-y-1.5">
      <label htmlFor="run-procedure" className="text-xs text-gray-400">
        {t('runs.setup.procedure')}
      </label>
      {applicable.length === 0 ? (
        <p className="text-xs text-gray-500">{t('runs.setup.noProcedures')}</p>
      ) : (
        <select
          id="run-procedure"
          value={selectedProcedure}
          onChange={(e) => onChange(e.target.value)}
          className="legal-input text-sm"
          aria-invalid={procedureError !== null}
          aria-describedby={procedureError ? 'run-procedure-error' : undefined}
        >
          {applicable.map((p) => (
            <option key={p.id} value={p.id}>
              {p.label_it}
            </option>
          ))}
        </select>
      )}
      <FieldError id="run-procedure-error" message={procedureError} />
    </div>
  );
}

interface RunsAndCapFieldsProps {
  nRuns: string;
  cap: string;
  nRunsError: string | null;
  capError: string | null;
  onNRunsChange: (value: string) => void;
  onCapChange: (value: string) => void;
}

function RunsAndCapFields({
  nRuns,
  cap,
  nRunsError,
  capError,
  onNRunsChange,
  onCapChange,
}: RunsAndCapFieldsProps) {
  const { t } = useTranslation();
  return (
    <>
      <div className="space-y-1.5">
        <label htmlFor="run-n" className="text-xs text-gray-400">
          {t('runs.setup.nRuns')}
        </label>
        <input
          id="run-n"
          type="number"
          min={N_RUNS_MIN}
          max={N_RUNS_MAX}
          step={1}
          value={nRuns}
          onChange={(e) => onNRunsChange(e.target.value)}
          className="legal-input w-32 font-mono"
          aria-describedby={nRunsError ? 'run-n-error' : 'run-n-hint'}
          aria-invalid={nRunsError !== null}
        />
        <p id="run-n-hint" className="text-xs text-gray-500">
          {t('runs.setup.nRunsHint')}
        </p>
        <FieldError id="run-n-error" message={nRunsError} />
      </div>
      <div className="space-y-1.5">
        <label htmlFor="run-cap" className="text-xs text-gray-400">
          {t('runs.setup.cap')}
        </label>
        <input
          id="run-cap"
          type="number"
          min={0}
          step="0.01"
          value={cap}
          onChange={(e) => onCapChange(e.target.value)}
          className="legal-input w-40 font-mono"
          placeholder="USD"
          aria-describedby={capError ? 'run-cap-error' : 'run-cap-hint'}
          aria-invalid={capError !== null}
        />
        <p id="run-cap-hint" className="text-xs text-gray-500">
          {t('runs.setup.capHint')}
        </p>
        <FieldError id="run-cap-error" message={capError} />
        <EstimateNotice />
      </div>
    </>
  );
}

interface RunSetupActionsProps {
  canEstimate: boolean;
  canCreate: boolean;
  busy: boolean;
  pending: 'estimate' | 'create' | null;
  onCreate: () => void;
}

function RunSetupActions({
  canEstimate,
  canCreate,
  busy,
  pending,
  onCreate,
}: RunSetupActionsProps) {
  const { t } = useTranslation();
  return (
    <div className="flex flex-wrap gap-3">
      <button
        type="submit"
        disabled={!canEstimate || busy}
        className="legal-btn-secondary gap-2 disabled:opacity-50 disabled:cursor-not-allowed"
      >
        <Calculator className="w-4 h-4" aria-hidden="true" />
        {pending === 'estimate' ? t('runs.setup.estimating') : t('runs.setup.estimate')}
      </button>
      <button
        type="button"
        onClick={onCreate}
        disabled={!canCreate || busy}
        className="legal-btn-primary gap-2 disabled:opacity-50 disabled:cursor-not-allowed"
      >
        <Play className="w-4 h-4" aria-hidden="true" />
        {pending === 'create' ? t('runs.setup.creating') : t('runs.setup.create')}
      </button>
    </div>
  );
}

function useRunFormFields(procedureType: ProcedureType, onFieldChange: () => void) {
  const procedures = useLoad<Procedure[]>(() => api.listProcedures(), []);
  const [procedureId, setProcedureId] = useState('');
  const [nRuns, setNRuns] = useState('1');
  const [cap, setCap] = useState('');
  const applicable = (procedures.data ?? []).filter((p) => p.type === procedureType);
  const selectedProcedure = applicable.some((p) => p.id === procedureId)
    ? procedureId
    : (applicable[0]?.id ?? '');
  const body = buildRunRequest(selectedProcedure, nRuns, cap);
  return {
    procedures,
    applicable,
    selectedProcedure,
    nRuns,
    cap,
    body,
    setProcedure: (v: string) => {
      setProcedureId(v);
      onFieldChange();
    },
    setNRuns: (v: string) => {
      setNRuns(v);
      onFieldChange();
    },
    setCap: (v: string) => {
      setCap(v);
      onFieldChange();
    },
  };
}

function useRunSetupState(
  caseId: string,
  procedureType: ProcedureType,
  onCreated: (r: RunView) => void,
) {
  const { t } = useTranslation();
  const engine = useSharedLoad<SettingsView>('settings', () => api.getSettings());
  const [estimate, setEstimate] = useState<Estimate | null>(null);
  const [estimateKey, setEstimateKey] = useState('');
  const action = useAsyncAction<'estimate' | 'create'>();
  const fields = useRunFormFields(procedureType, () => {
    setEstimate(null);
    action.reset();
  });
  const key = JSON.stringify([
    fields.body,
    engine.data?.config.default_provider ?? '',
    engine.data?.config.default_model ?? '',
  ]);
  const estimateIsCurrent = estimate !== null && estimateKey === key;
  const runEstimate = () => {
    if (!fields.body) return;
    void action.run(async () => {
      setEstimate(await api.estimateRun(caseId, fields.body!));
      setEstimateKey(key);
    }, 'estimate');
  };
  const create = () => {
    if (!fields.body || !estimateIsCurrent) return;
    void action.run(async () => {
      const run = await api.createRun(caseId, fields.body!);
      toast.success(t('runs.setup.created'));
      setEstimate(null);
      onCreated(run);
    }, 'create');
  };
  return {
    ...fields,
    engine,
    estimate,
    estimateIsCurrent,
    action,
    runEstimate,
    create,
    engineSaved: (view: SettingsView) => {
      engine.setData(view);
      setEstimate(null);
    },
  };
}

export default function RunSetup({ caseId, procedureType, dossierFinalized, onCreated }: Props) {
  const { t } = useTranslation();
  const s = useRunSetupState(caseId, procedureType, onCreated);
  const nRunsError = fieldErrorMessage(s.action.error, 'n_runs');
  const capError = fieldErrorMessage(s.action.error, 'cap');
  const procedureError = fieldErrorMessage(s.action.error, 'procedure');
  return (
    <Loadable state={s.procedures}>
      {() => (
        <div className="space-y-4">
          {!dossierFinalized && (
            <p className="text-xs text-accent-warning">{t('runs.setup.dossierNotFinalized')}</p>
          )}
          <form
            className="space-y-4"
            onSubmit={(e) => {
              e.preventDefault();
              s.runEstimate();
            }}
          >
            {s.engine.data && (
              <fieldset className="space-y-3 rounded-lg border border-dark-border p-3">
                <legend className="px-1 text-xs text-gray-400">{t('runs.setup.engine')}</legend>
                <EngineSettingsFields view={s.engine.data} onSaved={s.engineSaved} idPrefix="run" />
              </fieldset>
            )}
            <ProcedureField
              applicable={s.applicable}
              selectedProcedure={s.selectedProcedure}
              procedureError={procedureError}
              onChange={s.setProcedure}
            />
            <RunsAndCapFields
              nRuns={s.nRuns}
              cap={s.cap}
              nRunsError={nRunsError}
              capError={capError}
              onNRunsChange={s.setNRuns}
              onCapChange={s.setCap}
            />
            <RunSetupActions
              canEstimate={Boolean(s.body && dossierFinalized)}
              canCreate={s.estimateIsCurrent}
              busy={s.action.busy}
              pending={s.action.pending}
              onCreate={s.create}
            />
            {s.estimate && !s.estimateIsCurrent && (
              <p className="text-xs text-accent-warning">{t('runs.setup.changed')}</p>
            )}
          </form>
          {s.action.error != null && !nRunsError && !capError && !procedureError && (
            <ErrorNotice error={s.action.error} />
          )}
          {s.estimate && s.estimateIsCurrent && <CostEstimate estimate={s.estimate} />}
        </div>
      )}
    </Loadable>
  );
}
