import { readFileSync, writeFileSync } from 'node:fs';
import Database from 'better-sqlite3';
import { prepareStrictV2Writer } from '../../src/db/strict-v2-connection.js';
import { bootstrapStrictV2HandshakenMockChild } from '../../src/services/strict-v2-bootstrap.js';
import { runStrictV2HandshakenMockChild } from '../../src/services/strict-v2-mock-child.js';

const [path, inputPath, mode, interruptAfterTurn, barrierPath] = process.argv.slice(2);
const prepared = JSON.parse(readFileSync(inputPath, 'utf8'));
const db = new Database(path);
prepareStrictV2Writer(db);
if (barrierPath) {
  db.function('test_checkpoint_barrier', () => {
    writeFileSync(barrierPath, 'checkpoint committed');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
    return 0;
  });
  db.exec(`CREATE TEMP TRIGGER test_checkpoint_barrier
    AFTER INSERT ON main.strict_v2_journal
    WHEN NEW.operation_type = 'open' AND NEW.pre_child_revision > 1
    BEGIN SELECT test_checkpoint_barrier(); END`);
}
const run =
  mode === 'execute'
    ? runStrictV2HandshakenMockChild(
        db,
        prepared,
        3000,
        interruptAfterTurn === undefined || interruptAfterTurn === ''
          ? undefined
          : Number(interruptAfterTurn),
      )
    : bootstrapStrictV2HandshakenMockChild(db, prepared, 3000);
run
  .then((outcome) => {
    const result = mode === 'execute' ? (outcome as { status: string }).status : 'committed';
    process.send?.({ result }, () => process.disconnect?.());
  })
  .catch((error: unknown) => {
    const message = error instanceof Error ? error.message : 'unknown error';
    process.send?.({ result: 'refused', message }, () => process.disconnect?.());
  })
  .finally(() => db.close());
