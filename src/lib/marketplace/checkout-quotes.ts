import { Prisma, type CheckoutQuote, type MarketplaceControl } from '@prisma/client';
import { z } from 'zod';
import { lockAssetReferences } from '@/lib/assets/references';
import { SubmissionError } from '@/lib/editor/submission-store';
import { digest } from '@/lib/pricing/offer';
import { checkoutInputDigest, normalizeCheckoutInput, type CheckoutInput } from './checkout-input';
import { listingMetadata } from './listings';
import { PERSONAL_USE_LICENSE, personalLicenseSchema } from './license';
import { requireMarketplaceQuoteAdmission, requireMarketplaceSalesAdmission, type MarketplaceAdmissionBasis } from './readiness-admission';
import { calculateMarketplace, customerPricing, requireCheckoutEconomics, type MarketplaceCalculation } from './pricing/engine';
import { lockPricingConfiguration, pricingDependencyVector } from './pricing/profiles';
import { MAX_BASKET_LINES, pricingIdentity } from './pricing/schema';
import { createScopedPricingDeclaration, readScopedPricingDeclaration, requireHistoryAwareScopedPricingDeclaration,
  scopedPricingDeclarationSchema, selectedScopedPricingVersion, type PricingSalesFormat } from './pricing/scopes';
import { CONTINUITY_EVIDENCE_SCHEMA_VERSION, recordQuoteDependencyEvidence, requireQuoteDependencyContinuity } from './pricing/continuity';
import { customerCheckoutQuoteSchema } from './checkout-contract';
import { requireVerifiedBuyer } from '@/lib/auth/email-verification';
import { declareCommerceProtocol } from '@/lib/auth/protocol';

const productSchema = z.object({
  listingId: pricingIdentity, versionId: pricingIdentity, rootId: pricingIdentity, authorId: pricingIdentity,
  listingRevision: z.number().int().positive(), reviewId: pricingIdentity, metadataDigest: z.string().regex(/^[a-f0-9]{64}$/),
  title: z.string(), authorName: z.string().nullable(), edition: z.number().int().positive(), printProfile: z.string().min(1),
  artifacts: z.array(z.object({ id: pricingIdentity, kind: z.enum(['PRINT', 'READING']), sha256: z.string().regex(/^[a-f0-9]{64}$/),
    byteLength: z.number().int().positive(), pageCount: z.number().int().positive().nullable(),
    widthPt: z.number().positive().nullable(), heightPt: z.number().positive().nullable() }).strict()).min(1).max(2),
}).strict();
/** Only the control authority that can actually gate this basket's sales scopes.
 * Catalog and listings flags never gate a sale, and production gates physical
 * sales alone, so a production-only control change cannot invalidate an
 * otherwise unchanged digital quote. The retained global revision stays
 * issuance provenance; it is no longer an acceptance seal. */
const controlDependenciesSchema = z.object({
  checkoutEnabled: z.boolean(),
  productionEnabled: z.boolean().nullable(),
  releaseApprovedAt: z.string().nullable(),
  releaseApprovedById: z.string().nullable(),
  releaseReference: z.string().nullable(),
}).strict();
function applicableControlDependencies(control: MarketplaceControl | null, formats: readonly string[]) {
  return controlDependenciesSchema.parse({
    checkoutEnabled: control?.checkoutEnabled === true,
    productionEnabled: formats.includes('PHYSICAL') ? control?.productionEnabled === true : null,
    releaseApprovedAt: control?.releaseApprovedAt?.toISOString() ?? null,
    releaseApprovedById: control?.releaseApprovedById ?? null,
    releaseReference: control?.releaseReference ?? null,
  });
}
const snapshotTerms = { products: z.array(productSchema).min(1).max(MAX_BASKET_LINES), calculation: z.unknown(),
  controlDependencies: controlDependenciesSchema.optional() };
