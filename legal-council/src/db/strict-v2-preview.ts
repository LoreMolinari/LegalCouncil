import type Database from 'better-sqlite3';
import type {
  StrictV2Compatibility,
  StrictV2History,
  StrictV2Snapshot,
} from '../types/strict-v2-history.js';
import type {
  StrictV2GenerationContract,
  StrictV2GenerationPolicy,
  StrictV2PreviewGenerationPricingContract,
} from '../types/strict-v2-replay-contract.js';
import { strictV2Decode, strictV2Encode } from '../types/strict-v2-canonical.js';
import type { GlobalBudgetReader } from './global-budget-check.js';
import { previewStrictV2Budget } from './strict-v2-admission-budget.js';
import { adaptStrictV2RawHistory } from './strict-v2-adapter.js';
import { checkStrictV2PersistedEvidence } from './strict-v2-adapter-evidence.js';
import { adaptVerifiedStrictV2GenerationHistory } from './strict-v2-adapter-generations.js';
import { adaptExperimentalPersistedGenerationPricing } from './strict-v2-experimental-pricing-adapter.js';
import { checkExperimentalDecisions } from './strict-v2-adapter-generation-decisions.js';
import { checkExperimentalReceiptConsistency } from './strict-v2-preview-receipts.js';
import { schemaErrorMeansUnsafe } from './strict-isolation-errors.js';
import { strictSchemaTables } from './strict-isolation-schema.js';
import { GENERATION_PRICING_EVIDENCE_SQL } from './generation-pricing-evidence-schema.js';
import { STRICT_V2_VERSION16_EXPECTATIONS } from './strict-v2-attempt-migration.js';
import {
  collectStrictV2RawHistory,
  collectStrictV2RawHistoryWithPricing,
} from './strict-v2-history.js';
import { buildStrictV2Outcomes } from './strict-v2-outcome-projection.js';
import { STRICT_V2_SCHEMA_SQL } from './strict-v2-schema.js';
import {
  checkStrictV2GenerationPolicy,
  checkStrictV2PreviewPricingPolicy,
} from './strict-v2-generation-policy.js';
import { assertStrictV2VersionedSchema } from './strict-v2-versioned-schema.js';

type RawHistory = ReturnType<typeof collectStrictV2RawHistory>;
type Validation = { ok: true; spendUsd: number } | { ok: false; reason: string };

function readRawHistory(
  db: Database.Database,
  rootId: string,
  schemaValid: boolean,
): RawHistory | null {
  try {
    return collectStrictV2RawHistory(db, rootId);
  } catch (error) {
    if (schemaValid || !schemaErrorMeansUnsafe(error)) throw error;
    return null;
  }
}

const tables = strictSchemaTables(STRICT_V2_SCHEMA_SQL);
const protections = [
  ...STRICT_V2_SCHEMA_SQL.matchAll(/CREATE (?:UNIQUE )?INDEX (\w+)[\s\S]*?;/g),
  ...STRICT_V2_SCHEMA_SQL.matchAll(/CREATE TRIGGER (\w+)[\s\S]*?\bEND;/g),
].map((match) => ({ name: match[1], sql: match[0].slice(0, -1) }));
const pricingObjects = [
  ...strictSchemaTables(GENERATION_PRICING_EVIDENCE_SQL),
  ...[...GENERATION_PRICING_EVIDENCE_SQL.matchAll(/CREATE TRIGGER (\w+)[\s\S]*?\bEND;/g)].map(
    (match) => ({ name: match[1] }),
  ),
];

