import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/prisma';
import { MARKETPLACE_BUILD_CAPABILITIES } from './readiness';
import { readMarketplaceAdmission, type MarketplaceSalesFormat } from './readiness-admission';

/** Hints only; mutation services recheck their own selected-format admission.
 * No trust material, provider payloads, approval IDs, or payable URLs enter UI. */
export async function marketplaceCheckoutFormatAvailability(): Promise<Record<MarketplaceSalesFormat, boolean>> {
  const unavailable = { DIGITAL: false, PHYSICAL: false };
  if (!MARKETPLACE_BUILD_CAPABILITIES.checkout) return unavailable;
  try {
    return await prisma.$transaction(async tx => {
      const gates = await readMarketplaceAdmission(tx);
      return { DIGITAL: gates.DIGITAL_SALES.ready, PHYSICAL: gates.PHYSICAL_SALES.ready };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
  } catch {
    console.error(JSON.stringify({ event: 'marketplace-checkout-readiness-unavailable' }));
    return unavailable;
  }
}
export async function marketplaceCheckoutAvailable(formats: readonly MarketplaceSalesFormat[] = ['DIGITAL', 'PHYSICAL']): Promise<boolean> {
  if (!formats.length || formats.some(format => !['DIGITAL', 'PHYSICAL'].includes(format))) return false;
  const available = await marketplaceCheckoutFormatAvailability();
  return formats.every(format => available[format] === true);
}
