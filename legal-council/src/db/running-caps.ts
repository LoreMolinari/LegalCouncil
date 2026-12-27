import type Database from 'better-sqlite3';

// Every finite JavaScript number's shortest decimal representation fits this scale.
const DECIMAL_SCALE = 324;

export function usdUnits(usd: number): bigint {
  const [mantissa, exponent = '0'] = usd.toString().split('e');
  const [whole, fraction = ''] = mantissa.split('.');
  return (
    BigInt(whole + fraction) * 10n ** BigInt(DECIMAL_SCALE + Number(exponent) - fraction.length)
  );
}

export function sumRunningCapUnits(db: Database.Database): bigint {
  const caps = db
    .prepare("SELECT cost_cap_usd FROM runs WHERE parent_run_id IS NULL AND status = 'running'")
    .pluck()
    .all() as unknown[];
  if (
    caps.some((cap) => typeof cap !== 'number' || !Number.isFinite(cap) || cap < 0 || cap >= 1e100)
  )
    throw new Error('Invalid running root reservation');
  return (caps as number[]).reduce((sum, cap) => sum + usdUnits(cap), 0n);
}

export function usdFromUnits(units: bigint): number {
  return Number(`${units}e-${DECIMAL_SCALE}`);
}

export function sumRunningCaps(db: Database.Database): number {
  return usdFromUnits(sumRunningCapUnits(db));
}
