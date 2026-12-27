import { Socket } from 'node:net';

export function requireIsolation() {
  if (
    !(Socket.prototype.connect as unknown as Record<symbol, unknown>)[
      Symbol.for('legal-council.live-e2e.offline-guard')
    ] ||
    !process.env.LC_LIVE_NETWORK_ATTEMPTS ||
    !process.env.LC_LIVE_GATE_DIR ||
    !process.env.LC_LIVE_GATE_POINTER
  ) {
    throw new Error(
      'Live E2E requires the isolation launcher. Use npm run test:e2e:live or the corresponding live suite script.',
    );
  }
}
