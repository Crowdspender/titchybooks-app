import { changeBasket, emptyBasket, normalizeBasketSelection, type BasketChange, type BasketSelection } from './basket';

export const BASKET_STORAGE_KEY = 'titchybook:marketplace-basket:v1';
const UPDATED_EVENT = 'titchybook:marketplace-basket-updated';
const UNAVAILABLE = '!storage-unavailable';
const MAX_STORED_LENGTH = 256 * 1024;
export type BasketRead = { state: 'READY'; basket: BasketSelection } | { state: 'ERROR'; error: string } | { state: 'LOADING' };

/** Primitive snapshot stays referentially stable for useSyncExternalStore. */
export function basketStorageSnapshot(): string | null {
  try { return window.localStorage.getItem(BASKET_STORAGE_KEY); }
  catch { return UNAVAILABLE; }
}
export function basketServerSnapshot(): undefined { return undefined; }
export function decodeBasketSnapshot(raw: string | null | undefined): BasketRead {
  if (raw === undefined) return { state: 'LOADING' };
  if (raw === UNAVAILABLE) return { state: 'ERROR', error: 'Browser storage is unavailable. Allow local storage before using the basket.' };
  if (raw === null) return { state: 'READY', basket: emptyBasket() };
  try {
    if (raw.length > MAX_STORED_LENGTH) throw new Error('Oversized basket');
    return { state: 'READY', basket: normalizeBasketSelection(JSON.parse(raw)) };
  } catch {
    return { state: 'ERROR', error: 'Your saved basket could not be read. It has not been changed. You can explicitly clear it and start again.' };
  }
}
export function subscribeBasket(listener: () => void) {
  const changed = (event: StorageEvent) => { if (event.key === null || event.key === BASKET_STORAGE_KEY) listener(); };
  window.addEventListener('storage', changed);
  window.addEventListener(UPDATED_EVENT, listener);
  return () => { window.removeEventListener('storage', changed); window.removeEventListener(UPDATED_EVENT, listener); };
}

/** Reread immediately before every synchronous write so an old component state
 * cannot overwrite a newer selection. No financial or personal data is stored. */
export function updateStoredBasket(change: BasketChange): BasketSelection {
  const read = decodeBasketSnapshot(basketStorageSnapshot());
  if (change.kind !== 'CLEAR' && read.state !== 'READY') throw new Error(read.state === 'ERROR' ? read.error : 'The basket is not ready.');
  const next = changeBasket(read.state === 'READY' ? read.basket : emptyBasket(), change);
  const serialized = JSON.stringify(next);
  if (serialized.length > MAX_STORED_LENGTH) throw new Error('The basket is too large to save.');
  try { window.localStorage.setItem(BASKET_STORAGE_KEY, serialized); }
  catch { throw new Error('The basket could not be saved. Check browser storage and try again.'); }
  window.dispatchEvent(new Event(UPDATED_EVENT));
  return next;
}