function schemaEvidence(db: Database.Database): {
  valid: boolean;
  objects: unknown[];
  markers: unknown[];
} {
  const names = [
    ...tables,
    ...protections,
    ...STRICT_V2_VERSION16_EXPECTATIONS.tables,
    ...STRICT_V2_VERSION16_EXPECTATIONS.protections,
    ...pricingObjects,
  ].map(({ name }) => name);
  const objects = canonicalRows(
    db
      .prepare(
        'SELECT name, type, tbl_name, sql FROM main.sqlite_master WHERE name IN (SELECT value FROM json_each(?))',
      )
      .all(JSON.stringify(names)) as Record<string, unknown>[],
  );
  let markers: unknown[] = [];
  try {
    markers = canonicalRows(
      db.prepare('SELECT version, checksum FROM main._migrations').all() as Record<
        string,
        unknown
      >[],
    );
  } catch (error) {
    if (!schemaErrorMeansUnsafe(error)) throw error;
  }
  let valid = false;
  try {
    assertStrictV2VersionedSchema(db, STRICT_V2_VERSION16_EXPECTATIONS);
    valid = true;
  } catch (error) {
    if (!(
      error instanceof Error &&
      error.message === 'Strict v2 versioned schema unavailable or invalid'
    ))
      throw error;
  }
  return { valid, objects, markers };
}

export function checkExperimentalAdmissionReceipts(raw: RawHistory): void {
  checkExperimentalReceiptConsistency(raw);
}

interface StrictV2Preview {
  eligible: false;
  admissionAllowed: false;
  replayValid: boolean;
  recordedSpendUsd: number | null;
  lifetimeCapUsd: number | null;
  remainingUsd: number | null;
  previewToken: string;
}

function canonicalRows(rows: Record<string, unknown>[]): unknown[] {
  return rows
    .map((row) =>
      Object.fromEntries(
        Object.entries(row).map(([key, value]) => [
          key,
          Buffer.isBuffer(value) ? { blobHex: value.toString('hex') } : value,
        ]),
      ),
    )
    .sort((left, right) => {
      const a = strictV2Encode(left).json;
      const b = strictV2Encode(right).json;
      return a < b ? -1 : a > b ? 1 : 0;
    });
}

function evidence(raw: RawHistory): Record<string, unknown[]> {
  return Object.fromEntries(Object.entries(raw).map(([name, rows]) => [name, canonicalRows(rows)]));
}

function readPricingEvidence(
  db: Database.Database,
  rootId: string,
  schemaValid: boolean,
): Record<string, unknown>[] | null {
  return schemaValid && db.prepare('SELECT 1 FROM main._migrations WHERE version = 19').get()
    ? collectStrictV2RawHistoryWithPricing(db, rootId).pricingEvidence
    : null;
}

function checkPersistedBoundary(
  history: StrictV2History,
  compatibility: StrictV2Compatibility,
): void {
  const snapshot = strictV2Decode(history.snapshot) as StrictV2Snapshot;
  const lastAttempt = history.attempts.at(-1);
  if (
    !compatibility ||
    strictV2Encode(Object.keys(compatibility).sort()).json !==
      strictV2Encode(['credentialScope', 'engineRevision', 'pricingVersion']).json ||
    compatibility.engineRevision !== 'strict-worker-v1' ||
    compatibility.pricingVersion !== 'token-v1' ||
    typeof compatibility.credentialScope !== 'string' ||
    snapshot.protocol !== 2 ||
    snapshot.origin !== 'strict-initial-launch' ||
    snapshot.engineRevision !== compatibility.engineRevision ||
    snapshot.run.engineRevision !== compatibility.engineRevision ||
    snapshot.pricing.version !== compatibility.pricingVersion ||
    snapshot.run.pricing.version !== compatibility.pricingVersion ||
    snapshot.run.provider.credentialScope !== compatibility.credentialScope ||
    !lastAttempt ||
    !(
      (history.root.status === 'errored' &&
        (lastAttempt.state === 'drained' || lastAttempt.state === 'orphaned')) ||
      (history.root.status === 'running' &&
        (lastAttempt.state === 'drained' ||
          lastAttempt.state === 'orphaned' ||
          lastAttempt.state === 'abandoned'))
    ) ||
    history.calls.some((call) => call.state !== 'committed') ||
    history.children.length === 0 ||
    !history.children.some((child) => !child.terminal) ||
    history.children.some((child) => {
      const checkpoint = strictV2Decode(child.checkpoint);
      if (!checkpoint || typeof checkpoint !== 'object' || Array.isArray(checkpoint)) return true;
      const fields = checkpoint as Record<string, unknown>;
      return (
        child.terminal !== (fields.terminal !== null) ||
        (!child.terminal && fields.openTurn !== null)
      );
    }) ||
    history.costs.some((cost) => !Number.isFinite(cost.costUsd) || cost.costUsd < 0)
  )
    throw new Error('Invalid persisted strict v2 boundary');
}

