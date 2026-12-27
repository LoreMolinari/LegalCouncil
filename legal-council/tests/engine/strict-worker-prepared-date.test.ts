import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { AgentCallParams } from '../../src/engine/providers/types.js';
import type { StrictPreparedRequest } from '../../src/engine/strict-worker-contract.js';
import { prepareStrictWorkerRequest } from '../../src/engine/strict-worker-prepared.js';

const body = '{"message":"exact"}';
const identity = {
  body,
  bodySha256: createHash('sha256').update(body).digest('hex'),
  requestBytes: Buffer.byteLength(body),
};
const params = {} as AgentCallParams;
const inputBound = { tokensPerByte: 1, framingTokens: 0 };

function prepare(request: Readonly<StrictPreparedRequest>) {
  return prepareStrictWorkerRequest(
    {
      prepare: () => request,
      callPrepared: async () => ({ content: '', isAiGenerated: true, costComplete: true }),
      drain: async () => {},
    },
    inputBound,
    params,
  );
}

describe('prepared worker pricing date', () => {
  it.each([
    {
      cost: { costUpperBoundUsd: 0.5 },
      version: 'strict-dispatch-bound',
      amount: { costUpperBoundUsd: 0.5 },
    },
    {
      cost: { costUpperBoundUsd: null, proxyCostEstimateUsd: 0.25 },
      version: 'strict-dispatch-proxy-estimate',
      amount: { proxyCostEstimateUsd: 0.25 },
    },
  ])('forwards dated and legacy $version requests', ({ cost, version, amount }) => {
    const dated = Object.freeze({ ...identity, ...cost, date: '2024-02-29' });
    expect(prepare(dated)).toEqual({
      prepared: dated,
      bound: {
        version: `${version}-v2`,
        bodySha256: identity.bodySha256,
        requestBytes: identity.requestBytes,
        ...amount,
        pricingDate: dated.date,
      },
    });
    const legacy = Object.freeze({ ...identity, ...cost });
    expect(prepare(legacy)).toEqual({
      prepared: legacy,
      bound: {
        version: `${version}-v1`,
        bodySha256: identity.bodySha256,
        requestBytes: identity.requestBytes,
        ...amount,
      },
    });
  });

  it.each(['2023-02-29', '2024-04-31', '2024-2-09', '2024-02-29T00:00:00Z', ''])(
    'rejects invalid UTC pricing day %s',
    (date) => {
      expect(() => prepare(Object.freeze({ ...identity, costUpperBoundUsd: 0.5, date }))).toThrow(
        'Invalid prepared request',
      );
    },
  );

  it('does not prepare or create a bound for an unbounded legacy transport', () => {
    const transport = {
      callOnce: async () => ({ content: '', isAiGenerated: true, costComplete: true }),
      drain: async () => {},
    };
    expect(prepareStrictWorkerRequest(transport, undefined, params)).toEqual({
      prepared: undefined,
      bound: undefined,
    });
  });
});
