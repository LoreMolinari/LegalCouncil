export function pricingDay(value: unknown): number | undefined {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return undefined;
  const time = Date.parse(`${value}T00:00:00.000Z`);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value
    ? time / 86_400_000
    : undefined;
}

/**
 * The day a request was prepared and priced for ended before its dispatch was recorded. The
 * dispatch transaction rolled back and nothing was sent, so the worker may prepare it again.
 */
export class PricingDayChanged extends Error {
  constructor() {
    super('Dispatch blocked: prepared pricing day changed');
    this.name = 'PricingDayChanged';
  }
}