function checkSingleGenerationEvidence(raw: RawHistory, rootId: string): void {
  if (raw.decisions.length > 0 && checkExperimentalDecisions(raw, rootId).size !== 0)
    throw new Error('Unexpected experimental admission receipt');
  checkStrictV2PersistedEvidence({ ...raw, decisions: [] }, rootId);
}

function replayGenerations(
  db: Database.Database,
  rootId: string,
  raw: RawHistory,
  compatibility: StrictV2Compatibility,
  generations: StrictV2GenerationContract | undefined,
  validateGenerations: StrictV2GenerationPolicy | undefined,
  generationPricing?: StrictV2PreviewGenerationPricingContract,
): Validation {
  if (!generations && !generationPricing) throw new Error('Unsupported generation history');
  checkExperimentalAdmissionReceipts(raw);
  const priced = generationPricing
    ? adaptExperimentalPersistedGenerationPricing(db, rootId, compatibility, generationPricing)
    : undefined;
  const { history, state } =
    priced ?? adaptVerifiedStrictV2GenerationHistory(db, rootId, compatibility, generations!);
  checkPersistedBoundary(history, compatibility);
  if (priced && generationPricing)
    checkStrictV2PreviewPricingPolicy(generationPricing, history, compatibility, priced);
  else checkStrictV2GenerationPolicy(validateGenerations, history, compatibility, 'preview');
  if (
    (generationPricing !== undefined && history.root.spendUsd >= history.root.capUsd) ||
    !(
      (state.status === 'errored' &&
        (state.attempts.at(-1)?.state === 'drained' ||
          state.attempts.at(-1)?.state === 'orphaned')) ||
      (state.status === 'running' &&
        (state.attempts.at(-1)?.state === 'drained' ||
          state.attempts.at(-1)?.state === 'orphaned' ||
          state.attempts.at(-1)?.state === 'abandoned'))
    ) ||
    state.calls.some((call) => call.state !== 'committed') ||
    [...state.children.values()].some((child) => !child.terminal && child.openTurn !== null) ||
    ![...state.children.values()].some((child) => !child.terminal) ||
    !Number.isFinite(history.root.spendUsd) ||
    history.root.spendUsd < 0
  )
    throw new Error('Invalid generation boundary');
  return { ok: true, spendUsd: history.root.spendUsd };
}

function replay(
  db: Database.Database,
  rootId: string,
  raw: RawHistory,
  compatibility: StrictV2Compatibility,
  validate: (history: StrictV2History, compatibility: StrictV2Compatibility) => Validation,
  generations?: StrictV2GenerationContract,
  validateGenerations?: StrictV2GenerationPolicy,
  generationPricing?: StrictV2PreviewGenerationPricingContract,
): Validation {
  try {
    if (
      generationPricing ||
      raw.attempts.length > 1 ||
      (raw.attempts.length === 1 &&
        raw.attempts[0].state === 'orphaned' &&
        raw.runs.some((run) => run.id === rootId && run.status === 'running'))
    )
      return replayGenerations(
        db,
        rootId,
        raw,
        compatibility,
        generations,
        validateGenerations,
        generationPricing,
      );
    checkSingleGenerationEvidence(raw, rootId);
    const history = adaptStrictV2RawHistory(db, rootId);
    checkPersistedBoundary(history, compatibility);
    if (
      strictV2Encode(history.outcomes).json !==
      strictV2Encode(buildStrictV2Outcomes(raw.outcomes)).json
    )
      throw new Error('Inconsistent strict v2 outcomes');
    history.outcomes = buildStrictV2Outcomes(
      raw.outcomes.map((outcome) => ({ ...outcome, run_id: outcome.id })),
    );
    const result = validate(structuredClone(history), structuredClone(compatibility));
    if (
      result.ok !== true ||
      !Number.isFinite(result.spendUsd) ||
      result.spendUsd < 0 ||
      result.spendUsd !== history.root.spendUsd
    )
      throw new Error('Invalid replay');
    return result;
  } catch {
    return { ok: false, reason: 'Invalid, unsupported, or uncertain strict history' };
  }
}

