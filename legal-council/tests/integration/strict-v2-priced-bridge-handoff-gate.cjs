const fs = require('node:fs');

if (process.argv[1]?.endsWith('/strict-v2-prespawn-configured-worker.js')) {
  const originalSend = process.send;
  process.send = function (message, ...args) {
    if (
      message?.protocol === 'legal-council-strict-v2-prespawn-bound-1' &&
      message.kind === 'bound'
    ) {
      // Renamed into place so that the waiting test never reads a partial file.
      const partial = `${process.env.LC_PRICED_BRIDGE_GATE_READY}.partial`;
      fs.writeFileSync(partial, String(process.pid));
      fs.renameSync(partial, process.env.LC_PRICED_BRIDGE_GATE_READY);
      while (!fs.existsSync(process.env.LC_PRICED_BRIDGE_GATE_RELEASE)) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
      }
    }
    return originalSend.call(this, message, ...args);
  };
}
