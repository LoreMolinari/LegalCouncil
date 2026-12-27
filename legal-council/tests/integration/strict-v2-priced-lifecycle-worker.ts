import Database from 'better-sqlite3';
import { prepareStrictV2Writer } from '../../src/db/strict-v2-connection.js';
import { adaptExperimentalPersistedGenerationPricing } from '../../src/services/strict-v2-experimental-pricing.js';
import { acquireStrictV2PrespawnHandoff } from '../../src/services/strict-v2-prespawn-handoff.js';
import { runExperimentalGenerationPricedOwnedConfiguredLifecycle } from '../../src/services/strict-v2-owned-configured-lifecycle.js';
import { acknowledgeStrictV2PrespawnBinding } from '../../src/services/strict-v2-prespawn-acknowledgement.js';
import { receiveStrictV2PrespawnCapability } from '../../src/services/strict-v2-prespawn-ipc.js';
import { waitStrictV2PrespawnStart } from '../../src/services/strict-v2-prespawn-start.js';
import { strictV2ReadyMessage } from '../../src/services/strict-v2-startup-protocol.js';

type Startup = { databasePath: string; credentialScope: string };

function send(message: object): Promise<void> {
  return new Promise((resolve, reject) => {
    if (!process.send || !process.connected) return reject(new Error('Missing parent channel'));
    process.send(message, (error) => (error ? reject(error) : resolve()));
  });
}

async function main() {
  const startupPromise = new Promise<Startup>((resolve, reject) => {
    process.once('message', (message) => resolve(message as Startup));
    process.once('disconnect', () => reject(new Error('Parent disconnected')));
  });
  await send(strictV2ReadyMessage('startup-ready', process.pid));
  const startup = await startupPromise;
  const db = new Database(startup.databasePath, { fileMustExist: true });
  try {
    prepareStrictV2Writer(db);
    const binding = { rootId: 'root', generation: 2 };
    await send(strictV2ReadyMessage('handshake-ready', process.pid));
    const handoff = await acquireStrictV2PrespawnHandoff(db, binding);
    const capability = await receiveStrictV2PrespawnCapability(binding);
    const { handshakeNonceId } = handoff.bindPrespawn(capability);
    const { pid, processIdentity } = handoff.evidence;
    const owner = { pid, processIdentity, handshakeId: handshakeNonceId };
    const gate = waitStrictV2PrespawnStart(handoff.evidence, handoff.assertHeld, 5000);
    try {
      const result = await runExperimentalGenerationPricedOwnedConfiguredLifecycle(
        db,
        {
          ...binding,
          owner,
          handoff: {
            ...handoff,
            assertHeld: gate.assertValid,
            releaseAfterDrain() {
              gate.assertValid();
              handoff.releaseAfterDrain();
            },
          },
          reserve() {
            handoff.assertHeld();
            adaptExperimentalPersistedGenerationPricing(db, binding.rootId, {
              engineRevision: 'strict-worker-v1',
              pricingVersion: 'token-v1',
              credentialScope: startup.credentialScope,
            });
            handoff.assertHeld();
          },
        },
        startup.credentialScope,
        { tokensPerByte: 1, framingTokens: 100 },
        new AbortController().signal,
        async () => {
          await acknowledgeStrictV2PrespawnBinding(handoff.evidence, handoff.assertHeld);
          await gate.ready;
          gate.assertValid();
        },
        gate.stopRequested,
        handoff.assertHeld,
      );
      if (result.status !== 'completed') throw new Error(`Worker ${result.status}`);
    } finally {
      gate.close();
    }
  } finally {
    db.close();
  }
}

void main()
  .catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => {
    if (process.connected) process.disconnect();
  });
