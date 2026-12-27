import { answerStrictV2Parent } from '../../src/services/strict-v2-handshake.js';

const mode = process.argv[2];
const binding = { rootId: 'root', generation: 1 };

if (mode === 'answer' || mode === 'answer-wait' || mode === 'wrong-binding') {
  const expected = mode === 'wrong-binding' ? { ...binding, generation: 2 } : binding;
  answerStrictV2Parent(expected, 1000)
    .then((evidence) => {
      console.log(JSON.stringify(evidence));
      if (mode !== 'answer-wait') process.disconnect?.();
    })
    .catch(() => process.disconnect?.());
} else if (mode === 'wrong-pid' || mode === 'wrong-nonce' || mode === 'wrong-root') {
  process.once('message', (value) => {
    const request = value as Record<string, unknown>;
    process.send?.({
      ...request,
      kind: 'response',
      pid: mode === 'wrong-pid' ? process.pid + 1 : process.pid,
      rootId: mode === 'wrong-root' ? 'other' : request.rootId,
      challenge: mode === 'wrong-nonce' ? '0'.repeat(64) : request.challenge,
    });
  });
} else if (mode === 'disconnect') {
  process.once('message', () => process.disconnect?.());
} else if (mode === 'exit') {
  process.once('message', () => process.exit(0));
} else if (mode === 'silent') {
  process.on('message', () => {});
} else if (mode === 'replay') {
  process.once('message', (value) => process.send?.(value));
} else {
  process.exit(1);
}
