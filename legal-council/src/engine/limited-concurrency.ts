/** Run tasks with bounded concurrency, draining active workers before rethrowing the first error. */
export async function limitedConcurrency<T>(
  tasks: Array<() => Promise<T>>,
  limit: number,
  onFirstFailure: () => void,
): Promise<T[]> {
  const results: (T | null)[] = new Array(tasks.length).fill(null);
  let index = 0;
  let failed = false;
  let firstError: unknown;
  const runNext = async (): Promise<void> => {
    while (!failed && index < tasks.length) {
      const currentIndex = index++;
      try {
        results[currentIndex] = await tasks[currentIndex]();
      } catch (err) {
        if (!failed) {
          failed = true;
          firstError = err;
          onFirstFailure();
        }
        return;
      }
    }
  };
  const workers: Promise<void>[] = [];
  for (let i = 0; i < Math.min(Math.max(1, limit), tasks.length); i++) workers.push(runNext());
  // A rejected worker must not release the parent while sibling calls are still running.
  await Promise.all(workers);
  if (failed) throw firstError;
  return results.filter((r): r is T => r !== null);
}
