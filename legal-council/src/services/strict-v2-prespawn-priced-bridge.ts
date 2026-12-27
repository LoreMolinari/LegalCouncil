import type Database from 'better-sqlite3';
import { reconcileStrictV2AtomicDecision } from '../db/strict-v2-accepted-receipt.js';
import { assertStrictV2Transaction } from '../db/strict-v2-connection.js';
import { copyStrictV2Approval, type StrictV2Decision } from '../db/strict-v2-decisions.js';
import {
  claimStrictV2Parent,
  StrictV2ParentClaimBusy,
  type StrictV2ParentClaim,
} from '../db/strict-v2-parent-claim.js';
import { admitExperimentalPricedStrictV2Prespawn } from '../db/strict-v2-prespawn-admission.js';
import { validateGenerationPricingEvidence } from '../engine/generation-pricing-evidence.js';
import { proposeGenerationPricing } from '../engine/generation-pricing-proposal.js';
import {
  verifyHistoricalStrictV2Pricing,
  verifyStrictV2ProxyPricing,
} from '../engine/strict-v2-pricing.js';
import { verifyHistoricalStrictV2ProxyRates } from '../engine/strict-v2-proxy-pricing-history.js';
import { validateStrictV2History } from '../engine/strict-validator-v2.js';
import {
  replayStrictV2Generations,
  validateStrictV2GenerationPolicy,
  verifyStrictV2GenerationHistory,
} from '../engine/strict-validator-v2-generations.js';
import type { StrictV2Compatibility } from '../types/strict-v2-history.js';
import type { StrictV2PreviewGenerationPricingContract } from '../types/strict-v2-replay-contract.js';
import { environmentKey } from './credentials.js';
import { ServiceError } from './errors.js';
import type { LaunchRegistry } from './launch-registry.js';
import { checkStrictV2ConfiguredResumeSettings } from './strict-v2-configured-resume-settings.js';
import { adaptExperimentalPersistedGenerationPricing } from './strict-v2-experimental-pricing.js';
import {
  abandonStrictV2Unstarted,
  StrictV2PrespawnNotStarted,
} from './strict-v2-prespawn-not-started.js';
import { superviseExperimentalPricedStrictV2PrespawnConfigured } from './strict-v2-prespawn-priced-supervisor.js';
import { validateStrictProviderCredentialScope } from './strict-provider-credential-scope.js';
import { readStrictV2AdmissionBudget } from './global-budget.js';

type Approval = StrictV2Decision['approval'];
type Result = { replayed: boolean; receipt: StrictV2Decision };
type Bound = Readonly<{ tokensPerByte: number; framingTokens: number }>;
type Control = { ready: Promise<unknown>; done: Promise<unknown>; stop(): void };
type Startup = {
  setControl(control: Control): void;
  readonly stopped: boolean;
  release(): void;
};

const pricing: StrictV2PreviewGenerationPricingContract = {
  validateEvidence: (evidence, identity) =>
    validateGenerationPricingEvidence(evidence, identity).ok,
  verify: (history, binding, evidence) =>
    verifyStrictV2GenerationHistory(history, binding, {
      ...evidence,
      dates: [],
      verifyDate: () => false,
    }),
  validate: (history, binding, context, evidence) =>
    validateStrictV2GenerationPolicy(history, binding, context, {
      ...evidence,
      dates: [],
      verifyDate: () => false,
    }),
};

function priorDecision(
  db: Database.Database,
  terms: Approval,
  compatibility: StrictV2Compatibility,
): Result | null {
  const prior = reconcileStrictV2AtomicDecision(db, terms, { compatibility, pricing });
  if (prior.status === 'conflict') throw new ServiceError('conflict', 'Resume approval conflict');
  if (prior.status === 'unverified') throw new Error('Strict v2 decision provenance unavailable');
  return prior.status === 'recorded' ? { replayed: true, receipt: prior.receipt } : null;
}

function checkAdmission(
  db: Database.Database,
  rootId: string,
  compatibility: StrictV2Compatibility,
  claim: StrictV2ParentClaim,
): void {
  assertStrictV2Transaction(db);
  claim.assertHeld();
  const { state } = adaptExperimentalPersistedGenerationPricing(db, rootId, compatibility);
  const snapshot = state.snapshot;
  checkStrictV2ConfiguredResumeSettings(db, snapshot);
  const provider = snapshot.run.provider;
  const policy = snapshot.pricing.policy;
  if (
    !(verifyHistoricalStrictV2Pricing(policy) || verifyStrictV2ProxyPricing(policy)) ||
    policy.provider !== provider.provider ||
    policy.model !== provider.model ||
    policy.maxOutputTokens !== provider.maxTokens ||
    (policy.version === 'catalog-bound-v1' &&
      (policy.inputUsdPerMillion !== snapshot.pricing.inputUsdPerMillion ||
        policy.outputUsdPerMillion !== snapshot.pricing.outputUsdPerMillion)) ||
    (policy.version === 'proxy-estimate-v1' &&
      !verifyHistoricalStrictV2ProxyRates(policy, snapshot.pricing)) ||
    !validateStrictProviderCredentialScope(compatibility.credentialScope, {
      provider: provider.provider,
      baseUrl: provider.baseUrl,
      apiKey: environmentKey(provider.provider),
    })
  )
    throw new Error('Strict v2 priced admission configuration incompatible');
  claim.assertHeld();
}

