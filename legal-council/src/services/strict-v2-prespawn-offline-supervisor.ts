import { fileURLToPath } from 'node:url';
import type Database from 'better-sqlite3';
import { providerWorkerEnvironment } from './credentials.js';
import { settleStrictV2PrespawnOffline } from './strict-v2-prespawn-configured-settlement.js';
import { superviseStrictV2PrespawnInternalControl } from './strict-v2-prespawn-supervisor.js';
import type { startStrictV2Child } from './strict-v2-startup-protocol.js';

export function superviseStrictV2PrespawnOfflineMock(
  db: Database.Database,
  binding: { rootId: string; generation: number },
  capability: string,
  timeoutMs = 5000,
): {
  ready: ReturnType<typeof startStrictV2Child>;
  done: Promise<
    | { status: 'reservation_retained' }
    | { status: 'settled'; workerStatus: 'completed' | 'stopped' | 'stopped_at_cap' | 'errored' }
  >;
  stop(): void;
} {
  let eligible = false;
  const control = superviseStrictV2PrespawnInternalControl(
    db,
    binding,
    capability,
    process.execPath,
    [
      fileURLToPath(
        new URL('../../dist/services/strict-v2-prespawn-offline-worker.js', import.meta.url),
      ),
    ],
    timeoutMs,
    (exit, state) => {
      eligible = !!(
        exit &&
        exit.code === 0 &&
        exit.signal === null &&
        state.ready &&
        !state.failed
      );
    },
    {},
    providerWorkerEnvironment('mock'),
    true,
  );
  const stop = () => control.stop();
  const done = (async () => {
    try {
      const evidence = await control.ready;
      await control.exited;
      if (!eligible) return { status: 'reservation_retained' as const };
      eligible = false;
      const result = settleStrictV2PrespawnOffline(db, evidence);
      return { status: 'settled' as const, workerStatus: result.status };
    } catch {
      await control.exited;
      return { status: 'reservation_retained' as const };
    }
  })();
  return Object.freeze({ ready: control.ready, done, stop });
}
