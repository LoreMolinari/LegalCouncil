import { spawn } from 'node:child_process';
import { once } from 'node:events';

const exitUrl = new URL('../../dist/services/strict-v2-exit.js', import.meta.url);
const handshakeUrl = new URL('../../dist/services/strict-v2-handshake.js', import.meta.url);
const firstExit = await import(`${exitUrl}?first`);
const secondExit = await import(`${exitUrl}?second`);
const firstHandshake = await import(`${handshakeUrl}?first`);
const secondHandshake = await import(`${handshakeUrl}?second`);
const binding = { rootId: `module-instance-${process.pid}`, generation: 1 };
const mode = process.argv[2];

if (mode === 'supervisors') {
  const worker = firstExit.spawnStrictV2ExitWorker(binding, process.execPath, [
    '-e',
    'process.exit(0)',
  ]);
  let during = false;
  let after = false;
  try {
    secondExit.spawnStrictV2HandshakenExitWorker(binding, process.execPath, ['-e', '']);
  } catch {
    during = true;
  }
  const authorization = await worker.exited;
  let next;
  try {
    next = secondExit.spawnStrictV2ExitWorker({ ...binding, generation: 2 }, process.execPath, [
      '-e',
      'process.exit(0)',
    ]);
    after = true;
  } catch {
    after = false;
  }
  const nextAuthorization = next ? await next.exited : null;
  console.log(
    JSON.stringify({
      during,
      after,
      authorized: authorization !== null,
      nextAuthorized: nextAuthorization !== null,
    }),
  );
} else if (mode === 'child-claim') {
  const child = spawn(process.execPath, ['-e', "process.on('message', () => {})"], {
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  const exited = once(child, 'exit');
  const first = firstHandshake.challengeStrictV2Child(child, binding, 200);
  let duplicate = '';
  try {
    await secondHandshake.challengeStrictV2Child(child, binding, 200);
  } catch (error) {
    duplicate = error.message;
  }
  let timeout = '';
  try {
    await first;
  } catch (error) {
    timeout = error.message;
  }
  let after = '';
  try {
    await secondHandshake.challengeStrictV2Child(child, binding, 200);
  } catch (error) {
    after = error.message;
  }
  child.kill('SIGKILL');
  await exited;
  console.log(JSON.stringify({ duplicate, timeout, after }));
} else if (mode === 'parent-claim') {
  const first = firstHandshake.answerStrictV2Parent(binding, 200);
  let duplicate = '';
  try {
    await secondHandshake.answerStrictV2Parent(binding, 200);
  } catch (error) {
    duplicate = error.message;
  }
  let timeout = '';
  try {
    await first;
  } catch (error) {
    timeout = error.message;
  }
  let after = '';
  try {
    await secondHandshake.answerStrictV2Parent(binding, 200);
  } catch (error) {
    after = error.message;
  }
  console.log(JSON.stringify({ duplicate, timeout, after }));
  process.disconnect();
} else {
  process.exitCode = 1;
}
