import type Database from 'better-sqlite3';
import { diagnoseStrictV2UncertainHistory as diagnoseUncertain } from '../db/strict-v2-adapter-validated.js';
import {
  adaptVerifiedStrictV2GenerationHistory as adaptGenerations,
  replayExperimentalPersistedStrictV2Generations as replayGenerations,
} from '../db/strict-v2-adapter-generations.js';
import {
  createStrictV2WorkerReadStore as createWorkerReadStore,
  createStrictV2WorkerStore as createWorkerStore,
} from '../db/strict-v2-store.js';
import { verifyStrictV2InFlight } from '../db/strict-v2-store-inflight.js';
import type { AdapterOpts } from '../db/strict-v2-worker-context.js';
import type { StrictWorkerIdentity } from '../engine/strict-worker-contract.js';
import {
  initialStrictV2Replay,
  validateStrictV2ActiveHistory,
  validateStrictV2History,
} from '../engine/strict-validator-v2.js';
import { replayStrictV2Event } from '../engine/strict-validator-v2-replay.js';
import {
  replayStrictV2Generations,
  validateStrictV2GenerationPolicy,
  verifyStrictV2GenerationHistory,
} from '../engine/strict-validator-v2-generations.js';
import type { StrictV2Compatibility } from '../types/strict-v2-history.js';
import type {
  StrictV2GenerationContract,
  StrictV2ReplayContract,
} from '../types/strict-v2-replay-contract.js';

const generations: StrictV2GenerationContract = {
  replay: replayStrictV2Generations,
  verify: verifyStrictV2GenerationHistory,
};
const activeReplay: StrictV2ReplayContract = {
  initial: initialStrictV2Replay,
  replay: replayStrictV2Event,
  validate: validateStrictV2ActiveHistory,
  validateGenerations: validateStrictV2GenerationPolicy,
  generations,
};
const diagnosticReplay: StrictV2ReplayContract = {
  ...activeReplay,
  validate: validateStrictV2History,
};

export function diagnoseStrictV2UncertainHistory(
  db: Database.Database,
  rootId: string,
  binding: StrictV2Compatibility,
) {
  return diagnoseUncertain(db, rootId, binding, diagnosticReplay);
}

export function adaptVerifiedStrictV2GenerationHistory(
  db: Database.Database,
  rootId: string,
  binding: StrictV2Compatibility,
) {
  return adaptGenerations(db, rootId, binding, generations);
}

export function replayExperimentalPersistedStrictV2Generations(
  db: Database.Database,
  rootId: string,
) {
  return replayGenerations(db, rootId, generations);
}

export function createStrictV2WorkerReadStore(
  db: Database.Database,
  binding: StrictV2Compatibility,
) {
  return createWorkerReadStore(db, binding, activeReplay);
}

export function createStrictV2WorkerStore(
  options: AdapterOpts,
  binding: StrictV2Compatibility,
  owner: StrictWorkerIdentity,
) {
  return createWorkerStore(options, binding, owner, activeReplay);
}

export function verifyExperimentalStrictV2InFlight(
  db: Database.Database,
  rootId: string,
  binding: StrictV2Compatibility,
  callId: string,
): void {
  verifyStrictV2InFlight(db, rootId, binding, callId, activeReplay);
}
