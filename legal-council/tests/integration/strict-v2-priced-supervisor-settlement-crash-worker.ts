import { readFileSync, writeSync } from 'node:fs';
import Database from 'better-sqlite3';
import { prepareStrictV2Writer } from '../../src/db/strict-v2-connection.js';
import { superviseExperimentalPricedStrictV2PrespawnConfigured } from '../../src/services/strict-v2-prespawn-priced-supervisor.js';

const [path, inputPath] = process.argv.slice(2);
if (!path || !inputPath) throw new Error('Expected database and admission paths');
const input = JSON.parse(readFileSync(inputPath, 'utf8')) as {
  capability: string;
  credentialScope: string;
};
const db = new Database(path, { fileMustExist: true });
prepareStrictV2Writer(db);
db.function('priced_settlement_barrier', () => {
  writeSync(1, 'settlement-root-written\n');
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
  return 0;
});
db.exec(`CREATE TEMP TRIGGER priced_settlement_barrier AFTER UPDATE OF status ON main.runs
  WHEN NEW.id = 'root' AND NEW.status = 'completed'
  BEGIN SELECT priced_settlement_barrier(); END`);

try {
  const control = superviseExperimentalPricedStrictV2PrespawnConfigured(
    db,
    { rootId: 'root', generation: 2 },
    input.capability,
    input.credentialScope,
    { tokensPerByte: 1, framingTokens: 100 },
    10000,
  );
  const identity = await control.ready;
  writeSync(1, `ready ${identity.pid}\n`);
  const result = await control.done;
  writeSync(1, `unexpected outcome ${JSON.stringify(result)}\n`);
  process.exitCode = 1;
} finally {
  db.close();
}
