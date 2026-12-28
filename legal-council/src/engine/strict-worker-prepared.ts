import { createHash } from 'node:crypto';
import type { AgentCallParams } from './providers/types.js';
import type {
  StrictBoundTransport,
  StrictPreparedRequest,
  StrictPreparedTransport,
  StrictWorkerOptions,
} from './strict-worker-contract.js';
import {
  validStrictV2DispatchBound,
  type StrictV2DispatchBound,
} from '../types/strict-v2-dispatch.js';
import type { ChildCheckpoint } from '../types/run-store.js';
import { PricingDayChanged } from '../types/pricing-day.js';
import { Failure, check, validateCapRefusalCheckpoint } from './strict-worker-state.js';
import { callDrained, callPreparedDrained } from './strict-worker-transport.js';

export function callStrictWorkerRequest(
  transport: ReturnType<StrictWorkerOptions['trusted']['bind']>,
  prepared: Readonly<StrictPreparedRequest> | undefined,
  params: AgentCallParams,
) {
  return prepared
    ? callPreparedDrained(transport as StrictPreparedTransport, prepared)
    : callDrained(transport as StrictBoundTransport, params);
}

export function prepareStrictWorkerRequest(
  transport: ReturnType<StrictWorkerOptions['trusted']['bind']>,
  boundedDispatch: StrictWorkerOptions['boundedDispatch'],
  params: AgentCallParams,
) {
  const prepareRequest = (transport as StrictPreparedTransport).prepare;
  const prepared = boundedDispatch
    ? prepareRequest.call(transport, params, boundedDispatch)
    : undefined;
  const bound =
    prepared &&
    (prepared.costUpperBoundUsd === null
      ? {
          version: 'strict-dispatch-proxy-estimate-v1' as const,
          bodySha256: prepared.bodySha256,
          requestBytes: prepared.requestBytes,
          proxyCostEstimateUsd: prepared.proxyCostEstimateUsd,
          ...(prepared.date === undefined
            ? {}
            : {
                version: 'strict-dispatch-proxy-estimate-v2' as const,
                pricingDate: prepared.date,
              }),
        }
      : {
          version: 'strict-dispatch-bound-v1' as const,
          bodySha256: prepared.bodySha256,
          requestBytes: prepared.requestBytes,
          costUpperBoundUsd: prepared.costUpperBoundUsd,
          ...(prepared.date === undefined
            ? {}
            : { version: 'strict-dispatch-bound-v2' as const, pricingDate: prepared.date }),
        });
  if (prepared)
    check(
      Object.isFrozen(prepared) &&
        typeof prepared.body === 'string' &&
        validStrictV2DispatchBound(bound) &&
        Buffer.byteLength(prepared.body, 'utf8') === bound.requestBytes &&
        createHash('sha256').update(prepared.body, 'utf8').digest('hex') === bound.bodySha256,
      'Invalid prepared request',
    );
  return { prepared, bound: bound as StrictV2DispatchBound | undefined };
}

/**
 * Runs a prepare-and-dispatch step, and runs it once more when the pricing day ended in between:
 * the store rolled that dispatch back before anything was sent, so the request is priced again
 * for the new day, which also checks that the pricing window still covers it.
 */
export function withPricingDayRetry<T>(step: () => T): T {
  try {
    return step();
  } catch (error) {
    if (!(error instanceof PricingDayChanged)) throw error;
    return step();
  }
}

/** A dispatch the durable cap refused; carries the refusal checkpoint. */
export class CapRefused extends Error {
  constructor(readonly checkpoint: ChildCheckpoint) {
    super('Dispatch refused at the cap');
  }
}

/** The checkpoint after a created dispatch; throws CapRefused or a Failure otherwise. */
export function acceptStrictDispatch(
  current: ChildCheckpoint,
  dispatched: ReturnType<StrictWorkerOptions['writes']['dispatchActor']>,
): ChildCheckpoint {
  if (
    dispatched &&
    typeof dispatched === 'object' &&
    dispatched.kind === 'cap_refused' &&
    Object.keys(dispatched).length === 2 &&
    dispatched.checkpoint
  ) {
    validateCapRefusalCheckpoint(current, dispatched.checkpoint);
    throw new CapRefused(dispatched.checkpoint);
  }
  if (
    dispatched &&
    typeof dispatched === 'object' &&
    dispatched.kind === 'cap_refused' &&
    Object.keys(dispatched).length === 1
  )
    throw new Failure('error', 'Dispatch refused without durable cap evidence');
  if (!dispatched || dispatched.kind !== 'created' || !dispatched.checkpoint)
    throw new Failure('uncertain', 'Dispatch replay cannot authorize sending');
  return dispatched.checkpoint;
}
