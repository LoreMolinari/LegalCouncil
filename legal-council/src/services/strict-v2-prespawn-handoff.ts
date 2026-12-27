import type Database from 'better-sqlite3';
import { bindStrictV2Prespawn } from '../db/strict-v2-prespawn-binding.js';
import {
  acquireStrictV2OwnedHandoffWithBinder,
  type StrictV2OwnedHandoff,
} from './strict-v2-owned-handoff.js';

type PrespawnHandoff = StrictV2OwnedHandoff & {
  bindPrespawn(capability: string): { handshakeNonceId: string };
};

export function acquireStrictV2PrespawnHandoff(
  db: Database.Database,
  binding: { rootId: string; generation: number },
  timeoutMs = 5000,
): Promise<PrespawnHandoff> {
  return acquireStrictV2OwnedHandoffWithBinder(
    db,
    binding,
    ({ claim, evidence, assertHeld }) => ({
      bindPrespawn(capability: string) {
        assertHeld();
        const result = bindStrictV2Prespawn(
          db,
          {
            rootId: binding.rootId,
            generation: binding.generation,
            capability,
            processIdentity: evidence.processIdentity,
          },
          claim,
        );
        assertHeld();
        return result;
      },
    }),
    timeoutMs,
  );
}
