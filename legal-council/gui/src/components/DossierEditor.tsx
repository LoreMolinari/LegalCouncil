import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  api,
  ApiError,
  type Dossier,
  type DossierPatch,
  type SettingsConfig,
  type SettingsView,
} from '@/lib/api';
import { fieldsWithErrors } from '@/lib/field-errors';
import { useLoad } from '@/hooks/useLoad';
import { useSharedLoad } from '@/hooks/useSharedLoad';
import { useAsyncAction } from '@/hooks/useAsyncAction';
import { providerBaseUrl } from './run/launch-destination';
import { ConfirmDialog, ErrorNotice, SimulatedNotice } from './ui';
import { Loadable } from './Loadable';
import {
  DOSSIER_FIELDS,
  DossierDraftPanels,
  DossierEditForm,
  DossierHeader,
  DossierReadView,
  type DossierActionKind,
  type DossierField,
} from './dossier/DossierSections';
import toast from 'react-hot-toast';

interface Props {
  caseId: string;
  onChanged?: () => void;
}

function describeDraftDestination(
  view: SettingsView | undefined,
  t: ReturnType<typeof useTranslation>['t'],
) {
  const config = view?.config;
  // The server's effective drafting model, LEGAL_COUNCIL_MODEL included. Without it, no draft.
  const model = typeof view?.drafting_model === 'string' ? view.drafting_model : undefined;
  const baseUrl = config ? providerBaseUrl(config) : undefined;
  const destinationKey =
    config && baseUrl !== undefined && model !== undefined
      ? JSON.stringify([config.default_provider, baseUrl, model])
      : null;
  const known =
    config?.default_provider === 'mock'
      ? t('dossier.draft.mockDestination')
      : config?.default_provider === 'openai'
        ? `OpenAI (${baseUrl})`
        : config?.default_provider === 'anthropic'
          ? `Anthropic (${baseUrl})`
          : config?.default_provider === 'litellm'
            ? `LiteLLM (${baseUrl || t('dossier.draft.urlMissing')})`
            : undefined;
  const destination = model === undefined ? undefined : known;
  const providerText = destination
    ? t('dossier.draft.aiProvider', {
        destination,
        model: model || t('dossier.draft.modelMissing'),
      })
    : t('dossier.draft.aiProviderUnknown');
  const proxySuggestion =
    config?.default_provider === 'litellm' ? view?.litellm_base_url_suggestion : null;
  return { baseUrl, model, destinationKey, destination, providerText, proxySuggestion };
}

async function requestDossierDraft(
  caseId: string,
  kind: 'local' | 'ai',
  config: SettingsConfig | undefined,
  dest: { baseUrl: string | undefined; model: string | undefined },
): Promise<Dossier> {
  if (kind === 'local') return api.draftDossier(caseId, { mode: 'local' });
  return api.draftDossier(caseId, {
    mode: 'ai',
    provider_disclosure_confirmed: true,
    expected_provider: config!.default_provider,
    expected_base_url: dest.baseUrl!,
    expected_model: dest.model!,
  });
}

function dossierFieldCopy(t: ReturnType<typeof useTranslation>['t']) {
  const fieldLabel: Record<DossierField, string> = {
    facts: t('dossier.facts'),
    issues: t('dossier.issues'),
    timeline: t('dossier.timeline'),
  };
  const placeholder: Record<DossierField, string> = {
    facts: t('dossier.placeholderFacts'),
    issues: t('dossier.placeholderIssues'),
    timeline: t('dossier.placeholderTimeline'),
  };
  return { fieldLabel, placeholder };
}

function useDossierFormState() {
  const [editing, setEditing] = useState(false);
  const [form, setForm] = useState<DossierPatch>({});
  const [confirmLocal, setConfirmLocal] = useState(false);
  const [actionTitle, setActionTitle] = useState<string | undefined>(undefined);
  return {
    editing,
    setEditing,
    form,
    setForm,
    confirmLocal,
    setConfirmLocal,
    actionTitle,
    setActionTitle,
  };
}

