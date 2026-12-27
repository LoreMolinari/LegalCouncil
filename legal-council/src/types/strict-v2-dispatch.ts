interface StrictV2DirectDispatchBoundV1 {
  version: 'strict-dispatch-bound-v1';
  bodySha256: string;
  requestBytes: number;
  costUpperBoundUsd: number;
}

interface StrictV2DirectDispatchBoundV2 extends Omit<StrictV2DirectDispatchBoundV1, 'version'> {
  version: 'strict-dispatch-bound-v2';
  pricingDate: string;
}

type StrictV2DirectDispatchBound = StrictV2DirectDispatchBoundV1 | StrictV2DirectDispatchBoundV2;

interface StrictV2ProxyDispatchEstimateV1 {
  version: 'strict-dispatch-proxy-estimate-v1';
  bodySha256: string;
  requestBytes: number;
  proxyCostEstimateUsd: number;
}

interface StrictV2ProxyDispatchEstimateV2 extends Omit<StrictV2ProxyDispatchEstimateV1, 'version'> {
  version: 'strict-dispatch-proxy-estimate-v2';
  pricingDate: string;
}

type StrictV2ProxyDispatchEstimate =
  StrictV2ProxyDispatchEstimateV1 | StrictV2ProxyDispatchEstimateV2;

export type StrictV2DispatchBound = StrictV2DirectDispatchBound | StrictV2ProxyDispatchEstimate;

function validPricingDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const time = Date.parse(`${value}T00:00:00.000Z`);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value;
}

export function validStrictV2DirectDispatchBound(
  value: unknown,
): value is StrictV2DirectDispatchBound {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const bound = value as StrictV2DirectDispatchBound;
  return (
    ((bound.version === 'strict-dispatch-bound-v1' &&
      Object.keys(bound).sort().join(',') ===
        'bodySha256,costUpperBoundUsd,requestBytes,version') ||
      (bound.version === 'strict-dispatch-bound-v2' &&
        Object.keys(bound).sort().join(',') ===
          'bodySha256,costUpperBoundUsd,pricingDate,requestBytes,version' &&
        validPricingDate(bound.pricingDate))) &&
    typeof bound.bodySha256 === 'string' &&
    /^[0-9a-f]{64}$/.test(bound.bodySha256) &&
    Number.isSafeInteger(bound.requestBytes) &&
    bound.requestBytes > 0 &&
    bound.requestBytes <= 16 * 1024 * 1024 &&
    typeof bound.costUpperBoundUsd === 'number' &&
    Number.isFinite(bound.costUpperBoundUsd) &&
    bound.costUpperBoundUsd >= 0
  );
}

export function validStrictV2ProxyDispatchEstimate(
  value: unknown,
): value is StrictV2ProxyDispatchEstimate {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const estimate = value as StrictV2ProxyDispatchEstimate;
  return (
    ((estimate.version === 'strict-dispatch-proxy-estimate-v1' &&
      Object.keys(estimate).sort().join(',') ===
        'bodySha256,proxyCostEstimateUsd,requestBytes,version') ||
      (estimate.version === 'strict-dispatch-proxy-estimate-v2' &&
        Object.keys(estimate).sort().join(',') ===
          'bodySha256,pricingDate,proxyCostEstimateUsd,requestBytes,version' &&
        validPricingDate(estimate.pricingDate))) &&
    typeof estimate.bodySha256 === 'string' &&
    /^[0-9a-f]{64}$/.test(estimate.bodySha256) &&
    Number.isSafeInteger(estimate.requestBytes) &&
    estimate.requestBytes > 0 &&
    estimate.requestBytes <= 16 * 1024 * 1024 &&
    typeof estimate.proxyCostEstimateUsd === 'number' &&
    Number.isFinite(estimate.proxyCostEstimateUsd) &&
    estimate.proxyCostEstimateUsd >= 0
  );
}

export function validStrictV2DispatchBound(value: unknown): value is StrictV2DispatchBound {
  return validStrictV2DirectDispatchBound(value) || validStrictV2ProxyDispatchEstimate(value);
}

export function strictV2DispatchAmount(bound: Readonly<StrictV2DispatchBound>): number {
  return bound.version === 'strict-dispatch-bound-v1' ||
    bound.version === 'strict-dispatch-bound-v2'
    ? bound.costUpperBoundUsd
    : bound.proxyCostEstimateUsd;
}
