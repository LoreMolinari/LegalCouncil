import type { StrictV2Event, StrictV2ReplayState } from '../types/strict-v2-history.js';
import { strictV2Encode } from '../types/strict-v2-canonical.js';
import type { StrictV2EventPricingContext } from './strict-validator-v2-replay.js';

const keys: Record<StrictV2Event['type'], string[]> = {
  launch: ['type', 'snapshotSha256', 'ownerPid', 'processIdentity'],
  open: ['type', 'childId', 'preRevision', 'checkpointSha256'],
  dispatch: ['type', 'childId', 'preRevision', 'actorIndex', 'callId', 'checkpointSha256'],
  success: [
    'type',
    'childId',
    'preRevision',
    'actorIndex',
    'callId',
    'result',
    'cost',
    'transcript',
    'checkpointSha256',
  ],
  failure: [
    'type',
    'childId',
    'preRevision',
    'actorIndex',
    'callId',
    'error',
    'cost',
    'checkpointSha256',
  ],
  retire: ['type', 'childId', 'preRevision', 'checkpointSha256'],
  cap_refusal: ['type', 'childId', 'preRevision', 'actorIndex', 'bound', 'checkpointSha256'],
  finish: ['type', 'childId', 'preRevision', 'status', 'checkpointSha256'],
  drain: ['type', 'ownerPid', 'processIdentity', 'state'],
  error: ['type'],
};

export function verifyStrictV2EventShape(
  state: StrictV2ReplayState,
  event: StrictV2Event,
  generation: number,
  pricing?: StrictV2EventPricingContext,
): void {
  if (
    pricing &&
    (pricing.context.rootId !== state.snapshot.run.root.id ||
      pricing.context.generation !== generation ||
      pricing.context.provider !== state.snapshot.run.provider.provider ||
      pricing.context.model !== state.snapshot.run.provider.model)
  )
    throw new Error('Invalid transition');
  if (
    !event ||
    !Object.hasOwn(keys, event.type) ||
    strictV2Encode(Object.keys(event).sort()).json !==
      strictV2Encode(
        (event.type === 'dispatch' && Object.hasOwn(event, 'bound')
          ? [...keys.dispatch, 'bound']
          : keys[event.type]
        ).sort(),
      ).json
  )
    throw new Error('Invalid transition');
}
