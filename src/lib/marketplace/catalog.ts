import type { Prisma } from '@prisma/client';
import { z } from 'zod';
import { SubmissionError } from '@/lib/editor/submission-store';
import { requireMarketplaceCapability } from './readiness';
import { ScopedPricingUnconfigured, selectedScopedPricingVersion, type PricingSalesFormat } from './pricing/scopes';
import { catalogPrices } from './pricing/catalog-prices';
import { MarketplacePricingError } from './pricing/money';
import { normalizeBasketSelection } from './basket';

export const catalogQuerySchema = z.object({
  q: z.string().trim().max(120).default(''), category: z.string().max(100).default(''),
  tag: z.string().trim().max(40).transform(value => value.normalize('NFKC').toLowerCase()).default(''),
  format: z.enum(['all', 'physical', 'digital']).default('all'), page: z.coerce.number().int().min(1).max(10000).default(1),
}).strict();
export const CATALOG_PAGE_SIZE = 24;
export const visibleListingWhere: Prisma.MarketplaceListingWhereInput = {
  status: 'ACTIVE', category: { enabled: true },
  version: { qualification: { isNot: null }, OR: [{ safetyState: { is: null } }, { safetyState: { suspended: false } }] },
};
const publicSelection = {
  id: true, rootSubmissionId: true, slug: true, title: true, description: true, tags: true, physicalEnabled: true, digitalEnabled: true,
  category: { select: { slug: true, name: true } },
  version: { select: { id: true, edition: true, authorNameSnapshot: true,
    artifacts: { where: { kind: { in: ['PRINT', 'READING'] } }, select: { kind: true } } } },
  coverMedia: { select: { id: true, width: true, height: true } },
  previewMedia: { select: { id: true, width: true, height: true } },
} satisfies Prisma.MarketplaceListingSelect;

type PublicRow = Prisma.MarketplaceListingGetPayload<{ select: typeof publicSelection }>;
type CatalogPricing = Awaited<ReturnType<typeof selectedScopedPricingVersion>> | null;

/** A row is priced from the scoped composite reviewed for exactly the formats it
 * offers. Legacy profile activation is not catalog authority: a scope that was
 * never activated, or a retained scope that no longer reconciles, displays no
 * price at all rather than a price derived from a different review. */
function rowFormats(row: Pick<PublicRow, 'physicalEnabled' | 'digitalEnabled'>): PricingSalesFormat[] {
  return [...(row.digitalEnabled ? ['DIGITAL' as const] : []), ...(row.physicalEnabled ? ['PHYSICAL' as const] : [])];
}
async function scopedCatalogPricing(tx: Prisma.TransactionClient, formats: PricingSalesFormat[]): Promise<CatalogPricing> {
  if (!formats.length) return null;
  try { return await selectedScopedPricingVersion(tx, formats, null, () => new Date()); }
  catch (error) {
    if (error instanceof ScopedPricingUnconfigured) return null;
    if (error instanceof MarketplacePricingError && (error.code === 'INVALID_CONFIGURATION' || error.code === 'INVALID_CODE')) return null;
    if (error instanceof SubmissionError && error.status === 409) {
      // Withholding a price is safe; hiding a retained-state conflict is not.
      console.warn('Marketplace catalog withheld prices for an unreconciled scoped pricing state.', error.message);
      return null;
    }
    throw error;
  }
}
function pricingResolver(tx: Prisma.TransactionClient) {
  const resolved = new Map<string, Promise<CatalogPricing>>();
  return (row: Pick<PublicRow, 'physicalEnabled' | 'digitalEnabled'>) => {
    const formats = rowFormats(row);
    const key = formats.join(',');
    const cached = resolved.get(key);
    if (cached) return cached;
    const pending = scopedCatalogPricing(tx, formats);
    resolved.set(key, pending);
    return pending;
  };
}
function publicDto(row: PublicRow, pricing: CatalogPricing) {
  const image = (value: PublicRow['coverMedia']) => value ? {
    url: `/api/shop/${encodeURIComponent(row.slug)}/media/${encodeURIComponent(value.id)}`, width: value.width, height: value.height,
  } : null;
  return { id: row.id, slug: row.slug, title: row.title, description: row.description, tags: row.tags,
    category: row.category, versionId: row.version.id, edition: row.version.edition,
    author: row.version.authorNameSnapshot, formats: { physical: row.physicalEnabled, digital: row.digitalEnabled },
    digitalFiles: row.digitalEnabled ? row.version.artifacts.map(file => file.kind === 'PRINT' ? 'print-fold-pdf' : 'reading-pdf') : [],
    cover: image(row.coverMedia), preview: image(row.previewMedia),
    prices: pricing ? { ...catalogPrices(pricing.configuration, row.rootSubmissionId, { physical: row.physicalEnabled, digital: row.digitalEnabled }),
      validUntil: pricing.previewExpiresAt.toISOString() } : null };
}
export type CatalogProduct = ReturnType<typeof publicDto>;

