import type Database from 'better-sqlite3';
import { strictV2Encode } from '../types/strict-v2-canonical.js';
import { findProcedureForProfile } from './run-setup.js';
import { readConfig } from './settings.js';
import { adaptVerifiedStrictV2GenerationHistory } from './strict-v2-experimental.js';
import { acquireStrictV2PrespawnHandoff } from './strict-v2-prespawn-handoff.js';
import { runStrictV2OwnedMockLifecycle } from './strict-v2-owned-mock-lifecycle.js';
import { acknowledgeStrictV2PrespawnBinding } from './strict-v2-prespawn-acknowledgement.js';
import { receiveStrictV2PrespawnCapability } from './strict-v2-prespawn-ipc.js';
import { waitStrictV2PrespawnStart } from './strict-v2-prespawn-start.js';
import { strictV2MockResumeCompatibility } from './strict-v2-resume-preview.js';

function validateBoundMock(db: Database.Database, rootId: string, generation: number): void {
  if (readConfig(db).default_provider.value !== 'mock')
    throw new Error('Strict v2 mock resume configuration unavailable');
  const { state } = adaptVerifiedStrictV2GenerationHistory(
    db,
    rootId,
    strictV2MockResumeCompatibility,
  );
  const snapshot = state.snapshot;
  const provider = snapshot.run.provider;
  if (
    state.attempts.at(-1)?.generation !== generation ||
    state.attempts.at(-1)?.state !== 'active' ||
    provider.provider !== 'mock' ||
    provider.model !== 'mock' ||
    provider.baseUrl !== '' ||
    provider.credentialScope !== '' ||
    strictV2Encode(provider.extraBody).json !== '{}' ||
    snapshot.pricing.inputUsdPerMillion !== 0 ||
    snapshot.pricing.outputUsdPerMillion !== 0 ||
    strictV2Encode(snapshot.run.pricing).json !== strictV2Encode(snapshot.pricing).json ||
    strictV2Encode(
      findProcedureForProfile(snapshot.run.root.procedure_id, snapshot.run.root.profile),
    ).json !== strictV2Encode(snapshot.run.procedure).json
  )
    throw new Error('Strict v2 mock resume history incompatible');
}

/**
 * Internal offline continuation only. The parent must finish the handshake before
 * starting capability transfer and observe bound acknowledgement after transfer.
 * The parent must retain the private channel through local drain.
 * Failed binding or validation retains the claim and does not authorize settlement.
 */
export async function runStrictV2PrespawnMockResumeChild(
  db: Database.Database,
  binding: Readonly<{ rootId: string; generation: number }>,
  signal: AbortSignal = new AbortController().signal,
  timeoutMs = 5000,
) {
  const expected = { rootId: binding.rootId, generation: binding.generation };
  if (!Number.isSafeInteger(expected.generation) || expected.generation < 2)
    throw new Error('Invalid mock resume generation');
  const handoff = await acquireStrictV2PrespawnHandoff(db, expected, timeoutMs);
  handoff.assertHeld();
  const capability = await receiveStrictV2PrespawnCapability(expected, timeoutMs);
  handoff.assertHeld();
  const { handshakeNonceId } = handoff.bindPrespawn(capability);
  const { pid, processIdentity } = handoff.evidence;
  const owner = Object.freeze({ pid, processIdentity, handshakeId: handshakeNonceId });
  let checked = false;
  const gate = waitStrictV2PrespawnStart(handoff.evidence, handoff.assertHeld, timeoutMs);
  const gatedHandoff = {
    ...handoff,
    assertHeld: gate.assertValid,
    releaseAfterDrain() {
      gate.assertValid();
      handoff.releaseAfterDrain();
    },
  };
  try {
    return await runStrictV2OwnedMockLifecycle(
      db,
      {
        ...expected,
        owner,
        handoff: gatedHandoff,
        reserve() {
          if (checked) throw new Error('Strict v2 bound validation already attempted');
          checked = true;
          handoff.assertHeld();
          validateBoundMock(db, expected.rootId, expected.generation);
          handoff.assertHeld();
        },
      },
      signal,
      async () => {
        await acknowledgeStrictV2PrespawnBinding(handoff.evidence, handoff.assertHeld);
        await gate.ready;
        gate.assertValid();
      },
      false,
      gate.stopRequested,
    );
  } finally {
    gate.close();
  }
}
