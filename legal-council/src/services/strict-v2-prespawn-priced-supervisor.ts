import { fileURLToPath } from 'node:url';
import type Database from 'better-sqlite3';
import { finishExperimentalPricedStrictV2PrespawnConfigured } from './strict-v2-prespawn-configured-priced-settlement.js';
import type { ConfiguredOutcome } from './strict-v2-prespawn-configured-settlement.js';
import { superviseStrictV2PrespawnInternalControl } from './strict-v2-prespawn-supervisor.js';
import { prepareStrictV2Prespawn } from './strict-v2-prespawn-not-started.js';
import { checkExperimentalPricedPrespawnInput } from './strict-v2-prespawn-priced-input.js';
import type { startStrictV2Child } from './strict-v2-startup-protocol.js';

export function superviseExperimentalPricedStrictV2PrespawnConfigured(
  db: Database.Database,
  binding: { rootId: string; generation: number },
  capability: string,
  credentialScope: string,
  inputBound: Readonly<{ tokensPerByte: number; framingTokens: number }>,
  timeoutMs = 5000,
): {
  ready: ReturnType<typeof startStrictV2Child>;
  done: Promise<ConfiguredOutcome>;
  stop(): void;
} {
  const environment = prepareStrictV2Prespawn(() =>
    checkExperimentalPricedPrespawnInput(db, binding, credentialScope, inputBound),
  );
  let eligible = false;
  const control = superviseStrictV2PrespawnInternalControl(
    db,
    binding,
    capability,
    process.execPath,
    [
      fileURLToPath(
        new URL('../../dist/services/strict-v2-prespawn-configured-worker.js', import.meta.url),
      ),
      '--priced',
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
    { credentialScope, inputBound: { ...inputBound } },
    environment,
    true,
  );
  const stop = () => control.stop();
  const done = finishExperimentalPricedStrictV2PrespawnConfigured(
    db,
    control,
    stop,
    () => {
      if (!eligible) return false;
      eligible = false;
      return true;
    },
    credentialScope,
  );
  return Object.freeze({ ready: control.ready, done, stop });
}
