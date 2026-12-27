import type { ChildProcess } from 'node:child_process';
import { sendStrictV2PrespawnStop } from './strict-v2-prespawn-start.js';
import type { startStrictV2Child } from './strict-v2-startup-protocol.js';

type Evidence = Awaited<ReturnType<typeof startStrictV2Child>>;
type State = { failed: boolean; exited: boolean; stopRequested: boolean; ready: boolean };

export function createStrictV2PrespawnStop(
  child: ChildProcess,
  state: State,
  timeoutMs: number,
  kill: () => void,
  graceful: boolean,
) {
  let evidence: Evidence | undefined;
  let timer: NodeJS.Timeout | undefined;
  return {
    bind(value: Evidence) {
      evidence = value;
    },
    stop() {
      if (state.stopRequested || state.exited) return;
      if (!graceful || !state.ready || !evidence) return kill();
      state.stopRequested = true;
      timer = setTimeout(() => {
        state.failed = true;
        kill();
      }, timeoutMs);
      void sendStrictV2PrespawnStop(child, evidence).catch(() => {
        state.failed = true;
        kill();
      });
    },
    close() {
      clearTimeout(timer);
    },
  };
}
