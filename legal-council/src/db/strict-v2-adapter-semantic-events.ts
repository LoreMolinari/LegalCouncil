import type {
  GenerationPricingEvidenceMarker,
  GenerationPricingEvidenceValidator,
  GenerationPricingHistoryRecord,
} from '../types/generation-pricing-history.js';
import { strictV2Encode } from '../types/strict-v2-canonical.js';
import { decodeBlob, ERR_INCOMPLETE, insist } from './strict-v2-adapter-decode.js';
import { checkExperimentalStrictV2GenerationEvidence } from './strict-v2-adapter-evidence.js';
import { validateGenerationPricingHistory } from './generation-pricing-history.js';
import type { collectStrictV2RawHistoryWithPricing } from './strict-v2-history.js';

export type ExperimentalSemanticEvent =
  | { type: 'resume_admitted'; requestId: string; previewToken: string; approvedCapUsd: number }
  | { type: 'resume_bound'; ownerPid: number; processIdentity: string }
  | { type: 'resume_abandoned' };

function semanticArguments(decoded: unknown): Record<string, unknown> {
  insist(decoded && typeof decoded === 'object' && !Array.isArray(decoded), ERR_INCOMPLETE);
  const args = (decoded as Record<string, unknown>).arguments;
  insist(args && typeof args === 'object' && !Array.isArray(args), ERR_INCOMPLETE);
  return args as Record<string, unknown>;
}

export function admittedEventFromRaw(decoded: unknown): ExperimentalSemanticEvent {
  const args = semanticArguments(decoded);
  insist(
    strictV2Encode(Object.keys(args).sort()).json ===
      strictV2Encode(['approvedCapUsd', 'previewToken', 'requestId']).json &&
      typeof args.requestId === 'string' &&
      args.requestId.length > 0 &&
      typeof args.previewToken === 'string' &&
      args.previewToken.length > 0 &&
      typeof args.approvedCapUsd === 'number' &&
      Number.isFinite(args.approvedCapUsd) &&
      args.approvedCapUsd >= 0,
    ERR_INCOMPLETE,
  );
  return {
    type: 'resume_admitted',
    requestId: args.requestId,
    previewToken: args.previewToken,
    approvedCapUsd: args.approvedCapUsd,
  };
}

export function boundEventFromRaw(decoded: unknown): ExperimentalSemanticEvent {
  const args = semanticArguments(decoded);
  insist(
    strictV2Encode(Object.keys(args).sort()).json ===
      strictV2Encode(['ownerPid', 'processIdentity']).json &&
      Number.isSafeInteger(args.ownerPid) &&
      Number(args.ownerPid) > 0 &&
      typeof args.processIdentity === 'string' &&
      args.processIdentity.length > 0,
    ERR_INCOMPLETE,
  );
  return {
    type: 'resume_bound',
    ownerPid: args.ownerPid as number,
    processIdentity: args.processIdentity,
  };
}

export function abandonedEventFromRaw(decoded: unknown): ExperimentalSemanticEvent {
  insist(Object.keys(semanticArguments(decoded)).length === 0, ERR_INCOMPLETE);
  return { type: 'resume_abandoned' };
}

type PricingHistory = ReturnType<typeof collectStrictV2RawHistoryWithPricing>;

function matchingOperationIndex(raw: PricingHistory, row: Record<string, unknown>): number {
  const operations = raw.history.operations.filter(
    (operation) => operation.operation_id === row.operation_id,
  );
  insist(
    operations.length === 1 &&
      operations[0].root_id === row.root_id &&
      operations[0].generation === row.generation &&
      operations[0].kind === row.operation_type &&
      operations[0].arguments_sha256 === row.arguments_sha256 &&
      Buffer.isBuffer(operations[0].arguments_bytes) &&
      Buffer.isBuffer(row.arguments_bytes) &&
      operations[0].arguments_bytes.equals(row.arguments_bytes),
    'Invalid generation pricing journal receipt',
  );
  return raw.history.operations.indexOf(operations[0]);
}

export function validateJournalGenerationPricingEvidence(
  raw: PricingHistory,
  rootId: string,
  validate: GenerationPricingEvidenceValidator,
): GenerationPricingHistoryRecord[] {
  const markers: GenerationPricingEvidenceMarker[] = [];
  const sanitized = {
    ...raw.history,
    journal: raw.history.journal.map((row) => ({ ...row })),
    operations: raw.history.operations.map((row) => ({ ...row })),
  };
  for (const [index, row] of raw.history.journal.entries()) {
    const envelope = decodeBlob(row.arguments_bytes as Buffer, row.arguments_sha256 as string);
    insist(envelope && typeof envelope === 'object' && !Array.isArray(envelope), ERR_INCOMPLETE);
    const args = semanticArguments(envelope);
    if (!Object.hasOwn(args, 'generationPricingSha256')) continue;
    insist(
      ['launch', 'resume', 'resume_admitted'].includes(String(row.operation_type)) &&
        typeof args.generationPricingSha256 === 'string' &&
        /^[0-9a-f]{64}$/.test(args.generationPricingSha256) &&
        row.root_id === rootId &&
        Number.isSafeInteger(row.generation) &&
        Number(row.generation) > 0,
      'Invalid generation pricing marker',
    );
    const operationIndex = matchingOperationIndex(raw, row);
    markers.push({
      rootId,
      generation: Number(row.generation),
      evidenceSha256: args.generationPricingSha256,
    });
    const legacyArguments = Object.assign(Object.create(null) as Record<string, unknown>, args);
    delete legacyArguments.generationPricingSha256;
    const encoded = strictV2Encode({ ...envelope, arguments: legacyArguments });
    const argumentsBytes = Buffer.from(encoded.json);
    sanitized.journal[index].arguments_bytes = argumentsBytes;
    sanitized.journal[index].arguments_sha256 = encoded.sha256;
    sanitized.operations[operationIndex].arguments_bytes = argumentsBytes;
    sanitized.operations[operationIndex].arguments_sha256 = encoded.sha256;
  }
  checkExperimentalStrictV2GenerationEvidence(sanitized, rootId);
  return validateGenerationPricingHistory(raw, rootId, markers, validate);
}
