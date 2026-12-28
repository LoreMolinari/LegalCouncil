// The bootstrap and parser source run unchanged from src/ and dist/ without a Node loader.
export const EXTRACTION_CHILD_SOURCE = String.raw`
const { Worker } = require('node:worker_threads');

// Runs in the parser thread before the parser. The process may start workers, and a nested worker
// can grant itself file access through execArgv, so the parser thread loses the constructor.
const NO_NESTED_WORKERS =
  "require('node:worker_threads').Worker = undefined;" +
  "require('node:module').syncBuiltinESMExports();";

function receiveJob(job) {
  const { source, workerData, workerExecArgv, bytes, memoryLimit, pollMs, label, maxTextChars,
          maxErrorChars } = job;
  const data = new Uint8Array(bytes);
  let received = 0;
  process.stdin.on('end', () => process.exit(1));
  process.stdin.on('error', () => process.exit(1));
  process.stdin.on('data', (chunk) => {
    if (chunk.length > bytes - received) process.exit(1);
    data.set(chunk, received);
    received += chunk.length;
    if (received === bytes) parse();
  });
  if (bytes === 0) parse();

  function parse() {
    let finished = false;
    let watchdog;
    const reply = (result) => {
      if (finished) return;
      finished = true;
      clearTimeout(watchdog);
      // Exiting this single-job process also stops its worker, even if the worker is still busy.
      const body = Buffer.from(result.ok ? result.text : result.message, 'utf16le');
      const header = Buffer.alloc(9);
      // 0 is a failure, 1 text, 2 text of which some may be invisible.
      header[0] = result.ok ? (result.possiblyInvisible ? 2 : 1) : 0;
      header.writeUInt32LE(result.pageCount ?? 0xffffffff, 1);
      header.writeUInt32LE(body.length, 5);
      process.stdout.write(header);
      process.stdout.write(body, (err) => process.exit(err ? 1 : 0));
    };
    const fail = (message) => reply({ ok: false, message: message.slice(0, maxErrorChars) });
    const worker = new Worker(NO_NESTED_WORKERS + source, {
      eval: true,
      execArgv: workerExecArgv,
      workerData: { ...workerData, data },
      transferList: [data.buffer],
      resourceLimits: { maxOldGenerationSizeMb: memoryLimit / (1024 * 1024) },
      stdout: true,
      stderr: true,
    });
    worker.stdout.resume();
    worker.stderr.resume();
    const poll = async () => {
      try {
        const stats = await worker.getHeapStatistics();
        // This samples the parser isolate. It does not enforce a hard process memory limit.
        if (stats.used_heap_size + stats.external_memory > memoryLimit) {
          fail(label + ' extraction needs more than ' + memoryLimit / (1024 * 1024) + ' MB of memory');
        }
      } catch {
        // A sample can fail as the worker exits. The exit handler owns that outcome.
      }
      if (!finished) watchdog = setTimeout(poll, pollMs);
    };
    watchdog = setTimeout(poll, pollMs);
    worker.once('message', (result) => {
      if (result?.ok === false && typeof result.message === 'string') fail(result.message);
      else if (result?.ok === true && typeof result.text === 'string' &&
               result.text.length <= maxTextChars &&
               (result.pageCount === undefined ||
                (Number.isInteger(result.pageCount) && result.pageCount >= 0 && result.pageCount < 0xffffffff))) {
        const { text, pageCount } = result;
        reply({ ok: true, text, pageCount, possiblyInvisible: result.possiblyInvisible === true });
      } else fail(label + ' extraction returned an invalid result');
    });
    worker.once('error', (err) => fail(err.message));
    worker.once('exit', () => fail(label + ' extraction stopped'));
  }
}
receiveJob(JSON.parse(process.argv[1]));
`;
