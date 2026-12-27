import type Database from 'better-sqlite3';
import { bootstrapStrictV2Launch } from '../db/strict-v2-launch-bootstrap.js';
import { validateStrictV2Initial } from '../engine/strict-v2-initial-validator.js';
import type { GlobalBudgetReader } from '../db/global-budget-check.js';
import { parseGlobalBudget } from '../types/global-budget.js';
import { strictV2Encode } from '../types/strict-v2-canonical.js';
import { answerStrictV2Parent } from './strict-v2-handshake.js';
import { findProcedureForProfile } from './run-setup.js';
import { readConfig } from './settings.js';

/** Diagnostic bootstrap only; this does not authorize launch or start a worker. */
export function bootstrapValidatedStrictV2Launch(
  db: Database.Database,
  input: Parameters<typeof bootstrapStrictV2Launch>[1],
  readBudget: GlobalBudgetReader,
): void {
  validateStrictV2Initial(input.snapshot, input.checkpoints);
  const detached = JSON.parse(strictV2Encode(input).json) as typeof input;
  validateStrictV2Initial(detached.snapshot, detached.checkpoints);
  bootstrapStrictV2Launch(db, detached, readBudget, (view) => {
    if (
      view.mode !== 'initial' ||
      view.view.recordedSpendUsd !== 0 ||
      view.calls.length !== 0 ||
      view.costs.length !== 0 ||
      view.transcripts.length !== 0 ||
      view.outcomes.length !== 0 ||
      strictV2Encode(view.view.snapshot).json !== strictV2Encode(detached.snapshot.run).json
    )
      throw new Error('Invalid initial history view');
    return validateStrictV2Initial(detached.snapshot, view.view.children);
  });
}

/**
 * The child participates in the private handshake and commits its own initial reservation.
 * This is limited to offline mock evidence and does not authorize worker execution or settlement.
 * Loss of the parent after commit leaves the reservation intact.
 */
export async function bootstrapStrictV2HandshakenMockChild(
  db: Database.Database,
  prepared: Pick<
    Parameters<typeof bootstrapStrictV2Launch>[1],
    'snapshot' | 'checkpoints' | 'expectedStoredCapUsd'
  >,
  timeoutMs = 5000,
): Promise<{ pid: number; processIdentity: string; handshakeId: string }> {
  const { reserve } = await prepareStrictV2HandshakenMockChild(db, prepared, timeoutMs);
  return reserve();
}

export async function prepareStrictV2HandshakenMockChild(
  db: Database.Database,
  prepared: Pick<
    Parameters<typeof bootstrapStrictV2Launch>[1],
    'snapshot' | 'checkpoints' | 'expectedStoredCapUsd'
  >,
  timeoutMs = 5000,
) {
  const detached = JSON.parse(strictV2Encode(prepared).json) as typeof prepared;
  const provider = detached.snapshot.run.provider;
  const pricing = detached.snapshot.pricing;
  if (
    provider.provider !== 'mock' ||
    provider.model !== 'mock' ||
    provider.baseUrl !== '' ||
    provider.credentialScope !== '' ||
    pricing.inputUsdPerMillion !== 0 ||
    pricing.outputUsdPerMillion !== 0
  )
    throw new Error('Strict v2 child bootstrap requires an offline mock');
  validateStrictV2Initial(detached.snapshot, detached.checkpoints);
  const evidence = await answerStrictV2Parent(
    { rootId: detached.snapshot.run.root.id, generation: 1 },
    timeoutMs,
  );
  const owner = {
    pid: evidence.pid,
    processIdentity: evidence.processIdentity,
    handshakeId: evidence.handshakeId,
  };
  return {
    rootId: detached.snapshot.run.root.id,
    reserve: () => {
      bootstrapValidatedStrictV2Launch(
        db,
        {
          ...detached,
          owner,
        },
        (connection) => {
          if (!process.connected)
            throw new Error('Strict v2 parent disconnected before reservation');
          const settings = readConfig(connection);
          if (settings.default_provider.value !== 'mock')
            throw new Error('Strict v2 mock provider configuration changed before reservation');
          const procedure = findProcedureForProfile(
            detached.snapshot.run.root.procedure_id,
            detached.snapshot.run.root.profile,
          );
          if (
            strictV2Encode(procedure).json !== strictV2Encode(detached.snapshot.run.procedure).json
          )
            throw new Error('Strict v2 procedure changed before reservation');
          return parseGlobalBudget(settings.global_budget_usd.value);
        },
      );
      return owner;
    },
  };
}