const snapshotSchema = z.discriminatedUnion('version', [
  z.strictObject({ version: z.literal(1), ...snapshotTerms, license: personalLicenseSchema.optional(),
    pricingDeclaration: scopedPricingDeclarationSchema.optional() }),
  z.strictObject({ version: z.literal(2), ...snapshotTerms, license: personalLicenseSchema,
    pricingDeclaration: scopedPricingDeclarationSchema }),
]);
const basketFormats = (input: CheckoutInput): PricingSalesFormat[] =>
  [...new Set(input.basket.lines.map(line => line.format as PricingSalesFormat))].sort();
type QuoteProduct = z.infer<typeof productSchema>;
function json(value: unknown): Prisma.InputJsonValue { return JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue; }
export class CheckoutQuoteReviewRequired extends SubmissionError {
  readonly code = 'QUOTE_REVIEW_REQUIRED';
  constructor(message = 'Quote terms changed. Request and review a fresh quote.') { super(409, message); }
}
function changed(): never { throw new CheckoutQuoteReviewRequired(); }
function quoteTime(evaluatedAt: Date, expiresAt: Date) {
  const now = new Date();
  if (evaluatedAt > now || expiresAt <= now) {
    throw new CheckoutQuoteReviewRequired('This quote expired. Request and review a fresh quote.');
  }
  return now;
}

/** Shared order: pricing/control fence, asset/listing fence, buyer, listings in
 * stable ID order. No storage or payment-provider I/O occurs inside this fence. */
