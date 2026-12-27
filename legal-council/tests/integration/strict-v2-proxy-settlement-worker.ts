import { strictV2Write } from '../../src/db/strict-v2-connection.js';
import { publishStrictV2Drain } from '../../src/db/strict-v2-drain.js';
import { createStrictV2InitialHistory } from '../../src/db/strict-v2-journal.js';
import {
  advanceTurn,
  completeTurn,
  createMachineState,
  turnKey,
} from '../../src/engine/state-machine.js';
import { freezeStrictV2ProxyPricing } from '../../src/engine/strict-v2-pricing.js';
import { historicalStrictV2ProxyRates } from '../../src/engine/strict-v2-proxy-pricing-history.js';
import { save } from '../../src/engine/strict-worker-state.js';
import { openStrictTurn } from '../../src/engine/strict-worker-turn.js';
import { strictSentenza } from '../../src/engine/strict-worker-sentenza.js';
import { createStrictV2WorkerStore } from '../../src/services/strict-v2-experimental.js';
import { strictV2InitialFixture } from '../db/strict-v2-accepted-fixture.js';

const [path, mode = 'complete'] = process.argv.slice(2);
if (!path) throw new Error('Missing database path');
const clock = Date;
globalThis.Date = class extends clock {
  constructor(...args: [] | [string | number]) {
    super(args.length ? args[0] : '2026-11-15T12:00:00Z');
  }
  static now() {
    return new clock('2026-11-15T12:00:00Z').getTime();
  }
} as DateConstructor;
const { db, input } = strictV2InitialFixture(path);
const policy = freezeStrictV2ProxyPricing({
  provider: 'litellm',
  model: 'proxy-alias',
  validFrom: '2026-11-15',
  validThrough: '2026-11-15',
  maxInputTokens: 1000,
  maxOutputTokens: 100,
  cacheMode: 'included-in-input-no-storage',
});
if (!policy.ok) throw new Error(policy.reason);
const rates = historicalStrictV2ProxyRates(policy.value);
if (!rates) throw new Error('Missing historical proxy pricing');
const pricing = {
  version: 'token-v1' as const,
  ...rates,
  policy: { ...policy.value },
};
input.snapshot.pricing = pricing;
input.snapshot.run.pricing = pricing;
input.snapshot.run.root.started_at = '2026-11-15T00:00:00Z';
input.snapshot.run.children[0].started_at = '2026-11-15T00:00:00Z';
input.snapshot.run.provider.provider = 'litellm';
input.snapshot.run.provider.model = 'proxy-alias';
strictV2Write(db, () => createStrictV2InitialHistory(db, input));
const owner = { pid: process.pid, processIdentity: 'test-process', handshakeId: 'nonce' };
const { writes } = createStrictV2WorkerStore(
  {
    db,
    generation: 1,
    processIdentity: owner.processIdentity,
    handshakeNonceId: owner.handshakeId,
  },
  { engineRevision: 'strict-worker-v1', pricingVersion: 'token-v1', credentialScope: 'account:1' },
  owner,
);
const machine = createMachineState(
  input.snapshot.run.procedure,
  input.snapshot.run.root.profile,
  [],
);
machine.status = 'running';
const turn = advanceTurn(machine);
if (!turn) throw new Error('Missing turn');
const write = (expectedRevision: number) => ({
  lease: { rootId: 'root', epoch: 1 },
  childId: 'child',
  expectedRevision,
});
writes.openTurn(
  owner,
  write(1),
  save(machine, 1),
  openStrictTurn(turn, () => 1),
);
writes.dispatchActor(owner, write(2), 0, 'call', {
  version: 'strict-dispatch-proxy-estimate-v1',
  bodySha256: 'a'.repeat(64),
  requestBytes: 123,
  proxyCostEstimateUsd: 0.001,
});
if (mode === 'failed') {
  writes.actorFailed(owner, write(3), 0, 'call', 'unknown charge', null);
} else if (mode !== 'unresolved') {
  let rejected = false;
  try {
    writes.actorSucceeded(
      owner,
      write(3),
      0,
      'call',
      { content: 'answer', actType: 'written', isAiGenerated: true },
      {
        id: 'call',
        runId: 'child',
        provider: 'litellm',
        model: 'proxy-alias',
        inputTokens: mode === 'excess-input' ? 1001 : 10,
        outputTokens: mode === 'excess-output' ? 101 : 5,
        costUsd:
          mode === 'underpriced'
            ? 0.0001
            : mode === 'exact-estimate'
              ? (10 * rates.inputUsdPerMillion + 5 * rates.outputUsdPerMillion) / 1_000_000
              : 0.01,
      },
      mode !== 'incomplete',
    );
  } catch (error) {
    if (!['incomplete', 'underpriced', 'excess-input', 'excess-output'].includes(mode)) throw error;
    rejected = true;
  }
  if (['incomplete', 'underpriced', 'excess-input', 'excess-output'].includes(mode) && !rejected)
    throw new Error('Expected actor success rejection');
  if (!rejected) {
    completeTurn(
      machine,
      turn.phase.id,
      turnKey(turn.turn.act, turn.roundIndex ?? undefined),
      'answer',
    );
    writes.checkpointTurn(owner, write(4), save(machine, 1));
    if (advanceTurn(machine) !== null) throw new Error('Unexpected extra turn');
    if (mode !== 'nonterminal')
      writes.finishChild(owner, write(5), save(machine, 1), {
        status: 'completed',
        sentenza: strictSentenza(machine, 'child'),
      });
  }
}
if (mode !== 'undrained')
  publishStrictV2Drain(
    db,
    {
      rootId: 'root',
      generation: 1,
      workerPid: process.pid,
      processIdentity: owner.processIdentity,
      handshakeNonceId: owner.handshakeId,
      transportDrained: true,
    },
    () => {},
  );
db.close();
