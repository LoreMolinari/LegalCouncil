const rootsKey = Symbol.for('legal-council.strict-v2.supervised-roots.v1');
const shared = globalThis as typeof globalThis & { [rootsKey]?: Set<string> };
const supervisedRoots = (shared[rootsKey] ??= new Set<string>());

export function validStrictV2ExitBinding(binding: { rootId: string; generation: number }): boolean {
  return (
    typeof binding?.rootId === 'string' &&
    binding.rootId.length > 0 &&
    binding.rootId.length <= 512 &&
    binding.rootId.trim() === binding.rootId &&
    Number.isSafeInteger(binding.generation) &&
    binding.generation > 0
  );
}

export function claimStrictV2SupervisedRoot(rootId: string): () => void {
  if (supervisedRoots.has(rootId)) throw new Error('Strict v2 root already supervised');
  supervisedRoots.add(rootId);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    supervisedRoots.delete(rootId);
  };
}
