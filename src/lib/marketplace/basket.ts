import { z } from 'zod';
import { MAX_BASKET_LINES, MAX_PHYSICAL_COPIES, pricingIdentity } from './pricing/schema';
import { compareKey } from './pricing/money';

export const basketLineSchema = z.object({
  listingId: pricingIdentity, versionId: pricingIdentity,
  format: z.enum(['PHYSICAL', 'DIGITAL']), quantity: z.number().int().min(1).max(MAX_PHYSICAL_COPIES),
}).strict().refine(line => line.format !== 'DIGITAL' || line.quantity === 1, 'A PDF is one personal license per edition.');
export const basketSelectionSchema = z.object({ version: z.literal(1), lines: z.array(basketLineSchema).max(MAX_BASKET_LINES) }).strict();
export type BasketLine = z.infer<typeof basketLineSchema>;
export type BasketSelection = z.infer<typeof basketSelectionSchema>;
export const basketLineKey = (line: Pick<BasketLine, 'versionId' | 'format'>) => `${line.versionId}:${line.format}`;
export const emptyBasket = (): BasketSelection => ({ version: 1, lines: [] });
export class BasketSelectionError extends Error {}

/** Selection only: no buyer, title, price, tax, commission, or storage authority.
 * Server listing resolution must still verify every identity and availability. */
export function normalizeBasketSelection(raw: unknown): BasketSelection {
  const input = basketSelectionSchema.parse(raw);
  const editions = new Map<string, string>(); const listings = new Map<string, string>();
  const lines = new Map<string, BasketLine>();
  for (const line of input.lines) {
    if ((editions.has(line.listingId) && editions.get(line.listingId) !== line.versionId) ||
        (listings.has(line.versionId) && listings.get(line.versionId) !== line.listingId)) {
      throw new BasketSelectionError('Conflicting editions. Remove the earlier selection before adding a different edition.');
    }
    editions.set(line.listingId, line.versionId); listings.set(line.versionId, line.listingId);
    const key = basketLineKey(line); const previous = lines.get(key);
    const quantity = line.format === 'DIGITAL' ? 1 : line.quantity + (previous?.quantity ?? 0);
    lines.set(key, { ...line, quantity });
  }
  const normalized = [...lines.values()].sort((a, b) => compareKey(basketLineKey(a), basketLineKey(b)));
  if (normalized.reduce((sum, line) => sum + (line.format === 'PHYSICAL' ? line.quantity : 0), 0) > MAX_PHYSICAL_COPIES) {
    throw new BasketSelectionError('This basket exceeds the supported physical quantity. Contact us for a manual quote.');
  }
  return { version: 1, lines: normalized };
}

export type BasketChange = { kind: 'ADD'; line: BasketLine } | { kind: 'REMOVE'; key: string } |
  { kind: 'QUANTITY'; key: string; quantity: number } | { kind: 'CLEAR' };
export function changeBasket(current: BasketSelection, change: BasketChange): BasketSelection {
  if (change.kind === 'CLEAR') return emptyBasket();
  const basket = normalizeBasketSelection(current);
  if (change.kind === 'ADD') {
    const key = basketLineKey(change.line);
    const existing = basket.lines.find(line => basketLineKey(line) === key);
    const lines = existing
      ? basket.lines.map(line => basketLineKey(line) === key
        ? { ...line, quantity: line.format === 'DIGITAL' ? 1 : line.quantity + change.line.quantity }
        : line)
      : [...basket.lines, change.line];
    return normalizeBasketSelection({ version: 1, lines });
  }
  if (!basket.lines.some(line => basketLineKey(line) === change.key)) throw new BasketSelectionError('The basket changed. Reload before editing this item.');
  return normalizeBasketSelection({ version: 1, lines: change.kind === 'REMOVE'
    ? basket.lines.filter(line => basketLineKey(line) !== change.key)
    : basket.lines.map(line => basketLineKey(line) === change.key ? { ...line, quantity: change.quantity } : line) });
}
