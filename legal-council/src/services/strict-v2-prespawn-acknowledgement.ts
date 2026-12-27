import type { acquireStrictV2OwnedHandoff } from './strict-v2-owned-handoff.js';

type Evidence = Awaited<ReturnType<typeof acquireStrictV2OwnedHandoff>>['evidence'];

export async function acknowledgeStrictV2PrespawnBinding(
  evidence: Evidence,
  assertHeld: () => void,
): Promise<void> {
  assertHeld();
  await new Promise<void>((resolve, reject) => {
    try {
      if (!process.send) throw new Error('Strict v2 bound acknowledgement unavailable');
      process.send(
        { protocol: 'legal-council-strict-v2-prespawn-bound-1', kind: 'bound', ...evidence },
        (error) => {
          if (error || !process.connected)
            reject(new Error('Strict v2 bound acknowledgement failed'));
          else resolve();
        },
      );
    } catch {
      reject(new Error('Strict v2 bound acknowledgement failed'));
    }
  });
  assertHeld();
}
