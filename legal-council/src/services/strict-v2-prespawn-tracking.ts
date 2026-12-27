import type { LaunchRegistry } from './launch-registry.js';
import { ServiceError } from './errors.js';

type Control<Evidence, Outcome> = {
  ready: Promise<Evidence>;
  done: Promise<Outcome>;
  stop(): void;
};

export function trackStrictV2Prespawn<Evidence, Outcome>(
  registry: LaunchRegistry,
  rootId: string,
  start: () => Control<Evidence, Outcome>,
): Control<Evidence, Outcome> {
  let begin!: () => void;
  const gate = new Promise<void>((resolve) => {
    begin = resolve;
  });
  let control: Control<Evidence, Outcome> | undefined;
  let stopped = false;
  const started = gate.then(() => {
    if (stopped) throw new Error('Strict v2 resume stopped before startup');
    control = start();
    return control;
  });
  const ready = started.then((child) => child.ready);
  const done = started.then((child) => child.done).finally(() => registry.unregister(rootId, done));
  const stop = () => {
    stopped = true;
    control?.stop();
  };
  void ready.catch(() => undefined);
  void done.catch(() => undefined);
  if (!registry.register(rootId, { stopGracefully: stop, done }))
    throw new ServiceError('conflict', 'Run is already active or the registry is shutting down');
  begin();
  return Object.freeze({ ready, done, stop });
}
