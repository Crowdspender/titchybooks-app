/** Marketplace arithmetic is GBP pence, never a conversion of Studio prices. */
export const MAX_PENCE = 99_999_999;
export const BPS = BigInt(10_000);

export class MarketplacePricingError extends Error {
  constructor(readonly code: 'INVALID_CONFIGURATION' | 'INVALID_BASKET' | 'INVALID_AMOUNT' | 'MANUAL_QUOTE_REQUIRED' | 'PROFITABILITY_LIMIT' | 'INVALID_CODE', message: string) {
    super(message);
  }
}
export function integer(value: number, max = MAX_PENCE): bigint {
  if (!Number.isSafeInteger(value) || value < 0 || value > max) {
    throw new MarketplacePricingError('INVALID_AMOUNT', 'A nonnegative bounded integer is required.');
  }
  return BigInt(value);
}
export function pence(value: bigint): number {
  if (value < -BigInt(MAX_PENCE) || value > BigInt(MAX_PENCE)) {
    throw new MarketplacePricingError('INVALID_AMOUNT', 'The amount exceeds the supported order limit.');
  }
  return Number(value);
}
/** Half-up for positive amounts; a negative adjustment negates that result. */
export function roundRatio(numerator: bigint, denominator: bigint): bigint {
  if (denominator <= BigInt(0)) throw new MarketplacePricingError('INVALID_AMOUNT', 'The divisor must be positive.');
  return numerator < BigInt(0) ? -roundRatio(-numerator, denominator) : (BigInt(2) * numerator + denominator) / (BigInt(2) * denominator);
}
export function parsePounds(value: string): number {
  if (!/^(0|[1-9]\d{0,6})(\.\d{1,2})?$/.test(value)) {
    throw new MarketplacePricingError('INVALID_AMOUNT', 'Enter pounds with at most two decimal places.');
  }
  const [whole, fraction = ''] = value.split('.');
  return pence(BigInt(whole) * BigInt(100) + BigInt(fraction.padEnd(2, '0')));
}
export function compareKey(a: string, b: string): number { return a < b ? -1 : a > b ? 1 : 0; }

/** Largest remainder conserves every penny. Ties use locale-independent keys. */
export function allocate(total: bigint, shares: readonly { key: string; weight: bigint }[]): Map<string, bigint> {
  if (total < BigInt(0) || shares.some(s => s.weight < BigInt(0)) || new Set(shares.map(s => s.key)).size !== shares.length) {
    throw new MarketplacePricingError('INVALID_AMOUNT', 'Invalid allocation.');
  }
  const denominator = shares.reduce((sum, s) => sum + s.weight, BigInt(0));
  if (!denominator) {
    if (total) throw new MarketplacePricingError('INVALID_AMOUNT', 'Cannot allocate against zero weight.');
    return new Map(shares.map(s => [s.key, BigInt(0)]));
  }
  const rows = shares.map(s => ({ key: s.key, amount: total * s.weight / denominator, remainder: total * s.weight % denominator }));
  let remaining = total - rows.reduce((sum, s) => sum + s.amount, BigInt(0));
  rows.sort((a, b) => a.remainder === b.remainder ? compareKey(a.key, b.key) : a.remainder > b.remainder ? -1 : 1);
  for (const row of rows) { if (remaining === BigInt(0)) break; row.amount++; remaining--; }
  return new Map(rows.map(row => [row.key, row.amount]));
}
