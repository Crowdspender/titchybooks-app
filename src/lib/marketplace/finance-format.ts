/** Format decimal pence without converting aggregate balances to floating point. */
export function formatGbpPence(value: string | number) {
  const text = String(value);
  if (typeof value === 'number' && !Number.isSafeInteger(value) || !/^-?\d+$/.test(text)) throw new Error('Invalid decimal pence');
  const amount = BigInt(text), negative = amount < BigInt(0), absolute = negative ? -amount : amount;
  const pounds = (absolute / BigInt(100)).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${negative ? '−' : ''}£${pounds}.${(absolute % BigInt(100)).toString().padStart(2, '0')}`;
}
export const financeDate = (value: string) => new Date(value).toLocaleDateString('en-US', {
  month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC',
});
