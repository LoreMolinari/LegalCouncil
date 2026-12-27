import type Database from 'better-sqlite3';
import { reconcileStrictV2AtomicDecision } from '../db/strict-v2-accepted-receipt.js';
import { copyStrictV2Approval, type StrictV2Decision } from '../db/strict-v2-decisions.js';
import {
  claimStrictV2Parent,
  StrictV2ParentClaimBusy,
  type StrictV2ParentClaim,
} from '../db/strict-v2-parent-claim.js';
import { ServiceError } from './errors.js';
import type { LaunchRegistry } from './launch-registry.js';
import { admitStrictV2MockPrespawn } from './strict-v2-mock-prespawn-admission.js';
import { admitStrictV2ConfiguredPrespawn } from './strict-v2-configured-resume-admission.js';
import {
  abandonStrictV2Unstarted,
  StrictV2PrespawnNotStarted,
} from './strict-v2-prespawn-not-started.js';
import {
  superviseStrictV2PrespawnConfigured,
  superviseStrictV2PrespawnOfflineMock,
} from './strict-v2-prespawn-supervisor.js';

type Approval = StrictV2Decision['approval'];
type Control = {
  ready: Promise<unknown>;
  done: Promise<unknown>;
  stop(): void;
};
type Admission = { replayed: boolean; receipt: StrictV2Decision; capability?: string };
type BridgeResult = { replayed: boolean; receipt: StrictV2Decision };
type Startup = {
  stop(): void;
  setControl(control: Control): void;
  readonly stopped: boolean;
};

function priorDecision(db: Database.Database, approval: Approval): BridgeResult | null {
  const prior = reconcileStrictV2AtomicDecision(db, approval);
  if (prior.status === 'conflict') throw new ServiceError('conflict', 'Resume approval conflict');
  if (prior.status === 'unverified') throw new Error('Strict v2 decision provenance unavailable');
  return prior.status === 'recorded' ? { replayed: true, receipt: prior.receipt } : null;
}

function registerStartup(
  registry: LaunchRegistry,
  rootId: string,
): {
  startup: Startup;
  release(): void;
} | null {
  let finish!: () => void;
  const done = new Promise<void>((resolve) => {
    finish = resolve;
  });
  let control: Control | undefined;
  let stopped = false;
  const startup: Startup = {
    stop() {
      stopped = true;
      control?.stop();
    },
    setControl(value) {
      control = value;
    },
    get stopped() {
      return stopped;
    },
  };
  if (!registry.register(rootId, { stopGracefully: () => startup.stop(), done })) return null;
  return {
    startup,
    release: () => {
      registry.unregister(rootId, done);
      finish();
    },
  };
}

function scheduleStartup(
  db: Database.Database,
  rootId: string,
  generation: number,
  capability: string,
  startup: Startup,
  start: (rootId: string, generation: number, capability: string) => Control,
  releaseParent: () => void,
  release: () => void,
): void {
  const finish = () => {
    releaseParent();
    release();
  };
  queueMicrotask(() => {
    if (startup.stopped) {
      if (abandonStrictV2Unstarted(db, rootId, generation)) finish();
      return;
    }
    try {
      const control = start(rootId, generation, capability);
      startup.setControl(control);
      void control.ready.then(releaseParent, () => undefined);
      void control.done.then(finish, finish);
    } catch (error) {
      if (
        error instanceof StrictV2PrespawnNotStarted &&
        abandonStrictV2Unstarted(db, rootId, generation)
      )
        finish();
    }
  });
}

function claimParentForBridge(
  db: Database.Database,
  terms: Approval,
  release: () => void,
): StrictV2ParentClaim | BridgeResult {
  try {
    return claimStrictV2Parent(db, terms.rootId);
  } catch (error) {
    release();
    const raced = priorDecision(db, terms);
    if (raced) return raced;
    if (error instanceof StrictV2ParentClaimBusy)
      throw new ServiceError(
        'conflict',
        'Resume admission is in progress; retry the same approval',
      );
    throw error;
  }
}

function bridge(
  db: Database.Database,
  registry: LaunchRegistry,
  approval: Approval,
  admit: (terms: Approval, claim: StrictV2ParentClaim) => Admission,
  start: (rootId: string, generation: number, capability: string) => Control,
): BridgeResult {
  const terms = copyStrictV2Approval(approval);
  const prior = priorDecision(db, terms);
  if (prior) return prior;
  const registration = registerStartup(registry, terms.rootId);
  if (!registration) {
    const raced = priorDecision(db, terms);
    if (raced) return raced;
    throw new ServiceError('conflict', 'Run is already active or the registry is shutting down');
  }
  const { startup, release } = registration;
  const parentClaim = claimParentForBridge(db, terms, release);
  if ('receipt' in parentClaim) return parentClaim;
  const releaseParent = () => {
    if (!parentHeld) return;
    try {
      parentClaim.release();
      parentHeld = false;
    } catch {
      return;
    }
  };
  let parentHeld = true;
  try {
    const result = admit(terms, parentClaim);
    if (result.replayed || result.receipt.decision !== 'accepted') {
      releaseParent();
      release();
      return { replayed: result.replayed, receipt: result.receipt };
    }
    if (!result.capability || result.receipt.generation === null)
      throw new Error('Strict v2 accepted admission missing capability');
    scheduleStartup(
      db,
      terms.rootId,
      result.receipt.generation,
      result.capability,
      startup,
      start,
      releaseParent,
      release,
    );
    return { replayed: false, receipt: result.receipt };
  } catch (error) {
    releaseParent();
    release();
    throw error;
  }
}

export function bridgeStrictV2MockPrespawn(
  db: Database.Database,
  registry: LaunchRegistry,
  approval: Approval,
): BridgeResult {
  return bridge(
    db,
    registry,
    approval,
    (terms, claim) => admitStrictV2MockPrespawn(db, terms, claim),
    (rootId, generation, capability) =>
      superviseStrictV2PrespawnOfflineMock(db, { rootId, generation }, capability),
  );
}

export function bridgeStrictV2ConfiguredPrespawn(
  db: Database.Database,
  registry: LaunchRegistry,
  approval: Approval,
  credentialScope: string,
  inputBound: Readonly<{ tokensPerByte: number; framingTokens: number }>,
): BridgeResult {
  return bridge(
    db,
    registry,
    approval,
    (terms, claim) => admitStrictV2ConfiguredPrespawn(db, terms, credentialScope, claim),
    (rootId, generation, capability) =>
      superviseStrictV2PrespawnConfigured(
        db,
        { rootId, generation },
        capability,
        credentialScope,
        inputBound,
      ),
  );
}
