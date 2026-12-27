import { describe, expect, it } from 'vitest';
import { readStrictV2CallIdentity } from '../../src/db/strict-v2-call-identity.js';

describe('strict v2 call identity evidence', () => {
  const receipt = { actor_index: 0, call_id: 'call' };
  it('requires identity in the event and checks every duplicate', () => {
    expect(
      readStrictV2CallIdentity({ actorIndex: 0, callId: 'call' }, receipt, 'dispatch'),
    ).toEqual({ actorIndex: 0, callId: 'call' });
    for (const args of [
      {},
      { actorIndex: 1, callId: 'call' },
      { actorIndex: 0, callId: 'other' },
      { actorIndex: 0, actor_index: 1, callId: 'call' },
      { actorIndex: 0, callId: 'call', call_id: 'other' },
    ])
      expect(() => readStrictV2CallIdentity(args, receipt, 'dispatch')).toThrow(/identity/);
  });
});
