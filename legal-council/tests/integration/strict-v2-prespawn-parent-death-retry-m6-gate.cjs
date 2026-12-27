const fs = require('node:fs');

if (process.argv[1]?.endsWith('/strict-v2-prespawn-offline-worker.js')) {
  const ready = process.env.LC_PRESPAWN_TEST_READY;
  if (!ready) throw new Error('Missing pre-spawn test barrier');
  const originalSend = process.send;
  process.send = function (message, ...args) {
    if (
      message?.protocol === 'legal-council-strict-v2-prespawn-bound-1' &&
      message.kind === 'bound'
    ) {
      const result = originalSend.call(this, message, ...args);
      fs.writeFileSync(ready, String(process.pid));
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
      return result;
    }
    return originalSend.call(this, message, ...args);
  };
}