export async function requireCatalog(tx: Prisma.TransactionClient) {
  const controls = await tx.marketplaceControl.findUnique({ where: { id: 'marketplace' } });
  requireMarketplaceCapability('catalog', controls, { commercialConfigurationApproved: false, storageRetentionVerified: false });
}
export async function catalogSearch(tx: Prisma.TransactionClient, raw: unknown) {
  await requireCatalog(tx);
  const input = catalogQuerySchema.parse(raw);
  const where: Prisma.MarketplaceListingWhereInput = { AND: [visibleListingWhere,
    ...(input.q ? [{ OR: [{ title: { contains: input.q, mode: 'insensitive' as const } },
      { description: { contains: input.q, mode: 'insensitive' as const } },
      { version: { authorNameSnapshot: { contains: input.q, mode: 'insensitive' as const } } }] }] : []),
    ...(input.category ? [{ category: { slug: input.category } }] : []),
    ...(input.tag ? [{ tags: { has: input.tag } }] : []),
    ...(input.format === 'physical' ? [{ physicalEnabled: true }] : input.format === 'digital' ? [{ digitalEnabled: true }] : []),
  ] };
  const [rows, total, categories] = await Promise.all([
    tx.marketplaceListing.findMany({ where, select: publicSelection, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      skip: (input.page - 1) * CATALOG_PAGE_SIZE, take: CATALOG_PAGE_SIZE }),
    tx.marketplaceListing.count({ where }),
    tx.category.findMany({ where: { enabled: true }, select: { slug: true, name: true }, orderBy: { name: 'asc' } }),
  ]);
  const resolvePricing = pricingResolver(tx);
  return { products: await Promise.all(rows.map(async row => publicDto(row, await resolvePricing(row)))),
    total, page: input.page, pageSize: CATALOG_PAGE_SIZE, categories };
}
export async function catalogProduct(tx: Prisma.TransactionClient, slug: string) {
  await requireCatalog(tx);
  const row = await tx.marketplaceListing.findFirst({ where: { AND: [visibleListingWhere, { slug }] }, select: publicSelection });
  if (!row) throw new SubmissionError(404, 'Book not found');
  return publicDto(row, await pricingResolver(tx)(row));
}

/** Public basket display only. A missing, changed, withdrawn, or unsupported
 * edition has the same response and never resolves to a newer edition. */
export async function catalogBasket(tx: Prisma.TransactionClient, raw: unknown) {
  await requireCatalog(tx);
  const basket = normalizeBasketSelection(raw);
  const rows = await tx.marketplaceListing.findMany({ where: { AND: [visibleListingWhere,
    { id: { in: basket.lines.map(line => line.listingId) } }] }, select: publicSelection });
  const resolvePricing = pricingResolver(tx);
  return { lines: await Promise.all(basket.lines.map(async line => {
    const row = rows.find(row => row.id === line.listingId && row.version.id === line.versionId &&
      (line.format === 'PHYSICAL' ? row.physicalEnabled : row.digitalEnabled));
    return { selection: line, product: row ? publicDto(row, await resolvePricing(row)) : null };
  })) };
}
export type CatalogBasket = Awaited<ReturnType<typeof catalogBasket>>;

/** Internal transport authorization. Never return this storage descriptor to a
 * customer; recheck this query after any external storage work as well. */
export async function catalogMedia(tx: Prisma.TransactionClient, slug: string, mediaId: string) {
  await requireCatalog(tx);
  const listing = await tx.marketplaceListing.findFirst({ where: { AND: [visibleListingWhere, { slug },
    { OR: [{ coverMediaId: mediaId }, { previewMediaId: mediaId }] }] }, select: { id: true, versionId: true, revision: true } });
  if (!listing) throw new SubmissionError(404, 'Image not found');
  const media = await tx.publicationPublicMedia.findFirst({ where: { id: mediaId, versionId: listing.versionId } });
  if (!media) throw new SubmissionError(404, 'Image not found');
  return { listing, media };
}
