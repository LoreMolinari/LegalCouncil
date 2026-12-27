import { describe, expect, expectTypeOf, it } from 'vitest';
import { strictV2Encode } from '../../src/types/strict-v2-canonical.js';
import {
  strictV2DispatchAmount,
  validStrictV2DirectDispatchBound,
  validStrictV2DispatchBound,
  validStrictV2ProxyDispatchEstimate,
} from '../../src/types/strict-v2-dispatch.js';
import type { StrictV2DispatchBound } from '../../src/types/strict-v2-dispatch.js';

const direct = {
  version: 'strict-dispatch-bound-v1' as const,
  bodySha256: 'a'.repeat(64),
  requestBytes: 12,
  costUpperBoundUsd: 1,
};
const proxy = {
  version: 'strict-dispatch-proxy-estimate-v1' as const,
  bodySha256: 'a'.repeat(64),
  requestBytes: 12,
  proxyCostEstimateUsd: 2,
};
const directV2 = {
  ...direct,
  version: 'strict-dispatch-bound-v2' as const,
  pricingDate: '2024-02-29',
};
const proxyV2 = {
  ...proxy,
  version: 'strict-dispatch-proxy-estimate-v2' as const,
  pricingDate: '2024-02-29',
};

describe('strict v2 dispatch bounds', () => {
  it('preserves legacy validation and canonical hashes', () => {
    expect(validStrictV2DirectDispatchBound(direct)).toBe(true);
    expect(validStrictV2ProxyDispatchEstimate(proxy)).toBe(true);
    expect(validStrictV2DispatchBound({ ...direct, pricingDate: '2024-02-29' })).toBe(false);
    expect(validStrictV2DispatchBound({ ...proxy, pricingDate: '2024-02-29' })).toBe(false);
    expect(strictV2Encode(direct).sha256).toBe(
      '0856abc40b09a3e0995045a80ae4f8f05258a6b8b140d8bb3d468bd45b5650fa',
    );
    expect(strictV2Encode(proxy).sha256).toBe(
      'bc7b77622c870e89f86adec5388f7c43942a93b84ff763ed1912db73cdd4828c',
    );
  });

  it('accepts and narrows both versions by kind', () => {
    for (const bound of [direct, directV2]) {
      expect(validStrictV2DirectDispatchBound(bound)).toBe(true);
      expect(validStrictV2ProxyDispatchEstimate(bound)).toBe(false);
      expect(validStrictV2DispatchBound(bound)).toBe(true);
      expect(strictV2DispatchAmount(bound)).toBe(1);
    }
    for (const bound of [proxy, proxyV2]) {
      expect(validStrictV2ProxyDispatchEstimate(bound)).toBe(true);
      expect(validStrictV2DirectDispatchBound(bound)).toBe(false);
      expect(validStrictV2DispatchBound(bound)).toBe(true);
      expect(strictV2DispatchAmount(bound)).toBe(2);
    }
    const value: unknown = directV2;
    if (validStrictV2DirectDispatchBound(value)) {
      expectTypeOf(value).toEqualTypeOf<
        Extract<StrictV2DispatchBound, { costUpperBoundUsd: number }>
      >();
    }
    if (validStrictV2ProxyDispatchEstimate(value)) {
      expectTypeOf(value).toEqualTypeOf<
        Extract<StrictV2DispatchBound, { proxyCostEstimateUsd: number }>
      >();
    }
  });

  it('requires an exact valid UTC calendar day for v2', () => {
    for (const pricingDate of [
      undefined,
      null,
      20240229,
      '',
      '2023-02-29',
      '2024-02-30',
      '2024-13-01',
      '2024-00-01',
      '2024-01-00',
      '2024-2-29',
      '2024-02-29T00:00:00Z',
      '2024-02-29Z',
    ]) {
      expect(validStrictV2DispatchBound({ ...directV2, pricingDate })).toBe(false);
      expect(validStrictV2DispatchBound({ ...proxyV2, pricingDate })).toBe(false);
    }
    for (const pricingDate of ['0000-01-01', '2000-02-29', '9999-12-31']) {
      expect(validStrictV2DispatchBound({ ...directV2, pricingDate })).toBe(true);
      expect(validStrictV2DispatchBound({ ...proxyV2, pricingDate })).toBe(true);
    }
    expect(validStrictV2DispatchBound({ ...directV2, extra: true })).toBe(false);
    expect(validStrictV2DispatchBound({ ...proxyV2, extra: true })).toBe(false);
    const { pricingDate: directDate, ...withoutDirectDate } = directV2;
    const { pricingDate: proxyDate, ...withoutProxyDate } = proxyV2;
    expect(directDate).toBe(proxyDate);
    expect(validStrictV2DispatchBound(withoutDirectDate)).toBe(false);
    expect(validStrictV2DispatchBound(withoutProxyDate)).toBe(false);
  });

  it('retains shared hash, byte-count and amount constraints', () => {
    for (const bound of [direct, directV2, proxy, proxyV2]) {
      for (const bodySha256 of ['bad', 'A'.repeat(64), 'a'.repeat(63)]) {
        expect(validStrictV2DispatchBound({ ...bound, bodySha256 })).toBe(false);
      }
      for (const requestBytes of [0, -1, 1.5, 16 * 1024 * 1024 + 1, Infinity]) {
        expect(validStrictV2DispatchBound({ ...bound, requestBytes })).toBe(false);
      }
      expect(validStrictV2DispatchBound({ ...bound, requestBytes: 16 * 1024 * 1024 })).toBe(true);
      const amountKey = 'costUpperBoundUsd' in bound ? 'costUpperBoundUsd' : 'proxyCostEstimateUsd';
      for (const amount of [-1, NaN, Infinity, '1', null]) {
        expect(validStrictV2DispatchBound({ ...bound, [amountKey]: amount })).toBe(false);
      }
      expect(validStrictV2DispatchBound({ ...bound, [amountKey]: 0 })).toBe(true);
    }
    for (const value of [null, undefined, [], 'bound', 1]) {
      expect(validStrictV2DispatchBound(value)).toBe(false);
    }
  });

  it('includes the pricing day in v2 canonical hashes', () => {
    for (const bound of [directV2, proxyV2]) {
      expect(strictV2Encode(bound).sha256).not.toBe(
        strictV2Encode({ ...bound, pricingDate: '2024-03-01' }).sha256,
      );
    }
  });
});
