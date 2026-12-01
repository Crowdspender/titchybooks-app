import { marketplaceAcceptanceSchema, type MarketplaceAcceptance } from './checkout-contract';
import { normalizeBasketSelection, type BasketSelection } from './basket';
import { basketStorageSnapshot, decodeBasketSnapshot, updateStoredBasket } from './basket-storage';

const PREFIX = 'titchybook:marketplace-acceptance:v1:';
const EVENT = 'titchybook:marketplace-acceptance-updated';
const UNAVAILABLE = '!storage-unavailable';
export const checkoutRecoveryKey = (buyerId: string) => `${PREFIX}${buyerId}`;
export function checkoutRecoverySnapshot(buyerId: string): string | null {
  try { return window.sessionStorage.getItem(checkoutRecoveryKey(buyerId)); } catch { return UNAVAILABLE; }
}
export function subscribeCheckoutRecovery(listener: () => void) {
  window.addEventListener('storage', listener);
  window.addEventListener(EVENT, listener);
  return () => { window.removeEventListener('storage', listener); window.removeEventListener(EVENT, listener); };
}
export function decodeCheckoutRecovery(raw: string | null | undefined):
  { state: 'LOADING' | 'BLOCKED' } | { state: 'READY'; request: MarketplaceAcceptance | null } {
  if (raw === undefined) return { state: 'LOADING' };
  if (raw === null) return { state: 'READY', request: null };
  if (raw === UNAVAILABLE || raw.length > 4096) return { state: 'BLOCKED' };
  try { return { state: 'READY', request: marketplaceAcceptanceSchema.parse(JSON.parse(raw)) }; }
  catch { return { state: 'BLOCKED' }; }
}
/** Persist only the previously consented request identity, not prices, addresses,
 * provider state, or a license grant. Failure blocks sending a new acceptance. */
export function saveCheckoutRecovery(buyerId: string, request: MarketplaceAcceptance) {
  const serialized = JSON.stringify(marketplaceAcceptanceSchema.parse(request));
  const previous = decodeCheckoutRecovery(checkoutRecoverySnapshot(buyerId));
  if (previous.state !== 'READY' || previous.request && JSON.stringify(previous.request) !== serialized) {
    throw new Error('Resolve the original checkout request before starting another.');
  }
  try {
    window.sessionStorage.setItem(checkoutRecoveryKey(buyerId), serialized);
    if (window.sessionStorage.getItem(checkoutRecoveryKey(buyerId)) !== serialized) throw new Error('Not saved');
  } catch { throw new Error('Checkout recovery could not be saved. No new request was sent.'); }
  finally { window.dispatchEvent(new Event(EVENT)); }
}
export function clearCheckoutRecovery(buyerId: string, request: MarketplaceAcceptance) {
  if (checkoutRecoverySnapshot(buyerId) !== JSON.stringify(request)) throw new Error('Checkout recovery changed. Review your original order.');
  try { window.sessionStorage.removeItem(checkoutRecoveryKey(buyerId)); }
  catch { throw new Error('Your order is retained, but checkout recovery could not be cleared.'); }
  finally { window.dispatchEvent(new Event(EVENT)); }
}
/** Best-effort cleanup after confirmed acceptance only. A changed or unreadable
 * basket is left intact; recovery without the original selection never clears it. */
export function clearQuotedBasket(quoted: BasketSelection): boolean {
  const current = decodeBasketSnapshot(basketStorageSnapshot());
  if (current.state !== 'READY' || JSON.stringify(current.basket) !== JSON.stringify(normalizeBasketSelection(quoted))) return false;
  updateStoredBasket({ kind: 'CLEAR' });
  return true;
}