function useDossierController(caseId: string, onChanged?: () => void) {
  const { t } = useTranslation();
  const dossierLoad = useLoad<Dossier>(() => api.getDossier(caseId), [caseId]);
  const settingsLoad = useSharedLoad('settings', () => api.getSettings());
  const state = useDossierFormState();
  const action = useAsyncAction<DossierActionKind>();
  const config = settingsLoad.data?.config;
  const dest = describeDraftDestination(settingsLoad.data, t);
  const applyDossier = (next: Dossier, message?: string) => {
    dossierLoad.setData(next);
    if (message) toast.success(message);
    onChanged?.();
  };
  const save = () =>
    action.run(async () => {
      applyDossier(await api.saveDossier(caseId, state.form), t('dossier.saved'));
      state.setEditing(false);
    }, 'save');
  const runDraft = (kind: 'local' | 'ai') =>
    action.run(async () => {
      state.setActionTitle(undefined);
      try {
        applyDossier(
          await requestDossierDraft(caseId, kind, config, dest),
          t('dossier.draft.done'),
        );
      } catch (err) {
        if (kind === 'ai' && err instanceof ApiError && err.code === 'confirmation_required')
          settingsLoad.reload();
        if (err instanceof ApiError && err.status === 400)
          state.setActionTitle(t('dossier.extractionFailed'));
        throw err;
      }
    }, kind);
  const transition = (kind: 'finalize' | 'reopen') =>
    action.run(async () => {
      const next =
        kind === 'finalize' ? await api.finalizeDossier(caseId) : await api.reopenDossier(caseId);
      applyDossier(next, t(kind === 'finalize' ? 'dossier.finalizedDone' : 'dossier.reopened'));
    }, kind);
  return { ...state, dossierLoad, settingsLoad, config, dest, action, save, runDraft, transition };
}

interface DossierBodyProps {
  caseId: string;
  dossier: Dossier;
  c: ReturnType<typeof useDossierController>;
  finalized: boolean;
  errorField: DossierField | null;
  fieldLabel: Record<DossierField, string>;
  placeholder: Record<DossierField, string>;
}

function DossierBody({
  caseId,
  dossier,
  c,
  finalized,
  errorField,
  fieldLabel,
  placeholder,
}: DossierBodyProps) {
  const { t } = useTranslation();
  const aiDisabled =
    c.action.busy ||
    !c.dest.destination ||
    c.settingsLoad.loading ||
    c.settingsLoad.error != null ||
    (c.config?.default_provider === 'litellm' && !c.dest.baseUrl);
  return (
    <>
      {c.editing ? (
        <DossierEditForm
          form={c.form}
          onChange={(field, value) => c.setForm((prev) => ({ ...prev, [field]: value }))}
          busy={c.action.busy}
          saving={c.action.pending === 'save'}
          actionError={c.action.error}
          errorField={errorField}
          fieldLabel={fieldLabel}
          placeholder={placeholder}
          onCancel={() => {
            c.setEditing(false);
            c.action.reset();
          }}
          onSave={() => void c.save()}
        />
      ) : (
        <DossierReadView dossier={dossier} fieldLabel={fieldLabel} />
      )}
      {!finalized && !c.editing && (
        <DossierDraftPanels
          caseId={caseId}
          dossier={dossier}
          destinationKey={c.dest.destinationKey}
          providerText={c.dest.providerText}
          proxySuggestion={c.dest.proxySuggestion}
          aiDisabled={aiDisabled}
          busy={c.action.busy}
          pending={c.action.pending}
          onLocalClick={(has) => (has ? c.setConfirmLocal(true) : void c.runDraft('local'))}
          onAiDraft={() => void c.runDraft('ai')}
        />
      )}
      {c.editing && <p className="text-xs text-gray-500">{t('dossier.editingFirst')}</p>}
      {c.action.error != null && (
        <ErrorNotice error={c.action.error} title={errorField ? undefined : c.actionTitle} />
      )}
    </>
  );
}

export default function DossierEditor({ caseId, onChanged }: Props) {
  const { t } = useTranslation();
  const c = useDossierController(caseId, onChanged);
  const finalized = c.dossierLoad.data?.finalized === true;
  const { fieldLabel, placeholder } = dossierFieldCopy(t);
  const errorField = fieldsWithErrors(c.action.error, DOSSIER_FIELDS)[0] ?? null;
  return (
    <Loadable state={c.dossierLoad}>
      {(dossier) => (
        <div className="space-y-5">
          <SimulatedNotice />
          <DossierHeader
            finalized={finalized}
            editing={c.editing}
            busy={c.action.busy}
            pending={c.action.pending}
            onStartEditing={() => {
              c.setForm({
                facts: dossier.facts,
                issues: dossier.issues,
                timeline: dossier.timeline,
              });
              c.action.reset();
              c.setEditing(true);
            }}
            onFinalize={() => void c.transition('finalize')}
            onReopen={() => void c.transition('reopen')}
          />
          {finalized ? <p className="text-xs text-gray-400">{t('dossier.finalizedNote')}</p> : null}
          <DossierBody
            caseId={caseId}
            dossier={dossier}
            c={c}
            finalized={finalized}
            errorField={errorField}
            fieldLabel={fieldLabel}
            placeholder={placeholder}
          />
          <ConfirmDialog
            open={c.confirmLocal}
            title={t('dossier.draft.localConfirmTitle')}
            onCancel={() => c.setConfirmLocal(false)}
            onConfirm={() => {
              c.setConfirmLocal(false);
              void c.runDraft('local');
            }}
            confirmLabel={t('dossier.draft.local')}
          >
            <p>{t('dossier.draft.localConfirmBody')}</p>
          </ConfirmDialog>
        </div>
      )}
    </Loadable>
  );
}