async function lockContext(tx: Prisma.TransactionClient, buyerId: string) {
  await lockPricingConfiguration(tx);
  await lockAssetReferences(tx);
  // FOR KEY SHARE does not conflict with a non-key User update, so an email
  // change or a verification write could commit between the admission check and
  // the order this transaction seals. FOR NO KEY UPDATE conflicts with every
  // other non-key writer while still allowing concurrent foreign-key references
  // to this account, which is exactly the serialization this gate needs.
  const users = await tx.$queryRaw<{ id: string }[]>`SELECT "id" FROM "User" WHERE "id" = ${buyerId} FOR NO KEY UPDATE`;
  if (!users.length) throw new SubmissionError(401, 'Sign in to continue');
  await tx.$queryRaw`SELECT "id" FROM "MarketplaceControl" WHERE "id" = 'marketplace' FOR SHARE`;
  const control = await tx.marketplaceControl.findUnique({ where: { id: 'marketplace' } });
  return control;
}
async function resolveProducts(tx: Prisma.TransactionClient, input: CheckoutInput): Promise<QuoteProduct[]> {
  const products: QuoteProduct[] = [];
  const ids = [...new Set(input.basket.lines.map(line => line.listingId))].sort();
  await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "MarketplaceListing" WHERE "id" IN (${Prisma.join(ids)}) ORDER BY "id" FOR UPDATE`);
  const listings = await tx.marketplaceListing.findMany({ where: { id: { in: ids } }, orderBy: { id: 'asc' }, include: {
    category: { select: { enabled: true } },
    reviews: { where: { decision: 'APPROVE' }, orderBy: { listingRevision: 'desc' }, take: 1 },
    version: { select: { id: true, rootSubmissionId: true, authorId: true, authorNameSnapshot: true, edition: true,
      qualification: { select: { printProfile: true } }, safetyState: { select: { suspended: true } },
      artifacts: { where: { kind: { in: ['PRINT', 'READING'] } }, orderBy: { kind: 'asc' },
        select: { id: true, kind: true, sha256: true, byteLength: true, pageCount: true, widthPt: true, heightPt: true } } } },
  } });
  if (listings.length !== ids.length) throw new CheckoutQuoteReviewRequired('A selected book or format is no longer available. Review your basket.');
  for (const listing of listings) {
    const listingId = listing.id;
    const version = listing.version;
    if (listing.status !== 'ACTIVE' || !listing.category?.enabled || !version.qualification || version.safetyState?.suspended ||
        version.rootSubmissionId !== listing.rootSubmissionId || version.authorId !== listing.authorId ||
        !version.artifacts.some(file => file.kind === 'PRINT') || input.basket.lines.some(line => line.listingId === listingId &&
          (line.versionId !== version.id || !(line.format === 'PHYSICAL' ? listing.physicalEnabled : listing.digitalEnabled)))) {
      throw new CheckoutQuoteReviewRequired('A selected book or format is no longer available. Review your basket.');
    }
    const review = listing.reviews[0];
    if (!review || review.listingRevision !== listing.revision || review.versionId !== version.id || review.metadataDigest !== digest(listingMetadata(listing))) changed();
    products.push(productSchema.parse({ listingId, versionId: version.id, rootId: listing.rootSubmissionId, authorId: version.authorId,
      listingRevision: listing.revision, reviewId: review.id, metadataDigest: review.metadataDigest, title: listing.title,
      authorName: version.authorNameSnapshot, edition: version.edition, printProfile: version.qualification.printProfile,
      artifacts: version.artifacts.map(file => ({ id: file.id, kind: file.kind, sha256: file.sha256, byteLength: file.byteLength,
        pageCount: file.pageCount, widthPt: file.widthPt, heightPt: file.heightPt })) }));
  }
  return products;
}
function calculationInput(buyerId: string, profileVersionId: string, input: CheckoutInput, products: QuoteProduct[], evaluatedAt: Date) {
  return { buyerId, profileVersionId, evaluatedAt: evaluatedAt.toISOString(),
    destination: { billingCountry: input.billingCountry, ...(input.shippingAddress ? {
      shippingCountry: input.shippingAddress.country, postcode: input.shippingAddress.postcode,
    } : {}) },
    lines: input.basket.lines.map(line => {
      const product = products.find(product => product.listingId === line.listingId && product.versionId === line.versionId);
      if (!product) changed();
      return { rootId: product.rootId, versionId: product.versionId, authorId: product.authorId, format: line.format, quantity: line.quantity };
    }),
  };
}
function customerQuote(quote: CheckoutQuote, products: QuoteProduct[], calculation: MarketplaceCalculation) {
  const pricing = customerPricing(calculation);
  return customerCheckoutQuoteSchema.parse({ id: quote.id, origin: 'MARKETPLACE' as const, evaluatedAt: quote.evaluatedAt.toISOString(), expiresAt: quote.expiresAt.toISOString(),
      license: snapshotSchema.parse(quote.snapshot).license ?? null,
    ...pricing, lines: pricing.lines.map(line => {
      const product = products.find(product => product.versionId === line.versionId)!;
      return { ...line, listingId: product.listingId, title: product.title, author: product.authorName, edition: product.edition,
        includedFiles: line.format === 'DIGITAL' ? product.artifacts.map(file => file.kind === 'PRINT' ? 'print-fold-pdf' : 'reading-pdf') : [] };
    }) });
}

/** Persists an opaque preview only. This never creates an order, provider request,
 * entitlement, commission posting, or permission to bypass release gates. */
export async function createCheckoutQuote(tx: Prisma.TransactionClient, buyerId: string, raw: unknown) {
  const input = normalizeCheckoutInput(raw);
  // Declares the commerce protocol this build implements so the database can
  // refuse a mismatched writer. Quote dependency evidence is a protected write.
  await declareCommerceProtocol(tx);
  const control = await lockContext(tx, buyerId);
  const formats = basketFormats(input);
  // Release first, before any per-basket work. The preflight cannot supply a
  // pricing basis because the basket is not priced yet, so it passes the
  // selection code and the digest is established from the locked configuration
  // inside the same fence the sale will use.
  await requireMarketplaceSalesAdmission(tx, formats, { code: input.code });
  const products = await resolveProducts(tx, input);
  const selected = await selectedScopedPricingVersion(tx, formats, input.code, () => new Date());
  const now = new Date(selected.evaluatedAt);
  const calculation = calculateMarketplace(selected.configuration, calculationInput(buyerId, selected.version.id, input, products, now));
  requireCheckoutEconomics(calculation);
  const snapshot = { version: 2, products, calculation, license: PERSONAL_USE_LICENSE,
    controlDependencies: applicableControlDependencies(control, formats),
    pricingDeclaration: createScopedPricingDeclaration(selected) };
  await requireMarketplaceQuoteAdmission(tx, formats, selected.configuration, snapshot.license,
    products.map(product => product.metadataDigest));
  quoteTime(now, selected.previewExpiresAt);
  const quote = await tx.checkoutQuote.create({ data: { buyerId, profileVersionId: selected.version.id, controlRevision: control?.revision ?? 0,
    input: json(input), inputDigest: checkoutInputDigest(buyerId, input), snapshot: json(snapshot), snapshotDigest: digest(snapshot),
    currency: 'GBP', chargePence: calculation.chargePence, evaluatedAt: now, expiresAt: selected.previewExpiresAt,
    evidenceSchemaVersion: CONTINUITY_EVIDENCE_SCHEMA_VERSION } });
  // Applicable semantic dependency keys, their monotonic generations and their
  // content digests are recorded with the quote. Nothing is ever backfilled for a
  // quote that predates this contract.
  await recordQuoteDependencyEvidence(tx, quote.id, formats);
  return customerQuote(quote, products, calculation);
}

async function ownedQuote(tx: Prisma.TransactionClient, buyerId: string, quoteId: string) {
  pricingIdentity.parse(quoteId);
  const quote = await tx.checkoutQuote.findFirst({ where: { id: quoteId, buyerId }, include: { profileVersion: true } });
  if (!quote) throw new SubmissionError(404, 'Quote not found');
  const input = normalizeCheckoutInput(quote.input);
  const snapshot = snapshotSchema.parse(quote.snapshot);
  if (quote.inputDigest !== checkoutInputDigest(buyerId, input) || quote.snapshotDigest !== digest(quote.snapshot) || quote.snapshotDigest !== digest(snapshot) ||
      quote.profileVersion.configurationDigest !== digest(quote.profileVersion.configuration)) changed();
  const calculation = calculateMarketplace(quote.profileVersion.configuration,
    calculationInput(buyerId, quote.profileVersionId, input, snapshot.products, quote.evaluatedAt));
  if (digest(calculation) !== digest(snapshot.calculation) || quote.currency !== calculation.currency || quote.chargePence !== calculation.chargePence) changed();
  requireCheckoutEconomics(calculation);
  const pricingDeclaration = snapshot.pricingDeclaration ? await readScopedPricingDeclaration(tx, snapshot.pricingDeclaration,
    quote.profileVersion, basketFormats(input), quote.evaluatedAt) : undefined;
  return { quote, input, products: snapshot.products, calculation, license: snapshot.license, pricingDeclaration,
    controlDependencies: snapshot.controlDependencies, snapshotVersion: snapshot.version };
}
export async function readCheckoutQuote(tx: Prisma.TransactionClient, buyerId: string, quoteId: string) {
  const { quote, products, calculation } = await ownedQuote(tx, buyerId, quoteId);
  return customerQuote(quote, products, calculation);
}

/** Acceptance prerequisite. The caller must
 * retain this transaction through order creation and unique quote consumption.
 * Accepted-request replay must be resolved before this preview-expiry check. */
export async function validateCheckoutQuoteForAcceptance(tx: Prisma.TransactionClient, buyerId: string, quoteId: string) {
  const control = await lockContext(tx, buyerId);
  // New-sale admission only. Browsing and nonbinding quote creation stay open to
  // an unverified account, and an idempotent accepted-request replay never
  // reaches this function, so it never needs verification.
  await requireVerifiedBuyer(tx, buyerId);
  await tx.$queryRaw`SELECT "id" FROM "CheckoutQuote" WHERE "id" = ${quoteId} AND "buyerId" = ${buyerId} FOR UPDATE`;
  // A consumed buyer-owned quote must never unlock a fresh browser request,
  // even when its old products or preview have since become unavailable.
  if (await tx.order.findFirst({ where: { checkoutQuoteId: quoteId, userId: buyerId }, select: { id: true } })) {
    throw new SubmissionError(409, 'This quote already has an order. Open your original order.');
  }
  const saved = await ownedQuote(tx, buyerId, quoteId);
  const formats = basketFormats(saved.input);
  await requireMarketplaceSalesAdmission(tx, formats, { code: saved.input.code });
  if (saved.snapshotVersion !== 2 || !saved.pricingDeclaration || !saved.license) changed();
  const products = await resolveProducts(tx, saved.input);
  // Capability-scoped invalidation only: an unrelated capability change must not
  // force a fresh review, while a change to the authority this basket depends on
  // still does. Quotes issued before the snapshot recorded those dependencies
  // fail closed and require a fresh review.
  if (!saved.controlDependencies || digest(applicableControlDependencies(control, formats)) !== digest(saved.controlDependencies) ||
      digest(products) !== digest(saved.products)) changed();
  const acceptanceTime = () => quoteTime(saved.quote.evaluatedAt, saved.quote.expiresAt);
  // Historical provenance at the quote's own timepoint, then the current
  // applicable selection recomputed after the locks. Composite identity is
  // provenance, so an equivalent replacement no longer invalidates the quote.
  await requireHistoryAwareScopedPricingDeclaration(tx, saved.pricingDeclaration, saved.quote.profileVersion, formats,
    saved.input.code, saved.quote.evaluatedAt, acceptanceTime)
    .catch(error => {
      if (error instanceof SubmissionError && error.status === 409 && !(error instanceof CheckoutQuoteReviewRequired)) changed();
      throw error;
    });
  // Semantic staleness: applicable dependency generations, content digests and
  // live authority must still match what this quote recorded.
  if (saved.quote.evidenceSchemaVersion !== CONTINUITY_EVIDENCE_SCHEMA_VERSION) changed();
  await requireQuoteDependencyContinuity(tx, quoteId, formats).catch(error => {
    if (error instanceof SubmissionError && error.status === 409 && !(error instanceof CheckoutQuoteReviewRequired)) changed();
    throw error;
  });
  await requireMarketplaceQuoteAdmission(tx, formats, saved.quote.profileVersion.configuration, saved.license,
    products.map(product => product.metadataDigest));
  acceptanceTime();
  return saved;
}

/** The admission basis of an already accepted quote.
 *
 * Payment attempt creation and issuance revalidation must check the launch
 * record against exactly what the buyer accepted, never against today's listing
 * state or today's winning pricing profile: sold terms remain authoritative
 * after listing withdrawal or pricing-profile expiry. The configuration comes
 * from the quote's own immutable profile version and the listings from its
 * sealed snapshot, so a withdrawn listing still resolves to the digest the
 * record approved and a re-priced profile cannot silently re-open a sale the
 * record never approved.
 *
 * Returns null when the order has no accepted quote or its retained basis is
 * unreadable. The caller must then refuse rather than guess a basis. */
export async function acceptedQuoteAdmissionBasis(tx: Prisma.TransactionClient,
  checkoutQuoteId: string | null): Promise<MarketplaceAdmissionBasis | null> {
  if (!checkoutQuoteId) return null;
  const quote = await tx.checkoutQuote.findUnique({ where: { id: checkoutQuoteId },
    include: { profileVersion: { select: { configuration: true, configurationDigest: true } } } });
  if (!quote || quote.profileVersion.configurationDigest !== digest(quote.profileVersion.configuration)) return null;
  let snapshot: z.infer<typeof snapshotSchema>;
  let input: CheckoutInput;
  try {
    snapshot = snapshotSchema.parse(quote.snapshot);
    input = normalizeCheckoutInput(quote.input);
  } catch { return null; }
  if (snapshot.version !== 2 || !snapshot.license) return null;
  try {
    return { pricing: pricingDependencyVector(quote.profileVersion.configuration, basketFormats(input)),
      license: snapshot.license, listingDigests: snapshot.products.map(product => product.metadataDigest) };
  } catch { return null; }
}