function registerStartup(registry: LaunchRegistry, rootId: string): Startup | null {
  let finish!: () => void;
  const done = new Promise<void>((resolve) => {
    finish = resolve;
  });
  let control: Control | undefined;
  let stopped = false;
  if (
    !registry.register(rootId, {
      stopGracefully: () => {
        stopped = true;
        control?.stop();
      },
      done,
    })
  )
    return null;
  return {
    setControl(value) {
      control = value;
    },
    get stopped() {
      return stopped;
    },
    release() {
      registry.unregister(rootId, done);
      finish();
    },
  };
}

function claimParent(
  db: Database.Database,
  terms: Approval,
  compatibility: StrictV2Compatibility,
  startup: Startup,
): StrictV2ParentClaim | Result {
  try {
    return claimStrictV2Parent(db, terms.rootId);
  } catch (error) {
    startup.release();
    if (error instanceof StrictV2ParentClaimBusy) {
      const raced = priorDecision(db, terms, compatibility);
      if (raced) return raced;
      throw new ServiceError(
        'conflict',
        'Resume admission is in progress; retry the same approval',
      );
    }
    throw error;
  }
}

function admit(
  db: Database.Database,
  terms: Approval,
  compatibility: StrictV2Compatibility,
  claim: StrictV2ParentClaim,
) {
  return admitExperimentalPricedStrictV2Prespawn(
    db,
    terms,
    {
      compatibility,
      validate: validateStrictV2History,
      generations: { replay: replayStrictV2Generations, verify: verifyStrictV2GenerationHistory },
      validateGenerations: validateStrictV2GenerationPolicy,
      precondition: (connection) => checkAdmission(connection, terms.rootId, compatibility, claim),
      parentClaim: claim,
    },
    {
      pricing,
      propose: (snapshot, rootId, generation, token) =>
        proposeGenerationPricing(
          snapshot,
          rootId,
          generation,
          token,
          new Date().toISOString().slice(0, 10),
        ),
    },
    readStrictV2AdmissionBudget,
  );
}

function scheduleStartup(
  db: Database.Database,
  binding: { rootId: string; generation: number },
  capability: string,
  credentialScope: string,
  bound: Bound,
  startup: Startup,
  releaseParent: () => void,
  release: () => void,
): void {
  queueMicrotask(() => {
    if (startup.stopped) {
      if (abandonStrictV2Unstarted(db, binding.rootId, binding.generation)) release();
      return;
    }
    try {
      const control = superviseExperimentalPricedStrictV2PrespawnConfigured(
        db,
        binding,
        capability,
        credentialScope,
        bound,
      );
      startup.setControl(control);
      void control.ready.then(releaseParent, () => undefined);
      void control.done.then(release, release);
    } catch (error) {
      if (
        error instanceof StrictV2PrespawnNotStarted &&
        abandonStrictV2Unstarted(db, binding.rootId, binding.generation)
      )
        release();
    }
  });
}

function admitAndStart(
  db: Database.Database,
  terms: Approval,
  compatibility: StrictV2Compatibility,
  bound: Bound,
  startup: Startup,
  claim: StrictV2ParentClaim,
): Result {
  let parentHeld = true;
  const releaseParent = () => {
    if (!parentHeld) return;
    try {
      claim.release();
      parentHeld = false;
    } catch {
      return;
    }
  };
  const release = () => {
    releaseParent();
    startup.release();
  };
  try {
    const admitted = admit(db, terms, compatibility, claim);
    if (admitted.replayed || admitted.receipt.decision !== 'accepted') {
      release();
      return { replayed: admitted.replayed, receipt: admitted.receipt };
    }
    if (!admitted.capability || admitted.receipt.generation === null)
      throw new Error('Strict v2 accepted admission missing capability');
    scheduleStartup(
      db,
      { rootId: terms.rootId, generation: admitted.receipt.generation },
      admitted.capability,
      compatibility.credentialScope,
      bound,
      startup,
      releaseParent,
      release,
    );
    return { replayed: false, receipt: admitted.receipt };
  } catch (error) {
    release();
    throw error;
  }
}

/**
 * Internal opt-in only. Callers must authenticate approval and prime credentials
 * before invoking this bridge; it does not enable public resume or crash fencing.
 */
export function bridgeExperimentalPricedStrictV2PrespawnConfigured(
  db: Database.Database,
  registry: LaunchRegistry,
  approval: Approval,
  credentialScope: string,
  inputBound: Bound,
): Result {
  const terms = copyStrictV2Approval(approval);
  const compatibility = {
    engineRevision: 'strict-worker-v1' as const,
    pricingVersion: 'token-v1' as const,
    credentialScope,
  };
  const bound = { ...inputBound };
  if (
    !Number.isSafeInteger(bound.tokensPerByte) ||
    bound.tokensPerByte < 1 ||
    !Number.isSafeInteger(bound.framingTokens) ||
    bound.framingTokens < 0
  )
    throw new Error('Invalid configured resume input bound');
  const prior = priorDecision(db, terms, compatibility);
  if (prior) return prior;
  const startup = registerStartup(registry, terms.rootId);
  if (!startup) {
    const raced = priorDecision(db, terms, compatibility);
    if (raced) return raced;
    throw new ServiceError('conflict', 'Run is already active or the registry is shutting down');
  }
  const claim = claimParent(db, terms, compatibility, startup);
  if ('receipt' in claim) return claim;
  return admitAndStart(db, terms, compatibility, bound, startup, claim);
}
