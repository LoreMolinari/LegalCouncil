// Test-only worker for the unregistered v1 prototype; never starts a provider request.
import Database from 'better-sqlite3';
import { createInterface } from 'node:readline';
import { createStrictActors } from '../../src/db/strict-actors.js';
import { callDrained } from '../../src/engine/strict-worker-transport.js';

const db = new Database(process.argv[2], { timeout: 0 });
db.pragma('foreign_keys = ON');
db.pragma('synchronous = FULL');
const store = createStrictActors(db, { validate: () => true });
const write = (revision: number) => ({
  lease: { rootId: 'root', epoch: 1 },
  childId: 'child',
  expectedRevision: revision,
});
const lines = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
const report = (event: string) => console.log(event);

async function main(): Promise<void> {
  for await (const command of { [Symbol.asyncIterator]: () => lines }) {
    try {
      if (command === 'dispatch' || command === 'drain') {
        store.dispatchActor(write(1), 0, 'handshake-call');
        report('dispatched');
        if (command === 'drain') {
          const result = await callDrained(
            {
              callOnce: async () => ({
                content: 'answer',
                isAiGenerated: true,
                costComplete: true,
              }),
              drain: async () => {
                report('draining');
                const release = await lines.next();
                if (release.value !== 'release') throw new Error('Expected release');
              },
            },
            { role: 'judge', tier: 1, prompt: 'test' },
          );
          store.actorSucceeded(
            write(2),
            0,
            'handshake-call',
            { content: result.content, actType: 'oral', isAiGenerated: result.isAiGenerated },
            {
              id: 'handshake-call',
              runId: 'child',
              provider: 'openai',
              model: 'model',
              costUsd: 0.5,
            },
            true,
          );
          report('committed');
        }
      } else if (command === 'exit') {
        break;
      } else {
        throw new Error('Unknown command');
      }
    } catch (error) {
      report(`error:${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

main()
  .finally(() => db.close())
  .catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  });
