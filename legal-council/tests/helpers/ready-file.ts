import { renameSync, writeFileSync } from 'node:fs';

/** Write a file another process waits for. The rename makes it appear with its full content. */
export function writeReadyFile(path: string, content: string): void {
  const partial = `${path}.partial`;
  writeFileSync(partial, content);
  renameSync(partial, path);
}
