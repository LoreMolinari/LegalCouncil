import { spawn } from 'node:child_process';

export function spawnStrictV2PrespawnProcess(
  command: string,
  args: readonly string[],
  release: () => void,
  environment?: NodeJS.ProcessEnv,
) {
  try {
    return spawn(command, [...args], {
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      detached: false,
      shell: false,
      env: environment,
    });
  } catch (error) {
    release();
    throw error;
  }
}
