import { describe, expect, it } from 'vitest';
import {
  buildStrictV2Outcomes,
  encodeStrictV2OutcomeParts,
  type RawOutcomeRow,
} from '../../src/db/strict-v2-outcome-projection.js';

const row: RawOutcomeRow = {
  id: 'child',
  run_id: 'child',
  procedure_id: 'p',
  fatti: '',
  diritto: '',
  motivazione: '',
  dispositivo: '',
  normalized_outcome: 'partial',
  penal_outcome_json: null,
  total_spend_usd: 0,
  generated_at: 'now',
};

describe('strict v2 outcome parts', () => {
  it('reads legacy penal JSON with arbitrary key order and preserves empty strings', () => {
    const [outcome] = buildStrictV2Outcomes([
      { ...row, penal_outcome_json: '{"normalized":"","dispositivo":""}' },
    ]);
    expect(outcome.penal_part).toEqual({ normalized: '', dispositivo: '' });
    expect(outcome.civil_part).toBeUndefined();
  });

  it('keeps old readers supplied with the original penal fields', () => {
    const penal = { normalized: 'one', dispositivo: 'two' };
    const civil = { normalized: 'three', statuizioni: 'four' };
    const encoded = encodeStrictV2OutcomeParts({ penal_part: penal, civil_part: civil });
    expect(JSON.parse(encoded!)).toMatchObject(penal);
    expect(buildStrictV2Outcomes([{ ...row, penal_outcome_json: encoded }])[0]).toMatchObject({
      penal_part: penal,
      civil_part: civil,
    });
  });

  it.each([
    '',
    'null',
    '[]',
    '{}',
    '{"normalized":"x"}',
    '{"dispositivo":"x"}',
    '{"normalized":"x","dispositivo":null}',
    '{"normalized":"x","dispositivo":"x","statuizioni":"x"}',
    '{"normalized":"x","dispositivo":"x","extra":true}',
    '{"strict_v2_civil_part":{"normalized":"x"}}',
    '{"strict_v2_civil_part":{"normalized":"x","statuizioni":"x","extra":true}}',
    '{"strict_v2_civil_part":{"normalized":"x","normalized":"y","statuizioni":"x"}}',
  ])('rejects invalid or ambiguous JSON %s', (json) => {
    expect(() => buildStrictV2Outcomes([{ ...row, penal_outcome_json: json }])).toThrow();
  });
});
