import type Database from 'better-sqlite3';
import type { StrictV2Decision } from '../db/strict-v2-decisions.js';
import { ServiceError } from './errors.js';
import { admitStrictV2ConfiguredResume } from './strict-v2-configured-resume-admission.js';
import { acquireStrictV2OwnedHandoff } from './strict-v2-owned-handoff.js';
import { runStrictV2OwnedConfiguredLifecycle } from './strict-v2-owned-configured-lifecycle.js';

type Bound = Readonly<{ tokensPerByte: number; framingTokens: number }>;
type Evidence = Awaited<ReturnType<typeof acquireStrictV2OwnedHandoff>>['evidence'];
type Handoff = Awaited<ReturnType<typeof acquireStrictV2OwnedHandoff>>;

function configuredResumeReservation(
  db: Database.Database,
  terms: StrictV2Decision['approval'],
  generation: number,
  credentialScope: string,
  handoff: Handoff,
  startupIntentNonce?: string,
) {
  const { pid, processIdentity, handshakeId } = handoff.evidence;
  const owner = Object.freeze({ pid, processIdentity, handshakeId });
  let attempted = false;
  return {
    rootId: terms.rootId,
    generation,
    owner,
    handoff,
    reserve() {
      if (attempted) throw new Error('Strict v2 reservation already attempted');
      attempted = true;
      handoff.assertHeld();
      const admission = admitStrictV2ConfiguredResume(
        db,
        terms,
        { generation, processIdentity, handshakeNonceId: handshakeId },
        credentialScope,
        handoff.assertHeld,
        startupIntentNonce,
      );
      if (!admission.replayed && admission.receipt.code === 'budget_exceeded')
        throw new ServiceError('budget_exceeded', 'Configured resume exceeds the global budget');
      if (
        admission.replayed ||
        admission.receipt.decision !== 'accepted' ||
        admission.receipt.generation !== generation
      )
        throw new Error('Strict v2 configured resume did not create the intended generation');
      handoff.assertHeld();
    },
  };
}

export async function runStrictV2HandshakenConfiguredResumeChild(
  db: Database.Database,
  approval: StrictV2Decision['approval'],
  generation: number,
  credentialScope: string,
  inputBound: Bound,
  signal: AbortSignal,
  start: Promise<void>,
  acknowledge: (evidence: Evidence, result: 'accepted' | 'budget_exceeded') => Promise<void>,
  startupIntentNonce?: string,
  transportSignal: AbortSignal = signal,
) {
  const terms = structuredClone(approval);
  if (
    !Number.isSafeInteger(generation) ||
    generation < 2 ||
    !inputBound ||
    !Number.isSafeInteger(inputBound.tokensPerByte) ||
    inputBound.tokensPerByte < 1 ||
    !Number.isSafeInteger(inputBound.framingTokens) ||
    inputBound.framingTokens < 0
  )
    throw new Error('Invalid configured resume binding');
  const bound = { ...inputBound };
  const handoff = await acquireStrictV2OwnedHandoff(db, { rootId: terms.rootId, generation });
  await start;
  handoff.assertHeld();
  if (signal.aborted) {
    handoff.releaseAfterDrain();
    return { status: 'stopped' as const };
  }
  const child = configuredResumeReservation(
    db,
    terms,
    generation,
    credentialScope,
    handoff,
    startupIntentNonce,
  );
  try {
    return await runStrictV2OwnedConfiguredLifecycle(
      db,
      child,
      credentialScope,
      bound,
      transportSignal,
      () => acknowledge(handoff.evidence, 'accepted'),
      () => signal.aborted,
    );
  } catch (error) {
    if (error instanceof ServiceError && error.code === 'budget_exceeded') {
      handoff.assertHeld();
      await acknowledge(handoff.evidence, 'budget_exceeded');
    }
    throw error;
  }
}
