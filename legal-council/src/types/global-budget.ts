export function parseGlobalBudget(value: unknown): number {
  if (typeof value !== 'string') throw new Error('Invalid global budget');
  const trimmed = value.trim();
  if (!/^\+?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(trimmed))
    throw new Error('Invalid global budget');
  const amount = Number(trimmed);
  if (!Number.isFinite(amount) || amount <= 0 || amount > 10000)
    throw new Error('Invalid global budget');
  return amount;
}
