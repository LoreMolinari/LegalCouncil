import type { Sentenza } from '../types/engine.js';
import { canonicalJson } from './strict-v2-canonical.js';

export type RawOutcomeRow = {
  id: string;
  run_id: string;
  procedure_id: string;
  fatti: string;
  diritto: string;
  motivazione: string;
  dispositivo: string;
  normalized_outcome: string;
  penal_outcome_json: string | null;
  total_spend_usd: number | null;
  generated_at: string;
};

type OutcomeParts = Pick<Sentenza, 'penal_part' | 'civil_part'>;

function part(value: unknown, textKey: 'dispositivo' | 'statuizioni'): void {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).sort().join(',') !== [textKey, 'normalized'].sort().join(',') ||
    typeof (value as Record<string, unknown>).normalized !== 'string' ||
    typeof (value as Record<string, unknown>)[textKey] !== 'string'
  )
    throw new Error('Invalid strict v2 outcome part');
  canonicalJson(value);
}

export function encodeStrictV2OutcomeParts(sentenza: OutcomeParts): string | null {
  const hasPenal = Object.hasOwn(sentenza, 'penal_part');
  const hasCivil = Object.hasOwn(sentenza, 'civil_part');
  if (!hasPenal && !hasCivil) return null;
  if (hasPenal) part(sentenza.penal_part, 'dispositivo');
  if (hasCivil) part(sentenza.civil_part, 'statuizioni');
  const payload = {
    ...(hasPenal ? sentenza.penal_part : {}),
    ...(hasCivil ? { strict_v2_civil_part: sentenza.civil_part } : {}),
  };
  return canonicalJson(payload);
}

function decodeParts(json: string): OutcomeParts {
  const value: unknown = JSON.parse(json);
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Invalid strict v2 outcome payload');
  const payload = value as Record<string, unknown>;
  const hasPenal = Object.hasOwn(payload, 'normalized') || Object.hasOwn(payload, 'dispositivo');
  const hasCivil = Object.hasOwn(payload, 'strict_v2_civil_part');
  const expected = [
    ...(hasPenal ? ['normalized', 'dispositivo'] : []),
    ...(hasCivil ? ['strict_v2_civil_part'] : []),
  ];
  if (!expected.length || Object.keys(payload).sort().join(',') !== expected.sort().join(','))
    throw new Error('Invalid strict v2 outcome payload');
  const result: OutcomeParts = {};
  if (hasPenal) {
    const penal = { normalized: payload.normalized, dispositivo: payload.dispositivo };
    part(penal, 'dispositivo');
    result.penal_part = penal as Sentenza['penal_part'];
  }
  if (hasCivil) {
    part(payload.strict_v2_civil_part, 'statuizioni');
    result.civil_part = payload.strict_v2_civil_part as Sentenza['civil_part'];
  }
  if (hasCivil && encodeStrictV2OutcomeParts(result) !== json)
    throw new Error('Noncanonical strict v2 outcome payload');
  return result;
}

/** Diagnostic projection only; full raw outcome validation is still required for admission. */
export function buildStrictV2Outcomes(raw: RawOutcomeRow[]): Sentenza[] {
  return raw.map((o) => {
    const entry: Sentenza = {
      run_id: o.run_id,
      procedure_id: o.procedure_id,
      fatti: o.fatti,
      diritto: o.diritto,
      motivazione: o.motivazione,
      dispositivo: o.dispositivo,
      normalized_outcome: o.normalized_outcome,
      labelled_simulata: true,
    };
    if (o.penal_outcome_json !== null) Object.assign(entry, decodeParts(o.penal_outcome_json));
    return entry;
  });
}