/**
 * Read-only diagnostic. Multi-generation histories and retained running orphans require a
 * generation-aware policy; callbacks are trusted and compatibility does not prove credential ownership.
 * Persisted generation pricing requires an explicitly supplied trusted pricing contract.
 * `readBudget` supplies the effective global budget bound into the token; a throw binds null.
 */
export function previewStrictV2(
  db: Database.Database,
  rootId: string,
  compatibility: StrictV2Compatibility,
  validate: (history: StrictV2History, compatibility: StrictV2Compatibility) => Validation,
  readBudget: GlobalBudgetReader,
  generations?: StrictV2GenerationContract,
  validateGenerations?: StrictV2GenerationPolicy,
  generationPricing?: StrictV2PreviewGenerationPricingContract,
): StrictV2Preview {
  if (typeof rootId !== 'string' || !rootId || rootId.length > 512)
    throw new Error('Invalid strict v2 root');
  const read = () =>
    readPreview(
      db,
      rootId,
      compatibility,
      validate,
      readBudget,
      generations,
      validateGenerations,
      generationPricing,
    );
  return db.inTransaction ? read() : db.transaction(read).deferred();
}

function readPreview(
  db: Database.Database,
  rootId: string,
  compatibility: StrictV2Compatibility,
  validate: (history: StrictV2History, compatibility: StrictV2Compatibility) => Validation,
  readBudget: GlobalBudgetReader,
  generations?: StrictV2GenerationContract,
  validateGenerations?: StrictV2GenerationPolicy,
  generationPricing?: StrictV2PreviewGenerationPricingContract,
): StrictV2Preview {
  const schema = schemaEvidence(db);
  const raw = readRawHistory(db, rootId, schema.valid);
  const pricingEvidence = readPricingEvidence(db, rootId, schema.valid);
  const settings = canonicalRows(
    db.prepare("SELECT key, value FROM app_state WHERE key LIKE 'config.%'").all() as Record<
      string,
      unknown
    >[],
  );
  const effectiveBudgetUsd = previewStrictV2Budget(db, readBudget);
  const result =
    schema.valid && raw && (!pricingEvidence || pricingEvidence.length === 0 || generationPricing)
      ? replay(
          db,
          rootId,
          raw,
          compatibility,
          validate,
          generations,
          validateGenerations,
          generationPricing,
        )
      : { ok: false as const, reason: 'Invalid strict v2 schema' };
  const facts = previewFacts(result, raw);
  const previewToken = strictV2Encode({
    domain: 'strict-v2-diagnostic-preview-v3',
    rootId,
    compatibility,
    settings,
    effectiveBudgetUsd,
    schema,
    evidence: raw ? evidence(raw) : null,
    pricingEvidence: pricingEvidence ? canonicalRows(pricingEvidence) : null,
    facts,
  }).sha256;
  return { ...facts, previewToken };
}

function previewFacts(result: Validation, raw: RawHistory | null) {
  const cap = result.ok && raw ? raw.roots[0].full_cap : null;
  const lifetimeCapUsd = typeof cap === 'number' && Number.isFinite(cap) && cap >= 0 ? cap : null;
  const recordedSpendUsd = result.ok ? result.spendUsd : null;
  return {
    eligible: false as const,
    admissionAllowed: false as const,
    replayValid: result.ok,
    recordedSpendUsd,
    lifetimeCapUsd,
    remainingUsd:
      lifetimeCapUsd !== null && recordedSpendUsd !== null
        ? Math.max(0, lifetimeCapUsd - recordedSpendUsd)
        : null,
  };
}
