import { createHash, randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { chromium } from '@playwright/test';
import { PDFDocument } from 'pdf-lib';
import * as storage from '@/lib/s3';
import { purchasedPdfResponse, PURCHASE_DOWNLOAD_LIMITS } from '@/lib/marketplace/purchased-downloads';
import { afterEach, expect, it, vi } from 'vitest';
import { Prisma } from '@prisma/client';
import { db } from '../fixtures/database';
import { syntheticMarketplacePricing } from '../fixtures/marketplace-pricing';
import { createEmptySubmissionPageSeeds } from '@/lib/editor/validation';
import { registerPublicationVersion } from '@/lib/marketplace/publications';
import { preparePublicationQualification, publishPublicationQualification } from '@/lib/marketplace/publication-qualification';
import { createListing, editListing, publishRightsPolicy, reviewListing, saveCategory, setPublicationSuspension, submitListing, withdrawListing } from '@/lib/marketplace/listings';
import { publishPricingVersion, savePricingDraft } from '@/lib/marketplace/pricing/profiles';
import { createCheckoutQuote, readCheckoutQuote, validateCheckoutQuoteForAcceptance } from '@/lib/marketplace/checkout-quotes';
import { activateScopedPricingVersion, deactivateScopedPricingVersion, type ScopedPricingDeclaration } from '@/lib/marketplace/pricing/scopes';
import { digest } from '@/lib/pricing/offer';
import { updateMarketplaceControls } from '@/lib/marketplace/control';
import type { MarketplaceCalculation } from '@/lib/marketplace/pricing/engine';
import * as readiness from '@/lib/marketplace/readiness';
import * as admission from '@/lib/marketplace/readiness-admission';
import { acceptMarketplaceQuote } from '@/lib/marketplace/accepted-order';
import { consumeEmailVerificationToken, issueEmailVerificationToken } from '@/lib/auth/email-verification';
import { PERSONAL_USE_LICENSE } from '@/lib/marketplace/license';
import { adminOrderView, customerOrderView, withFulfillmentReview } from '@/lib/marketplace/order-readers';
import { applyOrderLifecycle } from '@/lib/orders/lifecycle';
import { projectPayment, type CanonicalPaymentProof } from '@/lib/orders/payment-state';
import { buildMarketplaceCheckoutRequest } from '@/lib/stripe';
import * as stripeService from '@/lib/stripe';
import * as paymentProvider from '@/lib/orders/payment-provider';
import { reconcileOrderPayment, recordAdminReconciliation, releasePaymentHold } from '@/lib/orders/payment-reconciliation';
import { issuePaymentAttempt, PAYMENT_RECOVERY_WINDOW_MS, preparePaymentAttempt } from '@/lib/orders/payment-attempts';
import { hasMarketplaceTerminalProof, validMarketplaceAttemptTerms } from '@/lib/marketplace/payment-terms';
import { findPurchasedEdition, listPurchasedEditions, purchasedEditionView, requirePurchasedArtifact } from '@/lib/marketplace/purchases';
import { recordExternalMarketplaceRefund, reserveMarketplaceRefund, resolveMarketplaceRefund } from '@/lib/marketplace/refunds';
import { recordMarketplaceDisputeLoss, reconcileMarketplaceDisputeLoss } from '@/lib/marketplace/dispute-loss';
import * as paymentReconciliation from '@/lib/orders/payment-reconciliation';
import { issueMarketplaceRefund, reconcileExternalMarketplaceRefund, reconcileMarketplaceRefund, REFUND_RECOVERY_WINDOW_MS } from '@/lib/marketplace/refund-dispatch';
import * as refundProvider from '@/lib/marketplace/refund-provider';
import { authorCommissionBalances, authorCommissionStatement, recordCommissionPolicy, recordUnknownPayout, releaseDigitalCommission, releasePhysicalCommission, physicalReleaseStatus, reserveAuthorPayout, resolveAuthorPayout } from '@/lib/marketplace/commissions';
import { adminAuthorFinance, adminFinanceOverview, adminOrderFinance, authorEarnings } from '@/lib/marketplace/finance-readers';
import { requestMarketplaceCancellation } from '@/lib/marketplace/cancellations';
import { requestCheckoutCancellation, recoverCheckoutCancellation } from '@/lib/marketplace/checkout-cancellations';
import * as closureProvider from '@/lib/orders/checkout-cancellation-provider';
import { adminProductionJobs, adminProductionManifest, adminProductionOverview, listProductionJobs, readProductionManifest, requireProductionArtifact } from '@/lib/marketplace/production';
import { productionPdfResponse } from '@/lib/marketplace/production-downloads';
import { prepareProductionReservation, reserveProductionItem, updateProductionLease, recordProductionExecution, productionExecutionView,
  recoverStartedProduction, readProductionClaim } from '@/lib/marketplace/production-leases';
import { prepareReprintAuthorization, authorizeReprint, prepareReprintClaim, reserveReprint, readReprint,
  recordReprintExecution, updateReprintLease, recoverStartedReprint, closeReprintUnstarted,
  listReprints, readReprintClaims, readReprintEvents, requireReprintArtifact } from '@/lib/marketplace/production-reprints';
import { prisma } from '@/lib/prisma';
import * as rateLimit from '@/lib/rate-limit';
import type { PaymentAttempt } from '@prisma/client';
import { auth } from '@/auth';
import * as productionReservationRoute from '@/app/api/production/v1/jobs/[id]/items/[itemId]/reservation/route';
import * as productionHistoryRoute from '@/app/api/production/v1/jobs/[id]/items/[itemId]/claims/[claimId]/route';
import { POST as productionLeaseRoute } from '@/app/api/production/v1/jobs/[id]/items/[itemId]/claims/[claimId]/lease/route';
import { POST as productionExecutionRoute } from '@/app/api/production/v1/jobs/[id]/items/[itemId]/claims/[claimId]/execution/route';
import * as adminReservationRoute from '@/app/api/admin/marketplace/production/jobs/[id]/items/[itemId]/reservation/route';
import * as adminHistoryRoute from '@/app/api/admin/marketplace/production/jobs/[id]/items/[itemId]/claims/[claimId]/route';
import { POST as adminLeaseRoute } from '@/app/api/admin/marketplace/production/jobs/[id]/items/[itemId]/claims/[claimId]/lease/route';
import { POST as adminExecutionRoute } from '@/app/api/admin/marketplace/production/jobs/[id]/items/[itemId]/claims/[claimId]/execution/route';
import { POST as adminRecoveryRoute } from '@/app/api/admin/marketplace/production/jobs/[id]/items/[itemId]/claims/[claimId]/recovery/route';
import { fulfillmentOrderInclude } from '@/lib/marketplace/fulfillment-status';
import { GET as productionOverviewRoute } from '@/app/api/admin/marketplace/production/overview/route';
import { GET as customerOrderDetailRoute } from '@/app/api/orders/[id]/route';
import { GET as adminOrderDetailRoute } from '@/app/api/admin/orders/[id]/route';

vi.mock('@/auth', () => ({ auth: vi.fn() }));
const json = (value: unknown) => JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllEnvs(); });
async function rehearsal(work: (tx: Prisma.TransactionClient) => Promise<void>) {
  const rollback = new Error('ROLLBACK_MARKETPLACE_QUOTES');
  try { await db.$transaction(async tx => { await work(tx); await tx.$executeRawUnsafe('SET CONSTRAINTS ALL IMMEDIATE'); throw rollback; }, { timeout: 30000 }); }
  catch (error) { if (error !== rollback) throw error; }
}
async function rejected(tx: Prisma.TransactionClient, work: () => PromiseLike<unknown>, text: string) {
  await tx.$executeRawUnsafe('SAVEPOINT invalid_quote_write');
  await expect(work()).rejects.toThrow(text);
  await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT invalid_quote_write');
}
async function pricing(tx: Prisma.TransactionClient, adminId: string, configuration = syntheticMarketplacePricing(), code: string | null = null, endsAt: string | null = null) {
  const draft = { configuration, kind: code ? 'CODE' : 'STANDARD', code, startsAt: null, endsAt };
  const profile = await savePricingDraft(tx, adminId, { profileId: null, expectedRevision: null, name: 'Synthetic quote pricing', draft, reason: 'Synthetic quotation rehearsal' });
  const { version } = await publishPricingVersion(tx, adminId, profile.id, { expectedRevision: 1, approved: true, evidenceReference: 'Not launch commercial approval' });
  const client = { $transaction: (work: (value: Prisma.TransactionClient) => Promise<unknown>) => work(tx) } as unknown as typeof db;
  await activateScopedPricingVersion(adminId, profile.id, { expectedRevision: 2, versionId: version.id, formats: ['DIGITAL', 'PHYSICAL'],
    expectedGenerations: { DIGITAL: 0, PHYSICAL: 0 },
    destinations: [{ billingCountry: 'GB', shippingCountry: 'GB', postcode: 'SW1A 1AA' }], reason: 'Synthetic activation',
    acknowledgeWarnings: true, acknowledgeManualQuotes: true, hardLimitOverrideReason: 'Synthetic activation only; actual quotes still enforce hard limits' }, client);
  return { profile, version, draft, client };
}
async function retireQuotePricing(tx: Prisma.TransactionClient, adminId: string, profileId: string, reason: string) {
  return deactivateScopedPricingVersion(tx, adminId, profileId, {
    formats: ['DIGITAL', 'PHYSICAL'], expectedGenerations: { DIGITAL: 1, PHYSICAL: 1 }, reason,
  });
}
async function setup(tx: Prisma.TransactionClient, config = syntheticMarketplacePricing(), reading = false, masters?: { print: Buffer; reading: Buffer }) {
  const key = randomUUID();
  const author = await tx.user.create({ data: { email: `quote-author-${key}@example.invalid`, passwordHash: 'synthetic', name: 'Zoë' } });
  const buyer = await tx.user.create({ data: { email: `quote-buyer-${key}@example.invalid`, passwordHash: 'synthetic' } });
  const admin = await tx.user.create({ data: { email: `quote-admin-${key}@example.invalid`, passwordHash: 'synthetic', role: 'ADMIN' } });
  // Acceptance and every marketplace payment admission require the buyer to hold
  // a currently verified address. Confirm it through the production path — issue
  // and consume a token for the revision the account holds now — instead of
  // writing the columns, so this fixture can never drift from the gate it has to
  // satisfy. The author is confirmed too because a self-purchase fixture buys as
  // the author.
  for (const account of [author, buyer]) {
    const issued = await issueEmailVerificationToken(tx, { userId: account.id });
    await consumeEmailVerificationToken(tx, { token: issued.token });
  }
  const source = await tx.submission.create({ data: { userId: author.id, mode: 'EDITOR', status: 'APPROVED', title: 'The quoted moon', pdfS3Key: `private/${key}.pdf`,
    ...(reading ? { readingPdfS3Key: `private/${key}-reading.pdf` } : {}),
    pages: { create: createEmptySubmissionPageSeeds().map(({ pageLabel, order, sceneJson }) => ({ pageLabel, order, sceneJson })) } } });
  const version = await registerPublicationVersion(tx, source.id, { kind: 'IMPORTED_UNKNOWN', requesterId: author.id });
  const qualification = await preparePublicationQualification(tx, admin.id, version.id, { printProfile: 'synthetic-fold', evidenceReference: 'Synthetic only' });
  const printDigest = masters ? createHash('sha256').update(masters.print).digest('hex') : 'a'.repeat(64);
  const readingDigest = masters ? createHash('sha256').update(masters.reading).digest('hex') : 'c'.repeat(64);
  await publishPublicationQualification(tx, qualification, { artifacts: [{ kind: 'PRINT', storageKey: `publications/${version.id}/print/${printDigest}`,
    storageVersionId: 'synthetic-v1', sha256: printDigest, byteLength: masters?.print.length ?? 100, contentType: 'application/pdf', pageCount: 1, widthPt: 841.89, heightPt: 595.28 },
        ...(reading ? [{ kind: 'READING' as const, storageKey: `publications/${version.id}/reading/${readingDigest}`, storageVersionId: 'synthetic-reading-v1',
          sha256: readingDigest, byteLength: masters?.reading.length ?? 100, contentType: 'application/pdf', pageCount: 8, widthPt: 209.76, heightPt: 297.64 }] : [])], sources: [] });
  const cover = await tx.publicationPublicMedia.create({ data: { versionId: version.id, kind: 'COVER', storageKey: `publications/${version.id}/media-cover/${'b'.repeat(64)}`,
    sha256: 'b'.repeat(64), byteLength: 100, contentType: 'image/webp', width: 600, height: 800, createdById: admin.id, evidenceReference: 'Synthetic cover' } });
  const category = await saveCategory(tx, admin.id, { slug: `quote-stories-${key}`, name: 'Stories', enabled: true });
  const policy = await publishRightsPolicy(tx, admin.id, { version: key, text: 'Synthetic consent only', evidenceReference: 'Synthetic legal review' });
  const metadata = { versionId: version.id, title: 'The quoted moon', description: 'A synthetic quote test.', categoryId: category.id, tags: [],
    physicalEnabled: true, digitalEnabled: true, coverMediaId: cover.id, previewMediaId: null };
  const listing = await createListing(tx, author.id, { ...metadata, slug: `quoted-moon-${key}` });
  await submitListing(tx, author.id, listing.id, { expectedRevision: 1, policyId: policy.id, policyDigest: policy.textDigest, accepted: true });
  await reviewListing(tx, admin.id, listing.id, { expectedRevision: 1, decision: 'APPROVE', reason: 'Synthetic review' });
  const selected = await pricing(tx, admin.id, config);
  const digital = { listingId: listing.id, versionId: version.id, format: 'DIGITAL' as const, quantity: 1 };
  const physical = { ...digital, format: 'PHYSICAL' as const, quantity: 3 };
  const input = { basket: { version: 1, lines: [digital, physical] }, code: null, billingCountry: 'GB',
    shippingAddress: { name: 'Synthetic Reader', line1: '1 Test Lane', line2: null, city: 'London', region: null, postcode: 'SW1A 1AA', country: 'GB' } };
  return { author, buyer, admin, source, version, listing, category, metadata, selected, digital, physical, input };
}
// Synthetic gates only inside isolated rollback rehearsals, never runtime authority.
function enableForTest() {
  vi.spyOn(readiness, 'requireMarketplaceCapability').mockImplementation(() => {});
  vi.spyOn(admission, 'requireMarketplaceSalesAdmission').mockResolvedValue();
  vi.spyOn(admission, 'requireMarketplaceQuoteAdmission').mockResolvedValue();
  vi.spyOn(admission, 'requireMarketplaceProductionAdmission').mockResolvedValue();
}
function restoreTestAdmission() {
  vi.mocked(readiness.requireMarketplaceCapability).mockRestore();
  vi.mocked(admission.requireMarketplaceSalesAdmission).mockRestore();
  vi.mocked(admission.requireMarketplaceQuoteAdmission).mockRestore();
  vi.mocked(admission.requireMarketplaceProductionAdmission).mockRestore();
}
function acceptance(quoteId: string) { return { quoteId, requestKey: randomUUID(), acceptTerms: true, licenseVersion: PERSONAL_USE_LICENSE.version }; }
function transactionClient(tx: Prisma.TransactionClient) {
  return { order: tx.order, paymentAttempt: tx.paymentAttempt, paymentEvent: tx.paymentEvent,
    paymentAttemptDispatch: tx.paymentAttemptDispatch, paymentAttemptDispatchResult: tx.paymentAttemptDispatchResult,
    checkoutCancellationRequest: tx.checkoutCancellationRequest,
    $transaction: (work: (value: Prisma.TransactionClient) => Promise<unknown>) => work(tx) } as unknown as typeof db;
}
async function stageOrdersOnlyInsideRollback(tx: Prisma.TransactionClient) {
  // Only inside rehearsal's mandatory rollback: never persist a disabled barrier.
  await tx.$executeRawUnsafe('ALTER TABLE "Order" DROP CONSTRAINT "Order_marketplace_not_yet_enabled"');
}
/** Synthetic released control row, only inside isolated rollback rehearsals. Every
 * build capability is deliberately false, so `updateMarketplaceControls` can never
 * grant checkout authority; record the released state directly and let the governed
 * update path revoke it. */
async function releasedControl(tx: Prisma.TransactionClient, adminId: string) {
  const now = new Date();
  await tx.$executeRaw`INSERT INTO "MarketplaceControl" ("id", "revision", "catalogEnabled", "listingsEnabled", "checkoutEnabled",
    "productionEnabled", "releaseApprovedAt", "releaseApprovedById", "releaseReference", "updatedAt")
    VALUES ('marketplace', 1, true, true, true, true, ${now}, ${adminId}, 'Synthetic rehearsal release', ${now})`;
}

async function settledPurchase(tx: Prisma.TransactionClient, reading = true, masters?: { print: Buffer; reading: Buffer }) {
  const f = await setup(tx, syntheticMarketplacePricing(), reading, masters);
  enableForTest(); await stageOrdersOnlyInsideRollback(tx);
  const quote = await createCheckoutQuote(tx, f.buyer.id, f.input);
  const { order } = await acceptMarketplaceQuote(f.buyer.id, acceptance(quote.id), transactionClient(tx));
  const settled = await applyOrderLifecycle(tx, order.id, { source: 'admin', operatorId: f.admin.id,
    update: { status: 'PAID', manualSettlement: { confirmed: true, method: 'CASH', reference: 'Synthetic purchased download payment' } } });
  expect(settled.ok).toBe(true);
  const grant = await tx.downloadEntitlement.findFirstOrThrow({ where: { buyerId: f.buyer.id } });
  return { ...f, order, grant };
}

const refundInput = (orderItemId: string, grossPence: number, canceledQuantity = 0, shippingPence = 0) => ({
  requestKey: randomUUID(), reason: 'Synthetic financial adjustment only', lines: [{ orderItemId, grossPence, canceledQuantity }], shippingPence,
});
const manualRefundResult = (status: 'SUCCEEDED' | 'FAILED' = 'SUCCEEDED') => ({ source: 'MANUAL', confirmed: true, status, reference: `synthetic-${randomUUID()}` });
const unpaidCancellation = () => ({ kind: 'UNPAID_CLOSED' as const, requestKey: randomUUID(), reason: 'Synthetic reviewed unstarted cancellation' });
async function unpaidPurchase(tx: Prisma.TransactionClient) {
  const f = await setup(tx); enableForTest(); await stageOrdersOnlyInsideRollback(tx); const provider = mockMarketplaceIssuance();
  const quote = await createCheckoutQuote(tx, f.buyer.id, f.input);
  const { order } = await acceptMarketplaceQuote(f.buyer.id, acceptance(quote.id), transactionClient(tx));
  return { ...f, order, provider };
}
const checkoutRequest = () => ({ requestKey: randomUUID(), reason: 'Synthetic reviewed started checkout recovery' });
function closureProof(attempt: PaymentAttempt, status: 'open' | 'expired' | 'complete' = 'expired'): closureProvider.CheckoutClosure {
  const sessionId = attempt.sessionId ?? `cs_${attempt.id}`;
  return { attemptId: attempt.id, sessionId, paymentIntentId: status === 'complete' ? `pi_${attempt.id}` : null,
    sessionStatus: status, sessionPaymentStatus: status === 'complete' ? 'paid' : 'unpaid',
    intentStatus: status === 'complete' ? 'succeeded' : null, recoveryEnabled: false,
    financialProof: { attemptId: attempt.id, sessionId, paymentIntentId: status === 'complete' ? `pi_${attempt.id}` : null,
      expectedAccountId: 'acct_synthetic', accountId: 'acct_synthetic', expectedLivemode: false, livemode: false,
      expectedMinorAmount: attempt.expectedMinorAmount, amountMinor: attempt.expectedMinorAmount, currency: 'GBP',
      status: status === 'complete' ? 'SUCCEEDED' : status === 'open' ? 'OPEN' : 'EXPIRED', receivedMinor: status === 'complete' ? attempt.expectedMinorAmount : 0,
      refunds: [], disputes: [], reviewReasons: [], unmatchedSessionIds: [] } };
}
async function recoveryPurchase(tx: Prisma.TransactionClient, mode: 'tracked' | 'unstarted' | 'untracked' | 'unknown' | 'unfinished' = 'tracked') {
  const f = await unpaidPurchase(tx), client = transactionClient(tx);
  const attempt = await preparePaymentAttempt(f.order.id, 'Ignored', null, client);
  if (mode === 'tracked') await issuePaymentAttempt(attempt.id, client);
  if (mode === 'unknown') { f.provider.create.mockRejectedValueOnce(new Error('Synthetic unknown invocation'));
    await expect(issuePaymentAttempt(attempt.id, client)).rejects.toThrow('unknown invocation'); }
  if (mode === 'untracked') await tx.paymentAttempt.update({ where: { id: attempt.id }, data: {
    status: 'AMBIGUOUS', providerAccountId: 'acct_synthetic', requestStartedAt: new Date() } });
  if (mode === 'unfinished') {
    await tx.$executeRaw`SET CONSTRAINTS "PaymentAttemptDispatch_complete" DEFERRED`;
    const [request] = await tx.$queryRaw<{ digest: string }[]>`SELECT "marketplace_checkout_request_digest"("providerRequest") AS digest FROM "PaymentAttempt" WHERE "id" = ${attempt.id}`;
    await tx.paymentAttemptDispatch.create({ data: { attemptId: attempt.id, initialRequest: true,
      providerAccountId: 'acct_synthetic', livemode: false, requestDigest: request.digest } });
    await tx.paymentAttempt.update({ where: { id: attempt.id }, data: { status: 'AMBIGUOUS',
      providerAccountId: 'acct_synthetic', requestStartedAt: new Date() } });
    await tx.$executeRaw`SET CONSTRAINTS "PaymentAttemptDispatch_complete" IMMEDIATE`;
  }
  const input = checkoutRequest();
  const { request } = await requestCheckoutCancellation(tx, f.admin.id, f.order.id, input);
  return { ...f, client, attempt: await tx.paymentAttempt.findUniqueOrThrow({ where: { id: attempt.id } }), input, request };
}
it.each(['tracked', 'unstarted'] as const)('recovery atomically closes %s checkout and exact replay never repeats expiry', async mode => rehearsal(async tx => {
  const f = await recoveryPurchase(tx, mode), before = await tx.order.findUniqueOrThrow({ where: { id: f.order.id } });
  const facts = vi.spyOn(closureProvider, 'readCanonicalCheckoutClosure').mockImplementation(async a => closureProof(a));
  const expire = vi.spyOn(stripeService, 'expireCheckoutSession').mockResolvedValue();
  expect(await recoverCheckoutCancellation(f.request.id, f.admin.id, f.client)).toMatchObject({ status: 'CLOSED_UNPAID' });
  expect(await tx.order.findUniqueOrThrow({ where: { id: f.order.id } })).toMatchObject({ status: 'CANCELLED', paidAt: null,
    stripeSessionId: before.stripeSessionId, expectedMinorAmount: before.expectedMinorAmount });
  expect(await tx.marketplaceCancellation.findFirstOrThrow({ where: { orderId: f.order.id } })).toMatchObject({
    kind: 'UNPAID_RECOVERED_CLOSED', checkoutCancellationId: f.request.id, refundId: null });
  expect(await tx.marketplaceSettlement.count({ where: { orderId: f.order.id } })).toBe(0);
  facts.mockClear(); expect((await requestCheckoutCancellation(tx, f.admin.id, f.order.id, f.input)).created).toBe(false);
  expect(await recoverCheckoutCancellation(f.request.id, f.admin.id, f.client)).toMatchObject({ status: 'CLOSED_UNPAID' });
  expect(facts).not.toHaveBeenCalled(); expect(expire).not.toHaveBeenCalled();
  await rejected(tx, () => tx.order.update({ where: { id: f.order.id }, data: { status: 'PENDING_PAYMENT' } }), 'cannot be revived');
  await rejected(tx, () => tx.order.update({ where: { id: f.order.id }, data: { stripeSessionId: 'cs_other' } }), 'cannot be revived');
}));
it.each(['success', 'timeout', 'already-expired'] as const)('requires fresh canonical expired proof after %s expiry response', async outcome => rehearsal(async tx => {
  const f = await recoveryPurchase(tx); let expired = false;
  vi.spyOn(closureProvider, 'readCanonicalCheckoutClosure').mockImplementation(async a => closureProof(a, expired ? 'expired' : 'open'));
  const expiry = vi.spyOn(stripeService, 'expireCheckoutSession').mockImplementation(async sessionId => {
    expect(sessionId).toBe(f.attempt.sessionId);
    expect(await tx.checkoutCancellationObservation.count({ where: { requestId: f.request.id, outcome: 'EXPIRY_STARTED' } })).toBe(1);
    expired = true; if (outcome !== 'success') throw new Error('Synthetic expiry outcome unavailable');
  });
  expect(await recoverCheckoutCancellation(f.request.id, f.admin.id, f.client)).toMatchObject({ status: 'CLOSED_UNPAID' });
  expect(expiry).toHaveBeenCalledTimes(1);
  expect(await tx.checkoutCancellationObservation.count({ where: { requestId: f.request.id, outcome: 'EXPIRY_OBSERVED' } })).toBe(1);
  expect(await tx.checkoutCancellationObservation.count({ where: { requestId: f.request.id, outcome: 'EXPIRY_UNCONFIRMED' } })).toBe(outcome === 'success' ? 0 : 1);
}));
it.each(['untracked', 'unknown', 'unfinished'] as const)('expires known %s requests to reduce risk but never certifies complete unpaid closure', async mode => rehearsal(async tx => {
  const f = await recoveryPurchase(tx, mode); let expired = false;
  vi.spyOn(closureProvider, 'readCanonicalCheckoutClosure').mockImplementation(async a => closureProof(a, expired ? 'expired' : 'open'));
  const expiry = vi.spyOn(stripeService, 'expireCheckoutSession').mockImplementation(async () => { expired = true; });
  expect(await recoverCheckoutCancellation(f.request.id, f.admin.id, f.client)).toMatchObject({ status: 'PENDING_RECOVERY' });
  expect(expiry).toHaveBeenCalledTimes(1); expect(await tx.checkoutCancellationResolution.count({ where: { requestId: f.request.id } })).toBe(0);
  expect(await tx.order.findUniqueOrThrow({ where: { id: f.order.id } })).toMatchObject({ status: 'PENDING_PAYMENT' });
  const view = await adminOrderFinance(tx, f.admin.id, f.order.id);
  expect(view.checkoutRecovery[mode === 'unknown' ? 'unknownDispatches' : mode === 'unfinished' ? 'unfinishedDispatches' : 'untrackedAttempts']).toBe('1');
}));
it('unknown provider outcomes and conflicting request terms remain durably fenced', async () => rehearsal(async tx => {
  const f = await recoveryPurchase(tx);
  vi.spyOn(closureProvider, 'readCanonicalCheckoutClosure').mockRejectedValueOnce(new Error('Synthetic provider offline'));
  await expect(recoverCheckoutCancellation(f.request.id, f.admin.id, f.client)).rejects.toThrow('offline');
  expect(await tx.checkoutCancellationObservation.count({ where: { requestId: f.request.id, outcome: 'CANONICAL_FAILED' } })).toBe(1);
  await expect(preparePaymentAttempt(f.order.id, 'Ignored', null, f.client)).rejects.toMatchObject({ code: 'PAYMENT_REVIEW_REQUIRED' });
  await expect(issuePaymentAttempt(f.attempt.id, f.client)).rejects.toMatchObject({ code: 'PAYMENT_REVIEW_REQUIRED' });
  await expect(requestCheckoutCancellation(tx, f.admin.id, f.order.id, { ...f.input, requestKey: randomUUID() })).rejects.toMatchObject({ status: 409 });
  await expect(requestCheckoutCancellation(tx, f.admin.id, f.order.id, { ...f.input, reason: 'Changed original request reason' })).rejects.toMatchObject({ status: 409 });
}));
it('request, observations, dispatch/result and outcomes are append-only with fresh-role direct-writer fences', async () => rehearsal(async tx => {
  const f = await recoveryPurchase(tx);
  const dispatch = await tx.paymentAttemptDispatch.findFirstOrThrow({ where: { attemptId: f.attempt.id } });
  await rejected(tx, () => tx.checkoutCancellationRequest.update({ where: { id: f.request.id }, data: { reason: 'Changed original intent' } }), 'append-only');
  await rejected(tx, () => tx.checkoutCancellationRequest.delete({ where: { id: f.request.id } }), 'append-only');
  await rejected(tx, () => tx.paymentAttemptDispatch.update({ where: { id: dispatch.id }, data: { requestDigest: 'b'.repeat(64) } }), 'append-only');
  await rejected(tx, () => tx.paymentAttemptDispatchResult.update({ where: { dispatchId: dispatch.id }, data: { outcome: 'UNKNOWN', sessionId: null } }), 'append-only');
  await rejected(tx, () => tx.paymentAttemptDispatch.create({ data: { attemptId: f.attempt.id, initialRequest: false,
    providerAccountId: 'acct_synthetic', livemode: false, requestDigest: dispatch.requestDigest } }), 'unfenced');
  await rejected(tx, () => tx.paymentAttempt.create({ data: { orderId: f.order.id, sequence: 2,
    expectedMinorAmount: f.attempt.expectedMinorAmount, currency: 'GBP', livemode: false,
    providerRequest: json(f.attempt.providerRequest), idempotencyKey: 'forbidden-new-attempt' } }), 'permanently fences');
  await tx.user.update({ where: { id: f.admin.id }, data: { role: 'USER' } });
  await expect(requestCheckoutCancellation(tx, f.admin.id, f.order.id, f.input)).rejects.toMatchObject({ code: 'MARKETPLACE_ADMIN_REQUIRED' });
  await rejected(tx, () => tx.checkoutCancellationObservation.create({ data: { requestId: f.request.id, operatorId: f.admin.id,
    outcome: 'RECOVERY_STARTED', evidence: {} } }), 'administrator');
}));
it('recovery readers paginate the full redacted history and include the request queue during sales shutdown', async () => rehearsal(async tx => {
  const f = await recoveryPurchase(tx);
  for (let i = 0; i < 23; i++) await tx.checkoutCancellationObservation.create({ data: { requestId: f.request.id,
    operatorId: f.admin.id, outcome: 'PENDING_RECOVERY', evidence: { sessionId: 'private-provider-proof', buyer: 'private-buyer' } } });
  const page1 = await adminOrderFinance(tx, f.admin.id, f.order.id, 1), page2 = await adminOrderFinance(tx, f.admin.id, f.order.id, 2);
  expect(page1.checkoutRecovery.observations).toHaveLength(20); expect(page1.checkoutRecovery.observationsHasNext).toBe(true);
  expect(page2.checkoutRecovery.observations).toHaveLength(3); expect(page2.checkoutRecovery.observationsHasNext).toBe(false);
  expect(new Set([...page1.checkoutRecovery.observations, ...page2.checkoutRecovery.observations].map(row => row.id)).size).toBe(23);
  expect(JSON.stringify(page1)).not.toMatch(/private-provider-proof|private-buyer|payloadDigest|providerRequest|attemptSnapshot/);
  expect((await adminFinanceOverview(tx, f.admin.id)).checkoutCancellations).toContainEqual({ id: f.request.id,
    orderId: f.order.id, status: 'PENDING_RECOVERY', createdAt: f.request.createdAt.toISOString() });
}));
it.each([false, true])('closure preserves payment holds and unresolved signed events (%s)', async signed => rehearsal(async tx => {
  const f = await recoveryPurchase(tx);
  if (signed) await tx.paymentEvent.create({ data: { providerEventId: `evt_${randomUUID()}`, orderId: f.order.id,
    source: 'SIGNED_WEBHOOK', type: 'checkout.session.expired', data: {}, dataDigest: 'a'.repeat(64) } });
  else await tx.order.update({ where: { id: f.order.id }, data: { paymentHold: true } });
  vi.spyOn(closureProvider, 'readCanonicalCheckoutClosure').mockImplementation(async a => closureProof(a));
  expect(await recoverCheckoutCancellation(f.request.id, f.admin.id, f.client)).toMatchObject({ status: 'PENDING_RECOVERY' });
  expect(await tx.marketplaceCancellation.count({ where: { orderId: f.order.id } })).toBe(0);
}));
it.each(['before-expiry', 'during-expiry'] as const)('clean payment %s settles once and requires separately confirmed paid cancellation', async when => rehearsal(async tx => {
  const f = await recoveryPurchase(tx); let paid = when === 'before-expiry';
  vi.spyOn(closureProvider, 'readCanonicalCheckoutClosure').mockImplementation(async a => closureProof(a, paid ? 'complete' : 'open'));
  const expiry = vi.spyOn(stripeService, 'expireCheckoutSession').mockImplementation(async () => { paid = true; throw new Error('Synthetic payment won expiry'); });
  vi.spyOn(paymentProvider, 'readCanonicalAttempt').mockImplementation(async a => closureProof(a, 'complete').financialProof);
  const createCount = f.provider.create.mock.calls.length;
  expect(await recoverCheckoutCancellation(f.request.id, f.admin.id, f.client)).toMatchObject({ status: 'PAYMENT_WON' });
  expect(expiry).toHaveBeenCalledTimes(when === 'before-expiry' ? 0 : 1);
  const settled = await tx.order.findUniqueOrThrow({ where: { id: f.order.id } });
  expect(settled).toMatchObject({ status: 'PAID', paymentState: 'PAID', paymentHold: false }); expect(settled.paidAt).not.toBeNull();
  expect(await tx.marketplaceSettlement.count({ where: { orderId: f.order.id } })).toBe(1);
  expect(await tx.downloadEntitlement.count({ where: { orderItem: { orderId: f.order.id } } })).toBe(1);
  expect(await tx.fulfillmentItem.count({ where: { job: { orderId: f.order.id } } })).toBe(1);
  expect(await tx.commissionEntry.count({ where: { orderId: f.order.id, kind: 'ACCRUAL' } })).toBe(2);
  expect(await tx.refund.count({ where: { orderId: f.order.id } })).toBe(0);
  expect(await tx.marketplaceCancellation.count({ where: { orderId: f.order.id } })).toBe(0);
  expect(await recoverCheckoutCancellation(f.request.id, f.admin.id, f.client)).toMatchObject({ status: 'PAYMENT_WON' });
  expect(f.provider.create).toHaveBeenCalledTimes(createCount);
  const item = await tx.orderItem.findFirstOrThrow({ where: { orderId: f.order.id, format: 'DIGITAL' } });
  const cancellation = await requestMarketplaceCancellation(tx, f.admin.id, f.order.id, {
    kind: 'PAID_REFUND_REQUESTED', ...refundInput(item.id, item.grossPence, 1) });
  expect(cancellation.cancellation.kind).toBe('PAID_REFUND_REQUESTED');
  expect(await tx.order.findUniqueOrThrow({ where: { id: f.order.id } })).toMatchObject({ status: 'PAID' });
}));
it('records PAYMENT_WON when canonical settlement committed before recovery started', async () => rehearsal(async tx => {
  const f = await recoveryPurchase(tx);
  // A signed delivery settles the order first, so recovery enters its paid
  // branch with an existing settlement and reconciliation is a pure replay.
  vi.spyOn(paymentProvider, 'readCanonicalAttempt').mockImplementation(async a => closureProof(a, 'complete').financialProof);
  await reconcileOrderPayment(f.order.id, undefined, f.client);
  const settled = await tx.order.findUniqueOrThrow({ where: { id: f.order.id } });
  expect(settled).toMatchObject({ status: 'PAID', paymentState: 'PAID', paymentHold: false });
  expect(await tx.marketplaceSettlement.count({ where: { orderId: f.order.id } })).toBe(1);
  vi.spyOn(closureProvider, 'readCanonicalCheckoutClosure').mockImplementation(async a => closureProof(a, 'complete'));
  const expiry = vi.spyOn(stripeService, 'expireCheckoutSession').mockResolvedValue();
  const reconcile = vi.spyOn(paymentReconciliation, 'recordAdminReconciliation');
  expect(await recoverCheckoutCancellation(f.request.id, f.admin.id, f.client)).toMatchObject({ status: 'PAYMENT_WON' });
  // Replay must publish the revision it returns and leave matching canonical
  // proof on the attempt; otherwise this branch could only retry forever.
  expect(reconcile).toHaveBeenCalledTimes(1); expect(expiry).not.toHaveBeenCalled();
  const header = await tx.order.findUniqueOrThrow({ where: { id: f.order.id } });
  expect(header.paymentRevision).toBe(settled.paymentRevision + 2);
  expect(header).toMatchObject({ status: 'PAID', paymentState: 'PAID', paymentHold: false });
  const resolution = await tx.checkoutCancellationResolution.findUniqueOrThrow({ where: { requestId: f.request.id } });
  expect(resolution.outcome).toBe('PAYMENT_WON');
  expect(resolution.evidence).toMatchObject({ version: 1, revision: header.paymentRevision });
  expect(await tx.marketplaceSettlement.count({ where: { orderId: f.order.id } })).toBe(1);
  expect(await tx.downloadEntitlement.count({ where: { orderItem: { orderId: f.order.id } } })).toBe(1);
  expect(await tx.refund.count({ where: { orderId: f.order.id } })).toBe(0);
  expect(await tx.marketplaceCancellation.count({ where: { orderId: f.order.id } })).toBe(0);
  expect(await recoverCheckoutCancellation(f.request.id, f.admin.id, f.client)).toMatchObject({ status: 'PAYMENT_WON' });
  expect(reconcile).toHaveBeenCalledTimes(1);
}));
it.each(['before-reconciliation', 'after-reconciliation', 'late-dispatch'] as const)('payment-won retries %s changes before publishing retained evidence', async phase => rehearsal(async tx => {
  const f = await recoveryPurchase(tx, phase === 'late-dispatch' ? 'unfinished' : 'tracked');
  let changed = false, reads = 0;
  vi.spyOn(closureProvider, 'readCanonicalCheckoutClosure').mockImplementation(async a => {
    if (++reads === 2 && phase === 'before-reconciliation') {
      await tx.order.update({ where: { id: f.order.id }, data: { paymentRevision: { increment: 1 } } });
      changed = true;
    }
    return closureProof(a, 'complete');
  });
  vi.spyOn(paymentProvider, 'readCanonicalAttempt').mockImplementation(async a => closureProof(a, 'complete').financialProof);
  const actual = paymentReconciliation.recordAdminReconciliation;
  const reconcile = vi.spyOn(paymentReconciliation, 'recordAdminReconciliation').mockImplementation(async (...args) => {
    const result = await actual(...args);
    if (!changed && phase !== 'before-reconciliation') {
      changed = true;
      if (phase === 'late-dispatch') {
        const dispatch = await tx.paymentAttemptDispatch.findFirstOrThrow({ where: { attemptId: f.attempt.id } });
        await tx.paymentAttemptDispatchResult.create({ data: { dispatchId: dispatch.id, outcome: 'OBSERVED', sessionId: `cs_${f.attempt.id}` } });
      } else await tx.order.update({ where: { id: f.order.id }, data: { paymentRevision: { increment: 1 } } });
    }
    return result;
  });
  expect(await recoverCheckoutCancellation(f.request.id, f.admin.id, f.client)).toMatchObject({ status: 'PAYMENT_WON' });
  expect(changed).toBe(true); expect(reads).toBeGreaterThanOrEqual(4);
  expect(reconcile).toHaveBeenCalledTimes(phase === 'before-reconciliation' ? 1 : 2);
  const header = await tx.order.findUniqueOrThrow({ where: { id: f.order.id } });
  const resolution = await tx.checkoutCancellationResolution.findUniqueOrThrow({ where: { requestId: f.request.id } });
  const [sets] = await tx.$queryRaw<{ attempts: Prisma.JsonValue; dispatches: Prisma.JsonValue }[]>`
    SELECT "marketplace_checkout_attempt_snapshot"(${f.order.id}) AS attempts, "marketplace_checkout_dispatch_snapshot"(${f.order.id}) AS dispatches`;
  expect(resolution.evidence).toMatchObject({ version: 1, revision: header.paymentRevision,
    attemptSnapshot: sets.attempts, dispatchSnapshot: sets.dispatches });
  expect(await tx.marketplaceSettlement.count({ where: { orderId: f.order.id } })).toBe(1);
  expect(await tx.downloadEntitlement.count({ where: { orderItem: { orderId: f.order.id } } })).toBe(1);
  expect(await tx.refund.count({ where: { orderId: f.order.id } })).toBe(0);
}));
it.each(['EXPIRY_STARTED', 'EXPIRY_OBSERVED', 'EXPIRY_UNCONFIRMED'] as const)('failed %s audit leaves issuance fenced and original-request recovery safe', async failedOutcome => rehearsal(async tx => {
  const f = await recoveryPurchase(tx); let expired = false;
  vi.spyOn(closureProvider, 'readCanonicalCheckoutClosure').mockImplementation(async a => closureProof(a, expired ? 'expired' : 'open'));
  const expiry = vi.spyOn(stripeService, 'expireCheckoutSession').mockImplementation(async () => {
    expired = true; if (failedOutcome === 'EXPIRY_UNCONFIRMED') throw new Error('Synthetic uncertain expiry');
  });
  const actual = tx.checkoutCancellationObservation.create.bind(tx.checkoutCancellationObservation);
  const audit = vi.spyOn(tx.checkoutCancellationObservation, 'create').mockImplementation((args: Parameters<typeof actual>[0]) => {
    if (args.data.outcome === failedOutcome) throw new Error('Synthetic expiry audit failure');
    return actual(args);
  });
  await expect(recoverCheckoutCancellation(f.request.id, f.admin.id, f.client)).rejects.toThrow('expiry audit failure');
  expect(expiry).toHaveBeenCalledTimes(failedOutcome === 'EXPIRY_STARTED' ? 0 : 1);
  expect(await tx.checkoutCancellationResolution.count({ where: { requestId: f.request.id } })).toBe(0);
  expect(await tx.marketplaceCancellation.count({ where: { orderId: f.order.id } })).toBe(0);
  expect(await tx.marketplaceSettlement.count({ where: { orderId: f.order.id } })).toBe(0);
  expect(await tx.order.findUniqueOrThrow({ where: { id: f.order.id } })).toMatchObject({ status: 'PENDING_PAYMENT', paidAt: null });
  await expect(issuePaymentAttempt(f.attempt.id, f.client)).rejects.toMatchObject({ code: 'PAYMENT_REVIEW_REQUIRED' });
  expect((await requestCheckoutCancellation(tx, f.admin.id, f.order.id, f.input)).request.id).toBe(f.request.id);
  audit.mockRestore();
  expect(await recoverCheckoutCancellation(f.request.id, f.admin.id, f.client)).toMatchObject({ status: 'CLOSED_UNPAID' });
  expect(expiry).toHaveBeenCalledTimes(1);
}));
it('recovered closure keeps later captures held without reopening, settlement or invented refunds', async () => rehearsal(async tx => {
  const f = await recoveryPurchase(tx);
  vi.spyOn(closureProvider, 'readCanonicalCheckoutClosure').mockImplementation(async a => closureProof(a));
  await recoverCheckoutCancellation(f.request.id, f.admin.id, f.client);
  const before = await tx.order.findUniqueOrThrow({ where: { id: f.order.id } });
  vi.spyOn(paymentProvider, 'readCanonicalAttempt').mockImplementation(async a => closureProof(a, 'complete').financialProof);
  await recordAdminReconciliation(f.order.id, f.admin.id, f.client);
  expect(await tx.order.findUniqueOrThrow({ where: { id: f.order.id } })).toMatchObject({ status: 'CANCELLED', paidAt: null,
    paymentHold: true, stripeSessionId: before.stripeSessionId });
  expect(await tx.marketplaceSettlement.count({ where: { orderId: f.order.id } })).toBe(0);
  expect(await tx.refund.count({ where: { orderId: f.order.id } })).toBe(0);
}));
it('a retained request prevents bounded unpaid closure even before any invocation', async () => rehearsal(async tx => {
  const f = await recoveryPurchase(tx, 'unstarted');
  await rejected(tx, () => requestMarketplaceCancellation(tx, f.admin.id, f.order.id, unpaidCancellation()), 'recovery request');
  expect(await tx.checkoutCancellationResolution.count({ where: { requestId: f.request.id } })).toBe(0);
}));
it.each([false, true])('cancellation closes only unstarted unpaid issuance and retains prepared attempts (%s)', async prepared => rehearsal(async tx => {
  const f = await unpaidPurchase(tx), input = unpaidCancellation(), client = transactionClient(tx);
  const attempt = prepared ? await preparePaymentAttempt(f.order.id, 'Ignored', null, client) : null;
  const original = await tx.order.findUniqueOrThrow({ where: { id: f.order.id } });
  const before = await adminOrderFinance(tx, f.admin.id, f.order.id);
  expect(before.source).toBeNull(); expect(before.unpaidCancellationSafe).toBe(true); expect(before.cleanPayment).toBe(false);
  const result = await requestMarketplaceCancellation(tx, f.admin.id, f.order.id, input);
  expect(result.created).toBe(true); expect(result.cancellation.refundId).toBeNull();
  const closed = await tx.order.findUniqueOrThrow({ where: { id: f.order.id } });
  expect(closed).toMatchObject({ status: 'CANCELLED', paidAt: null, manualSettlement: null, paymentHold: original.paymentHold, paymentRevision: original.paymentRevision + 1 });
  expect(closed.quoteSnapshot).toEqual(original.quoteSnapshot); expect(closed.requestDigest).toBe(original.requestDigest);
  const replay = await requestMarketplaceCancellation(tx, f.admin.id, f.order.id, input);
  expect(replay.created).toBe(false); expect(replay.cancellation.id).toBe(result.cancellation.id);
  await expect(requestMarketplaceCancellation(tx, f.admin.id, f.order.id, { ...input, reason: 'Different reviewed terms' })).rejects.toThrow('different terms');
  await expect(requestMarketplaceCancellation(tx, f.admin.id, f.order.id, unpaidCancellation())).rejects.toThrow('before provider issuance');
  await expect(preparePaymentAttempt(f.order.id, 'Ignored', null, client)).rejects.toMatchObject({ code: 'PAYMENT_REVIEW_REQUIRED' });
  if (attempt) {
    expect(await tx.paymentAttempt.findUniqueOrThrow({ where: { id: attempt.id } })).toEqual(attempt);
    await expect(issuePaymentAttempt(attempt.id, client)).rejects.toMatchObject({ code: 'PAYMENT_REVIEW_REQUIRED' });
    await rejected(tx, () => tx.paymentAttempt.update({ where: { id: attempt.id }, data: { requestStartedAt: new Date(), status: 'AMBIGUOUS' } }), 'Closed unpaid');
    await rejected(tx, () => tx.paymentAttempt.delete({ where: { id: attempt.id } }), 'must be retained');
  }
  await rejected(tx, () => tx.order.update({ where: { id: f.order.id }, data: { status: 'PENDING_PAYMENT' } }), 'cannot be revived');
  await rejected(tx, () => tx.order.update({ where: { id: f.order.id }, data: { status: 'PAID', paidAt: new Date() } }), 'cannot be revived');
  await rejected(tx, () => tx.paymentAttempt.create({ data: { orderId: f.order.id, sequence: 2, idempotencyKey: randomUUID(), expectedMinorAmount: original.expectedMinorAmount!, currency: 'GBP', livemode: false, providerRequest: {} } }), 'Closed unpaid');
  await rejected(tx, () => tx.marketplaceCancellation.update({ where: { id: result.cancellation.id }, data: { reason: 'Altered historical intent' } }), 'append-only');
  await rejected(tx, () => tx.marketplaceCancellation.delete({ where: { id: result.cancellation.id } }), 'append-only');
  expect(await tx.refund.count({ where: { orderId: f.order.id } })).toBe(0);
  expect(await tx.marketplaceSettlement.count({ where: { orderId: f.order.id } })).toBe(0);
  const after = await adminOrderFinance(tx, f.admin.id, f.order.id);
  expect(after.status).toBe('CANCELLED'); expect(after.unpaidCancellationSafe).toBe(false); expect(after.cancellations[0].kind).toBe('UNPAID_CLOSED');
  expect(f.provider.create).not.toHaveBeenCalled(); expect(f.provider.account).not.toHaveBeenCalled();
  await tx.user.update({ where: { id: f.admin.id }, data: { role: 'USER' } });
  await expect(requestMarketplaceCancellation(tx, f.admin.id, f.order.id, input)).rejects.toThrow('administrator');
}));
it.each(['lookup', 'started'] as const)('cancellation fences the %s provider issuance boundary', async phase => rehearsal(async tx => {
  const f = await unpaidPurchase(tx), input = unpaidCancellation(), client = transactionClient(tx);
  const attempt = await preparePaymentAttempt(f.order.id, 'Ignored', null, client);
  if (phase === 'lookup') {
    f.provider.account.mockImplementationOnce(async () => { await requestMarketplaceCancellation(tx, f.admin.id, f.order.id, input); return { accountId: 'acct_synthetic', livemode: false }; });
    await expect(issuePaymentAttempt(attempt.id, client)).rejects.toMatchObject({ code: 'PAYMENT_REVIEW_REQUIRED' });
    expect(f.provider.create).not.toHaveBeenCalled();
    expect(await tx.paymentAttempt.findUniqueOrThrow({ where: { id: attempt.id } })).toMatchObject({ status: 'PREPARED', requestStartedAt: null });
  } else {
    f.provider.create.mockImplementationOnce(async () => {
      await expect(requestMarketplaceCancellation(tx, f.admin.id, f.order.id, input)).rejects.toThrow('before provider issuance');
      return { sessionId: `cs_${randomUUID()}`, url: 'https://checkout.stripe.com/synthetic' };
    });
    const result = await issuePaymentAttempt(attempt.id, client);
    expect(result.sessionId).toMatch(/^cs_/); expect(await tx.marketplaceCancellation.count({ where: { orderId: f.order.id } })).toBe(0);
    expect((await tx.order.findUniqueOrThrow({ where: { id: f.order.id } })).status).toBe('PENDING_PAYMENT');
  }
}));
it.each(['hold', 'started', 'failed', 'event'] as const)('unpaid cancellation refuses %s evidence and direct status shortcuts', async condition => rehearsal(async tx => {
  const f = await unpaidPurchase(tx), client = transactionClient(tx);
  const attempt = await preparePaymentAttempt(f.order.id, 'Ignored', null, client);
  if (condition === 'hold') await tx.order.update({ where: { id: f.order.id }, data: { paymentHold: true } });
  if (condition === 'started' || condition === 'failed') await tx.paymentAttempt.update({ where: { id: attempt.id }, data: { requestStartedAt: new Date(), status: condition === 'failed' ? 'FAILED' : 'AMBIGUOUS' } });
  if (condition === 'event') await tx.paymentEvent.create({ data: { orderId: f.order.id, providerEventId: `synthetic:${randomUUID()}`, source: 'ADMIN_REVIEW', type: 'synthetic.review', data: {}, dataDigest: 'a'.repeat(64) } });
  await expect(requestMarketplaceCancellation(tx, f.admin.id, f.order.id, unpaidCancellation())).rejects.toThrow('before provider issuance');
  await rejected(tx, () => tx.order.update({ where: { id: f.order.id }, data: { status: 'CANCELLED' } }), 'separate retained intent');
  await rejected(tx, () => tx.paymentAttempt.delete({ where: { id: attempt.id } }), 'must be retained');
  expect(await tx.marketplaceCancellation.count({ where: { orderId: f.order.id } })).toBe(0); expect(f.provider.create).not.toHaveBeenCalled();
}));
it('cancellation requires atomic unpaid closure and rolls back a paid refund if its intent cannot be retained', async () => rehearsal(async tx => {
  const f = await unpaidPurchase(tx), input = unpaidCancellation();
  await rejected(tx, async () => {
    await tx.marketplaceCancellation.create({ data: { orderId: f.order.id, operatorId: f.admin.id, ...input, priorStatus: 'PENDING_PAYMENT', payloadDigest: 'a'.repeat(64) } });
    await tx.$executeRaw`SET CONSTRAINTS "MarketplaceCancellation_complete" IMMEDIATE`;
  }, 'must commit atomically');
  expect(await tx.marketplaceCancellation.count({ where: { orderId: f.order.id } })).toBe(0);
  const paid = f;
  expect((await applyOrderLifecycle(tx, paid.order.id, { source: 'admin', operatorId: paid.admin.id,
    update: { status: 'PAID', manualSettlement: { confirmed: true, method: 'CASH', reference: 'Synthetic atomic cancellation test' } } })).ok).toBe(true);
  const item = await tx.orderItem.findFirstOrThrow({ where: { orderId: paid.order.id, format: 'DIGITAL' } });
  const failing = vi.spyOn(tx.marketplaceCancellation, 'create').mockRejectedValueOnce(new Error('Synthetic cancellation audit failure'));
  await rejected(tx, () => requestMarketplaceCancellation(tx, paid.admin.id, paid.order.id, { kind: 'PAID_REFUND_REQUESTED', ...refundInput(item.id, item.grossPence, 1) }), 'audit failure');
  failing.mockRestore();
  expect(await tx.refund.count({ where: { orderId: paid.order.id } })).toBe(0);
}));
it.each(['PAID', 'SHIPPED', 'DELIVERED'] as const)('paid cancellation preserves %s history, holds unresolved access and replays original refund terms', async status => rehearsal(async tx => {
  const f = await settledPurchase(tx), item = await tx.orderItem.findUniqueOrThrow({ where: { id: f.grant.orderItemId } });
  await tx.order.update({ where: { id: f.order.id }, data: { status } });
  const history = await tx.order.findUniqueOrThrow({ where: { id: f.order.id } });
  const obligations = await tx.fulfillmentItem.findMany({ where: { job: { orderId: f.order.id } } });
  const input = { kind: 'PAID_REFUND_REQUESTED' as const, ...refundInput(item.id, item.grossPence, 1) };
  const result = await requestMarketplaceCancellation(tx, f.admin.id, f.order.id, input), refund = result.cancellation.refund!;
  expect(result.created).toBe(true); expect(refund.allocations[0]).toMatchObject({ orderItemId: item.id, canceledQuantity: 1, grossPence: item.grossPence, taxPence: item.taxPence, commissionPence: item.commissionPence });
  expect(await tx.order.findUniqueOrThrow({ where: { id: f.order.id } })).toEqual(history);
  expect(await tx.fulfillmentItem.findMany({ where: { job: { orderId: f.order.id } } })).toEqual(obligations);
  expect(purchasedEditionView((await findPurchasedEdition(f.buyer.id, f.grant.id, tx))!, f.buyer.id).access).toBe('PAYMENT_HOLD');
  await expect(requestMarketplaceCancellation(tx, f.admin.id, f.order.id, { ...input, requestKey: randomUUID() })).rejects.toThrow('unresolved refund');
  await resolveMarketplaceRefund(tx, f.admin.id, refund.id, manualRefundResult());
  expect(purchasedEditionView((await findPurchasedEdition(f.buyer.id, f.grant.id, tx))!, f.buyer.id).access).toBe('REVOKED');
  const replay = await requestMarketplaceCancellation(tx, f.admin.id, f.order.id, input);
  expect(replay.created).toBe(false); expect(replay.cancellation.refund?.resolution?.status).toBe('SUCCEEDED');
  expect(await tx.commissionEntry.count({ where: { orderId: f.order.id, kind: 'REVERSAL' } })).toBe(1);
  await tx.order.update({ where: { id: f.order.id }, data: { paymentHold: true } });
  expect((await requestMarketplaceCancellation(tx, f.admin.id, f.order.id, input)).created).toBe(false);
  await expect(requestMarketplaceCancellation(tx, f.admin.id, f.order.id, { ...input, shippingPence: 1 })).rejects.toThrow('different terms');
  const reader = await adminOrderFinance(tx, f.admin.id, f.order.id);
  expect(reader.status).toBe(status); expect(reader.cancellations[0]).toMatchObject({ refundId: refund.id, refundStatus: 'SUCCEEDED', priorStatus: status });
  for (const forbidden of [f.buyer.email, 'providerRequest', 'payloadDigest', 'storageKey']) expect(JSON.stringify(reader)).not.toContain(forbidden);
  await tx.user.update({ where: { id: f.admin.id }, data: { role: 'USER' } });
  await expect(requestMarketplaceCancellation(tx, f.admin.id, f.order.id, input)).rejects.toThrow('administrator');
}));
it('failed cancellation refunds release reservations without inventing canceled licenses or reversing paid history', async () => rehearsal(async tx => {
  const f = await settledPurchase(tx), item = await tx.orderItem.findUniqueOrThrow({ where: { id: f.grant.orderItemId } });
  const input = { kind: 'PAID_REFUND_REQUESTED' as const, ...refundInput(item.id, item.grossPence, 1) };
  const first = await requestMarketplaceCancellation(tx, f.admin.id, f.order.id, input);
  await resolveMarketplaceRefund(tx, f.admin.id, first.cancellation.refundId!, manualRefundResult('FAILED'));
  expect(purchasedEditionView((await findPurchasedEdition(f.buyer.id, f.grant.id, tx))!, f.buyer.id).access).toBe('AVAILABLE');
  expect((await adminOrderFinance(tx, f.admin.id, f.order.id)).cancellations[0].refundStatus).toBe('FAILED');
  const second = await requestMarketplaceCancellation(tx, f.admin.id, f.order.id, { ...input, requestKey: randomUUID() });
  expect(second.cancellation.refundId).not.toBe(first.cancellation.refundId);
  expect(await tx.commissionEntry.count({ where: { orderId: f.order.id, kind: 'REVERSAL' } })).toBe(0);
}));
it('cancellation never relabels a separate refund or accepts a legacy order', async () => rehearsal(async tx => {
  const f = await settledPurchase(tx), item = await tx.orderItem.findUniqueOrThrow({ where: { id: f.grant.orderItemId } });
  const data = refundInput(item.id, item.grossPence, 1);
  await reserveMarketplaceRefund(tx, f.admin.id, f.order.id, data);
  await expect(requestMarketplaceCancellation(tx, f.admin.id, f.order.id, { kind: 'PAID_REFUND_REQUESTED', ...data })).rejects.toThrow('separate refund');
  await expect(requestMarketplaceCancellation(tx, f.admin.id, f.source.id, unpaidCancellation())).rejects.toThrow('Marketplace order not found');
  const legacy = await tx.order.create({ data: { origin: 'LEGACY_PRINT', userId: f.buyer.id, submissionId: f.source.id,
    quantity: 1, zone: 'HU', weightGrams: 200, shippingBand: 0, vaultAddOn: false, vaultFeeHuf: 0,
    unitPriceHuf: 3000, printCostHuf: 3000, shippingCostHuf: 1000, totalHuf: 4000, currency: 'HUF',
    pricingConfigVersion: 1, recipientName: 'Synthetic Legacy Buyer', line1: '1 Test Lane', city: 'Budapest', postalCode: '1000', countryCode: 'HU' } });
  await expect(requestMarketplaceCancellation(tx, f.admin.id, legacy.id, unpaidCancellation())).rejects.toThrow('Marketplace order not found');
  expect(await tx.order.findUniqueOrThrow({ where: { id: legacy.id } })).toEqual(legacy);
  expect((await tx.order.update({ where: { id: legacy.id }, data: { status: 'CANCELLED' } })).status).toBe('CANCELLED');
  expect(await tx.marketplaceCancellation.count({ where: { orderId: { in: [f.order.id, legacy.id] } } })).toBe(0);
}));
it('production manifests retain only exact sold physical requirements after withdrawal without authorizing execution', async () => rehearsal(async tx => {
  const f = await settledPurchase(tx);
  const job = await tx.fulfillmentJob.findUniqueOrThrow({ where: { orderId: f.order.id }, include: { items: true } });
  const before = await tx.order.findUniqueOrThrow({ where: { id: f.order.id } });
  await withdrawListing(tx, f.author.id, f.listing.id, 1);
  await tx.submission.update({ where: { id: f.source.id }, data: { title: 'A later source title', pdfS3Key: 'private/newer-edition.pdf' } });
  const manifest = await readProductionManifest(tx, job.id);
  expect(manifest).toMatchObject({ jobId: job.id, orderId: f.order.id, version: 1, purpose: 'REQUIREMENTS_ONLY', executionAuthorized: false,
    artifactDeliveryAvailable: true, shippingAddress: { name: 'Synthetic Reader', country: 'GB' } });
  expect(manifest.items).toHaveLength(1);
  expect(manifest.items[0]).toMatchObject({ fulfillmentItemId: job.items[0].id, orderItemId: job.items[0].orderItemId,
    versionId: f.version.id, quantity: 3, canceledQuantity: 0, remainingQuantity: 3, artifact: { id: job.items[0].printArtifactId, kind: 'PRINT', sha256: 'a'.repeat(64) } });
  expect(await adminProductionManifest(tx, f.admin.id, job.id)).toEqual(manifest);
  const queue = await adminProductionJobs(tx, f.admin.id, {});
  expect(queue.items).toEqual([{ jobId: job.id, orderId: job.orderId, createdAt: job.createdAt.toISOString(), requiredCopies: 3, remainingCopies: 3, fulfillment: manifest.fulfillment }]);
  for (const forbidden of [f.buyer.email, 'private/', 'publications/', 'storageKey', 'storageVersionId', 'providerRequest', 'commission', 'productionPence', 'A later source title']) {
    expect(JSON.stringify(manifest)).not.toContain(forbidden); expect(JSON.stringify(queue)).not.toContain(forbidden);
  }
  expect(JSON.stringify(queue)).not.toContain('Synthetic Reader');
  expect(await tx.order.findUniqueOrThrow({ where: { id: f.order.id } })).toEqual(before);
  expect(await tx.fulfillmentJob.findUniqueOrThrow({ where: { id: job.id }, include: { items: true } })).toEqual(job);
}));
it.each(['payment', 'refund', 'content', 'signed-event'] as const)('production manifest and queue recheck a fresh %s hold', async phase => rehearsal(async tx => {
  const f = await settledPurchase(tx), job = await tx.fulfillmentJob.findUniqueOrThrow({ where: { orderId: f.order.id } });
  expect((await listProductionJobs(tx)).items).toHaveLength(1);
  if (phase === 'payment') await tx.order.update({ where: { id: f.order.id }, data: { paymentHold: true } });
  if (phase === 'refund') await reserveMarketplaceRefund(tx, f.admin.id, f.order.id, refundInput(f.grant.orderItemId, 1));
  if (phase === 'content') await setPublicationSuspension(tx, f.admin.id, f.version.id, { expectedRevision: 0, suspended: true, reason: 'Synthetic production content review' });
  if (phase === 'signed-event') await tx.paymentEvent.create({ data: { orderId: f.order.id, providerEventId: `evt_${randomUUID()}`,
    source: 'SIGNED_WEBHOOK', type: 'charge.dispute.created', data: {}, dataDigest: 'a'.repeat(64), status: 'RECEIVED' } });
  await expect(readProductionManifest(tx, job.id)).rejects.toThrow('review');
  expect((await listProductionJobs(tx)).items).toEqual([]);
  const register = await adminProductionOverview(tx, f.admin.id);
  expect(register.items).toHaveLength(1);
  expect(register.items[0]).toMatchObject({ jobId: job.id, requirementsAvailable: false, fulfillment: { state: 'REVIEW_REQUIRED', producedQuantity: 0 } });
}));
it.each(['open-dispute', 'unallocated-refund', 'capture-mismatch'] as const)('production requires canonical clean Stripe payment despite a cleared %s hold', async phase => rehearsal(async tx => {
  const f = await settlementFixture(tx, 'mixed');
  const { proof } = await canonicalFixture(tx, f.order.id);
  expect((await applyOrderLifecycle(tx, f.order.id, { source: 'stripe' })).ok).toBe(true);
  const job = await tx.fulfillmentJob.findUniqueOrThrow({ where: { orderId: f.order.id } });
  expect((await readProductionManifest(tx, job.id)).items[0].remainingQuantity).toBe(3);
  const changed: CanonicalPaymentProof = { ...proof,
    ...(phase === 'open-dispute' ? { disputes: [{ id: 'dp_production', chargeId: 'ch_synthetic', amountMinor: 1, currency: 'GBP', status: 'under_review' }] }
      : phase === 'unallocated-refund' ? { refunds: [{ id: 're_unallocated', chargeId: 'ch_synthetic', amountMinor: 1, currency: 'GBP', status: 'succeeded' }] }
      : { receivedMinor: proof.receivedMinor - 1 }) };
  await publishFinanceProof(tx, f.order.id, changed);
  await tx.order.update({ where: { id: f.order.id }, data: { paymentHold: false } });
  await expect(readProductionManifest(tx, job.id)).rejects.toThrow('review');
  expect((await listProductionJobs(tx)).items).toEqual([]);
  expect((await adminProductionOverview(tx, f.admin.id)).items[0]).toMatchObject({ requirementsAvailable: false, fulfillment: { state: 'REVIEW_REQUIRED' } });
  await publishFinanceProof(tx, f.order.id, proof);
  expect((await readProductionManifest(tx, job.id)).items[0].remainingQuantity).toBe(3);
}));
it('production subtracts only successful canceled units and never rewrites original quantities', async () => rehearsal(async tx => {
  const f = await settledPurchase(tx), job = await tx.fulfillmentJob.findUniqueOrThrow({ where: { orderId: f.order.id }, include: { items: true } });
  const item = await tx.orderItem.findUniqueOrThrow({ where: { id: job.items[0].orderItemId } });
  const unitRefund = Math.ceil(item.grossPence / item.quantity);
  const failed = await reserveMarketplaceRefund(tx, f.admin.id, f.order.id, refundInput(item.id, unitRefund, 1));
  await resolveMarketplaceRefund(tx, f.admin.id, failed.refund.id, manualRefundResult('FAILED'));
  expect((await readProductionManifest(tx, job.id)).items[0].remainingQuantity).toBe(3);
  const partial = await reserveMarketplaceRefund(tx, f.admin.id, f.order.id, refundInput(item.id, unitRefund, 1));
  await resolveMarketplaceRefund(tx, f.admin.id, partial.refund.id, manualRefundResult());
  expect((await readProductionManifest(tx, job.id)).items[0]).toMatchObject({ quantity: 3, canceledQuantity: 1, remainingQuantity: 2 });
  expect((await listProductionJobs(tx)).items[0]).toMatchObject({ requiredCopies: 3, remainingCopies: 2 });
  const price = await reserveMarketplaceRefund(tx, f.admin.id, f.order.id, refundInput(item.id, 1));
  await resolveMarketplaceRefund(tx, f.admin.id, price.refund.id, manualRefundResult());
  expect((await readProductionManifest(tx, job.id)).items[0].remainingQuantity).toBe(2);
  const full = await reserveMarketplaceRefund(tx, f.admin.id, f.order.id, refundInput(item.id, item.grossPence - unitRefund - 1, 2));
  await resolveMarketplaceRefund(tx, f.admin.id, full.refund.id, manualRefundResult());
  await expect(readProductionManifest(tx, job.id)).rejects.toThrow('review'); expect((await listProductionJobs(tx)).items).toEqual([]);
  expect(await tx.fulfillmentJob.findUniqueOrThrow({ where: { id: job.id }, include: { items: true } })).toEqual(job);
}));
it('production queue uses a stable bounded cursor without digital work, omissions, or held-job leakage', async () => rehearsal(async tx => {
  const f = await settledPurchase(tx);
  const expected: string[] = [ (await tx.fulfillmentJob.findUniqueOrThrow({ where: { orderId: f.order.id } })).id ];
  for (let index = 0; index < 22; index++) {
    await tx.$executeRaw`SET CONSTRAINTS "Order_marketplace_seal", "Order_marketplace_settlement_complete" DEFERRED`;
    const input = index === 21 ? { ...f.input, basket: { version: 1, lines: [f.digital] }, shippingAddress: null } : f.input;
    const quote = await createCheckoutQuote(tx, f.buyer.id, input);
    const { order } = await acceptMarketplaceQuote(f.buyer.id, acceptance(quote.id), transactionClient(tx));
    expect((await applyOrderLifecycle(tx, order.id, { source: 'admin', operatorId: f.admin.id,
      update: { status: 'PAID', manualSettlement: { confirmed: true, method: 'CASH', reference: 'Synthetic production queue payment' } } })).ok).toBe(true);
    const job = await tx.fulfillmentJob.findUnique({ where: { orderId: order.id } });
    if (index === 21) expect(job).toBeNull();
    else if (index === 20) await tx.order.update({ where: { id: order.id }, data: { paymentHold: true } });
    else expected.push(job!.id);
  }
  const seen: string[] = []; let cursor: string | undefined;
  do {
    const page = await listProductionJobs(tx, { ...(cursor ? { cursor } : {}), limit: 7 });
    expect(page.items.length).toBeLessThanOrEqual(7); seen.push(...page.items.map(row => row.jobId));
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  expect(seen).toEqual(expected.sort()); expect(new Set(seen).size).toBe(21);
  expect((await listProductionJobs(tx)).items).toHaveLength(20);
  const reviewIds: string[] = []; cursor = undefined;
  do {
    const page = await adminProductionOverview(tx, f.admin.id, { ...(cursor ? { cursor } : {}), limit: 7 });
    expect(page.items.length).toBeLessThanOrEqual(7); reviewIds.push(...page.items.map(row => row.jobId)); cursor = page.nextCursor ?? undefined;
  } while (cursor);
  expect(reviewIds).toEqual((await tx.fulfillmentJob.findMany()).map(row => row.id).sort());
  expect(new Set(reviewIds).size).toBe(22);
}));
it.each(['manifest', 'artifact', 'qualification', 'shipping', 'duplicate'] as const)('production rejects inconsistent retained %s identities', async phase => rehearsal(async tx => {
  const f = await settledPurchase(tx), job = await tx.fulfillmentJob.findUniqueOrThrow({ where: { orderId: f.order.id } });
  const original = tx.fulfillmentJob.findUnique.bind(tx.fulfillmentJob);
  const probe = vi.spyOn(tx.fulfillmentJob, 'findUnique').mockImplementation((async (args: Parameters<typeof original>[0]) => {
    const row = await original(args);
    const changed = structuredClone(row) as unknown as { items: { manifest: Prisma.JsonObject; printArtifact: { sha256: string }; version: { qualification: unknown } }[]; shippingSnapshot: unknown };
    if (phase === 'manifest') changed.items[0].manifest.quantity = 999;
    if (phase === 'artifact') changed.items[0].printArtifact.sha256 = 'd'.repeat(64);
    if (phase === 'qualification') changed.items[0].version.qualification = null;
    if (phase === 'shipping') changed.shippingSnapshot = { ...f.input.shippingAddress, name: 'Unapproved replacement' };
    if (phase === 'duplicate') changed.items.push(changed.items[0]);
    return changed as unknown as Awaited<ReturnType<typeof original>>;
  }) as unknown as typeof original);
  await expect(readProductionManifest(tx, job.id)).rejects.toThrow('review'); probe.mockRestore();
  expect((await readProductionManifest(tx, job.id)).items).toHaveLength(1);
}));
it('production requires build gates and fresh admin roles without granting access through a guessed source identifier', async () => rehearsal(async tx => {
  const f = await settledPurchase(tx), job = await tx.fulfillmentJob.findUniqueOrThrow({ where: { orderId: f.order.id } });
  await expect(readProductionManifest(tx, f.source.id)).rejects.toThrow('not found');
  await tx.user.update({ where: { id: f.admin.id }, data: { role: 'USER' } });
  await expect(adminProductionJobs(tx, f.admin.id, {})).rejects.toThrow('administrator');
  await expect(adminProductionManifest(tx, f.admin.id, job.id)).rejects.toThrow('administrator');
  restoreTestAdmission();
  await expect(listProductionJobs(tx)).rejects.toThrow('not available');
  await expect(readProductionManifest(tx, job.id)).rejects.toThrow('not available');
}));

it('fulfillment projections, review register, and order adapters share immutable cumulative evidence through refund holds', async () => rehearsal(async tx => {
  const f = await leaseFixture(tx); productionAdaptersInsideRollback(tx, f.admin.id);
  const before = await tx.order.findUniqueOrThrow({ where: { id: f.order.id } });
  vi.spyOn(prisma.order, 'findUnique').mockImplementation(args => tx.order.findUnique(args));
  const projection = async () => {
    const row = await tx.order.findUniqueOrThrow({ where: { id: f.order.id }, include: fulfillmentOrderInclude });
    const view = customerOrderView((await withFulfillmentReview(tx, [row]))[0]);
    if (view.origin !== 'MARKETPLACE') throw new Error('Expected marketplace fulfillment');
    return view;
  };
  expect((await projection()).fulfillment.state).toBe('RESERVED');
  for (const [index, kind] of (['START', 'PRODUCED', 'SHIPPED', 'DELIVERED'] as const).entries()) {
    await recordProductionExecution(tx, leaseOperator(), f.job.id, f.item.id, f.claim.id, executionAction(kind, index));
  }
  expect((await projection()).fulfillment).toMatchObject({ state: 'DELIVERED', producedQuantity: 3, shippedQuantity: 3, deliveredQuantity: 3 });
  const item = await tx.orderItem.findUniqueOrThrow({ where: { id: f.item.orderItemId } });
  const refund = await reserveMarketplaceRefund(tx, f.admin.id, f.order.id, refundInput(item.id, Math.ceil(item.grossPence / item.quantity), 1));
  expect((await projection()).fulfillment.state).toBe('REVIEW_REQUIRED');
  await resolveMarketplaceRefund(tx, f.admin.id, refund.refund.id, manualRefundResult());
  const view = await projection();
  expect(view.fulfillment).toMatchObject({ state: 'REVIEW_REQUIRED', canceledQuantity: 1, remainingQuantity: 2, producedQuantity: 3, shippedQuantity: 3, deliveredQuantity: 3 });
  const register = await productionOverviewRoute(new Request('http://localhost/api/admin/marketplace/production/overview'));
  expect(register.status).toBe(200); expect((await register.json()).items[0].fulfillment).toEqual(view.fulfillment);
  const context = { params: Promise.resolve({ id: f.order.id }) }, request = new Request(`http://localhost/api/orders/${f.order.id}`);
  for (const handler of [customerOrderDetailRoute, adminOrderDetailRoute]) {
    const response = await handler(request, context); expect(response.status).toBe(200);
    expect((await response.json()).order.fulfillment).toEqual(view.fulfillment);
  }
  expect(await tx.fulfillmentItem.findUniqueOrThrow({ where: { id: f.item.id } })).toEqual(f.item);
  expect((await tx.order.findUniqueOrThrow({ where: { id: f.order.id } })).status).toBe(before.status);
  expect(await tx.commissionRelease.count()).toBe(0);
  await tx.user.update({ where: { id: f.admin.id }, data: { role: 'USER' } });
  expect((await productionOverviewRoute(new Request('http://localhost/api/admin/marketplace/production/overview'))).status).toBe(403);
}));
it('fully canceled jobs remain visible without requirements and disabled production refuses the review register', async () => rehearsal(async tx => {
  const f = await settledPurchase(tx), item = await tx.orderItem.findFirstOrThrow({ where: { orderId: f.order.id, format: 'PHYSICAL' } });
  const refund = await reserveMarketplaceRefund(tx, f.admin.id, f.order.id, refundInput(item.id, item.grossPence, item.quantity));
  await resolveMarketplaceRefund(tx, f.admin.id, refund.refund.id, manualRefundResult());
  const row = (await adminProductionOverview(tx, f.admin.id)).items[0];
  expect(row).toMatchObject({ requirementsAvailable: false, fulfillment: { state: 'CANCELED', remainingQuantity: 0, deliveredQuantity: 0 } });
  expect(JSON.stringify(row)).not.toMatch(/storageKey|principalHash|payloadDigest|private\/|Synthetic Reader/);
  restoreTestAdmission();
  await expect(adminProductionOverview(tx, f.admin.id)).rejects.toThrow('not available');
}));

const productionSecret = 'synthetic-production-transfer-credential';
const leaseOperator = () => ({ kind: 'INTEGRATION' as const, credential: productionSecret });
const leaseRelease = (claimSequence = 1, eventSequence = 0, kind: 'RELEASE_UNSTARTED' | 'CLEAR_EXPIRED_UNSTARTED' = 'RELEASE_UNSTARTED') => ({
  kind, requestKey: randomUUID(), claimSequence, eventSequence, noProductionConfirmed: true,
  reason: 'Synthetic operator confirmed no production initiated', evidenceReference: 'synthetic-unstarted-clearance',
});
async function leaseFixture(tx: Prisma.TransactionClient, masters?: { print: Buffer; reading: Buffer }) {
  const f = await settledPurchase(tx, true, masters); vi.stubEnv('MARKETPLACE_PRODUCTION_SECRET', productionSecret);
  const job = await tx.fulfillmentJob.findUniqueOrThrow({ where: { orderId: f.order.id }, include: { items: true } });
  const item = job.items[0], terms = await prepareProductionReservation(tx, leaseOperator(), job.id, item.id);
  const input = { requestKey: randomUUID(), requirementsDigest: terms.requirementsDigest, leaseSeconds: 60 };
  const result = await reserveProductionItem(tx, leaseOperator(), job.id, item.id, input);
  const claim = await tx.productionClaim.findUniqueOrThrow({ where: { id: result.reservation.claimId } });
  return { ...f, job, item, terms, input, result, claim };
}
it('production reservations preserve exact sold requirements and replay never extends or duplicates a lease', async () => rehearsal(async tx => {
  const f = await leaseFixture(tx);
  await withdrawListing(tx, f.author.id, f.listing.id, 1);
  await tx.submission.update({ where: { id: f.source.id }, data: { pdfS3Key: 'private/newer-not-sold.pdf' } });
  expect(f.result.reservation).toMatchObject({ quantity: 3, claimSequence: 1, eventSequence: 0, executionAuthorized: false, purpose: 'RESERVATION_ONLY' });
  expect(await reserveProductionItem(tx, leaseOperator(), f.job.id, f.item.id, f.input)).toEqual({ ...f.result, created: false });
  expect(await tx.productionClaim.count()).toBe(1);
  await expect(reserveProductionItem(tx, leaseOperator(), f.job.id, f.item.id, { ...f.input, leaseSeconds: 120 })).rejects.toThrow('different terms');
  await expect(reserveProductionItem(tx, leaseOperator(), f.job.id, f.item.id, { ...f.input, requestKey: randomUUID() })).rejects.toThrow('clearance');
  expect(JSON.stringify(f.result)).not.toMatch(/principalHash|payloadDigest|storageKey|synthetic-production-transfer/);
  expect(await tx.fulfillmentItem.findUniqueOrThrow({ where: { id: f.item.id } })).toEqual(f.item);
}));
it('production lease renewals use explicit event versions and exact replay cannot extend expiry twice', async () => rehearsal(async tx => {
  const f = await leaseFixture(tx), renew = { kind: 'RENEW', requestKey: randomUUID(), claimSequence: 1, eventSequence: 0, leaseSeconds: 120 };
  const renewed = await updateProductionLease(tx, leaseOperator(), f.job.id, f.item.id, f.claim.id, renew);
  expect(renewed.reservation.eventSequence).toBe(1);
  expect(Date.parse(renewed.reservation.expiresAt)).toBeGreaterThan(f.claim.expiresAt.getTime());
  expect(await updateProductionLease(tx, leaseOperator(), f.job.id, f.item.id, f.claim.id, renew)).toEqual({ ...renewed, created: false });
  await expect(updateProductionLease(tx, leaseOperator(), f.job.id, f.item.id, f.claim.id, { ...renew, requestKey: randomUUID() })).rejects.toThrow('stale');
  await expect(updateProductionLease(tx, leaseOperator(), f.job.id, f.item.id, f.claim.id, { ...renew, leaseSeconds: 240 })).rejects.toThrow('different terms');
  await rejected(tx, () => tx.productionLeaseEvent.create({ data: { claimId: f.claim.id, sequence: 2, kind: 'RENEW', authority: f.claim.authority,
    principalHash: f.claim.principalHash, requestKey: randomUUID(), payloadDigest: 'a'.repeat(64), leaseSeconds: 30 } }), 'extend the lease');
  expect(await tx.productionLeaseEvent.count()).toBe(1);
}));
it.each(['payment', 'content', 'refund', 'signed-event'] as const)('production reservation renewal blocks a fresh %s hold but unstarted release remains safe', async phase => rehearsal(async tx => {
  const f = await leaseFixture(tx);
  if (phase === 'payment') await tx.order.update({ where: { id: f.order.id }, data: { paymentHold: true } });
  if (phase === 'content') await setPublicationSuspension(tx, f.admin.id, f.version.id, { expectedRevision: 0, suspended: true, reason: 'Synthetic reservation review' });
  if (phase === 'refund') await reserveMarketplaceRefund(tx, f.admin.id, f.order.id, refundInput(f.grant.orderItemId, 1));
  if (phase === 'signed-event') await tx.paymentEvent.create({ data: { orderId: f.order.id, providerEventId: `evt_${randomUUID()}`, source: 'SIGNED_WEBHOOK',
    type: 'charge.dispute.created', data: {}, dataDigest: 'a'.repeat(64), status: 'RECEIVED' } });
  await expect(updateProductionLease(tx, leaseOperator(), f.job.id, f.item.id, f.claim.id,
    { kind: 'RENEW', requestKey: randomUUID(), claimSequence: 1, eventSequence: 0, leaseSeconds: 120 })).rejects.toThrow('review');
  await rejected(tx, () => tx.productionLeaseEvent.create({ data: { claimId: f.claim.id, sequence: 1, kind: 'RENEW', authority: f.claim.authority,
    principalHash: f.claim.principalHash, requestKey: randomUUID(), payloadDigest: 'a'.repeat(64), leaseSeconds: 120 } }), 'fresh eligible');
  const cleared = await updateProductionLease(tx, leaseOperator(), f.job.id, f.item.id, f.claim.id, leaseRelease());
  expect(cleared.reservation.state).toBe('CLEARED_UNSTARTED');
  await expect(reserveProductionItem(tx, leaseOperator(), f.job.id, f.item.id, { ...f.input, requestKey: randomUUID() })).rejects.toThrow('review');
}));
it('production reservation canceled-unit fences force reviewed new quantities without rewriting the original claim', async () => rehearsal(async tx => {
  const f = await leaseFixture(tx), sold = await tx.orderItem.findUniqueOrThrow({ where: { id: f.item.orderItemId } });
  const adjustment = await reserveMarketplaceRefund(tx, f.admin.id, f.order.id, refundInput(sold.id, Math.ceil(sold.grossPence / sold.quantity), 1));
  await resolveMarketplaceRefund(tx, f.admin.id, adjustment.refund.id, manualRefundResult());
  await expect(updateProductionLease(tx, leaseOperator(), f.job.id, f.item.id, f.claim.id,
    { kind: 'RENEW', requestKey: randomUUID(), claimSequence: 1, eventSequence: 0, leaseSeconds: 120 })).rejects.toThrow('changed');
  await updateProductionLease(tx, leaseOperator(), f.job.id, f.item.id, f.claim.id, leaseRelease());
  await expect(reserveProductionItem(tx, leaseOperator(), f.job.id, f.item.id, { ...f.input, requestKey: randomUUID() })).rejects.toThrow('changed');
  const fresh = await prepareProductionReservation(tx, leaseOperator(), f.job.id, f.item.id);
  expect(fresh.quantity).toBe(2);
  const next = await reserveProductionItem(tx, leaseOperator(), f.job.id, f.item.id, { ...f.input, requestKey: randomUUID(), requirementsDigest: fresh.requirementsDigest });
  expect(next.reservation).toMatchObject({ quantity: 2, claimSequence: 2 });
  expect(await tx.productionClaim.findUniqueOrThrow({ where: { id: f.claim.id } })).toEqual(f.claim);
}));
it('production reservation database guards reject overreported quantities, stale sequences, identity forgery and mutation', async () => rehearsal(async tx => {
  const f = await leaseFixture(tx);
  await updateProductionLease(tx, leaseOperator(), f.job.id, f.item.id, f.claim.id, leaseRelease());
  const data = { itemId: f.claim.itemId, authority: f.claim.authority, actorId: f.claim.actorId, principalHash: f.claim.principalHash,
    requestKey: f.claim.requestKey, payloadDigest: f.claim.payloadDigest, requirementsDigest: f.claim.requirementsDigest,
    quantity: f.claim.quantity, leaseSeconds: f.claim.leaseSeconds, sequence: f.claim.sequence };
  for (const change of [{ quantity: 4 }, { requirementsDigest: 'b'.repeat(64) }]) {
    await rejected(tx, () => tx.productionClaim.create({ data: { ...data, sequence: 2, requestKey: randomUUID(), ...change } }), 'exact remaining');
  }
  await rejected(tx, () => tx.productionClaim.create({ data: { ...data, sequence: 3, requestKey: randomUUID() } }), 'sequence is stale');
  await rejected(tx, () => tx.productionClaim.create({ data: { ...data, sequence: 2, requestKey: randomUUID(), authority: 'ADMIN', actorId: f.buyer.id } }), 'administrator');
  await rejected(tx, () => tx.productionClaim.update({ where: { id: f.claim.id }, data: { leaseSeconds: 900 } }), 'append-only');
  await rejected(tx, () => tx.productionLeaseEvent.deleteMany({ where: { claimId: f.claim.id } }), 'append-only');
  await expect(prepareProductionReservation(tx, leaseOperator(), f.source.id, f.item.id)).rejects.toMatchObject({ status: 404 });
  await expect(prepareProductionReservation(tx, leaseOperator(), f.job.id, f.grant.id)).rejects.toMatchObject({ status: 404 });
}));
it('production reservation rotation and current role revocation fence original principals and all replay', async () => rehearsal(async tx => {
  const f = await leaseFixture(tx);
  vi.stubEnv('MARKETPLACE_PRODUCTION_SECRET', 'synthetic-rotated-production-credential');
  await expect(reserveProductionItem(tx, leaseOperator(), f.job.id, f.item.id, f.input)).rejects.toMatchObject({ status: 401 });
  await expect(updateProductionLease(tx, { kind: 'INTEGRATION', credential: 'synthetic-rotated-production-credential' }, f.job.id, f.item.id, f.claim.id, leaseRelease())).rejects.toMatchObject({ status: 403 });
  vi.stubEnv('MARKETPLACE_PRODUCTION_SECRET', productionSecret);
  await updateProductionLease(tx, leaseOperator(), f.job.id, f.item.id, f.claim.id, leaseRelease());
  const admin = { kind: 'ADMIN' as const, actorId: f.admin.id }, input = { ...f.input, requestKey: randomUUID() };
  const result = await reserveProductionItem(tx, admin, f.job.id, f.item.id, input);
  await tx.user.update({ where: { id: f.admin.id }, data: { role: 'USER' } });
  await expect(reserveProductionItem(tx, admin, f.job.id, f.item.id, input)).rejects.toThrow('administrator');
  const adminClaim = await tx.productionClaim.findUniqueOrThrow({ where: { id: result.reservation.claimId } });
  await rejected(tx, () => tx.productionLeaseEvent.create({ data: { claimId: adminClaim.id, sequence: 1, kind: 'RENEW', authority: 'ADMIN', actorId: f.admin.id,
    principalHash: adminClaim.principalHash, requestKey: randomUUID(), payloadDigest: 'a'.repeat(64), leaseSeconds: 120 } }), 'administrator');
}));
it('production reservation events reject null renewal terms, foreign principals and premature expiry clearance', async () => rehearsal(async tx => {
  const f = await leaseFixture(tx), base = { claimId: f.claim.id, sequence: 1, authority: f.claim.authority, principalHash: f.claim.principalHash,
    requestKey: randomUUID(), payloadDigest: 'a'.repeat(64) };
  await rejected(tx, () => tx.productionLeaseEvent.create({ data: { ...base, kind: 'RENEW', expiresAt: new Date(Date.now() + 120_000) } }), 'ProductionLeaseEvent_terms');
  await rejected(tx, () => tx.productionLeaseEvent.create({ data: { ...base, kind: 'RENEW', leaseSeconds: 120, principalHash: 'b'.repeat(64) } }), 'live original principal');
  await rejected(tx, () => tx.productionLeaseEvent.create({ data: { ...base, kind: 'CLEAR_EXPIRED_UNSTARTED', authority: 'ADMIN', actorId: f.admin.id,
    principalHash: createHash('sha256').update(`ADMIN:${f.admin.id}`).digest('hex'), reason: 'Synthetic unstarted review', evidenceReference: 'synthetic' } }), 'expired lease');
  await updateProductionLease(tx, leaseOperator(), f.job.id, f.item.id, f.claim.id, leaseRelease());
  const next = await tx.productionClaim.create({ data: { itemId: f.item.id, sequence: 2, authority: f.claim.authority, principalHash: f.claim.principalHash,
    requestKey: randomUUID(), payloadDigest: 'a'.repeat(64), requirementsDigest: f.claim.requirementsDigest, quantity: 3, leaseSeconds: 30,
    createdAt: new Date('2099-01-01Z'), expiresAt: new Date('2099-01-02Z') } });
  expect(next.expiresAt.getTime() - next.createdAt.getTime()).toBe(30_000);
  expect(next.createdAt.getUTCFullYear()).not.toBe(2099);
}));
it('production reservation lock rejects stale-snapshot transaction isolation', async () => {
  await expect(db.$transaction(tx => tx.$executeRaw`SELECT marketplace_production_lock('guessed-item')`, { isolationLevel: 'RepeatableRead' })).rejects.toThrow('READ COMMITTED');
});
it('expired production reservations require explicit current-admin unstarted clearance, never automatic reclaim', async () => rehearsal(async tx => {
  const f = await leaseFixture(tx);
  // This artificial clock fixture is exclusively inside rehearsal's mandatory rollback.
  await tx.$executeRawUnsafe('ALTER TABLE "ProductionClaim" DISABLE TRIGGER "ProductionClaim_append_only"');
  await tx.$executeRaw`UPDATE "ProductionClaim" SET "createdAt" = clock_timestamp() - interval '2 minutes', "expiresAt" = clock_timestamp() - interval '1 minute' WHERE "id" = ${f.claim.id}`;
  await tx.$executeRawUnsafe('ALTER TABLE "ProductionClaim" ENABLE TRIGGER "ProductionClaim_append_only"');
  expect((await reserveProductionItem(tx, leaseOperator(), f.job.id, f.item.id, f.input)).reservation.state).toBe('EXPIRED_REVIEW_REQUIRED');
  await expect(reserveProductionItem(tx, leaseOperator(), f.job.id, f.item.id, { ...f.input, requestKey: randomUUID() })).rejects.toThrow('clearance');
  await expect(updateProductionLease(tx, leaseOperator(), f.job.id, f.item.id, f.claim.id, leaseRelease())).rejects.toThrow('live or expired');
  await expect(updateProductionLease(tx, leaseOperator(), f.job.id, f.item.id, f.claim.id, leaseRelease(1, 0, 'CLEAR_EXPIRED_UNSTARTED'))).rejects.toMatchObject({ status: 403 });
  const admin = { kind: 'ADMIN' as const, actorId: f.admin.id };
  const clearing = leaseRelease(1, 0, 'CLEAR_EXPIRED_UNSTARTED');
  const cleared = await updateProductionLease(tx, admin, f.job.id, f.item.id, f.claim.id, clearing);
  expect(cleared.reservation.state).toBe('CLEARED_UNSTARTED');
  expect(await updateProductionLease(tx, admin, f.job.id, f.item.id, f.claim.id, clearing)).toEqual({ ...cleared, created: false });
  expect((await reserveProductionItem(tx, leaseOperator(), f.job.id, f.item.id, { ...f.input, requestKey: randomUUID() })).reservation.claimSequence).toBe(2);
  await expect(updateProductionLease(tx, admin, f.job.id, f.item.id, f.claim.id, { ...clearing, requestKey: randomUUID() })).rejects.toThrow('stale');
}));

const executionAction = (kind: 'START' | 'PRODUCED' | 'SHIPPED' | 'DELIVERED' = 'START', executionSequence = 0, quantity = 3, leaseEventSequence = 0) => ({
  kind, requestKey: randomUUID(), claimSequence: 1, leaseEventSequence, executionSequence,
  evidenceReference: 'synthetic-original-run-evidence', ...(kind === 'START' ? {} : { quantity }),
});
function productionAdaptersInsideRollback(tx: Prisma.TransactionClient, adminId: string) {
  vi.spyOn(prisma, '$transaction').mockImplementation((async (work: unknown) => (work as (value: Prisma.TransactionClient) => Promise<unknown>)(tx)) as typeof prisma.$transaction);
  vi.spyOn(prisma.user, 'findUnique').mockImplementation(args => tx.user.findUnique(args));
  vi.spyOn(rateLimit, 'consumeRateLimit').mockResolvedValue({ allowed: true, remaining: 10, retryAfterMs: 0, windowExpiresAt: new Date() });
  vi.mocked(auth).mockResolvedValue({ user: { id: adminId, role: 'ADMIN' } } as never);
}
async function productionAdapter(f: Awaited<ReturnType<typeof leaseFixture>>, operation: 'reservation' | 'history' | 'lease' | 'execution' | 'recovery',
  body?: unknown, admin = false, method = body === undefined ? 'GET' : 'POST', token = productionSecret, claimId = f.claim.id) {
  const prefix = admin ? '/api/admin/marketplace/production' : '/api/production/v1';
  const suffix = operation === 'reservation' ? 'reservation' : `claims/${claimId}${operation === 'history' ? '' : `/${operation}`}`;
  const request = new Request(`http://localhost${prefix}/jobs/${f.job.id}/items/${f.item.id}/${suffix}`, {
    method, headers: { authorization: `Bearer ${token}`, ...(admin ? { origin: 'http://localhost' } : {}), 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const context = { params: Promise.resolve({ id: f.job.id, itemId: f.item.id, ...(operation === 'reservation' ? {} : { claimId }) }) };
  const claimContext = context as { params: Promise<{ id: string; itemId: string; claimId: string }> };
  if (operation === 'reservation') {
    const route = admin ? adminReservationRoute : productionReservationRoute;
    return method === 'POST' ? route.POST(request, context) : route.GET(request, context);
  }
  if (operation === 'history') return (admin ? adminHistoryRoute.GET : productionHistoryRoute.GET)(request, claimContext);
  if (operation === 'recovery') return adminRecoveryRoute(request, claimContext);
  return (operation === 'lease' ? admin ? adminLeaseRoute : productionLeaseRoute : admin ? adminExecutionRoute : productionExecutionRoute)(request, claimContext);
}
it.each([false, true])('production HTTP adapters persist exact fenced evidence and replay without finance/status changes (admin=%s)', async admin => rehearsal(async tx => {
  const f = await leaseFixture(tx); productionAdaptersInsideRollback(tx, f.admin.id);
  if (admin) {
    await updateProductionLease(tx, leaseOperator(), f.job.id, f.item.id, f.claim.id, leaseRelease());
    const response = await productionAdapter(f, 'reservation', { ...f.input, requestKey: randomUUID() }, true);
    expect(response.status).toBe(200); const created = await response.json();
    f.claim = await tx.productionClaim.findUniqueOrThrow({ where: { id: created.reservation.claimId } });
  }
  const current = await productionAdapter(f, 'reservation', undefined, admin);
  expect(current.status).toBe(200); expect((await current.json()).history.reservation.claimId).toBe(f.claim.id);
  const input = admin ? { ...f.input, requestKey: f.claim.requestKey } : f.input;
  expect((await (await productionAdapter(f, 'reservation', input, admin)).json()).created).toBe(false);
  const renew = { kind: 'RENEW', requestKey: randomUUID(), claimSequence: f.claim.sequence, eventSequence: 0, leaseSeconds: 120 };
  expect((await productionAdapter(f, 'lease', renew, admin)).status).toBe(200);
  expect((await (await productionAdapter(f, 'lease', renew, admin)).json()).created).toBe(false);
  const start = { ...executionAction(), claimSequence: f.claim.sequence, leaseEventSequence: 1 };
  expect((await productionAdapter(f, 'execution', start, admin)).status).toBe(200);
  expect((await (await productionAdapter(f, 'execution', start, admin)).json()).created).toBe(false);
  expect((await productionAdapter(f, 'execution', { ...start, evidenceReference: 'Changed replay' }, admin)).status).toBe(409);
  for (const [index, kind] of (['PRODUCED', 'SHIPPED', 'DELIVERED'] as const).entries()) {
    const action = { ...executionAction(kind, index + 1), claimSequence: f.claim.sequence, leaseEventSequence: 1 };
    const response = await productionAdapter(f, 'execution', action, admin); expect(response.status).toBe(200);
    expect((await response.json()).progress.executionAuthorized).toBe(false);
  }
  const history = await productionAdapter(f, 'history', undefined, admin); expect(history.status).toBe(200);
  const view = await history.json(); expect(view).toMatchObject({ originalPrincipal: true, currentClaim: true,
    progress: { executionSequence: 4, deliveredQuantity: 3, state: 'DELIVERED', executionAuthorized: false } });
  expect(JSON.stringify(view)).not.toMatch(/principalHash|payloadDigest|actorId|evidenceReference|storageKey|credential/);
  expect(await tx.productionExecutionEvent.count({ where: { claimId: f.claim.id } })).toBe(4);
  expect(await tx.productionLeaseEvent.count({ where: { claimId: f.claim.id } })).toBe(1);
  expect(await tx.fulfillmentItem.findUniqueOrThrow({ where: { id: f.item.id } })).toEqual(f.item);
  expect(await tx.order.findUniqueOrThrow({ where: { id: f.order.id } })).toMatchObject({ status: 'PAID' });
  expect(await tx.commissionRelease.count()).toBe(0);
}));
it('production HTTP adapters retain history under holds but reject new work, foreign runs and rotated authority', async () => rehearsal(async tx => {
  const f = await leaseFixture(tx); productionAdaptersInsideRollback(tx, f.admin.id);
  const start = executionAction(); expect((await productionAdapter(f, 'execution', start)).status).toBe(200);
  await tx.order.update({ where: { id: f.order.id }, data: { paymentHold: true } });
  expect((await productionAdapter(f, 'history')).status).toBe(200);
  expect((await productionAdapter(f, 'history', undefined, false, 'HEAD')).status).toBe(200);
  expect((await (await productionAdapter(f, 'execution', start)).json()).created).toBe(false);
  expect((await productionAdapter(f, 'execution', executionAction('PRODUCED', 1))).status).toBe(409);
  expect((await productionAdapter(f, 'execution', executionAction('PRODUCED', 1), true)).status).toBe(403);
  expect((await productionAdapter(f, 'history', undefined, true, 'GET', productionSecret, 'guessed-claim')).status).toBe(404);
  const foreign = await productionAdapter(f, 'history', undefined, true); expect((await foreign.json()).originalPrincipal).toBe(false);
  vi.stubEnv('MARKETPLACE_PRODUCTION_SECRET', 'synthetic-replacement-production-credential');
  expect((await productionAdapter(f, 'history')).status).toBe(401);
  expect((await productionAdapter(f, 'history', undefined, false, 'GET', 'synthetic-replacement-production-credential')).status).toBe(403);
  await tx.user.update({ where: { id: f.admin.id }, data: { role: 'USER' } });
  expect((await productionAdapter(f, 'history', undefined, true)).status).toBe(403);
  expect(await tx.productionExecutionEvent.count({ where: { claimId: f.claim.id } })).toBe(1);
}));
it('production HTTP adapters require explicit admin expired-unstarted clearance and preserve superseded fences', async () => rehearsal(async tx => {
  const f = await leaseFixture(tx); productionAdaptersInsideRollback(tx, f.admin.id);
  // Artificial expiry only inside this mandatory rollback; all triggers restored.
  await tx.$executeRawUnsafe('ALTER TABLE "ProductionClaim" DISABLE TRIGGER "ProductionClaim_append_only"');
  await tx.$executeRaw`UPDATE "ProductionClaim" SET "createdAt" = clock_timestamp() - interval '2 minutes', "expiresAt" = clock_timestamp() - interval '1 minute' WHERE "id" = ${f.claim.id}`;
  await tx.$executeRawUnsafe('ALTER TABLE "ProductionClaim" ENABLE TRIGGER "ProductionClaim_append_only"');
  const history = await productionAdapter(f, 'history'); expect((await history.json()).reservation.state).toBe('EXPIRED_REVIEW_REQUIRED');
  expect((await productionAdapter(f, 'execution', executionAction())).status).toBe(409);
  const clearing = leaseRelease(1, 0, 'CLEAR_EXPIRED_UNSTARTED');
  expect((await productionAdapter(f, 'lease', clearing)).status).toBe(403);
  expect((await productionAdapter(f, 'lease', { ...clearing, noProductionConfirmed: false }, true)).status).toBe(400);
  expect((await productionAdapter(f, 'lease', clearing, true)).status).toBe(200);
  expect((await (await productionAdapter(f, 'lease', clearing, true)).json()).created).toBe(false);
  expect((await productionAdapter(f, 'reservation', { ...f.input, requestKey: randomUUID() })).status).toBe(200);
  expect((await (await productionAdapter(f, 'history')).json()).currentClaim).toBe(false);
  expect((await productionAdapter(f, 'execution', executionAction())).status).toBe(409);
  expect(await tx.productionExecutionEvent.count({ where: { claimId: f.claim.id } })).toBe(0);
}));

async function expireOriginalInsideRollback(tx: Prisma.TransactionClient, claimId: string) {
  // Artificial expiry is scoped to rehearsal's mandatory rollback, never committed.
  await tx.$executeRawUnsafe('ALTER TABLE "ProductionClaim" DISABLE TRIGGER "ProductionClaim_append_only"');
  await tx.$executeRaw`UPDATE "ProductionClaim" SET "createdAt" = clock_timestamp() - interval '2 minutes', "expiresAt" = clock_timestamp() - interval '1 minute' WHERE "id" = ${claimId}`;
  await tx.$executeRawUnsafe('ALTER TABLE "ProductionClaim" ENABLE TRIGGER "ProductionClaim_append_only"');
}
const recoveryAction = (requirementsDigest: string, executionSequence = 2, eventSequence = 0) => ({
  kind: 'RECOVER_STARTED', requestKey: randomUUID(), claimSequence: 1, eventSequence, executionSequence,
  reviewedRequirementsDigest: requirementsDigest, leaseSeconds: 60, originalRunContinuationConfirmed: true,
  reason: 'Original operator and unchanged units reconciled', evidenceReference: 'synthetic-original-recovery' });
it('started-run recovery restores only original execution, fences reviewer progress and persists exact reviewed replay', async () => rehearsal(async tx => {
  const f = await leaseFixture(tx), reviewer = { kind: 'ADMIN' as const, actorId: f.admin.id };
  await recordProductionExecution(tx,leaseOperator(),f.job.id,f.item.id,f.claim.id,executionAction());
  await recordProductionExecution(tx,leaseOperator(),f.job.id,f.item.id,f.claim.id,executionAction('PRODUCED',1,2));
  await expireOriginalInsideRollback(tx,f.claim.id); productionAdaptersInsideRollback(tx,f.admin.id);
  const action = recoveryAction(f.claim.requirementsDigest);
  const response = await productionAdapter(f,'recovery',action,true); expect(response.status).toBe(200);
  expect((await response.json()).reservation).toMatchObject({ claimId: f.claim.id, quantity: 3, eventSequence: 1, state: 'STARTED' });
  const review = await tx.productionLeaseEvent.findFirstOrThrow({ where: { claimId: f.claim.id } });
  const execution = await tx.productionExecutionEvent.findFirstOrThrow({ where: { claimId: f.claim.id }, orderBy: { sequence: 'desc' } });
  expect(review).toMatchObject({ kind: 'RECOVER_STARTED', actorId: f.admin.id, reviewedExecutionEventId: execution.id });
  expect(review.expiresAt!.getTime() - review.createdAt.getTime()).toBe(60000);
  await expect(recordProductionExecution(tx,reviewer,f.job.id,f.item.id,f.claim.id,executionAction('PRODUCED',2,3,1))).rejects.toMatchObject({ status: 403 });
  await rejected(tx,() => tx.productionExecutionEvent.create({ data: { ...executionData(f.claim,3), leaseEventSequence: 0, kind: 'PRODUCED', producedQuantity: 3 } }),'fence');
  await recordProductionExecution(tx,leaseOperator(),f.job.id,f.item.id,f.claim.id,executionAction('PRODUCED',2,3,1));
  await tx.order.update({ where: { id: f.order.id }, data: { paymentHold: true } });
  vi.stubEnv('MARKETPLACE_PRODUCTION_SECRET','synthetic-rotated-production-credential');
  expect((await recoverStartedProduction(tx,reviewer,f.job.id,f.item.id,f.claim.id,action)).created).toBe(false);
  expect(await tx.productionLeaseEvent.count({ where: { claimId: f.claim.id } })).toBe(1);
  expect((await readProductionClaim(tx,reviewer,f.job.id,f.item.id,f.claim.id)).progress).toMatchObject({ producedQuantity: 3, deliveredQuantity: 0 });
  await expect(recoverStartedProduction(tx,reviewer,f.job.id,f.item.id,f.claim.id,{ ...action, leaseSeconds: 90 })).rejects.toThrow('different terms');
  await tx.user.update({ where: { id: f.admin.id }, data: { role: 'USER' } });
  await expect(recoverStartedProduction(tx,reviewer,f.job.id,f.item.id,f.claim.id,action)).rejects.toThrow('administrator');
  expect(await tx.commissionRelease.count()).toBe(0);
}));
it.each(['payment','content','refund','rotation'] as const)('new started recovery rejects fresh %s and direct writers cannot waive reviewed fences', async phase => rehearsal(async tx => {
  const f = await leaseFixture(tx), reviewer = { kind: 'ADMIN' as const, actorId: f.admin.id };
  await recordProductionExecution(tx,leaseOperator(),f.job.id,f.item.id,f.claim.id,executionAction());
  await expireOriginalInsideRollback(tx,f.claim.id);
  const action = recoveryAction(f.claim.requirementsDigest,1);
  const execution = await tx.productionExecutionEvent.findFirstOrThrow({ where: { claimId: f.claim.id } });
  const direct = { claimId: f.claim.id, kind: 'RECOVER_STARTED', sequence: 1, authority: 'ADMIN', actorId: f.admin.id,
    principalHash: createHash('sha256').update(`ADMIN:${f.admin.id}`).digest('hex'), requestKey: randomUUID(), payloadDigest: 'a'.repeat(64),
    leaseSeconds: 60, reason: action.reason, evidenceReference: action.evidenceReference, reviewedExecutionEventId: execution.id };
  await rejected(tx,() => tx.productionLeaseEvent.create({ data: { ...direct, reviewedExecutionEventId: 'foreign-execution' } }),'latest expired');
  if (phase === 'payment') await tx.order.update({ where: { id: f.order.id }, data: { paymentHold: true } });
  if (phase === 'content') await setPublicationSuspension(tx,f.admin.id,f.version.id,{ expectedRevision: 0, suspended: true, reason: 'Synthetic recovery content hold' });
  if (phase === 'refund') await reserveMarketplaceRefund(tx,f.admin.id,f.order.id,refundInput(f.grant.orderItemId,1));
  if (phase === 'rotation') vi.stubEnv('MARKETPLACE_PRODUCTION_SECRET','synthetic-rotated-production-credential');
  await expect(recoverStartedProduction(tx,reviewer,f.job.id,f.item.id,f.claim.id,action)).rejects.toThrow(phase === 'rotation' ? 'unavailable' : 'review');
  if (phase !== 'rotation') await rejected(tx,() => tx.productionLeaseEvent.create({ data: direct }),'fresh eligible');
  expect(await tx.productionLeaseEvent.count()).toBe(0);
}));
async function deliveredOriginalFixture(tx: Prisma.TransactionClient, masters?: { print: Buffer; reading: Buffer }) {
  const f = await leaseFixture(tx, masters);
  await recordProductionExecution(tx,leaseOperator(),f.job.id,f.item.id,f.claim.id,executionAction());
  for (const [index,kind] of (['PRODUCED','SHIPPED','DELIVERED'] as const).entries()) {
    await recordProductionExecution(tx,leaseOperator(),f.job.id,f.item.id,f.claim.id,executionAction(kind,index+1));
  }
  const delivery = await tx.productionExecutionEvent.findFirstOrThrow({ where: { claimId: f.claim.id, kind: 'DELIVERED' } });
  return { ...f, delivery };
}
async function deliveredReprintFixture(tx: Prisma.TransactionClient, masters?: { print: Buffer; reading: Buffer }) {
  const f = await deliveredOriginalFixture(tx, masters);
  const reviewer = { kind: 'ADMIN' as const, actorId: f.admin.id }, prepared = await prepareReprintAuthorization(tx,reviewer,f.job.id,f.item.id);
  const input = { requestKey: randomUUID(), expectedAuthorizationSequence: 0, originalDeliveryEventId: prepared.originalDeliveryEventId,
    reviewedRequirementsDigest: prepared.reviewedRequirementsDigest, quantity: 2, incidentReference: 'synthetic-damaged-incident', incidentKind: 'DAMAGED',
    deliveredCopyReplacementConfirmed: true, reason: 'Two delivered copies have verified damage', evidenceReference: 'synthetic-damage-review' };
  const approved = await authorizeReprint(tx,reviewer,f.job.id,f.item.id,input);
  return { ...f, reviewer, prepared, approvalInput: input, approved, authorizationId: approved.authorization.authorizationId };
}
it('delivered-copy replacement keeps exact sold identity, separate counters and no economic posting', async () => rehearsal(async tx => {
  const f = await deliveredReprintFixture(tx), entries = await tx.commissionEntry.findMany(), grants = await tx.downloadEntitlement.findMany();
  await withdrawListing(tx,f.author.id,f.listing.id,1);
  await tx.submission.update({ where: { id: f.source.id }, data: { pdfS3Key: 'private/newer-unsold.pdf' } });
  const authorization = await tx.reprintAuthorization.findUniqueOrThrow({ where: { id: f.authorizationId } });
  expect(authorization).toMatchObject({ quantity: 2, printArtifactId: f.item.printArtifactId, versionId: f.item.versionId, shippingSnapshot: f.job.shippingSnapshot });
  const terms = await prepareReprintClaim(tx,leaseOperator(),f.authorizationId), input = { requestKey: randomUUID(), requirementsDigest: terms.requirementsDigest, leaseSeconds: 60 };
  const reserved = await reserveReprint(tx,leaseOperator(),f.authorizationId,input), claimId = reserved.reservation.claimId;
  expect((await reserveReprint(tx,leaseOperator(),f.authorizationId,input)).created).toBe(false);
  const start = executionAction(); await recordReprintExecution(tx,leaseOperator(),f.authorizationId,claimId,start);
  expect((await recordReprintExecution(tx,leaseOperator(),f.authorizationId,claimId,start)).created).toBe(false);
  await expect(closeReprintUnstarted(tx,f.reviewer,f.authorizationId,{ kind: 'CLOSE_UNSTARTED', requestKey: randomUUID(), claimSequence: 1,
    leaseEventSequence: 0, executionSequence: 0, noProductionConfirmed: true, reason: f.approvalInput.reason, evidenceReference: 'synthetic' })).rejects.toThrow('unstarted');
  for (const [index,kind] of (['PRODUCED','SHIPPED','DELIVERED'] as const).entries()) {
    await recordReprintExecution(tx,leaseOperator(),f.authorizationId,claimId,executionAction(kind,index+1,2));
  }
  expect((await readReprint(tx,f.reviewer,f.authorizationId)).state).toBe('DELIVERED');
  expect(await tx.productionClaim.findUniqueOrThrow({ where: { id: f.claim.id } })).toEqual(f.claim);
  expect(await tx.productionExecutionEvent.count({ where: { claimId: f.claim.id } })).toBe(4);
  expect(await tx.fulfillmentItem.findUniqueOrThrow({ where: { id: f.item.id } })).toEqual(f.item);
  expect(await tx.commissionEntry.findMany()).toEqual(entries); expect(await tx.downloadEntitlement.findMany()).toEqual(grants);
  expect(await tx.commissionRelease.count()).toBe(0);
  await expect(authorizeReprint(tx,f.reviewer,f.job.id,f.item.id,{ ...f.approvalInput, requestKey: randomUUID(), expectedAuthorizationSequence: 1 })).rejects.toThrow('incident');
  const second = await authorizeReprint(tx,f.reviewer,f.job.id,f.item.id,{ ...f.approvalInput, requestKey: randomUUID(), expectedAuthorizationSequence: 1, incidentReference: 'distinct-defect' });
  expect(second.authorization.authorizationSequence).toBe(2);
}));
it('replacement approval replay survives closure and holds while duplicate incidents and unresolved cases stay blocked', async () => rehearsal(async tx => {
  const f = await deliveredReprintFixture(tx);
  await expect(authorizeReprint(tx,leaseOperator(),f.job.id,f.item.id,f.approvalInput)).rejects.toMatchObject({ status: 403 });
  await expect(authorizeReprint(tx,f.reviewer,f.job.id,f.item.id,{ ...f.approvalInput, requestKey: randomUUID(), expectedAuthorizationSequence: 1, incidentReference: 'second' })).rejects.toThrow('unresolved');
  const closure = { kind: 'CLOSE_UNSTARTED', requestKey: randomUUID(), claimSequence: 0, leaseEventSequence: 0, executionSequence: 0,
    noProductionConfirmed: true, reason: 'Reconciled no replacement work was begun', evidenceReference: 'synthetic-no-production' };
  await closeReprintUnstarted(tx,f.reviewer,f.authorizationId,closure);
  await tx.order.update({ where: { id: f.order.id }, data: { paymentHold: true } });
  expect((await closeReprintUnstarted(tx,f.reviewer,f.authorizationId,closure)).created).toBe(false);
  expect((await authorizeReprint(tx,f.reviewer,f.job.id,f.item.id,f.approvalInput)).created).toBe(false);
  await expect(prepareReprintClaim(tx,leaseOperator(),f.authorizationId)).rejects.toThrow('review');
  await rejected(tx,() => tx.reprintAuthorization.update({ where: { id: f.authorizationId }, data: { quantity: 1 } }),'append-only');
  await rejected(tx,() => tx.reprintClosure.deleteMany({ where: { authorizationId: f.authorizationId } }),'append-only');
}));
it('replacement recovery requires an expired original principal and new lease fence without another START', async () => rehearsal(async tx => {
  const f = await deliveredReprintFixture(tx), terms = await prepareReprintClaim(tx,leaseOperator(),f.authorizationId);
  const reserved = await reserveReprint(tx,leaseOperator(),f.authorizationId,{ requestKey: randomUUID(), requirementsDigest: terms.requirementsDigest, leaseSeconds: 60 });
  const claimId = reserved.reservation.claimId;
  await recordReprintExecution(tx,leaseOperator(),f.authorizationId,claimId,executionAction());
  await tx.$executeRawUnsafe('ALTER TABLE "ReprintClaim" DISABLE TRIGGER "ReprintClaim_append_only"');
  await tx.$executeRaw`UPDATE "ReprintClaim" SET "createdAt" = clock_timestamp() - interval '2 minutes', "expiresAt" = clock_timestamp() - interval '1 minute' WHERE "id" = ${claimId}`;
  await tx.$executeRawUnsafe('ALTER TABLE "ReprintClaim" ENABLE TRIGGER "ReprintClaim_append_only"');
  const input = recoveryAction(terms.requirementsDigest,1);
  const restored = await recoverStartedReprint(tx,f.reviewer,f.authorizationId,claimId,input); expect(restored.reservation.eventSequence).toBe(1);
  await expect(recordReprintExecution(tx,f.reviewer,f.authorizationId,claimId,executionAction('PRODUCED',1,2,1))).rejects.toMatchObject({ status: 403 });
  await recordReprintExecution(tx,leaseOperator(),f.authorizationId,claimId,executionAction('PRODUCED',1,2,1));
  await expect(updateReprintLease(tx,leaseOperator(),f.authorizationId,claimId,leaseRelease(1,1))).rejects.toThrow('Started');
  vi.stubEnv('MARKETPLACE_PRODUCTION_SECRET','synthetic-rotated-production-credential');
  expect((await recoverStartedReprint(tx,f.reviewer,f.authorizationId,claimId,input)).created).toBe(false);
  expect(await tx.reprintExecutionEvent.count({ where: { claimId, kind: 'START' } })).toBe(1);
}));

it('replacement register pagination retains older distinct incidents and closed evidence', async () => rehearsal(async tx => {
  const f = await deliveredReprintFixture(tx), ids = [f.authorizationId];
  for (let sequence = 1; sequence <= 23; sequence++) {
    await closeReprintUnstarted(tx, f.reviewer, ids.at(-1)!, closeReplacementInput());
    if (sequence < 23) {
      const next = await authorizeReprint(tx, f.reviewer, f.job.id, f.item.id, { ...f.approvalInput,
        requestKey: randomUUID(), expectedAuthorizationSequence: sequence, incidentReference: `synthetic-incident-${sequence}` });
      ids.push(next.authorization.authorizationId);
    }
  }
  const first = await listReprints(tx, f.reviewer, { itemId: f.item.id, limit: 20 });
  const second = await listReprints(tx, leaseOperator(), { itemId: f.item.id, limit: 20, cursor: first.nextCursor });
  expect(first.items).toHaveLength(20); expect(second.items).toHaveLength(3); expect(second.nextCursor).toBeNull();
  expect([...first.items, ...second.items].map(row => row.authorizationId).sort()).toEqual(ids.sort());
  expect(second.items.every(row => row.state === 'CLOSED_UNSTARTED')).toBe(true);
  expect(JSON.stringify(second)).not.toMatch(/principalHash|shippingSnapshot|evidenceReference|actorId/);
  expect((await listReprints(tx, f.reviewer, { itemId: 'absent-item' })).items).toEqual([]);
}));
it('replacement claim and independent event pagination never replace current fences or expose private principals', async () => rehearsal(async tx => {
  const f = await deliveredReprintFixture(tx), ids: string[] = [];
  const terms = await prepareReprintClaim(tx, leaseOperator(), f.authorizationId);
  for (let sequence = 1; sequence <= 23; sequence++) {
    const reserved = await reserveReprint(tx, leaseOperator(), f.authorizationId, {
      requestKey: randomUUID(), requirementsDigest: terms.requirementsDigest, leaseSeconds: 900 });
    ids.push(reserved.reservation.claimId);
    if (sequence < 23) await updateReprintLease(tx, leaseOperator(), f.authorizationId, ids.at(-1)!, leaseRelease(sequence, 0));
  }
  const first = await readReprintClaims(tx, f.reviewer, f.authorizationId, { limit: 20 });
  const second = await readReprintClaims(tx, leaseOperator(), f.authorizationId, { limit: 20, cursor: first.nextCursor });
  expect(first.items).toHaveLength(20); expect(second.items).toHaveLength(3); expect(second.nextCursor).toBeNull();
  const all = [...first.items, ...second.items];
  expect(all.map(row => row.reservation.claimId).sort()).toEqual([...ids].sort());
  expect(all.filter(row => row.currentClaim).map(row => row.reservation.claimId)).toEqual([ids.at(-1)]);
  const claimId = ids.at(-1)!;
  for (let eventSequence = 0; eventSequence < 23; eventSequence++) await updateReprintLease(tx, leaseOperator(), f.authorizationId, claimId, {
    kind: 'RENEW', requestKey: randomUUID(), claimSequence: 23, eventSequence, leaseSeconds: 900 });
  for (const [index, kind] of (['START', 'PRODUCED', 'SHIPPED', 'DELIVERED'] as const).entries()) {
    await recordReprintExecution(tx, leaseOperator(), f.authorizationId, claimId, { ...executionAction(kind, index, 2, 23), claimSequence: 23 });
  }
  const recent = await readReprintEvents(tx, f.reviewer, f.authorizationId, claimId, { limit: 20 });
  const older = await readReprintEvents(tx, leaseOperator(), f.authorizationId, claimId, { limit: 20, leaseBefore: recent.nextLeaseBefore });
  expect(recent.leaseEvents).toHaveLength(20); expect(older.leaseEvents).toHaveLength(3);
  expect([...recent.leaseEvents, ...older.leaseEvents].map(row => row.sequence)).toEqual(Array.from({ length: 23 }, (_, index) => 23 - index));
  const executions = await readReprintEvents(tx, leaseOperator(), f.authorizationId, claimId, { limit: 2, executionBefore: 3 });
  expect(executions.executionEvents.map(row => row.sequence)).toEqual([2, 1]);
  expect(JSON.stringify(older)).not.toMatch(/principalHash|payloadDigest|evidenceReference|reviewerId|actorId/);
  expect((await readReprint(tx, f.reviewer, f.authorizationId)).claim?.progress).toMatchObject({ executionSequence: 4, deliveredQuantity: 2 });
}));
it('physical policy choice pagination keeps older policies selectable with matching snapshot eligibility', async () => rehearsal(async tx => {
  const f = await deliveredOriginalFixture(tx), ids: string[] = [];
  for (let index = 0; index < 23; index++) ids.push((await recordCommissionPolicy(tx, f.admin.id, {
    physicalHoldDays: index, digitalHoldDays: index, evidenceReference: `Synthetic paginated policy ${index}` })).id);
  const first = await adminFinanceOverview(tx, f.admin.id, 1), second = await adminFinanceOverview(tx, f.admin.id, 2);
  expect(first.policies).toHaveLength(20); expect(first.hasNext).toBe(true); expect(second.policies).toHaveLength(3); expect(second.hasNext).toBe(false);
  expect([...first.policies, ...second.policies].map(row => row.id).sort()).toEqual(ids.sort());
  const view = await adminOrderFinance(tx, f.admin.id, f.order.id, 2);
  expect(view.physicalCommissions[0].policies.map(row => row.policyId).sort()).toEqual(second.policies.map(row => row.id).sort());
  for (const policy of second.policies) expect(view.physicalCommissions[0].policies.find(row => row.policyId === policy.id)?.holdUntil)
    .toBe(new Date(f.delivery.createdAt.getTime() + policy.physicalHoldDays * 86400000).toISOString());
}));

const closeReplacementInput = () => ({ kind: 'CLOSE_UNSTARTED', requestKey: randomUUID(), claimSequence: 0,
  leaseEventSequence: 0, executionSequence: 0, noProductionConfirmed: true,
  reason: 'Reconciled replacement case without production', evidenceReference: 'synthetic-unstarted-review' });
async function completeReplacement(tx: Prisma.TransactionClient, f: Awaited<ReturnType<typeof deliveredReprintFixture>>) {
  const terms = await prepareReprintClaim(tx,leaseOperator(),f.authorizationId);
  const reserved = await reserveReprint(tx,leaseOperator(),f.authorizationId,{ requestKey: randomUUID(), requirementsDigest: terms.requirementsDigest, leaseSeconds: 60 });
  const claimId = reserved.reservation.claimId;
  await recordReprintExecution(tx,leaseOperator(),f.authorizationId,claimId,executionAction());
  for (const [index,kind] of (['PRODUCED','SHIPPED','DELIVERED'] as const).entries()) {
    await recordReprintExecution(tx,leaseOperator(),f.authorizationId,claimId,executionAction(kind,index+1,2));
  }
}
async function ageDeliveryInsideRollback(tx: Prisma.TransactionClient, eventId: string) {
  await tx.$executeRawUnsafe('ALTER TABLE "ProductionExecutionEvent" DISABLE TRIGGER "ProductionExecutionEvent_append_only"');
  await tx.$executeRaw`UPDATE "ProductionExecutionEvent" SET "createdAt" = clock_timestamp() - interval '3 days' WHERE "id" = ${eventId}`;
  await tx.$executeRawUnsafe('ALTER TABLE "ProductionExecutionEvent" ENABLE TRIGGER "ProductionExecutionEvent_append_only"');
}
it('physical release binds complete original proof and explicit immutable policy; open replacements hold new money', async () => rehearsal(async tx => {
  const f = await deliveredReprintFixture(tx), orderItemId = f.item.orderItemId;
  const sold = await tx.orderItem.findUniqueOrThrow({ where: { id: orderItemId } });
  const policy = await recordCommissionPolicy(tx,f.admin.id,{ physicalHoldDays: 0,digitalHoldDays: 0,evidenceReference: 'Synthetic zero-day hold only' });
  expect((await physicalReleaseStatus(tx,orderItemId,policy.id))?.eligible).toBe(false);
  await expect(releasePhysicalCommission(tx,f.admin.id,orderItemId,policy.id,f.delivery.id)).rejects.toThrow('resolved replacements');
  await rejected(tx,() => tx.commissionRelease.create({ data: { orderItemId,policyId: policy.id,operatorId: f.admin.id,
    physicalDeliveryEventId: f.delivery.id,amountPence: BigInt(sold.commissionPence),reversedPence: BigInt(0) } }),'resolved replacements');
  await closeReprintUnstarted(tx,f.reviewer,f.authorizationId,closeReplacementInput());
  await expect(releasePhysicalCommission(tx,f.admin.id,orderItemId,policy.id,f.claim.id)).rejects.toThrow('complete original');
  const released = await releasePhysicalCommission(tx,f.admin.id,orderItemId,policy.id,f.delivery.id);
  expect(released.release.physicalDeliveryEventId).toBe(f.delivery.id); expect(released.created).toBe(true);
  const payoutInput = { requestKey: randomUUID(), amountPence: '1' };
  const payout = await reserveAuthorPayout(tx,f.admin.id,f.author.id,payoutInput);
  await authorizeReprint(tx,f.reviewer,f.job.id,f.item.id,{ ...f.approvalInput, requestKey: randomUUID(), expectedAuthorizationSequence: 1,incidentReference: 'distinct-post-release-defect' });
  expect((await authorCommissionBalances(tx,f.author.id)).availablePence).toBe('0');
  await expect(reserveAuthorPayout(tx,f.admin.id,f.author.id,{ requestKey: randomUUID(),amountPence: '1' })).rejects.toThrow('exceeds');
  expect((await reserveAuthorPayout(tx,f.admin.id,f.author.id,payoutInput)).created).toBe(false);
  expect((await releasePhysicalCommission(tx,f.admin.id,orderItemId,policy.id,f.delivery.id)).created).toBe(false);
  await expect(releaseDigitalCommission(tx, f.admin.id, orderItemId, policy.id)).rejects.toThrow('delivered quantities');
  const other = await recordCommissionPolicy(tx,f.admin.id,{ physicalHoldDays: 0,digitalHoldDays: 0,evidenceReference: 'Other synthetic policy' });
  await expect(releasePhysicalCommission(tx,f.admin.id,orderItemId,other.id,f.delivery.id)).rejects.toThrow('original policy');
  expect(await tx.commissionRelease.count({ where: { orderItemId } })).toBe(1);
  expect(await tx.authorPayout.findUniqueOrThrow({ where: { id: payout.payout.id },include: { allocations: true,resolution: true,observations: true } })).toEqual(payout.payout);
  const view = await adminOrderFinance(tx,f.admin.id,f.order.id);
  expect(view.physicalCommissions[0]).toMatchObject({ unresolvedReprints: '1',payable: false,release: { id: released.release.id,policyId: policy.id,physicalDeliveryEventId: f.delivery.id } });
  expect(JSON.stringify(view.physicalCommissions)).not.toMatch(/shippingSnapshot|principalHash|credential|evidenceReference|storageKey/);
}));
it('delivered replacement restarts the original bound physical policy while unstarted closure leaves its anchor unchanged', async () => rehearsal(async tx => {
  const f = await deliveredReprintFixture(tx), orderItemId = f.item.orderItemId;
  await closeReprintUnstarted(tx,f.reviewer,f.authorizationId,closeReplacementInput());
  await ageDeliveryInsideRollback(tx,f.delivery.id);
  const policy = await recordCommissionPolicy(tx,f.admin.id,{ physicalHoldDays: 2,digitalHoldDays: 0,evidenceReference: 'Synthetic two-day policy only' });
  const before = await physicalReleaseStatus(tx,orderItemId,policy.id); expect(before?.eligible).toBe(true);
  const release = await releasePhysicalCommission(tx,f.admin.id,orderItemId,policy.id,f.delivery.id);
  const next = await authorizeReprint(tx,f.reviewer,f.job.id,f.item.id,{ ...f.approvalInput,requestKey: randomUUID(),expectedAuthorizationSequence: 1,incidentReference: 'later-delivered-defect' });
  f.authorizationId = next.authorization.authorizationId;
  await completeReplacement(tx,f);
  const after = await physicalReleaseStatus(tx,orderItemId,policy.id);
  expect(after?.eligible).toBe(false); expect(after?.unresolvedReprints).toBe(BigInt(0));
  expect(after!.completedAt!.getTime()).toBeGreaterThan(before!.completedAt!.getTime());
  expect(after!.holdUntil!.getTime() - after!.completedAt!.getTime()).toBe(2*86400000);
  expect((await authorCommissionBalances(tx,f.author.id)).availablePence).toBe('0');
  expect((await releasePhysicalCommission(tx,f.admin.id,orderItemId,policy.id,f.delivery.id)).release).toEqual(release.release);
  const final = await authorizeReprint(tx,f.reviewer,f.job.id,f.item.id,{ ...f.approvalInput,requestKey: randomUUID(),expectedAuthorizationSequence: 2,incidentReference: 'reconciled-final-case' });
  await closeReprintUnstarted(tx,f.reviewer,final.authorization.authorizationId,closeReplacementInput());
  expect((await physicalReleaseStatus(tx,orderItemId,policy.id))?.completedAt).toEqual(after!.completedAt);
}));
it.each(['payment','content','refund','signed-event','full-refund','revoked'] as const)('physical release rejects fresh %s without financial posting', async phase => rehearsal(async tx => {
  const f = await deliveredOriginalFixture(tx), orderItemId = f.item.orderItemId;
  const policy = await recordCommissionPolicy(tx,f.admin.id,{ physicalHoldDays: 0,digitalHoldDays: 0,evidenceReference: 'Synthetic explicit policy' });
  if (phase === 'payment') await tx.order.update({ where: { id: f.order.id },data: { paymentHold: true } });
  if (phase === 'content') await setPublicationSuspension(tx,f.admin.id,f.version.id,{ expectedRevision: 0,suspended: true,reason: 'Synthetic physical release hold' });
  if (phase === 'signed-event') await tx.paymentEvent.create({ data: { orderId: f.order.id,source: 'SIGNED_WEBHOOK',status: 'RECEIVED',type: 'synthetic',providerEventId: randomUUID(),dataDigest: 'a'.repeat(64),data: {} } });
  if (phase === 'refund' || phase === 'full-refund') {
    const item = await tx.orderItem.findUniqueOrThrow({ where: { id: orderItemId } });
    const reserved = await reserveMarketplaceRefund(tx,f.admin.id,f.order.id,{ requestKey: randomUUID(),reason: 'Synthetic physical refund hold',
      lines: [{ orderItemId,grossPence: phase === 'full-refund' ? item.grossPence : 1,canceledQuantity: 0 }],shippingPence: 0 });
    if (phase === 'full-refund') await resolveMarketplaceRefund(tx,f.admin.id,reserved.refund.id,{ source: 'MANUAL',confirmed: true,status: 'SUCCEEDED',reference: 'Synthetic full original refund' });
  }
  if (phase === 'revoked') await tx.user.update({ where: { id: f.admin.id },data: { role: 'USER' } });
  await expect(releasePhysicalCommission(tx,f.admin.id,orderItemId,policy.id,f.delivery.id)).rejects.toThrow(phase === 'revoked' ? 'administrator' : 'complete original');
  expect(await tx.commissionRelease.count({ where: { orderItemId } })).toBe(0);
}));
it('physical release excludes fully delivered self purchases at the service and direct-writer boundaries', async () => rehearsal(async tx => {
  const f = await settlementFixture(tx, 'physical', true);
  expect(await applyOrderLifecycle(tx, f.order.id, f.command)).toMatchObject({ ok: true, settled: true });
  vi.stubEnv('MARKETPLACE_PRODUCTION_SECRET', productionSecret);
  const job = await tx.fulfillmentJob.findUniqueOrThrow({ where: { orderId: f.order.id }, include: { items: true } });
  const item = job.items[0], sold = await tx.orderItem.findUniqueOrThrow({ where: { id: item.orderItemId } });
  const terms = await prepareProductionReservation(tx, leaseOperator(), job.id, item.id);
  const reserved = await reserveProductionItem(tx, leaseOperator(), job.id, item.id,
    { requestKey: randomUUID(), requirementsDigest: terms.requirementsDigest, leaseSeconds: 60 });
  for (const [index, kind] of (['START', 'PRODUCED', 'SHIPPED', 'DELIVERED'] as const).entries()) {
    await recordProductionExecution(tx, leaseOperator(), job.id, item.id, reserved.reservation.claimId, executionAction(kind, index));
  }
  const delivery = await tx.productionExecutionEvent.findFirstOrThrow({ where: { claimId: reserved.reservation.claimId, kind: 'DELIVERED' } });
  const policy = await recordCommissionPolicy(tx, f.admin.id,
    { physicalHoldDays: 0, digitalHoldDays: 0, evidenceReference: 'Synthetic self-purchase exclusion policy' });
  expect(sold.commissionPence).toBe(0);
  expect(await tx.commissionEntry.findFirstOrThrow({ where: { orderItemId: sold.id, kind: 'ACCRUAL' } }))
    .toMatchObject({ eligibility: 'SELF_PURCHASE', amountPence: BigInt(0) });
  expect(await physicalReleaseStatus(tx, sold.id, policy.id)).toMatchObject({
    originalDeliveryEventId: delivery.id, remainingQuantity: 3, remainingCommissionPence: BigInt(0), eligible: false,
  });
  await expect(releasePhysicalCommission(tx, f.admin.id, sold.id, policy.id, delivery.id)).rejects.toThrow('complete original');
  for (const amountPence of [BigInt(0), BigInt(1)]) {
    await rejected(tx, () => tx.commissionRelease.create({ data: { orderItemId: sold.id, policyId: policy.id,
      operatorId: f.admin.id, physicalDeliveryEventId: delivery.id, amountPence, reversedPence: BigInt(0) } }), 'clean original net commission');
  }
  expect(await tx.commissionRelease.count({ where: { orderItemId: sold.id } })).toBe(0);
  expect((await authorCommissionBalances(tx, f.author.id)).availablePence).toBe('0');
}));
it('physical release nets multiple posted price-only refunds once without changing verified delivery', async () => rehearsal(async tx => {
  const f = await deliveredOriginalFixture(tx), orderItemId = f.item.orderItemId;
  const sold = await tx.orderItem.findUniqueOrThrow({ where: { id: orderItemId } });
  const events = await tx.productionExecutionEvent.findMany({ where: { claimId: f.claim.id }, orderBy: { sequence: 'asc' } });
  const policy = await recordCommissionPolicy(tx, f.admin.id,
    { physicalHoldDays: 0, digitalHoldDays: 0, evidenceReference: 'Synthetic net physical commission policy' });
  for (let index = 0; index < 2; index++) {
    const refund = await reserveMarketplaceRefund(tx, f.admin.id, f.order.id, refundInput(orderItemId, Math.floor(sold.grossPence / 4)));
    await resolveMarketplaceRefund(tx, f.admin.id, refund.refund.id, manualRefundResult());
  }
  const reversals = await tx.commissionEntry.findMany({ where: { orderItemId, kind: 'REVERSAL' } });
  const reversedPence = -reversals.reduce((sum, row) => sum + row.amountPence, BigInt(0));
  const amountPence = BigInt(sold.commissionPence) - reversedPence;
  expect(reversals).toHaveLength(2); expect(reversedPence).toBeGreaterThan(BigInt(0)); expect(amountPence).toBeGreaterThan(BigInt(0));
  expect(await physicalReleaseStatus(tx, orderItemId, policy.id)).toMatchObject({
    originalDeliveryEventId: f.delivery.id, remainingQuantity: 3, remainingCommissionPence: amountPence, eligible: true,
  });
  await rejected(tx, () => tx.commissionRelease.create({ data: { orderItemId, policyId: policy.id, operatorId: f.admin.id,
    physicalDeliveryEventId: f.delivery.id, amountPence: BigInt(sold.commissionPence), reversedPence: BigInt(0) } }), 'clean original net commission');
  const released = await releasePhysicalCommission(tx, f.admin.id, orderItemId, policy.id, f.delivery.id);
  expect(released.release).toMatchObject({ amountPence, reversedPence, physicalDeliveryEventId: f.delivery.id });
  expect(await releasePhysicalCommission(tx, f.admin.id, orderItemId, policy.id, f.delivery.id)).toEqual({ ...released, created: false });
  expect((await authorCommissionBalances(tx, f.author.id)).availablePence).toBe(amountPence.toString());
  expect(await tx.commissionRelease.count({ where: { orderItemId } })).toBe(1);
  expect(await tx.commissionEntry.findMany({ where: { orderItemId, kind: 'REVERSAL' } })).toEqual(reversals);
  expect(await tx.orderItem.findUniqueOrThrow({ where: { id: orderItemId } })).toEqual(sold);
  expect(await tx.fulfillmentItem.findUniqueOrThrow({ where: { id: f.item.id } })).toEqual(f.item);
  expect(await tx.productionExecutionEvent.findMany({ where: { claimId: f.claim.id }, orderBy: { sequence: 'asc' } })).toEqual(events);
}));
it('partial original delivery and canceled totals never prove disjoint physical completion', async () => rehearsal(async tx => {
  const f = await leaseFixture(tx), orderItemId = f.item.orderItemId;
  await recordProductionExecution(tx,leaseOperator(),f.job.id,f.item.id,f.claim.id,executionAction());
  for (const [index,kind] of (['PRODUCED','SHIPPED','DELIVERED'] as const).entries()) {
    await recordProductionExecution(tx,leaseOperator(),f.job.id,f.item.id,f.claim.id,executionAction(kind,index+1,1));
  }
  const item = await tx.orderItem.findUniqueOrThrow({ where: { id: orderItemId } });
  const reserved = await reserveMarketplaceRefund(tx,f.admin.id,f.order.id,{ requestKey: randomUUID(),reason: 'Synthetic two-unit cancellation',
    lines: [{ orderItemId,grossPence: Math.floor(item.grossPence*2/3),canceledQuantity: 2 }],shippingPence: 0 });
  await resolveMarketplaceRefund(tx,f.admin.id,reserved.refund.id,{ source: 'MANUAL',confirmed: true,status: 'SUCCEEDED',reference: 'Synthetic cancellation refund' });
  const policy = await recordCommissionPolicy(tx,f.admin.id,{ physicalHoldDays: 0,digitalHoldDays: 0,evidenceReference: 'Synthetic explicit policy' });
  expect((await physicalReleaseStatus(tx,orderItemId,policy.id))?.originalDeliveryEventId).toBeNull();
  await expect(releasePhysicalCommission(tx,f.admin.id,orderItemId,policy.id,'unverified')).rejects.toThrow('complete original');
}));

const executionData = (claim: { id: string; authority: string; actorId: string | null; principalHash: string }, sequence = 1) => ({
  claimId: claim.id, sequence, leaseEventSequence: 0, kind: 'START', authority: claim.authority, actorId: claim.actorId,
  principalHash: claim.principalHash, requestKey: randomUUID(), payloadDigest: 'a'.repeat(64),
  producedQuantity: 0, shippedQuantity: 0, deliveredQuantity: 0, evidenceReference: 'synthetic-direct-original-run',
});
it('production execution retains original-run evidence, progressive cumulative phases and replay without new work', async () => rehearsal(async tx => {
  const f = await leaseFixture(tx), start = executionAction();
  await withdrawListing(tx, f.author.id, f.listing.id, 1);
  await tx.submission.update({ where: { id: f.source.id }, data: { pdfS3Key: 'private/newer-unsold.pdf' } });
  const started = await recordProductionExecution(tx, leaseOperator(), f.job.id, f.item.id, f.claim.id, start);
  expect(started.progress).toMatchObject({ state: 'IN_PRODUCTION', producedQuantity: 0, executionAuthorized: false });
  expect(await recordProductionExecution(tx, leaseOperator(), f.job.id, f.item.id, f.claim.id, start)).toEqual({ ...started, created: false });
  const phases = [['PRODUCED', 1], ['SHIPPED', 1], ['DELIVERED', 1], ['PRODUCED', 3], ['SHIPPED', 3], ['DELIVERED', 3]] as const;
  for (const [index, [kind, quantity]] of phases.entries()) {
    await recordProductionExecution(tx, leaseOperator(), f.job.id, f.item.id, f.claim.id, executionAction(kind, index + 1, quantity));
  }
  const events = await tx.productionExecutionEvent.findMany({ where: { claimId: f.claim.id }, orderBy: { sequence: 'asc' } });
  expect(events.map(row => row.sequence)).toEqual([1, 2, 3, 4, 5, 6, 7]);
  expect(productionExecutionView(f.claim, events)).toMatchObject({ state: 'DELIVERED', producedQuantity: 3, shippedQuantity: 3, deliveredQuantity: 3 });
  expect(JSON.stringify(started)).not.toMatch(/actorId|principalHash|evidenceReference|storageKey|payloadDigest/);
  expect(await tx.fulfillmentItem.findUniqueOrThrow({ where: { id: f.item.id } })).toEqual(f.item);
  expect(await tx.productionClaim.findUniqueOrThrow({ where: { id: f.claim.id } })).toEqual(f.claim);
  expect(await tx.commissionRelease.count()).toBe(0);
  await expect(recordProductionExecution(tx, leaseOperator(), f.job.id, f.item.id, f.claim.id, { ...start, evidenceReference: 'different-evidence' })).rejects.toThrow('different terms');
  await expect(recordProductionExecution(tx, leaseOperator(), f.job.id, f.item.id, f.claim.id, executionAction('PRODUCED', 7))).rejects.toThrow('terminal');
  await rejected(tx, () => tx.productionExecutionEvent.update({ where: { id: events[0].id }, data: { evidenceReference: 'rewrite' } }), 'append-only');
  await rejected(tx, () => tx.productionExecutionEvent.deleteMany({ where: { claimId: f.claim.id } }), 'append-only');
}));
it.each(['payment', 'content', 'refund', 'signed-event'] as const)('production execution rechecks fresh %s holds for START and progress while replay remains evidence-only', async phase => rehearsal(async tx => {
  const f = await leaseFixture(tx), start = executionAction();
  await recordProductionExecution(tx, leaseOperator(), f.job.id, f.item.id, f.claim.id, start);
  if (phase === 'payment') await tx.order.update({ where: { id: f.order.id }, data: { paymentHold: true } });
  if (phase === 'content') await setPublicationSuspension(tx, f.admin.id, f.version.id, { expectedRevision: 0, suspended: true, reason: 'Synthetic execution review' });
  if (phase === 'refund') await reserveMarketplaceRefund(tx, f.admin.id, f.order.id, refundInput(f.grant.orderItemId, 1));
  if (phase === 'signed-event') await tx.paymentEvent.create({ data: { orderId: f.order.id, providerEventId: `evt_${randomUUID()}`, source: 'SIGNED_WEBHOOK',
    type: 'charge.dispute.created', data: {}, dataDigest: 'a'.repeat(64), status: 'RECEIVED' } });
  expect((await recordProductionExecution(tx, leaseOperator(), f.job.id, f.item.id, f.claim.id, start)).created).toBe(false);
  await expect(recordProductionExecution(tx, leaseOperator(), f.job.id, f.item.id, f.claim.id, executionAction('PRODUCED', 1))).rejects.toThrow('review');
  await rejected(tx, () => tx.productionExecutionEvent.create({ data: { ...executionData(f.claim, 2), kind: 'PRODUCED', producedQuantity: 3 } }), 'fresh eligible');
  await tx.$executeRawUnsafe('SAVEPOINT execution_start_hold');
  // Probe only: roll back deletion of the new table contents by disabling its append-only trigger.
  await tx.$executeRawUnsafe('ALTER TABLE "ProductionExecutionEvent" DISABLE TRIGGER "ProductionExecutionEvent_append_only"');
  await tx.productionExecutionEvent.deleteMany({ where: { claimId: f.claim.id } });
  await rejected(tx, () => tx.productionExecutionEvent.create({ data: executionData(f.claim) }), 'fresh eligible');
  await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT execution_start_hold');
}));
it('production execution requires zero-count START and exact lease/event fences for direct writers', async () => rehearsal(async tx => {
  const f = await leaseFixture(tx), data = executionData(f.claim);
  for (const change of [{ kind: 'PRODUCED', producedQuantity: 1 }, { producedQuantity: 1 }, { sequence: 2 }, { leaseEventSequence: 1 }]) {
    await rejected(tx, () => tx.productionExecutionEvent.create({ data: { ...data, ...change } }), change.sequence || change.leaseEventSequence ? 'fence' : 'zero-quantity');
  }
  const start = await tx.productionExecutionEvent.create({ data: { ...data, createdAt: new Date('2099-01-01Z') } });
  expect(start.createdAt.getUTCFullYear()).not.toBe(2099);
  for (const change of [{ kind: 'START' }, { kind: 'PRODUCED', producedQuantity: 4 }, { kind: 'SHIPPED', shippedQuantity: 1 },
    { kind: 'DELIVERED', deliveredQuantity: 1 }, { kind: 'PRODUCED', producedQuantity: 1, shippedQuantity: 1 }]) {
    await rejected(tx, () => tx.productionExecutionEvent.create({ data: { ...executionData(f.claim, 2), ...change } }), 'cumulative quantities');
  }
  await rejected(tx, () => tx.productionExecutionEvent.create({ data: { ...executionData(f.claim, 2), kind: 'PRODUCED', producedQuantity: 1,
    principalHash: 'b'.repeat(64) } }), 'live original principal');
  await rejected(tx, () => tx.productionLeaseEvent.create({ data: { claimId: f.claim.id, sequence: 1, authority: f.claim.authority, actorId: null,
    principalHash: f.claim.principalHash, requestKey: randomUUID(), payloadDigest: 'a'.repeat(64), kind: 'RELEASE_UNSTARTED',
    reason: 'Forged no-production declaration after START', evidenceReference: 'synthetic-false-clearance' } }), 'Started production');
}));
it('production execution renewal fences START/progress without changing original execution history', async () => rehearsal(async tx => {
  const f = await leaseFixture(tx);
  await recordProductionExecution(tx, leaseOperator(), f.job.id, f.item.id, f.claim.id, executionAction());
  const renewed = await updateProductionLease(tx, leaseOperator(), f.job.id, f.item.id, f.claim.id,
    { kind: 'RENEW', requestKey: randomUUID(), claimSequence: 1, eventSequence: 0, leaseSeconds: 120 });
  expect(renewed.reservation.state).toBe('STARTED');
  await expect(recordProductionExecution(tx, leaseOperator(), f.job.id, f.item.id, f.claim.id, executionAction('PRODUCED', 1))).rejects.toThrow('fence');
  const result = await recordProductionExecution(tx, leaseOperator(), f.job.id, f.item.id, f.claim.id, executionAction('PRODUCED', 1, 3, 1));
  expect(result.progress.producedQuantity).toBe(3);
  await expect(updateProductionLease(tx, leaseOperator(), f.job.id, f.item.id, f.claim.id, leaseRelease(1, 1))).rejects.toThrow('Started');
}));
it('production execution preserves observed quantities after refund cancellation and refuses silent reassignment', async () => rehearsal(async tx => {
  const f = await leaseFixture(tx);
  await recordProductionExecution(tx, leaseOperator(), f.job.id, f.item.id, f.claim.id, executionAction());
  await recordProductionExecution(tx, leaseOperator(), f.job.id, f.item.id, f.claim.id, executionAction('PRODUCED', 1, 1));
  const sold = await tx.orderItem.findUniqueOrThrow({ where: { id: f.item.orderItemId } });
  const refund = await reserveMarketplaceRefund(tx, f.admin.id, f.order.id, refundInput(sold.id, Math.ceil(sold.grossPence / 3), 1));
  await resolveMarketplaceRefund(tx, f.admin.id, refund.refund.id, manualRefundResult());
  await expect(recordProductionExecution(tx, leaseOperator(), f.job.id, f.item.id, f.claim.id, executionAction('SHIPPED', 2, 1))).rejects.toThrow('changed');
  const events = await tx.productionExecutionEvent.findMany({ where: { claimId: f.claim.id } });
  expect(productionExecutionView(f.claim, events).producedQuantity).toBe(1);
  const fresh = await prepareProductionReservation(tx, leaseOperator(), f.job.id, f.item.id);
  await expect(reserveProductionItem(tx, leaseOperator(), f.job.id, f.item.id,
    { ...f.input, requestKey: randomUUID(), requirementsDigest: fresh.requirementsDigest })).rejects.toThrow('Started');
}));
it('production execution expiry retains started review fences and rejects even current-admin unstarted clearance', async () => rehearsal(async tx => {
  const f = await leaseFixture(tx), start = executionAction();
  await recordProductionExecution(tx, leaseOperator(), f.job.id, f.item.id, f.claim.id, start);
  await tx.$executeRawUnsafe('ALTER TABLE "ProductionClaim" DISABLE TRIGGER "ProductionClaim_append_only"');
  await tx.$executeRaw`UPDATE "ProductionClaim" SET "createdAt" = clock_timestamp() - interval '2 minutes', "expiresAt" = clock_timestamp() - interval '1 minute' WHERE "id" = ${f.claim.id}`;
  await tx.$executeRawUnsafe('ALTER TABLE "ProductionClaim" ENABLE TRIGGER "ProductionClaim_append_only"');
  expect((await reserveProductionItem(tx, leaseOperator(), f.job.id, f.item.id, f.input)).reservation.state).toBe('EXPIRED_STARTED_REVIEW_REQUIRED');
  expect((await recordProductionExecution(tx, leaseOperator(), f.job.id, f.item.id, f.claim.id, start)).created).toBe(false);
  await expect(recordProductionExecution(tx, leaseOperator(), f.job.id, f.item.id, f.claim.id, executionAction('PRODUCED', 1))).rejects.toThrow('expired');
  await expect(updateProductionLease(tx, { kind: 'ADMIN', actorId: f.admin.id }, f.job.id, f.item.id, f.claim.id,
    leaseRelease(1, 0, 'CLEAR_EXPIRED_UNSTARTED'))).rejects.toThrow('Started');
  await rejected(tx, () => tx.productionLeaseEvent.create({ data: { claimId: f.claim.id, sequence: 1, authority: 'ADMIN', actorId: f.admin.id,
    principalHash: createHash('sha256').update(`ADMIN:${f.admin.id}`).digest('hex'), requestKey: randomUUID(), payloadDigest: 'a'.repeat(64),
    kind: 'CLEAR_EXPIRED_UNSTARTED', reason: 'Synthetic false unstarted expired declaration', evidenceReference: 'synthetic-expired-started' } }), 'Started');
}));
it('production execution authority and build checks fence replay and guessed nonphysical identities', async () => rehearsal(async tx => {
  const f = await leaseFixture(tx), start = executionAction();
  await recordProductionExecution(tx, leaseOperator(), f.job.id, f.item.id, f.claim.id, start);
  vi.stubEnv('MARKETPLACE_PRODUCTION_SECRET', 'synthetic-rotated-production-credential');
  await expect(recordProductionExecution(tx, leaseOperator(), f.job.id, f.item.id, f.claim.id, start)).rejects.toMatchObject({ status: 401 });
  await expect(recordProductionExecution(tx, { kind: 'INTEGRATION', credential: 'synthetic-rotated-production-credential' }, f.job.id, f.item.id, f.claim.id, start)).rejects.toMatchObject({ status: 403 });
  vi.stubEnv('MARKETPLACE_PRODUCTION_SECRET', productionSecret);
  await expect(recordProductionExecution(tx, leaseOperator(), f.source.id, f.item.id, f.claim.id, start)).rejects.toMatchObject({ status: 404 });
  await expect(recordProductionExecution(tx, leaseOperator(), f.job.id, f.grant.id, f.claim.id, start)).rejects.toMatchObject({ status: 404 });
  restoreTestAdmission();
  await expect(recordProductionExecution(tx, leaseOperator(), f.job.id, f.item.id, f.claim.id, start)).rejects.toThrow('not available');
}));

it('production execution current-admin revocation denies history replay and direct writers', async () => rehearsal(async tx => {
  const f = await leaseFixture(tx), admin = { kind: 'ADMIN' as const, actorId: f.admin.id };
  await updateProductionLease(tx, leaseOperator(), f.job.id, f.item.id, f.claim.id, leaseRelease());
  const reserved = await reserveProductionItem(tx, admin, f.job.id, f.item.id, { ...f.input, requestKey: randomUUID() });
  const claim = await tx.productionClaim.findUniqueOrThrow({ where: { id: reserved.reservation.claimId } });
  const start = { ...executionAction(), claimSequence: 2 };
  await recordProductionExecution(tx, admin, f.job.id, f.item.id, claim.id, start);
  await tx.user.update({ where: { id: f.admin.id }, data: { role: 'USER' } });
  await expect(recordProductionExecution(tx, admin, f.job.id, f.item.id, claim.id, start)).rejects.toThrow('administrator');
  await rejected(tx, () => tx.productionExecutionEvent.create({ data: { ...executionData(claim, 2), kind: 'PRODUCED', producedQuantity: 1 } }), 'administrator');
}));

function productionRequest(jobId: string, itemId: string, method = 'GET') {
  return new Request(`http://localhost/api/production/v1/jobs/${jobId}/items/${itemId}/artifact`, { method,
    headers: { authorization: `Bearer ${productionSecret}`, 'x-forwarded-for': '127.0.0.1' } });
}
function productionAudit(job: { id: string; items: { id: string; printArtifactId: string }[] }, method = 'GET') {
  return { authority: 'INTEGRATION', actorId: null, requestedJobId: job.id, requestedItemId: job.items[0].id,
    jobId: job.id, itemId: job.items[0].id, artifactId: job.items[0].printArtifactId, method, ipHash: 'a'.repeat(64) };
}
function transferInsideRollback(tx: Prisma.TransactionClient) {
  vi.stubEnv('MARKETPLACE_PRODUCTION_SECRET', productionSecret);
  vi.spyOn(prisma, '$transaction').mockImplementation((async (work: unknown) => (work as (value: Prisma.TransactionClient) => Promise<unknown>)(tx)) as typeof prisma.$transaction);
  vi.spyOn(prisma.productionDownloadRequest, 'create').mockImplementation(args => tx.productionDownloadRequest.create(args));
  vi.spyOn(prisma.productionDownloadEvent, 'createMany').mockImplementation(args => tx.productionDownloadEvent.createMany(args));
  vi.spyOn(rateLimit, 'consumeRateLimit').mockResolvedValue({ allowed: true, remaining: 10, retryAfterMs: 0, windowExpiresAt: new Date() });
}
it('production transfer uses only the exact sold PRINT identity after withdrawal and rechecks current administrators', async () => rehearsal(async tx => {
  const f = await settledPurchase(tx), job = await tx.fulfillmentJob.findUniqueOrThrow({ where: { orderId: f.order.id }, include: { items: true } });
  await withdrawListing(tx, f.author.id, f.listing.id, 1);
  await tx.submission.update({ where: { id: f.source.id }, data: { pdfS3Key: 'private/a-later-master.pdf' } });
  const authorized = await requireProductionArtifact(tx, job.id, job.items[0].id, f.admin.id);
  expect(authorized.artifact).toMatchObject({ id: job.items[0].printArtifactId, kind: 'PRINT', sha256: 'a'.repeat(64), storageVersionId: 'synthetic-v1' });
  expect(authorized.requirement.remainingQuantity).toBe(3);
  for (const guess of [f.grant.id, f.source.id, f.grant.printArtifactId, f.grant.readingArtifactId!]) {
    await expect(requireProductionArtifact(tx, job.id, guess)).rejects.toThrow('not found');
  }
  await tx.user.update({ where: { id: f.admin.id }, data: { role: 'USER' } });
  await expect(requireProductionArtifact(tx, job.id, job.items[0].id, f.admin.id)).rejects.toThrow('administrator');
}));
it.each(['payment', 'content', 'refund', 'signed-event'] as const)('production transfer database observations recheck a fresh %s hold', async phase => rehearsal(async tx => {
  const f = await settledPurchase(tx), job = await tx.fulfillmentJob.findUniqueOrThrow({ where: { orderId: f.order.id }, include: { items: true } });
  const request = await tx.productionDownloadRequest.create({ data: productionAudit(job) });
  await tx.productionDownloadEvent.create({ data: { requestId: request.id, outcome: 'STREAM_STARTED' } });
  if (phase === 'payment') await tx.order.update({ where: { id: f.order.id }, data: { paymentHold: true } });
  if (phase === 'content') await setPublicationSuspension(tx, f.admin.id, f.version.id, { expectedRevision: 0, suspended: true, reason: 'Synthetic transfer hold' });
  if (phase === 'refund') await reserveMarketplaceRefund(tx, f.admin.id, f.order.id, refundInput(f.grant.orderItemId, 1));
  if (phase === 'signed-event') await tx.paymentEvent.create({ data: { orderId: f.order.id, providerEventId: `evt_${randomUUID()}`, source: 'SIGNED_WEBHOOK',
    type: 'charge.dispute.created', data: {}, dataDigest: 'a'.repeat(64), status: 'RECEIVED' } });
  await expect(requireProductionArtifact(tx, job.id, job.items[0].id)).rejects.toThrow('review');
  await rejected(tx, () => tx.productionDownloadEvent.create({ data: { requestId: request.id, outcome: 'SOURCE_VERIFIED' } }), 'fresh eligibility');
  await tx.productionDownloadEvent.create({ data: { requestId: request.id, outcome: 'FAILED' } });
}));
it('production transfer audits bind exact job/item/artifact and current-role authority at the database boundary', async () => rehearsal(async tx => {
  const f = await settledPurchase(tx), job = await tx.fulfillmentJob.findUniqueOrThrow({ where: { orderId: f.order.id }, include: { items: true } });
  const data = productionAudit(job);
  for (const change of [{ requestedJobId: f.source.id }, { requestedItemId: f.grant.id }, { artifactId: f.grant.readingArtifactId! }]) {
    await rejected(tx, () => tx.productionDownloadRequest.create({ data: { ...data, ...change } }), 'exact sold');
  }
  await rejected(tx, () => tx.productionDownloadRequest.create({ data: { ...data, authority: 'ADMIN', actorId: f.buyer.id } }), 'current administrator');
  await rejected(tx, () => tx.productionDownloadRequest.create({ data: { ...data, actorId: f.admin.id } }), 'ProductionDownloadRequest_terms');
  const request = await tx.productionDownloadRequest.create({ data: { ...data, authority: 'ADMIN', actorId: f.admin.id } });
  await tx.user.update({ where: { id: f.admin.id }, data: { role: 'USER' } });
  await rejected(tx, () => tx.productionDownloadEvent.create({ data: { requestId: request.id, outcome: 'STREAM_STARTED' } }), 'fresh eligibility');
  await tx.productionDownloadEvent.create({ data: { requestId: request.id, outcome: 'DENIED' } });
  await rejected(tx, () => tx.productionDownloadRequest.update({ where: { id: request.id }, data: { method: 'HEAD' } }), 'append-only');
  await rejected(tx, () => tx.productionDownloadEvent.deleteMany({ where: { requestId: request.id } }), 'append-only');
}));
it('production transfer phases never turn a denial or HEAD into verified stream evidence', async () => rehearsal(async tx => {
  const f = await settledPurchase(tx), job = await tx.fulfillmentJob.findUniqueOrThrow({ where: { orderId: f.order.id }, include: { items: true } });
  const denied = await tx.productionDownloadRequest.create({ data: { ...productionAudit(job), jobId: null, itemId: null, artifactId: null } });
  const get = await tx.productionDownloadRequest.create({ data: productionAudit(job) });
  const head = await tx.productionDownloadRequest.create({ data: productionAudit(job, 'HEAD') });
  for (const [id, outcome] of [[denied.id, 'STREAM_STARTED'], [head.id, 'STREAM_STARTED'], [get.id, 'HEAD_VERIFIED'], [get.id, 'SOURCE_VERIFIED']] as const) {
    await rejected(tx, () => tx.productionDownloadEvent.create({ data: { requestId: id, outcome } }), 'valid phase');
  }
  await tx.productionDownloadEvent.create({ data: { requestId: head.id, outcome: 'HEAD_VERIFIED' } });
  await tx.productionDownloadEvent.create({ data: { requestId: get.id, outcome: 'STREAM_STARTED' } });
  await tx.productionDownloadEvent.create({ data: { requestId: get.id, outcome: 'SOURCE_VERIFIED' } });
  await rejected(tx, () => tx.productionDownloadEvent.create({ data: { requestId: get.id, outcome: 'FAILED' } }), 'Unique constraint');
  await rejected(tx, () => tx.productionDownloadEvent.create({ data: { requestId: get.id, outcome: 'STREAM_STARTED' } }), 'terminal production request');
}));
it('production transfer cannot read a fully canceled physical requirement', async () => rehearsal(async tx => {
  const f = await settledPurchase(tx), job = await tx.fulfillmentJob.findUniqueOrThrow({ where: { orderId: f.order.id }, include: { items: true } });
  const item = await tx.orderItem.findUniqueOrThrow({ where: { id: job.items[0].orderItemId } });
  const refund = await reserveMarketplaceRefund(tx, f.admin.id, f.order.id, refundInput(item.id, item.grossPence, item.quantity));
  await resolveMarketplaceRefund(tx, f.admin.id, refund.refund.id, manualRefundResult());
  await expect(requireProductionArtifact(tx, job.id, job.items[0].id)).rejects.toThrow('review');
  const [{ eligible }] = await tx.$queryRaw<{ eligible: boolean }[]>`SELECT marketplace_production_transfer_eligible(${job.items[0].id}) AS eligible`;
  expect(eligible).toBe(false);
}));
it.each(['GET', 'HEAD', 'hold', 'corrupt', 'audit-failure'] as const)('production transfer verifies actual pinned transport and durable %s observations', async phase => rehearsal(async tx => {
  const print = await PDFDocument.create(); print.addPage([841.89, 595.28]);
  const bytes = Buffer.from(await print.save()), f = await setup(tx, syntheticMarketplacePricing(), false, { print: bytes, reading: bytes });
  enableForTest(); await stageOrdersOnlyInsideRollback(tx);
  const quote = await createCheckoutQuote(tx, f.buyer.id, f.input);
  const { order } = await acceptMarketplaceQuote(f.buyer.id, acceptance(quote.id), transactionClient(tx));
  expect((await applyOrderLifecycle(tx, order.id, { ...manualPayment, operatorId: f.admin.id })).ok).toBe(true);
  const job = await tx.fulfillmentJob.findUniqueOrThrow({ where: { orderId: order.id }, include: { items: true } });
  const before = await tx.order.findUniqueOrThrow({ where: { id: order.id } });
  transferInsideRollback(tx);
  const head = vi.spyOn(storage, 'headS3Object').mockResolvedValue({ size: bytes.length, contentType: 'application/pdf', versionId: 'synthetic-v1' });
  const streamBytes = phase === 'corrupt' ? Buffer.alloc(bytes.length) : bytes;
  const source = Readable.from([streamBytes.subarray(0, 128), streamBytes.subarray(128, 256), streamBytes.subarray(256)]);
  const open = vi.spyOn(storage, 'openS3Object').mockResolvedValue({ body: source, size: bytes.length, contentType: 'application/pdf', versionId: 'synthetic-v1' });
  if (phase === 'audit-failure') vi.mocked(prisma.productionDownloadEvent.createMany).mockImplementation(args => {
    if ((args!.data as { outcome: string }[])[0].outcome === 'SOURCE_VERIFIED') throw new Error('Synthetic terminal audit failure');
    return tx.productionDownloadEvent.createMany(args);
  });
  const method = phase === 'HEAD' ? 'HEAD' : 'GET';
  const response = await productionPdfResponse(productionRequest(job.id, job.items[0].id, method), job.id, job.items[0].id);
  expect(response.status).toBe(200); expect(response.headers.get('X-Production-Execution-Authorized')).toBe('false');
  if (phase === 'HEAD') { expect(response.body).toBeNull(); expect(open).not.toHaveBeenCalled(); }
  else if (phase === 'hold') {
    const reader = response.body!.getReader(); expect((await reader.read()).value?.byteLength).toBe(128);
    await tx.order.update({ where: { id: order.id }, data: { paymentHold: true } });
    await expect(reader.read()).rejects.toThrow('PDF transfer failed');
  } else if (phase === 'corrupt' || phase === 'audit-failure') await expect(response.arrayBuffer()).rejects.toThrow('PDF transfer failed');
  else expect(Buffer.from(await response.arrayBuffer())).toEqual(bytes);
  const events = await tx.productionDownloadEvent.findMany({ where: { request: { jobId: job.id } }, orderBy: { createdAt: 'asc' } });
  expect(events.map(row => row.outcome)).toEqual(phase === 'HEAD' ? ['HEAD_VERIFIED'] : phase === 'GET' ? ['STREAM_STARTED', 'SOURCE_VERIFIED']
    : phase === 'audit-failure' ? ['STREAM_STARTED'] : ['STREAM_STARTED', 'FAILED']);
  expect(head.mock.calls[0][1]).toEqual({ versionId: 'synthetic-v1' });
  const audits = await tx.productionDownloadRequest.findMany({ where: { jobId: job.id } });
  expect(JSON.stringify(audits)).not.toContain(productionSecret); expect(JSON.stringify(audits)).not.toContain('publications/');
  expect(await tx.fulfillmentJob.findUniqueOrThrow({ where: { id: job.id }, include: { items: true } })).toEqual(job);
  expect((await tx.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe(before.status);
  expect(await tx.commissionRelease.count({ where: { orderItem: { orderId: order.id } } })).toBe(0);
}));

it.each(['GET', 'HEAD', 'hold', 'rotation', 'revoked', 'closed', 'corrupt'] as const)('replacement PDF transport binds its authorization and rechecks %s before releasing later bytes', async phase => rehearsal(async tx => {
  const print = await PDFDocument.create(); print.addPage([841.89, 595.28]);
  const reading = await PDFDocument.create(); for (let index = 0; index < 8; index++) reading.addPage([209.76, 297.64]);
  const bytes = Buffer.from(await print.save());
  const f = await deliveredReprintFixture(tx, { print: bytes, reading: Buffer.from(await reading.save()) });
  const originalEvents = await tx.productionExecutionEvent.findMany({ where: { claimId: f.claim.id } });
  const entries = await tx.commissionEntry.findMany(), grants = await tx.downloadEntitlement.findMany();
  transferInsideRollback(tx);
  vi.spyOn(prisma.reprintAuthorization, 'findUnique').mockImplementation(args => tx.reprintAuthorization.findUnique(args));
  vi.mocked(auth).mockResolvedValue({ user: { id: f.admin.id, role: 'ADMIN' } } as never);
  vi.spyOn(prisma.user, 'findUnique').mockImplementation(args => tx.user.findUnique(args));
  const head = vi.spyOn(storage, 'headS3Object').mockResolvedValue({ size: bytes.length, contentType: 'application/pdf', versionId: 'synthetic-v1' });
  const streamed = phase === 'corrupt' ? Buffer.alloc(bytes.length) : bytes;
  const open = vi.spyOn(storage, 'openS3Object').mockResolvedValue({ body: Readable.from([streamed.subarray(0, 128), streamed.subarray(128, 256), streamed.subarray(256)]),
    size: bytes.length, contentType: 'application/pdf', versionId: 'synthetic-v1' });
  const admin = phase === 'revoked', method = phase === 'HEAD' ? 'HEAD' : 'GET';
  const request = new Request(`http://localhost/${admin ? 'api/admin/marketplace/production' : 'api/production/v1'}/reprints/${f.authorizationId}/artifact`, {
    method, headers: { authorization: `Bearer ${productionSecret}` } });
  const response = await productionPdfResponse(request, '', '', admin, f.authorizationId);
  expect(response.status).toBe(200); expect(response.headers.get('X-Production-Purpose')).toBe('DELIVERED_COPY_REPLACEMENT_ONLY');
  expect(response.headers.get('X-Production-Execution-Authorized')).toBe('false');
  if (phase === 'HEAD') { expect(response.body).toBeNull(); expect(open).not.toHaveBeenCalled(); }
  else if (phase === 'GET') expect(Buffer.from(await response.arrayBuffer())).toEqual(bytes);
  else if (phase === 'corrupt') await expect(response.arrayBuffer()).rejects.toThrow('PDF transfer failed');
  else {
    const reader = response.body!.getReader(); expect((await reader.read()).value?.byteLength).toBe(128);
    if (phase === 'hold') await tx.order.update({ where: { id: f.order.id }, data: { paymentHold: true } });
    if (phase === 'rotation') vi.stubEnv('MARKETPLACE_PRODUCTION_SECRET', 'synthetic-rotated-production-credential');
    if (phase === 'revoked') await tx.user.update({ where: { id: f.admin.id }, data: { role: 'USER' } });
    if (phase === 'closed') await closeReprintUnstarted(tx, f.reviewer, f.authorizationId, closeReplacementInput());
    await expect(reader.read()).rejects.toThrow('PDF transfer failed');
  }
  const audits = await tx.productionDownloadRequest.findMany({ where: { reprintAuthorizationId: f.authorizationId }, include: { events: { orderBy: { createdAt: 'asc' } } } });
  expect(audits).toHaveLength(1);
  expect(audits[0]).toMatchObject({ requestedReprintId: f.authorizationId, requestedJobId: f.job.id, requestedItemId: f.item.id, artifactId: f.item.printArtifactId });
  expect(audits[0].events.map(row => row.outcome)).toEqual(phase === 'HEAD' ? ['HEAD_VERIFIED'] : phase === 'GET' ? ['STREAM_STARTED', 'SOURCE_VERIFIED'] : ['STREAM_STARTED', 'FAILED']);
  expect(head.mock.calls[0][1]).toEqual({ versionId: 'synthetic-v1' });
  expect(await tx.productionExecutionEvent.findMany({ where: { claimId: f.claim.id } })).toEqual(originalEvents);
  expect(await tx.reprintClaim.count()).toBe(0); expect(await tx.commissionEntry.findMany()).toEqual(entries); expect(await tx.downloadEntitlement.findMany()).toEqual(grants);
}));
it('replacement artifact audit direct writers cannot substitute original or foreign authorization identities', async () => rehearsal(async tx => {
  const f = await deliveredReprintFixture(tx);
  const pinned = await requireReprintArtifact(tx, leaseOperator(), f.authorizationId);
  expect(pinned.artifact.id).toBe(f.item.printArtifactId); expect(pinned.quantity).toBe(2);
  const data = { ...productionAudit(f.job), requestedReprintId: f.authorizationId, reprintAuthorizationId: f.authorizationId };
  await rejected(tx, () => tx.productionDownloadRequest.create({ data: { ...data, requestedReprintId: 'foreign-authorization' } }), 'exact approved');
  await rejected(tx, () => tx.productionDownloadRequest.create({ data: { ...data, artifactId: f.grant.readingArtifactId } }), 'exact sold');
  const audit = await tx.productionDownloadRequest.create({ data });
  await closeReprintUnstarted(tx, f.reviewer, f.authorizationId, closeReplacementInput());
  await rejected(tx, () => tx.productionDownloadEvent.create({ data: { requestId: audit.id, outcome: 'STREAM_STARTED' } }), 'fresh eligibility');
}));

async function digitalRelease(tx: Prisma.TransactionClient, f: Awaited<ReturnType<typeof settledPurchase>>) {
  const policy = await recordCommissionPolicy(tx, f.admin.id, { digitalHoldDays: 0, physicalHoldDays: 0, evidenceReference: 'Explicit synthetic policy, not commercial approval' });
  const item = await tx.orderItem.findUniqueOrThrow({ where: { id: f.grant.orderItemId } });
  const result = await releaseDigitalCommission(tx, f.admin.id, item.id, policy.id);
  return { policy, item, ...result };
}
it('finance readers isolate authors and count only successful original-term item refunds', async () => rehearsal(async tx => {
  const f = await settledPurchase(tx), items = await tx.orderItem.findMany({ where: { orderId: f.order.id } });
  const item = items.find(row => row.id === f.grant.orderItemId)!;
  const original = await authorEarnings(tx, f.author.id);
  expect(original.listedPublications).toBe(1);
  expect(original.sales).toEqual({ physicalUnits: '3', digitalLicenses: '1', refundedGrossPence: '0',
    originalGrossPence: String(items.reduce((sum, row) => sum + row.grossPence, 0)),
    originalNetPence: String(items.reduce((sum, row) => sum + row.netPence, 0)) });
  const failed = await reserveMarketplaceRefund(tx, f.admin.id, f.order.id, refundInput(item.id, 3, 0, 1));
  await resolveMarketplaceRefund(tx, f.admin.id, failed.refund.id, manualRefundResult('FAILED'));
  expect((await authorEarnings(tx, f.author.id)).sales).toEqual(original.sales);
  const success = await reserveMarketplaceRefund(tx, f.admin.id, f.order.id, refundInput(item.id, 5, 0, 1));
  await resolveMarketplaceRefund(tx, f.admin.id, success.refund.id, manualRefundResult());
  const pending = await reserveMarketplaceRefund(tx, f.admin.id, f.order.id, refundInput(item.id, 3, 0, 1));
  const statement = await authorEarnings(tx, f.author.id);
  expect(statement.sales).toEqual({ ...original.sales, refundedGrossPence: '5' });
  expect(statement.entries.every(row => row.title === 'The quoted moon' && row.edition === 1)).toBe(true);
  expect(statement.entries.filter(row => row.kind === 'REVERSAL')).toHaveLength(success.refund.allocations.filter(row => row.commissionPence > 0).length);
  const empty = await authorEarnings(tx, f.buyer.id);
  expect(empty.entries).toEqual([]); expect(empty.earnedPence).toBe('0'); expect(empty.sales.originalGrossPence).toBe('0');
  const page = await authorEarnings(tx, f.author.id, 10000);
  expect(page.entries).toEqual([]); expect(page.sales).toEqual(statement.sales); expect(page.earnedPence).toBe(statement.earnedPence);
  const selected = await adminAuthorFinance(tx, f.admin.id, f.author.id);
  expect(selected.earnings).toEqual(statement); expect(selected.author).toEqual({ id: f.author.id, name: 'Zoë' });
  const orderView = await adminOrderFinance(tx, f.admin.id, f.order.id);
  expect(orderView.unresolvedRefunds).toBe(1); expect(orderView.refunds.find(row => row.id === pending.refund.id)?.status).toBe('RESERVED');
  expect(orderView.items.find(row => row.id === item.id)).toMatchObject({ remainingGrossPence: String(item.grossPence - 5), remainingQuantity: 1 });
  expect(orderView.remainingShippingPence).toBe(String(Number(orderView.shippingPence) - 1));
  for (const value of [statement, empty, selected, orderView]) {
    const text = JSON.stringify(value);
    for (const forbidden of [f.buyer.email, 'private/', 'storageKey', 'passwordHash', 'providerRequest', 'shippingAddress']) expect(text).not.toContain(forbidden);
  }
  await withdrawListing(tx, f.author.id, f.listing.id, f.listing.revision);
  expect((await authorEarnings(tx, f.author.id)).listedPublications).toBe(0);
}));
it('finance readers retain unknown payout evidence without exposing transfer references to authors', async () => rehearsal(async tx => {
  const f = await settledPurchase(tx); await digitalRelease(tx, f);
  const before = await authorEarnings(tx, f.author.id);
  const reserved = await reserveAuthorPayout(tx, f.admin.id, f.author.id, { requestKey: randomUUID(), amountPence: '1' });
  for (let index = 0; index < 6; index++) await recordUnknownPayout(tx, f.admin.id, reserved.payout.id, `Synthetic unresolved transfer observation ${index}`);
  const statement = await authorEarnings(tx, f.author.id);
  expect(statement.reservedPence).toBe('1'); expect(BigInt(statement.availablePence)).toBe(BigInt(before.availablePence) - BigInt(1));
  const overview = await adminFinanceOverview(tx, f.admin.id);
  const queue = overview.payouts.find(row => row.id === reserved.payout.id)!;
  expect(queue.status).toBe('RESERVED'); expect(queue.result).toBeNull(); expect(queue.observationCount).toBe(6); expect(queue.observations).toHaveLength(5);
  expect(JSON.stringify(statement)).not.toContain('observation'); expect(JSON.stringify(statement)).not.toContain(reserved.payout.requestKey);
  const evidence = { confirmed: true, status: 'PAID', paidAt: new Date(Date.now() - 1000).toISOString(),
    externalReference: `synthetic-transfer-${randomUUID()}`, explanation: 'Actual synthetic transfer evidence, not a live payment' };
  await resolveAuthorPayout(tx, f.admin.id, reserved.payout.id, evidence);
  const resolved = (await adminFinanceOverview(tx, f.admin.id)).payouts.find(row => row.id === reserved.payout.id)!;
  expect(resolved.result).toEqual({ status: 'PAID', paidAt: evidence.paidAt, externalReference: evidence.externalReference, explanation: evidence.explanation });
  const paid = await authorEarnings(tx, f.author.id);
  expect(paid.paidPence).toBe('1'); expect(paid.reservedPence).toBe('0');
  expect(paid.payouts.find(row => row.id === reserved.payout.id)).toMatchObject({ status: 'PAID', paidAt: evidence.paidAt });
  expect(JSON.stringify(paid)).not.toContain(evidence.externalReference); expect(JSON.stringify(paid)).not.toContain(evidence.explanation);
}));
it('finance readers fence actual revoked roles and reject nonmarketplace order identifiers', async () => rehearsal(async tx => {
  const f = await settledPurchase(tx);
  await expect(adminOrderFinance(tx, f.admin.id, f.source.id)).rejects.toThrow('Marketplace order not found');
  await expect(authorEarnings(tx, 'missing-user')).rejects.toThrow('Sign in');
  await expect(adminAuthorFinance(tx, f.admin.id, 'missing-author')).rejects.toThrow('Author not found');
  await tx.user.update({ where: { id: f.admin.id }, data: { role: 'USER' } });
  await expect(adminFinanceOverview(tx, f.admin.id)).rejects.toThrow('administrator');
  await expect(adminOrderFinance(tx, f.admin.id, f.order.id)).rejects.toThrow('administrator');
  await expect(adminAuthorFinance(tx, f.admin.id, f.author.id)).rejects.toThrow('administrator');
}));
it('finance reader pagination never omits prior successful refund totals', async () => rehearsal(async tx => {
  const f = await settledPurchase(tx), item = await tx.orderItem.findUniqueOrThrow({ where: { id: f.grant.orderItemId } });
  for (let index = 0; index < 21; index++) {
    const refund = await reserveMarketplaceRefund(tx, f.admin.id, f.order.id, refundInput(item.id, 1));
    await resolveMarketplaceRefund(tx, f.admin.id, refund.refund.id, manualRefundResult());
  }
  const first = await adminOrderFinance(tx, f.admin.id, f.order.id), second = await adminOrderFinance(tx, f.admin.id, f.order.id, 2);
  expect(first.refunds).toHaveLength(20); expect(first.hasNext).toBe(true); expect(second.refunds).toHaveLength(1); expect(second.hasNext).toBe(false);
  expect(new Set([...first.refunds, ...second.refunds].map(row => row.id)).size).toBe(21);
  expect(first.items.find(row => row.id === item.id)?.remainingGrossPence).toBe(String(item.grossPence - 21));
  expect(second.items).toEqual(first.items); expect(second.remainingShippingPence).toBe(first.remainingShippingPence);
  const earnings = await authorEarnings(tx, f.author.id, 2);
  expect(earnings.sales.refundedGrossPence).toBe('21');
}));
it('reserves immutable refund allocations before any money movement and blocks unknown-outcome duplication', async () => rehearsal(async tx => {
  const f = await settledPurchase(tx), itemId = f.grant.orderItemId, input = refundInput(itemId, 1);
  const before = await tx.orderItem.findMany({ where: { orderId: f.order.id } });
  const first = await reserveMarketplaceRefund(tx, f.admin.id, f.order.id, input);
  expect(first.refund.resolution).toBeNull(); expect(first.refund.providerRequest).toMatchObject({ amount: 1, currency: 'gbp', manual: true });
  expect(await reserveMarketplaceRefund(tx, f.admin.id, f.order.id, input)).toEqual({ refund: first.refund, created: false });
  await expect(reserveMarketplaceRefund(tx, f.admin.id, f.order.id, { ...input, lines: [{ ...input.lines[0], grossPence: 2 }] })).rejects.toThrow('different terms');
  await expect(reserveMarketplaceRefund(tx, f.admin.id, f.order.id, refundInput(itemId, 1))).rejects.toThrow('unresolved refund');
  expect(purchasedEditionView((await findPurchasedEdition(f.buyer.id, f.grant.id, tx))!, f.buyer.id).access).toBe('PAYMENT_HOLD');
  expect(await tx.commissionEntry.count({ where: { orderId: f.order.id, kind: 'REVERSAL' } })).toBe(0);
  expect(await tx.orderItem.findMany({ where: { orderId: f.order.id } })).toEqual(before);
  await rejected(tx, () => tx.refund.update({ where: { id: first.refund.id }, data: { amountPence: 2 } }), 'append-only');
  await rejected(tx, () => tx.refundAllocation.update({ where: { id: first.refund.allocations[0].id }, data: { grossPence: 2 } }), 'append-only');
}));
it('failed explicit manual refunds release only their reservation and never reverse earnings', async () => rehearsal(async tx => {
  const f = await settledPurchase(tx), first = await reserveMarketplaceRefund(tx, f.admin.id, f.order.id, refundInput(f.grant.orderItemId, 1));
  const evidence = manualRefundResult('FAILED');
  const resolved = await resolveMarketplaceRefund(tx, f.admin.id, first.refund.id, evidence);
  expect(await resolveMarketplaceRefund(tx, f.admin.id, first.refund.id, evidence)).toEqual({ resolution: resolved.resolution, created: false });
  expect(purchasedEditionView((await findPurchasedEdition(f.buyer.id, f.grant.id, tx))!, f.buyer.id).access).toBe('AVAILABLE');
  expect(await tx.commissionEntry.count({ where: { orderId: f.order.id, kind: 'REVERSAL' } })).toBe(0);
  expect((await reserveMarketplaceRefund(tx, f.admin.id, f.order.id, refundInput(f.grant.orderItemId, 1))).created).toBe(true);
}));
it('partial price refunds retain digital access, while full license cancellation appends capped reversal and revokes future access', async () => rehearsal(async tx => {
  const f = await settledPurchase(tx), sold = await tx.orderItem.findUniqueOrThrow({ where: { id: f.grant.orderItemId } });
  const originalGrant = await tx.downloadEntitlement.findUniqueOrThrow({ where: { id: f.grant.id } });
  const partial = await reserveMarketplaceRefund(tx, f.admin.id, f.order.id, refundInput(sold.id, 1));
  await resolveMarketplaceRefund(tx, f.admin.id, partial.refund.id, manualRefundResult());
  expect(purchasedEditionView((await findPurchasedEdition(f.buyer.id, f.grant.id, tx))!, f.buyer.id).access).toBe('AVAILABLE');
  const full = await reserveMarketplaceRefund(tx, f.admin.id, f.order.id, refundInput(sold.id, sold.grossPence - 1, 1));
  await resolveMarketplaceRefund(tx, f.admin.id, full.refund.id, manualRefundResult());
  const row = (await findPurchasedEdition(f.buyer.id, f.grant.id, tx))!;
  expect(purchasedEditionView(row, f.buyer.id).access).toBe('REVOKED');
  expect(() => requirePurchasedArtifact(row, f.buyer.id, 'print')).toThrow('cannot be recalled');
  const totals = await tx.refundAllocation.aggregate({ where: { orderItemId: sold.id }, _sum: { grossPence: true, taxPence: true, commissionPence: true } });
  expect(totals._sum).toEqual({ grossPence: sold.grossPence, taxPence: sold.taxPence, commissionPence: sold.commissionPence });
  expect(await tx.downloadEntitlement.findUniqueOrThrow({ where: { id: f.grant.id } })).toEqual(originalGrant);
  await expect(reserveMarketplaceRefund(tx, f.admin.id, f.order.id, refundInput(sold.id, 1))).rejects.toThrow('exceeds');
}));
it('conserves original physical and shipping tax/discounts independently of current prices', async () => rehearsal(async tx => {
  const f = await settledPurchase(tx), item = await tx.orderItem.findFirstOrThrow({ where: { orderId: f.order.id, format: 'PHYSICAL' } });
  const shipping = (f.order.quoteSnapshot as unknown as { calculation: MarketplaceCalculation }).calculation.shipping;
  const first = await reserveMarketplaceRefund(tx, f.admin.id, f.order.id, refundInput(item.id, 1, 0, 1));
  await resolveMarketplaceRefund(tx, f.admin.id, first.refund.id, manualRefundResult());
  const second = await reserveMarketplaceRefund(tx, f.admin.id, f.order.id, refundInput(item.id, item.grossPence - 1, item.quantity, shipping.grossPence - 1));
  await resolveMarketplaceRefund(tx, f.admin.id, second.refund.id, manualRefundResult());
  expect(first.refund.shippingTaxPence + second.refund.shippingTaxPence).toBe(shipping.taxPence);
  expect(first.refund.allocations[0].commissionPence + second.refund.allocations[0].commissionPence).toBe(item.commissionPence);
  expect(first.refund.allocations[0].basketDiscountPence + second.refund.allocations[0].basketDiscountPence).toBe((item.pricingSnapshot as Prisma.JsonObject).basketDiscountPence);
  expect(await tx.fulfillmentItem.findUniqueOrThrow({ where: { orderItemId: item.id } })).toMatchObject({ quantity: item.quantity });
}));
it('rolls back an omitted commission reversal before reporting refund success', async () => rehearsal(async tx => {
  const f = await settledPurchase(tx), first = await reserveMarketplaceRefund(tx, f.admin.id, f.order.id, refundInput(f.grant.orderItemId, 1));
  await rejected(tx, () => tx.refundResolution.create({ data: { refundId: first.refund.id, operatorId: f.admin.id, status: 'SUCCEEDED',
    evidence: { confirmed: true, status: 'SUCCEEDED', reference: randomUUID() } } }).then(async () => {
      await tx.$executeRaw`SET CONSTRAINTS "RefundResolution_finance_complete" IMMEDIATE`;
    }), 'atomic reversal');
  expect(await tx.refundResolution.findUnique({ where: { refundId: first.refund.id } })).toBeNull();
  expect((await resolveMarketplaceRefund(tx, f.admin.id, first.refund.id, manualRefundResult())).created).toBe(true);
}));
it('requires explicit hold policy and active digital delivery; physical header status never grants payable earnings', async () => rehearsal(async tx => {
  const f = await settledPurchase(tx), policy = await recordCommissionPolicy(tx, f.admin.id, { physicalHoldDays: 0, digitalHoldDays: 1, evidenceReference: 'Synthetic policy' });
  expect((await authorCommissionBalances(tx, f.author.id)).availablePence).toBe('0');
  await expect(releaseDigitalCommission(tx, f.admin.id, f.grant.orderItemId, policy.id)).rejects.toThrow('elapsed hold');
  const physical = await tx.orderItem.findFirstOrThrow({ where: { orderId: f.order.id, format: 'PHYSICAL' } });
  await expect(releaseDigitalCommission(tx, f.admin.id, physical.id, policy.id)).rejects.toThrow('delivered quantities');
  const release = await digitalRelease(tx, f);
  expect(await releaseDigitalCommission(tx, f.admin.id, release.item.id, release.policy.id)).toEqual({ release: release.release, created: false });
  expect((await authorCommissionBalances(tx, f.author.id)).availablePence).toBe(String(release.item.commissionPence));
}));
it('keeps unknown manual payout outcomes reserved and replayable until explicit non-transfer evidence', async () => rehearsal(async tx => {
  const f = await settledPurchase(tx), release = await digitalRelease(tx, f);
  const input = { requestKey: randomUUID(), amountPence: String(release.item.commissionPence) };
  const first = await reserveAuthorPayout(tx, f.admin.id, f.author.id, input);
  await recordUnknownPayout(tx, f.admin.id, first.payout.id, 'Synthetic bank response was lost; outcome unknown');
  expect((await authorCommissionBalances(tx, f.author.id))).toMatchObject({ availablePence: '0', reservedPence: input.amountPence, paidPence: '0' });
  expect((await reserveAuthorPayout(tx, f.admin.id, f.author.id, input)).created).toBe(false);
  await expect(reserveAuthorPayout(tx, f.admin.id, f.author.id, { ...input, requestKey: randomUUID() })).rejects.toThrow('available');
  const evidence = { confirmed: true, status: 'NOT_PAID', externalReference: randomUUID(), explanation: 'Synthetic bank reconciliation confirms no transfer', paidAt: null };
  const result = await resolveAuthorPayout(tx, f.admin.id, first.payout.id, evidence);
  expect(await resolveAuthorPayout(tx, f.admin.id, first.payout.id, evidence)).toEqual({ resolution: result.resolution, created: false });
  expect((await authorCommissionBalances(tx, f.author.id))).toMatchObject({ availablePence: input.amountPence, reservedPence: '0' });
  await rejected(tx, () => tx.authorPayout.delete({ where: { id: first.payout.id } }), 'append-only');
}));
it('post-payout refunds carry a negative balance and retain paid/author attribution without rewriting history', async () => rehearsal(async tx => {
  const f = await settledPurchase(tx), release = await digitalRelease(tx, f);
  const first = await reserveAuthorPayout(tx, f.admin.id, f.author.id, { requestKey: randomUUID(), amountPence: String(release.item.commissionPence) });
  await resolveAuthorPayout(tx, f.admin.id, first.payout.id, { confirmed: true, status: 'PAID', externalReference: randomUUID(),
    explanation: 'Synthetic manually verified transfer reference', paidAt: new Date(Date.now() - 1000).toISOString() });
  const refund = await reserveMarketplaceRefund(tx, f.admin.id, f.order.id, refundInput(release.item.id, release.item.grossPence, 1));
  await resolveMarketplaceRefund(tx, f.admin.id, refund.refund.id, manualRefundResult());
  const balances = await authorCommissionBalances(tx, f.author.id);
  expect(balances).toMatchObject({ availablePence: String(-release.item.commissionPence), paidPence: String(release.item.commissionPence), reservedPence: '0' });
  expect(await tx.commissionRelease.findUniqueOrThrow({ where: { id: release.release.id } })).toEqual(release.release);
  const statement = await authorCommissionStatement(tx, f.author.id);
  expect(statement.entries).toHaveLength(3);
  for (const privateValue of [f.buyer.email, 'Synthetic Reader', 'Test Lane', 'storageKey', 'providerRequest', 'productionPence']) expect(JSON.stringify(statement)).not.toContain(privateValue);
  expect((await authorCommissionStatement(tx, f.buyer.id)).entries).toEqual([]);
  await expect(reserveAuthorPayout(tx, f.admin.id, f.author.id, { requestKey: randomUUID(), amountPence: '1' })).rejects.toThrow('available');
}));
it('pending reversals are counted once when the remaining commission is released', async () => rehearsal(async tx => {
  const f = await settledPurchase(tx), item = await tx.orderItem.findUniqueOrThrow({ where: { id: f.grant.orderItemId } });
  const refund = await reserveMarketplaceRefund(tx, f.admin.id, f.order.id, refundInput(item.id, Math.floor(item.grossPence / 2)));
  await resolveMarketplaceRefund(tx, f.admin.id, refund.refund.id, manualRefundResult());
  const release = await digitalRelease(tx, f), balance = await authorCommissionBalances(tx, f.author.id);
  expect(balance.availablePence).toBe(String(release.release.amountPence));
  expect(release.release.amountPence + release.release.reversedPence).toBe(BigInt(item.commissionPence));
}));
it('fresh role/payment/content checks prevent payout reservation while replay retains its original identity', async () => rehearsal(async tx => {
  const f = await settledPurchase(tx), release = await digitalRelease(tx, f);
  const input = { requestKey: randomUUID(), amountPence: '1' };
  await tx.order.update({ where: { id: f.order.id }, data: { paymentHold: true } });
  await expect(reserveAuthorPayout(tx, f.admin.id, f.author.id, input)).rejects.toThrow('available');
  await tx.order.update({ where: { id: f.order.id }, data: { paymentHold: false } });
  const first = await reserveAuthorPayout(tx, f.admin.id, f.author.id, input);
  await setPublicationSuspension(tx, f.admin.id, f.version.id, { expectedRevision: 0, suspended: true, reason: 'Synthetic legal hold' });
  expect((await reserveAuthorPayout(tx, f.admin.id, f.author.id, input)).payout.id).toBe(first.payout.id);
  await expect(reserveAuthorPayout(tx, f.admin.id, f.author.id, { ...input, requestKey: randomUUID() })).rejects.toThrow('available');
  await tx.user.update({ where: { id: f.admin.id }, data: { role: 'USER' } });
  await expect(recordUnknownPayout(tx, f.admin.id, first.payout.id, 'Synthetic unknown outcome')).rejects.toThrow('administrator');
  expect(release.release.amountPence).toBeGreaterThan(BigInt(1));
}));
it('retains matching migration checksums and keeps the normal marketplace sales barrier installed', async () => {
  for (const name of ['20261203120000_marketplace_finance_reservations', '20261204120000_finance_author_lock_fencing', '20261205120000_finance_evidence_backstops', '20261206120000_refund_provider_dispatch', '20261214120000_production_download_audits', '20261215120000_production_lease_reservations', '20261216120000_production_execution_evidence', '20261217120000_started_run_recovery', '20261218120000_delivered_copy_replacements', '20261219120000_physical_commission_release', '20261220120000_replacement_download_guard']) {
    const bytes = await readFile(`prisma/migrations/${name}/migration.sql`);
    const [row] = await db.$queryRaw<{ checksum: string }[]>`SELECT checksum FROM "_prisma_migrations" WHERE migration_name = ${name} AND finished_at IS NOT NULL`;
    expect(row.checksum).toBe(createHash('sha256').update(bytes).digest('hex'));
  }
  const [row] = await db.$queryRaw<{ count: bigint }[]>`SELECT count(*) FROM pg_constraint WHERE conname = 'Order_marketplace_not_yet_enabled'`;
  expect(row.count).toBe(BigInt(1));
});

it('authorizes only the buyer’s exact sold PDFs after withdrawal and sales shutdown', async () => rehearsal(async tx => {
  const f = await settledPurchase(tx);
  await withdrawListing(tx, f.author.id, f.listing.id, 1);
  restoreTestAdmission();
  const purchased = await findPurchasedEdition(f.buyer.id, f.grant.id, tx); expect(purchased).not.toBeNull();
  const { artifact, view } = requirePurchasedArtifact(purchased!, f.buyer.id, 'print');
  expect(artifact.id).toBe(f.grant.printArtifactId); expect(artifact.storageKey).toContain(`publications/${f.version.id}/`);
  expect(view).toMatchObject({ title: 'The quoted moon', edition: 1, includedFiles: ['print', 'reading'], access: 'AVAILABLE' });
  expect(requirePurchasedArtifact(purchased!, f.buyer.id, 'reading').artifact.id).toBe(f.grant.readingArtifactId);
  for (const user of [f.author, f.admin]) expect(await findPurchasedEdition(user.id, f.grant.id, tx)).toBeNull();
  expect((await listPurchasedEditions(f.buyer.id, 1, tx)).items).toHaveLength(1);
  expect(await tx.vaultEntry.count({ where: { orderId: f.order.id } })).toBe(0);
  expect(await tx.submission.count({ where: { userId: f.buyer.id } })).toBe(0);
}));
it('rechecks fresh payment/content holds without rewriting the entitlement or hiding purchase history', async () => rehearsal(async tx => {
  const f = await settledPurchase(tx, false);
  const read = () => findPurchasedEdition(f.buyer.id, f.grant.id, tx);
  await tx.order.update({ where: { id: f.order.id }, data: { paymentHold: true } });
  expect(purchasedEditionView((await read())!, f.buyer.id).access).toBe('PAYMENT_HOLD');
  await tx.order.update({ where: { id: f.order.id }, data: { paymentHold: false } });
  await setPublicationSuspension(tx, f.admin.id, f.version.id, { expectedRevision: 0, suspended: true, reason: 'Synthetic legal review' });
  const suspended = (await read())!;
  expect(() => requirePurchasedArtifact(suspended, f.buyer.id, 'print')).toThrow('content review');
  expect(purchasedEditionView(suspended, f.buyer.id).access).toBe('CONTENT_HOLD');
  await setPublicationSuspension(tx, f.admin.id, f.version.id, { expectedRevision: 1, suspended: false, reason: 'Synthetic legal review cleared' });
  const row = (await read())!; expect(requirePurchasedArtifact(row, f.buyer.id, 'print').view.access).toBe('AVAILABLE');
  expect(() => requirePurchasedArtifact(row, f.buyer.id, 'reading')).toThrow('not included');
  expect(await tx.downloadEntitlement.findUniqueOrThrow({ where: { id: f.grant.id } })).toEqual(f.grant);
}));
it('enforces append-only purchaser/file audits and metadata-only versus stream phases in PostgreSQL', async () => rehearsal(async tx => {
  const f = await settledPurchase(tx);
  const data = { actorId: f.buyer.id, requestedEntitlementId: f.grant.id, entitlementId: f.grant.id,
    artifactId: f.grant.printArtifactId, kind: 'PRINT' as const, method: 'GET', ipHash: 'a'.repeat(64) };
  await rejected(tx, () => tx.purchasedDownloadRequest.create({ data: { ...data, actorId: f.admin.id } }), 'exact entitled file');
  await rejected(tx, () => tx.purchasedDownloadRequest.create({ data: { ...data, artifactId: f.grant.readingArtifactId } }), 'exact entitled file');
  const request = await tx.purchasedDownloadRequest.create({ data });
  await rejected(tx, () => tx.purchasedDownloadEvent.create({ data: { requestId: request.id, outcome: 'SOURCE_VERIFIED' } }), 'valid phase');
  await rejected(tx, () => tx.purchasedDownloadEvent.create({ data: { requestId: request.id, outcome: 'HEAD_VERIFIED' } }), 'valid phase');
  const start = await tx.purchasedDownloadEvent.create({ data: { requestId: request.id, outcome: 'STREAM_STARTED' } });
  await tx.purchasedDownloadEvent.create({ data: { requestId: request.id, outcome: 'SOURCE_VERIFIED' } });
  expect(await tx.purchasedDownloadEvent.createMany({ data: [{ requestId: request.id, outcome: 'CANCELED' }], skipDuplicates: true })).toEqual({ count: 0 });
  await rejected(tx, () => tx.purchasedDownloadRequest.update({ where: { id: request.id }, data: { method: 'HEAD' } }), 'append-only');
  await rejected(tx, () => tx.purchasedDownloadEvent.delete({ where: { id: start.id } }), 'append-only');
  const head = await tx.purchasedDownloadRequest.create({ data: { ...data, method: 'HEAD' } });
  await tx.purchasedDownloadEvent.create({ data: { requestId: head.id, outcome: 'HEAD_VERIFIED' } });
  await rejected(tx, () => tx.purchasedDownloadEvent.create({ data: { requestId: head.id, outcome: 'STREAM_STARTED' } }), 'valid phase');
  const denied = await tx.purchasedDownloadRequest.create({ data: { ...data, requestedEntitlementId: 'guessed-id', entitlementId: null, artifactId: null } });
  await tx.purchasedDownloadEvent.create({ data: { requestId: denied.id, outcome: 'DENIED' } });
  await rejected(tx, () => tx.purchasedDownloadEvent.create({ data: { requestId: denied.id, outcome: 'SOURCE_VERIFIED' } }), 'valid phase');
}));

function mockMarketplaceIssuance() {
  vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_synthetic'); vi.stubEnv('STRIPE_WEBHOOK_SECRET', 'whsec_synthetic');
  vi.stubEnv('MARKETPLACE_STRIPE_ACCOUNT_ID', 'acct_synthetic'); vi.stubEnv('MARKETPLACE_STRIPE_MODE', 'test');
  const account = vi.spyOn(stripeService, 'retrieveStripeAccountContext').mockResolvedValue({ accountId: 'acct_synthetic', livemode: false });
  const create = vi.spyOn(stripeService, 'createCheckoutSession').mockResolvedValue({ sessionId: `cs_${randomUUID()}`, url: 'https://checkout.stripe.com/synthetic' });
  return { account, create };
}

it.each(['mixed', 'digital'] as const)('prepares, issues and recovers exact native GBP %s requests in PostgreSQL', async format => rehearsal(async tx => {
  const f = await setup(tx); enableForTest(); await stageOrdersOnlyInsideRollback(tx); const provider = mockMarketplaceIssuance();
  const input = format === 'digital' ? { ...f.input, basket: { version: 1, lines: [f.digital] }, shippingAddress: null } : f.input;
  const quote = await createCheckoutQuote(tx, f.buyer.id, input);
  const { order } = await acceptMarketplaceQuote(f.buyer.id, acceptance(quote.id), transactionClient(tx));
  const client = transactionClient(tx);
  const first = await preparePaymentAttempt(order.id, 'Not the author source title', f.buyer.email, client);
  expect(validMarketplaceAttemptTerms(order, first)).toBe(true); expect(first.currency).toBe('GBP');
  expect(provider.account).not.toHaveBeenCalled(); expect(provider.create).not.toHaveBeenCalled();
  await withdrawListing(tx, f.author.id, f.listing.id, 1);
  await retireQuotePricing(tx, f.admin.id, f.selected.profile.id, 'Synthetic price retirement');
  provider.create.mockRejectedValueOnce(new Error('Synthetic unknown provider outcome'));
  await expect(issuePaymentAttempt(first.id, client)).rejects.toThrow('unknown provider outcome');
  const ambiguous = await tx.paymentAttempt.findUniqueOrThrow({ where: { id: first.id } });
  expect(ambiguous).toMatchObject({ status: 'AMBIGUOUS', requestStartedAt: expect.any(Date), providerAccountId: 'acct_synthetic' });
  vi.stubEnv('NEXTAUTH_URL', 'http://localhost:9999');
  const retry = await preparePaymentAttempt(order.id, 'Newer source title', 'changed@example.invalid', client);
  expect(retry.id).toBe(first.id); expect(retry.providerRequest).toEqual(first.providerRequest);
  const issued = await issuePaymentAttempt(first.id, client);
  expect(issued.url).toContain('checkout.stripe.com');
  for (const [call] of provider.create.mock.calls) expect(call).toMatchObject({ currency: 'GBP', amountMinor: quote.chargePence,
    idempotencyKey: first.idempotencyKey, providerRequest: first.providerRequest });
  expect(await tx.paymentAttempt.count({ where: { orderId: order.id } })).toBe(1);
  expect(await tx.order.findUniqueOrThrow({ where: { id: order.id } })).toMatchObject({ status: 'PENDING_PAYMENT', paidAt: null,
    stripeSessionId: issued.sessionId, expectedMinorAmount: quote.chargePence, currency: 'GBP', fxRate: null });
  expect(await tx.marketplaceSettlement.count({ where: { orderId: order.id } })).toBe(0);
  expect(await tx.downloadEntitlement.count({ where: { buyerId: f.buyer.id } })).toBe(0);
  expect(await tx.vaultEntry.count({ where: { orderId: order.id } })).toBe(0);
}));
it.each(['before', 'lookup', 'issued'] as const)('rechecks publication safety at %s issuance phase without losing provider identity', async phase => rehearsal(async tx => {
  const f = await setup(tx); enableForTest(); await stageOrdersOnlyInsideRollback(tx); const provider = mockMarketplaceIssuance();
  const quote = await createCheckoutQuote(tx, f.buyer.id, f.input);
  const { order } = await acceptMarketplaceQuote(f.buyer.id, acceptance(quote.id), transactionClient(tx)); const client = transactionClient(tx);
  const attempt = await preparePaymentAttempt(order.id, 'Ignored', f.buyer.email, client);
  const suspend = () => setPublicationSuspension(tx, f.admin.id, f.version.id, { expectedRevision: 0, suspended: true, reason: 'Synthetic legal hold' });
  if (phase === 'before') await suspend();
  if (phase === 'lookup') provider.account.mockImplementationOnce(async () => { await suspend(); return { accountId: 'acct_synthetic', livemode: false }; });
  if (phase === 'issued') provider.create.mockImplementationOnce(async () => { await suspend(); return { sessionId: `cs_${attempt.id}`, url: 'https://checkout.stripe.com/synthetic' }; });
  await expect(issuePaymentAttempt(attempt.id, client)).rejects.toMatchObject({ code: 'PAYMENT_REVIEW_REQUIRED' });
  const stored = await tx.paymentAttempt.findUniqueOrThrow({ where: { id: attempt.id } });
  expect(stored.sessionId).toBe(phase === 'issued' ? `cs_${attempt.id}` : null);
  expect(stored.requestStartedAt !== null).toBe(phase === 'issued');
  expect((await tx.order.findUniqueOrThrow({ where: { id: order.id } })).stripeSessionId).toBeNull();
  expect(provider.create).toHaveBeenCalledTimes(phase === 'issued' ? 1 : 0);
}));
it('requires matching persisted terminal proof and preserves immutable GBP attempts', async () => rehearsal(async tx => {
  const f = await setup(tx); enableForTest(); await stageOrdersOnlyInsideRollback(tx); mockMarketplaceIssuance();
  const quote = await createCheckoutQuote(tx, f.buyer.id, f.input);
  const { order } = await acceptMarketplaceQuote(f.buyer.id, acceptance(quote.id), transactionClient(tx)); const client = transactionClient(tx);
  const first = await preparePaymentAttempt(order.id, 'Ignored', null, client); await issuePaymentAttempt(first.id, client);
  await tx.paymentAttempt.update({ where: { id: first.id }, data: { status: 'EXPIRED', providerSnapshot: {} } });
  await expect(preparePaymentAttempt(order.id, 'Ignored', null, client)).rejects.toMatchObject({ code: 'PAYMENT_REVIEW_REQUIRED' });
  const stored = await tx.paymentAttempt.findUniqueOrThrow({ where: { id: first.id } });
  const proof = { attemptId: first.id, sessionId: stored.sessionId, paymentIntentId: null,
    expectedAccountId: 'acct_synthetic', accountId: 'acct_synthetic', expectedLivemode: false, livemode: false,
    expectedMinorAmount: stored.expectedMinorAmount, amountMinor: stored.expectedMinorAmount, currency: 'GBP', status: 'EXPIRED',
    receivedMinor: 0, refunds: [], disputes: [], reviewReasons: [], unmatchedSessionIds: [] };
  const terminal = await tx.paymentAttempt.update({ where: { id: first.id }, data: { providerSnapshot: json(proof) } });
  expect(hasMarketplaceTerminalProof(terminal)).toBe(true);
  const second = await preparePaymentAttempt(order.id, 'Ignored', null, client);
  expect(second).toMatchObject({ sequence: 2, currency: 'GBP', expectedMinorAmount: quote.chargePence, idempotencyKey: `order:${order.id}:after:${stored.sessionId}` });
  await rejected(tx, () => tx.paymentAttempt.update({ where: { id: first.id }, data: { providerRequest: {} } }), 'immutable');
  await rejected(tx, () => tx.paymentAttempt.update({ where: { id: first.id }, data: { expectedMinorAmount: 1 } }), 'immutable');
  // A started attempt must never move to another order: the cancellation and
  // closure guards of the original order would otherwise lose its provider proof.
  // A legacy header supplies the second order id. Accepting a second marketplace
  // quote is impossible here: the first acceptance left "Order_marketplace_seal"
  // IMMEDIATE for the rest of the rehearsal transaction, so the second header's
  // INSERT would fire the seal before its own items exist.
  const otherOrder = await tx.order.create({ data: { origin: 'LEGACY_PRINT', userId: f.buyer.id, submissionId: f.source.id,
    quantity: 1, zone: 'HU', weightGrams: 200, shippingBand: 0, vaultAddOn: false, vaultFeeHuf: 0,
    unitPriceHuf: 3000, printCostHuf: 3000, shippingCostHuf: 1000, totalHuf: 4000, currency: 'HUF',
    pricingConfigVersion: 1, recipientName: 'Synthetic Legacy Buyer', line1: '1 Test Lane', city: 'Budapest', postalCode: '1000', countryCode: 'HU' } });
  await rejected(tx, () => tx.paymentAttempt.update({ where: { id: first.id }, data: { orderId: otherOrder.id } }), 'immutable');
  expect(await tx.paymentAttempt.findUniqueOrThrow({ where: { id: first.id }, select: { orderId: true } })).toMatchObject({ orderId: order.id });
  await expect(issuePaymentAttempt(first.id, client)).rejects.toMatchObject({ code: 'PAYMENT_REVIEW_REQUIRED' });
}));
it('keeps failed account lookup retryable and expires ambiguous recovery conservatively', async () => rehearsal(async tx => {
  const f = await setup(tx); enableForTest(); await stageOrdersOnlyInsideRollback(tx); const provider = mockMarketplaceIssuance();
  const quote = await createCheckoutQuote(tx, f.buyer.id, f.input);
  const { order } = await acceptMarketplaceQuote(f.buyer.id, acceptance(quote.id), transactionClient(tx)); const client = transactionClient(tx);
  const attempt = await preparePaymentAttempt(order.id, 'Ignored', null, client);
  provider.account.mockRejectedValueOnce(new Error('Synthetic account outage'));
  await expect(issuePaymentAttempt(attempt.id, client)).rejects.toThrow('account outage');
  expect(await tx.paymentAttempt.findUniqueOrThrow({ where: { id: attempt.id } })).toMatchObject({ status: 'PREPARED', requestStartedAt: null });
  await tx.paymentAttempt.update({ where: { id: attempt.id }, data: { status: 'AMBIGUOUS', requestStartedAt: new Date(Date.now() - PAYMENT_RECOVERY_WINDOW_MS - 1) } });
  await expect(issuePaymentAttempt(attempt.id, client)).rejects.toMatchObject({ code: 'PAYMENT_REVIEW_REQUIRED' });
  expect(await tx.order.findUniqueOrThrow({ where: { id: order.id } })).toMatchObject({ paymentHold: true, paymentState: 'REVIEW' });
  expect(provider.create).not.toHaveBeenCalled();
}));
it('keeps quote writes gated and never creates orders or provider attempts', async () => rehearsal(async tx => {
  const f = await setup(tx);
  const orders = await tx.order.count(); const attempts = await tx.paymentAttempt.count();
  await expect(createCheckoutQuote(tx, f.buyer.id, f.input)).rejects.toMatchObject({ status: 503 });
  expect(await tx.checkoutQuote.count()).toBe(0);
  enableForTest();
  await expect(createCheckoutQuote(tx, 'missing-buyer', f.input)).rejects.toMatchObject({ status: 401 });
  await createCheckoutQuote(tx, f.buyer.id, f.input);
  expect(await tx.order.count()).toBe(orders); expect(await tx.paymentAttempt.count()).toBe(attempts);
}));

it('persists buyer-bound GBP mixed quotes and exposes only whitelisted itemized prices', async () => rehearsal(async tx => {
  const f = await setup(tx); enableForTest();
  const quote = await createCheckoutQuote(tx, f.buyer.id, f.input);
  expect(quote).toMatchObject({ currency: 'GBP', origin: 'MARKETPLACE', chargePence: 1039, shippingPence: 300 });
  expect(quote.lines).toHaveLength(2);
  expect(quote.lines.find(line => line.format === 'DIGITAL')).toMatchObject({ quantity: 1, includedFiles: ['print-fold-pdf'], author: 'Zoë', edition: 1 });
  expect(Date.parse(quote.expiresAt) - Date.parse(quote.evaluatedAt)).toBe(600000);
  const stored = await tx.checkoutQuote.findUniqueOrThrow({ where: { id: quote.id } });
  const calculation = (stored.snapshot as unknown as { calculation: MarketplaceCalculation }).calculation;
  expect(calculation.lines.every(line => line.authorId === f.author.id && line.commissionEligibility === 'ELIGIBLE')).toBe(true);
  for (const secret of ['configuration', 'Digest', 'commission', 'productionPence', 'costs', 'rootId', 'authorId', 'artifacts', 'private/', 'Synthetic Reader', f.buyer.email]) {
    expect(JSON.stringify(quote)).not.toContain(secret);
  }
  expect(await readCheckoutQuote(tx, f.buyer.id, quote.id)).toEqual(quote);
  await expect(readCheckoutQuote(tx, f.author.id, quote.id)).rejects.toMatchObject({ status: 404 });
  await expect(readCheckoutQuote(tx, f.admin.id, quote.id)).rejects.toMatchObject({ status: 404 });
  await expect(readCheckoutQuote(tx, f.buyer.id, 'unknown-quote')).rejects.toMatchObject({ status: 404 });
  expect((await validateCheckoutQuoteForAcceptance(tx, f.buyer.id, quote.id)).quote.id).toBe(quote.id);
}));
it('refuses acceptance, payment admission and the order header for a buyer whose address is not currently verified', async () => rehearsal(async tx => {
  const f = await setup(tx); enableForTest();
  const quote = await createCheckoutQuote(tx, f.buyer.id, f.input);
  // Browsing and nonbinding quotes stay open to an unverified account.
  expect(await readCheckoutQuote(tx, f.buyer.id, quote.id)).toEqual(quote);

  // An address change clears the confirmation the fixture established, which is
  // exactly the existing unverified buyer the gate exists for. No migration,
  // login or backfill restores it.
  await tx.$executeRaw`UPDATE "User" SET "email" = ${`quote-buyer-unverified-${randomUUID()}@example.invalid`} WHERE "id" = ${f.buyer.id}`;
  expect(await tx.$queryRaw<Array<{ verified: boolean }>>`
    SELECT ("emailVerifiedAt" IS NOT NULL AND "emailVerifiedRevision" = "emailRevision") AS "verified"
      FROM "User" WHERE "id" = ${f.buyer.id}
  `).toEqual([{ verified: false }]);

  await expect(validateCheckoutQuoteForAcceptance(tx, f.buyer.id, quote.id))
    .rejects.toMatchObject({ code: 'BUYER_EMAIL_UNVERIFIED', status: 403 });
  await expect(acceptMarketplaceQuote(f.buyer.id, acceptance(quote.id), transactionClient(tx)))
    .rejects.toMatchObject({ code: 'BUYER_EMAIL_UNVERIFIED' });
  expect(await tx.order.count({ where: { userId: f.buyer.id } })).toBe(0);

  // The database refuses the header on its own, so a writer that skipped the
  // application gate still cannot create a sale for an unverified buyer. The
  // quote above already declared this transaction's commerce protocol and
  // recorded its dependency evidence, so the header guard reaches the buyer
  // check rather than stopping at an earlier refusal.
  await rejected(tx, () => tx.$executeRaw`
    INSERT INTO "Order" ("id", "userId", "origin", "checkoutQuoteId")
    VALUES (${randomUUID()}, ${f.buyer.id}, 'MARKETPLACE'::"OrderOrigin", ${quote.id})
  `, 'Marketplace acceptance requires a currently verified buyer email');

  // Confirming the address again reopens the same quote: the refusal withheld a
  // sale, it did not consume the buyer's preview.
  const issued = await issueEmailVerificationToken(tx, { userId: f.buyer.id });
  await consumeEmailVerificationToken(tx, { token: issued.token });
  expect((await validateCheckoutQuoteForAcceptance(tx, f.buyer.id, quote.id)).quote.id).toBe(quote.id);
}));
it('quotes successfully while the producer clock leads PostgreSQL', async () => rehearsal(async tx => {
  const f = await setup(tx); enableForTest();
  // `evaluatedAt` is stamped from the producer clock and compared against the
  // database `clock_timestamp()`. A one second lead must still yield a quote;
  // only the producer skew budget moves, every expiry bound stays strict.
  const realNow = Date.now();
  vi.useFakeTimers({ toFake: ['Date'] }).setSystemTime(realNow + 1000);
  try {
    const quote = await createCheckoutQuote(tx, f.buyer.id, f.input);
    const stored = await tx.checkoutQuote.findUniqueOrThrow({ where: { id: quote.id } });
    expect(stored.evaluatedAt.getTime()).toBe(realNow + 1000);
    expect(Date.parse(quote.expiresAt) - Date.parse(quote.evaluatedAt)).toBe(600000);
  } finally { vi.useRealTimers(); }
}));

// Disposable PostgreSQL rehearsal source only. The rollback helper keeps
// every quote, scope event, and order inside the same synthetic transaction.
async function declaredQuoteFixture(tx: Prisma.TransactionClient) {
  const f = await setup(tx); enableForTest();
  const profileId = f.selected.profile.id;
  expect(await tx.pricingProfile.findUniqueOrThrow({ where: { id: profileId } })).toMatchObject({ activeVersionId: null });
  const dto = await createCheckoutQuote(tx, f.buyer.id, f.input);
  const original = await tx.checkoutQuote.findUniqueOrThrow({ where: { id: dto.id } });
  expect(original.snapshot).toMatchObject({ version: 2, pricingDeclaration: { formats: ['DIGITAL', 'PHYSICAL'] } });
  const declaration = (original.snapshot as unknown as { pricingDeclaration: ScopedPricingDeclaration }).pricingDeclaration;
  const insert = (raw: unknown, overrides: { chargePence?: number } = {}, version = 2) => {
    const snapshot = { ...(original.snapshot as Prisma.JsonObject), version, pricingDeclaration: raw };
    return tx.checkoutQuote.create({ data: { ...original, id: randomUUID(), input: json(original.input),
      snapshot: json(snapshot), snapshotDigest: digest(snapshot), ...overrides } });
  };
  const deactivatePhysical = () => deactivateScopedPricingVersion(tx, f.admin.id, profileId, {
    formats: ['PHYSICAL'], expectedGenerations: { PHYSICAL: 1 }, reason: 'Synthetic physical review withdrawal',
  });
  return { ...f, dto, original, declaration, insert, deactivatePhysical };
}
it('retains declaration provenance on a sealed order and on historical reads after scope withdrawal', async () => rehearsal(async tx => {
  const f = await declaredQuoteFixture(tx); await stageOrdersOnlyInsideRollback(tx);
  const first = f.original, pending = await f.insert(f.declaration);
  expect(await readCheckoutQuote(tx, f.buyer.id, first.id)).toEqual({ ...f.dto, id: first.id });
  const request = acceptance(first.id), client = transactionClient(tx);
  const { order, created } = await acceptMarketplaceQuote(f.buyer.id, request, client);
  expect(created).toBe(true);
  expect(order).toMatchObject({ quoteSnapshot: first.snapshot, itemsSealedAt: expect.any(Date) });
  await f.deactivatePhysical();
  expect(await readCheckoutQuote(tx, f.buyer.id, first.id)).toEqual({ ...f.dto, id: first.id });
  expect(await readCheckoutQuote(tx, f.buyer.id, pending.id)).toEqual({ ...f.dto, id: pending.id });
  expect(await acceptMarketplaceQuote(f.buyer.id, request, client)).toMatchObject({ order: { id: order.id }, created: false });
  await expect(acceptMarketplaceQuote(f.buyer.id, acceptance(pending.id), client)).rejects.toMatchObject({ status: 409 });
  expect(await tx.order.count({ where: { checkoutQuoteId: pending.id } })).toBe(0);
  // The scope withdrawal removes the current applicable selection for PHYSICAL,
  // so the history-aware basis guard refuses before it compares the recorded
  // generation. The withdrawn scope still cannot create a new order.
  await rejected(tx, () => tx.$executeRaw`INSERT INTO "Order" ("id", "userId", "origin", "checkoutQuoteId")
    VALUES (${randomUUID()}, ${f.buyer.id}, 'MARKETPLACE', ${pending.id})`, 'Scoped pricing selection is inconsistent for acceptance');
}));
it('rejects missing, legacy, or invalid declaration writes without weakening quote seals', async () => rehearsal(async tx => {
  const f = await declaredQuoteFixture(tx);
  await rejected(tx, () => f.insert(f.declaration, {}, 1), 'version 2 scoped pricing quote snapshot');
  await rejected(tx, () => f.insert(undefined), 'explicit quote inputs');
  await rejected(tx, () => f.insert(null), 'explicit quote inputs');
  await rejected(tx, () => f.insert({ ...f.declaration, formats: ['PHYSICAL', 'DIGITAL'] }), 'exact basket formats');
  await rejected(tx, () => f.insert({ ...f.declaration, pricingDependencies: {} }), 'composite or dependencies mismatch');
  const [first, second] = f.declaration.selections;
  await rejected(tx, () => f.insert({ ...f.declaration, selections: [{ ...first, generation: first.generation + 1 }, second] }), 'exact retained review events');
  await rejected(tx, () => f.insert(f.declaration, { chargePence: f.original.chargePence + 1 }), 'totals');
  await f.deactivatePhysical();
  await rejected(tx, () => f.insert(f.declaration), 'Scoped pricing declaration generation changed');
  expect(await tx.checkoutQuote.count({ where: { buyerId: f.buyer.id } })).toBe(1);
  expect(await readCheckoutQuote(tx, f.buyer.id, f.original.id)).toEqual(f.dto);
  const digitalInput = { ...f.input, basket: { version: 1, lines: [f.digital] }, shippingAddress: null };
  await expect(createCheckoutQuote(tx, f.buyer.id, f.input)).rejects.toThrow();
  await expect(createCheckoutQuote(tx, f.buyer.id, digitalInput)).resolves.toMatchObject({ shippingPence: 0, chargePence: 199 });
}));

it('canonicalizes duplicate lines and snapshots self-purchase exclusion without trusting caller ownership', async () => rehearsal(async tx => {
  const f = await setup(tx); enableForTest();
  const raw = { ...f.input, basket: { version: 1, lines: [f.digital, f.physical, f.digital, f.physical] } };
  const quote = await createCheckoutQuote(tx, f.author.id, raw);
  expect(quote.lines.map(line => line.quantity).sort()).toEqual([1, 6]);
  const stored = await tx.checkoutQuote.findUniqueOrThrow({ where: { id: quote.id } });
  const calculation = (stored.snapshot as unknown as { calculation: MarketplaceCalculation }).calculation;
  expect(calculation.lines.every(line => line.commissionEligibility === 'SELF_PURCHASE' && line.commissionPence === 0 && line.eligibleNetPence === 0)).toBe(true);
  await expect(createCheckoutQuote(tx, f.buyer.id, { ...f.input, buyerId: f.author.id })).rejects.toThrow();
}));

it('prices digital-only without shipping and refuses unsupported destinations or codes', async () => rehearsal(async tx => {
  const f = await setup(tx); enableForTest();
  const input = { ...f.input, basket: { version: 1, lines: [f.digital] }, shippingAddress: null };
  expect(await createCheckoutQuote(tx, f.buyer.id, input)).toMatchObject({ shippingPence: 0, chargePence: 199 });
  await expect(createCheckoutQuote(tx, f.buyer.id, { ...input, shippingAddress: f.input.shippingAddress })).rejects.toThrow('Digital-only');
  await expect(createCheckoutQuote(tx, f.buyer.id, { ...input, billingCountry: 'US' })).rejects.toMatchObject({ code: 'MANUAL_QUOTE_REQUIRED' });
  await expect(createCheckoutQuote(tx, f.buyer.id, { ...f.input, shippingAddress: { ...f.input.shippingAddress, postcode: 'ZZ1 1ZZ' } })).rejects.toMatchObject({ code: 'MANUAL_QUOTE_REQUIRED' });
  await expect(createCheckoutQuote(tx, f.buyer.id, { ...input, code: 'unknown' })).rejects.toMatchObject({ code: 'INVALID_CODE' });
}));

it('shortens a coded preview to promotion expiry and checks expiry after locking', async () => rehearsal(async tx => {
  const f = await setup(tx); enableForTest();
  const endsAt = new Date(Date.now() + 60000).toISOString();
  const coded = await pricing(tx, f.admin.id, syntheticMarketplacePricing(), 'QUOTETEST', endsAt);
  const quote = await createCheckoutQuote(tx, f.buyer.id, { ...f.input, code: ' quotetest ' });
  expect(quote.expiresAt).toBe(endsAt);
  expect((await tx.checkoutQuote.findUniqueOrThrow({ where: { id: quote.id } })).profileVersionId).toBe(coded.version.id);
  vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date(endsAt));
  await expect(validateCheckoutQuoteForAcceptance(tx, f.buyer.id, quote.id)).rejects.toThrow('expired');
  expect(await readCheckoutQuote(tx, f.buyer.id, quote.id)).toEqual(quote);
}));

it.each(['withdraw', 'suspend', 'category', 'metadata', 'pricing', 'control', 'expiry'] as const)('rejects unconsumed %s changes with safe fresh-review recovery and no economic writes', async change => rehearsal(async tx => {
  const f = await setup(tx); enableForTest(); await stageOrdersOnlyInsideRollback(tx);
  if (change === 'control') await releasedControl(tx, f.admin.id);
  const quote = await createCheckoutQuote(tx, f.buyer.id, f.input);
  const request = acceptance(quote.id);
  const saved = await tx.checkoutQuote.findUniqueOrThrow({ where: { id: quote.id } });
  if (change === 'withdraw') await withdrawListing(tx, f.author.id, f.listing.id, 1);
  if (change === 'suspend') await setPublicationSuspension(tx, f.admin.id, f.version.id, { expectedRevision: 0, suspended: true, reason: 'Synthetic hold' });
  if (change === 'category') await saveCategory(tx, f.admin.id, { slug: f.category.slug, name: f.category.name, enabled: false });
  if (change === 'metadata') await editListing(tx, f.author.id, f.listing.id, { ...f.metadata, expectedRevision: 1, title: 'New review required' });
  if (change === 'pricing') {
    const draft = structuredClone(f.selected.draft); draft.configuration.digital.basePence = 299;
    await savePricingDraft(tx, f.admin.id, { profileId: f.selected.profile.id, expectedRevision: 2, name: f.selected.profile.name, draft, reason: 'Synthetic new price' });
    const { version } = await publishPricingVersion(tx, f.admin.id, f.selected.profile.id, { expectedRevision: 3, approved: true, evidenceReference: 'Synthetic change' });
    await activateScopedPricingVersion(f.admin.id, f.selected.profile.id, { expectedRevision: 4, versionId: version.id, formats: ['DIGITAL', 'PHYSICAL'],
      expectedGenerations: { DIGITAL: 1, PHYSICAL: 1 },
      destinations: [{ billingCountry: 'GB', shippingCountry: 'GB', postcode: 'SW1A 1AA' }], reason: 'Synthetic new price',
      acknowledgeWarnings: true, acknowledgeManualQuotes: true, hardLimitOverrideReason: null }, f.selected.client);
  }
  if (change === 'control') await updateMarketplaceControls(tx, f.admin.id, { expectedRevision: 1, catalogEnabled: false, listingsEnabled: false,
    checkoutEnabled: false, productionEnabled: false, reason: 'Synthetic shutdown configuration' }, { commercialConfigurationApproved: false, storageRetentionVerified: false });
  if (change === 'expiry') { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date(Date.parse(quote.expiresAt))); }
  for (let retry = 0; retry < 2; retry++) {
    await expect(acceptMarketplaceQuote(f.buyer.id, request, transactionClient(tx))).rejects.toMatchObject({ status: 409, code: 'QUOTE_REVIEW_REQUIRED' });
  }
  expect(await tx.order.count({ where: { userId: f.buyer.id } })).toBe(0);
  expect(await tx.orderItem.count()).toBe(0);
  expect(await tx.paymentAttempt.count({ where: { order: { userId: f.buyer.id } } })).toBe(0);
  expect(await tx.downloadEntitlement.count()).toBe(0);
  expect(await tx.marketplaceSettlement.count()).toBe(0);
  expect(await tx.checkoutQuote.findUniqueOrThrow({ where: { id: quote.id } })).toEqual(saved);
  expect(await readCheckoutQuote(tx, f.buyer.id, quote.id)).toEqual(quote);
  if (change === 'expiry') vi.useRealTimers();
  if (['pricing', 'control', 'expiry'].includes(change)) {
    const fresh = await createCheckoutQuote(tx, f.buyer.id, f.input);
    const accepted = await acceptMarketplaceQuote(f.buyer.id, { ...request, quoteId: fresh.id }, transactionClient(tx));
    expect(accepted.created).toBe(true);
    expect(accepted.order.checkoutQuoteId).toBe(fresh.id);
    expect(await tx.order.count({ where: { userId: f.buyer.id } })).toBe(1);
    expect(await tx.paymentAttempt.count({ where: { orderId: accepted.order.id } })).toBe(0);
  }
}));

it('keeps an unchanged digital quote acceptable across a production-only control change and a shipping-only repricing', async () => rehearsal(async tx => {
  const f = await setup(tx); enableForTest();
  await releasedControl(tx, f.admin.id);
  const digitalInput = { ...f.input, basket: { version: 1, lines: [f.digital] }, shippingAddress: null };
  const quote = await createCheckoutQuote(tx, f.buyer.id, digitalInput);
  expect((await tx.checkoutQuote.findUniqueOrThrow({ where: { id: quote.id } })).snapshot)
    .toMatchObject({ controlDependencies: { checkoutEnabled: true, productionEnabled: null } });
  // Production authority never gates a digital-only basket.
  await updateMarketplaceControls(tx, f.admin.id, { expectedRevision: 1, catalogEnabled: true, listingsEnabled: true,
    checkoutEnabled: true, productionEnabled: false, reason: 'Synthetic production-only withdrawal' },
    { commercialConfigurationApproved: false, storageRetentionVerified: false });
  // Shipping alone is not a digital economic dependency.
  const draft = structuredClone(f.selected.draft); draft.configuration.shipping.packagingCostPence = 25;
  await savePricingDraft(tx, f.admin.id, { profileId: f.selected.profile.id, expectedRevision: 2, name: f.selected.profile.name, draft, reason: 'Synthetic shipping-only repricing' });
  const { version } = await publishPricingVersion(tx, f.admin.id, f.selected.profile.id, { expectedRevision: 3, approved: true, evidenceReference: 'Synthetic shipping-only change' });
  await activateScopedPricingVersion(f.admin.id, f.selected.profile.id, { expectedRevision: 4, versionId: version.id, formats: ['PHYSICAL'],
    expectedGenerations: { PHYSICAL: 1 }, destinations: [{ billingCountry: 'GB', shippingCountry: 'GB', postcode: 'SW1A 1AA' }],
    reason: 'Synthetic shipping-only activation', acknowledgeWarnings: true, acknowledgeManualQuotes: true, hardLimitOverrideReason: null }, f.selected.client);
  expect((await validateCheckoutQuoteForAcceptance(tx, f.buyer.id, quote.id)).quote.id).toBe(quote.id);
  expect(await readCheckoutQuote(tx, f.buyer.id, quote.id)).toEqual(quote);
}));

it('invalidates a mixed basket when the production authority it depends on is withdrawn', async () => rehearsal(async tx => {
  const f = await setup(tx); enableForTest();
  await releasedControl(tx, f.admin.id);
  const quote = await createCheckoutQuote(tx, f.buyer.id, f.input);
  expect((await tx.checkoutQuote.findUniqueOrThrow({ where: { id: quote.id } })).snapshot)
    .toMatchObject({ controlDependencies: { checkoutEnabled: true, productionEnabled: true } });
  await updateMarketplaceControls(tx, f.admin.id, { expectedRevision: 1, catalogEnabled: true, listingsEnabled: true,
    checkoutEnabled: true, productionEnabled: false, reason: 'Synthetic production-only withdrawal' },
    { commercialConfigurationApproved: false, storageRetentionVerified: false });
  await expect(validateCheckoutQuoteForAcceptance(tx, f.buyer.id, quote.id)).rejects.toMatchObject({ code: 'QUOTE_REVIEW_REQUIRED' });
}));

it('keeps actual quote hard limits even after an administrator overrides activation scenarios', async () => rehearsal(async tx => {
  const config = syntheticMarketplacePricing(); config.profitability.hard.contributionPence = 999999;
  const f = await setup(tx, config); enableForTest();
  await expect(createCheckoutQuote(tx, f.buyer.id, f.input)).rejects.toMatchObject({ code: 'PROFITABILITY_LIMIT' });
  expect(await tx.checkoutQuote.count()).toBe(0);
}));

it('rejects snapshot mutation, removal, malformed totals and forged edition/commission facts in PostgreSQL', async () => rehearsal(async tx => {
  const f = await setup(tx); enableForTest();
  const quote = await createCheckoutQuote(tx, f.buyer.id, f.input);
  const original = await tx.checkoutQuote.findUniqueOrThrow({ where: { id: quote.id } });
  await rejected(tx, () => tx.checkoutQuote.update({ where: { id: quote.id }, data: { chargePence: 1 } }), 'append-only');
  await rejected(tx, () => tx.checkoutQuote.delete({ where: { id: quote.id } }), 'append-only');
  const copy = { ...original, id: randomUUID(), input: json(original.input), snapshot: json(original.snapshot) };
  await rejected(tx, () => tx.checkoutQuote.create({ data: { ...copy, chargePence: original.chargePence + 1 } }), 'totals');
  await rejected(tx, () => tx.checkoutQuote.create({ data: { ...copy, snapshot: {} } }), 'snapshot');
  await rejected(tx, () => tx.checkoutQuote.create({ data: { ...copy, buyerId: f.author.id } }), 'actual buyer');
  const snapshot = JSON.parse(JSON.stringify(original.snapshot));
  snapshot.products[0].versionId = 'forged-edition';
  await rejected(tx, () => tx.checkoutQuote.create({ data: { ...copy, snapshot } }), 'reviewed edition');
  await rejected(tx, () => tx.checkoutQuote.create({ data: { ...copy, expiresAt: new Date(original.expiresAt.getTime() + 1) } }), 'CheckoutQuote_expiry');
  expect(await tx.checkoutQuote.count()).toBe(1);
}));

it('keeps marketplace order creation blocked by the database even after a valid preview', async () => rehearsal(async tx => {
  const f = await setup(tx); enableForTest();
  const quote = await createCheckoutQuote(tx, f.buyer.id, f.input);
  const before = await tx.order.count();
  await rejected(tx, () => acceptMarketplaceQuote(f.buyer.id, acceptance(quote.id), transactionClient(tx)), 'Order_marketplace_not_yet_enabled');
  expect(await tx.order.count()).toBe(before);
  expect(await tx.orderItem.count()).toBe(0);
}));

it('atomically freezes mixed native GBP orders, exact items, authors, and personal license', async () => rehearsal(async tx => {
  const f = await setup(tx); enableForTest(); await stageOrdersOnlyInsideRollback(tx);
  const quote = await createCheckoutQuote(tx, f.buyer.id, f.input);
  const { order, created } = await acceptMarketplaceQuote(f.buyer.id, acceptance(quote.id), transactionClient(tx));
  expect(created).toBe(true);
  expect(order).toMatchObject({ origin: 'MARKETPLACE', checkoutQuoteId: quote.id, currency: 'GBP', expectedMinorAmount: 1039,
    fxRate: null, totalHuf: null, submissionId: null, quantity: null, vaultAddOn: false, vaultFeeHuf: null,
    status: 'PENDING_PAYMENT', paymentState: 'UNPAID', billingCountry: 'GB', licenseSnapshot: PERSONAL_USE_LICENSE });
  expect(order.itemsSealedAt).toBeInstanceOf(Date);
  expect(order.shippingSnapshot).toMatchObject({ name: 'Synthetic Reader', country: 'GB', postcode: 'SW1A1AA' });
  const items = await tx.orderItem.findMany({ where: { orderId: order.id }, orderBy: { format: 'asc' } });
  expect(items).toHaveLength(2);
  expect(items.every(item => item.authorId === f.author.id && item.versionId === f.version.id && item.printArtifactId)).toBe(true);
  expect(items.reduce((total, item) => total + item.grossPence, 300)).toBe(1039);
  expect(await tx.paymentAttempt.count({ where: { orderId: order.id } })).toBe(0);
  expect(await tx.vaultEntry.count({ where: { orderId: order.id } })).toBe(0);
}));

it('pins a self-purchased digital license with no shipping or eligible commission', async () => rehearsal(async tx => {
  const f = await setup(tx); enableForTest(); await stageOrdersOnlyInsideRollback(tx);
  const quote = await createCheckoutQuote(tx, f.author.id, { ...f.input, basket: { version: 1, lines: [f.digital] }, shippingAddress: null });
  const { order } = await acceptMarketplaceQuote(f.author.id, acceptance(quote.id), transactionClient(tx));
  expect(order).toMatchObject({ shippingSnapshot: null, recipientName: null, expectedMinorAmount: 199, fxRate: null });
  const item = await tx.orderItem.findFirstOrThrow({ where: { orderId: order.id } });
  expect(item).toMatchObject({ format: 'DIGITAL', quantity: 1, eligibleNetPence: 0, commissionPence: 0 });
  expect(item.pricingSnapshot).toMatchObject({ commissionEligibility: 'SELF_PURCHASE' });
}));

it.each([false, true])('reads sealed sold editions after withdrawal without leaking costs (digital-only: %s)', async digitalOnly => rehearsal(async tx => {
  const f = await setup(tx); enableForTest(); await stageOrdersOnlyInsideRollback(tx);
  const input = digitalOnly ? { ...f.input, basket: { version: 1, lines: [f.digital] }, shippingAddress: null } : f.input;
  const quote = await createCheckoutQuote(tx, f.buyer.id, input);
  const { order } = await acceptMarketplaceQuote(f.buyer.id, acceptance(quote.id), transactionClient(tx));
  const read = () => tx.order.findUniqueOrThrow({ where: { id: order.id }, include: { items: true,
    user: { select: { id: true, email: true, name: true } }, submission: { select: { title: true } } } });
  const view = customerOrderView(await read());
  expect(view).toMatchObject({ origin: 'MARKETPLACE', currency: 'GBP', expectedMinorAmount: digitalOnly ? 199 : 1039,
    physicalCopies: digitalOnly ? 0 : 3, digitalLicenses: 1, shippingPence: digitalOnly ? 0 : 300 });
  for (const secret of ['configuration', 'commission', 'productionPence', 'costs', 'authorId', 'artifacts', 'storageKey', 'sha256', f.buyer.email]) {
    expect(JSON.stringify(view)).not.toContain(secret);
  }
  await withdrawListing(tx, f.author.id, f.listing.id, 1);
  await retireQuotePricing(tx, f.admin.id, f.selected.profile.id, 'Synthetic reader retention');
  vi.restoreAllMocks();
  expect(customerOrderView(await read())).toEqual(view);
  expect(adminOrderView(await read())).toMatchObject({ user: { id: f.buyer.id, email: f.buyer.email } });
  expect(await tx.paymentAttempt.count({ where: { orderId: order.id } })).toBe(0);
  expect(await tx.vaultEntry.count({ where: { orderId: order.id } })).toBe(0);
}));

it('replays an accepted buyer request after preview expiry without revalidating withdrawn listings or release gates', async () => rehearsal(async tx => {
  const f = await setup(tx); enableForTest(); await stageOrdersOnlyInsideRollback(tx);
  const quote = await createCheckoutQuote(tx, f.buyer.id, f.input); const request = acceptance(quote.id);
  const first = await acceptMarketplaceQuote(f.buyer.id, request, transactionClient(tx));
  await withdrawListing(tx, f.author.id, f.listing.id, 1);
  vi.restoreAllMocks();
  vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date(Date.parse(quote.expiresAt) + 1));
  expect(await acceptMarketplaceQuote(f.buyer.id, request, transactionClient(tx))).toEqual({ order: first.order, created: false });
  await expect(acceptMarketplaceQuote(f.buyer.id, { ...request, quoteId: 'different-quote' }, transactionClient(tx)))
    .rejects.toMatchObject({ code: 'REQUEST_KEY_CONFLICT' });
  expect(await tx.order.count({ where: { checkoutQuoteId: quote.id } })).toBe(1);
}));

it.each(['withdraw', 'expiry'] as const)('retains consumed-quote recovery during %s instead of issuing a fresh-review code', async change => rehearsal(async tx => {
  const f = await setup(tx); enableForTest(); await stageOrdersOnlyInsideRollback(tx);
  const quote = await createCheckoutQuote(tx, f.buyer.id, f.input); const request = acceptance(quote.id);
  const first = await acceptMarketplaceQuote(f.buyer.id, request, transactionClient(tx));
  if (change === 'withdraw') await withdrawListing(tx, f.author.id, f.listing.id, 1);
  else { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date(Date.parse(quote.expiresAt))); }
  const error = await acceptMarketplaceQuote(f.buyer.id, acceptance(quote.id), transactionClient(tx)).catch((cause: unknown) => cause);
  expect(error).toMatchObject({ status: 409, message: 'This quote already has an order. Open your original order.' });
  expect(error).not.toHaveProperty('code', 'QUOTE_REVIEW_REQUIRED');
  expect(await acceptMarketplaceQuote(f.buyer.id, request, transactionClient(tx))).toEqual({ order: first.order, created: false });
  expect(await tx.order.count({ where: { checkoutQuoteId: quote.id } })).toBe(1);
  expect(await tx.paymentAttempt.count({ where: { orderId: first.order.id } })).toBe(0);
}));

it('does not let another buyer accept a quote or consume one twice with different keys', async () => rehearsal(async tx => {
  const f = await setup(tx); enableForTest(); await stageOrdersOnlyInsideRollback(tx);
  const quote = await createCheckoutQuote(tx, f.buyer.id, f.input);
  await expect(acceptMarketplaceQuote(f.author.id, acceptance(quote.id), transactionClient(tx))).rejects.toMatchObject({ status: 404 });
  await acceptMarketplaceQuote(f.buyer.id, acceptance(quote.id), transactionClient(tx));
  await expect(acceptMarketplaceQuote(f.buyer.id, acceptance(quote.id), transactionClient(tx))).rejects.toMatchObject({ status: 409 });
}));

it('protects all authoritative accepted header fields and prevents late item additions, edits, or deletion', async () => rehearsal(async tx => {
  const f = await setup(tx); enableForTest(); await stageOrdersOnlyInsideRollback(tx);
  const quote = await createCheckoutQuote(tx, f.buyer.id, f.input);
  const { order } = await acceptMarketplaceQuote(f.buyer.id, acceptance(quote.id), transactionClient(tx));
  for (const data of [{ billingCountry: 'US' }, { shippingSnapshot: Prisma.DbNull }, { licenseSnapshot: {} },
    { checkoutQuoteId: null }, { itemsSealedAt: null }]) {
    await rejected(tx, () => tx.order.update({ where: { id: order.id }, data }), 'immutable');
  }
  await rejected(tx, () => tx.order.update({ where: { id: order.id }, data: { expectedMinorAmount: 1 } }), 'immutable');
  await rejected(tx, () => tx.order.delete({ where: { id: order.id } }), 'retained');
  const item = await tx.orderItem.findFirstOrThrow({ where: { orderId: order.id } });
  await rejected(tx, () => tx.orderItem.update({ where: { id: item.id }, data: { quantity: 8 } }), 'append-only');
  await rejected(tx, () => tx.orderItem.delete({ where: { id: item.id } }), 'append-only');
  await rejected(tx, () => tx.orderItem.create({ data: { ...item, id: randomUUID(), pricingSnapshot: json(item.pricingSnapshot), productSnapshot: json(item.productSnapshot) } }), 'unsealed');
}));

it.each(['author', 'quantity', 'artifact', 'pricing'] as const)('rejects a forged %s before sealing and rolls back the header', async field => rehearsal(async tx => {
  const f = await setup(tx); enableForTest(); await stageOrdersOnlyInsideRollback(tx);
  const quote = await createCheckoutQuote(tx, f.buyer.id, f.input);
  const originalInsert = tx.orderItem.createMany.bind(tx.orderItem);
  const insert = vi.spyOn(tx.orderItem, 'createMany').mockImplementationOnce(args => {
    const first = (Array.isArray(args!.data) ? args!.data[0] : args!.data) as Prisma.OrderItemCreateManyInput;
    return originalInsert({ data: { ...first,
      ...(field === 'author' ? { authorId: f.buyer.id } : {}),
      ...(field === 'quantity' ? { quantity: first.quantity + 1 } : {}),
      ...(field === 'artifact' ? { printArtifactId: 'another-file' } : {}),
      ...(field === 'pricing' ? { pricingSnapshot: {} } : {}),
    } });
  });
  await rejected(tx, () => acceptMarketplaceQuote(f.buyer.id, acceptance(quote.id), transactionClient(tx)), 'exactly match');
  insert.mockRestore();
  expect(await tx.order.count({ where: { checkoutQuoteId: quote.id } })).toBe(0);
}));

it('rejects an incomplete sealed order at the deferred commit boundary and rolls back its quote consumption', async () => rehearsal(async tx => {
  const f = await setup(tx); enableForTest(); await stageOrdersOnlyInsideRollback(tx);
  const quote = await createCheckoutQuote(tx, f.buyer.id, f.input);
  const insert = vi.spyOn(tx.orderItem, 'createMany').mockResolvedValueOnce({ count: 0 });
  await rejected(tx, async () => {
    await acceptMarketplaceQuote(f.buyer.id, acceptance(quote.id), transactionClient(tx));
    await tx.$executeRawUnsafe('SET CONSTRAINTS ALL IMMEDIATE');
  }, 'complete sealed item total');
  insert.mockRestore();
  expect(await tx.order.count({ where: { checkoutQuoteId: quote.id } })).toBe(0);
  expect(await tx.orderItem.count()).toBe(0);
  await expect(acceptMarketplaceQuote(f.buyer.id, acceptance(quote.id), transactionClient(tx))).resolves.toMatchObject({ created: true });
}));

const manualPayment = { source: 'admin' as const, update: { status: 'PAID' as const,
  manualSettlement: { method: 'BANK_TRANSFER' as const, reference: 'Synthetic settlement receipt', confirmed: true as const } } };
async function settlementFixture(tx: Prisma.TransactionClient, mode: 'mixed' | 'digital' | 'physical' = 'mixed', self = false) {
  const f = await setup(tx); enableForTest(); await stageOrdersOnlyInsideRollback(tx);
  const buyerId = self ? f.author.id : f.buyer.id;
  const input = { ...f.input, basket: { version: 1, lines: mode === 'mixed' ? [f.digital, f.physical] : [mode === 'digital' ? f.digital : f.physical] },
    shippingAddress: mode === 'digital' ? null : f.input.shippingAddress };
  const quote = await createCheckoutQuote(tx, buyerId, input);
  const { order } = await acceptMarketplaceQuote(buyerId, acceptance(quote.id), transactionClient(tx));
  return { ...f, order, command: { ...manualPayment, operatorId: f.admin.id } };
}
async function settlementState(tx: Prisma.TransactionClient, orderId: string) {
  return tx.order.findUniqueOrThrow({ where: { id: orderId }, include: { marketplaceSettlement: { include: {
    entitlements: true, fulfillmentJob: { include: { items: true } }, commissionEntries: { orderBy: { orderItemId: 'asc' } } } }, vaultEntries: true } });
}
async function canonicalFixture(tx: Prisma.TransactionClient, orderId: string, changes: Partial<CanonicalPaymentProof> = {}, legacy = false) {
  const order = await tx.order.findUniqueOrThrow({ where: { id: orderId } });
  const id = randomUUID(); const sessionId = `cs_synthetic_${id}`; const intentId = `pi_synthetic_${id}`;
  const proof: CanonicalPaymentProof = { attemptId: id, sessionId, paymentIntentId: intentId, expectedAccountId: 'acct_synthetic', accountId: 'acct_synthetic',
    expectedLivemode: false, livemode: false, expectedMinorAmount: order.expectedMinorAmount!, amountMinor: order.expectedMinorAmount!,
    currency: 'GBP', status: 'SUCCEEDED', receivedMinor: order.expectedMinorAmount!, refunds: [], disputes: [], reviewReasons: [], ...changes };
  const request = buildMarketplaceCheckoutRequest({ orderId, attemptId: id, amountMinor: order.expectedMinorAmount!, idempotencyKey: id });
  await tx.paymentAttempt.create({ data: { id, orderId, sequence: 1, idempotencyKey: id, sessionId, paymentIntentId: intentId,
    providerAccountId: 'acct_synthetic', livemode: false, currency: 'GBP', expectedMinorAmount: order.expectedMinorAmount!,
    providerRequest: legacy ? { origin: 'LEGACY_STRIPE_SESSION' } : json(request), status: proof.status, providerSnapshot: json(proof) } });
  const projection = projectPayment({ expectedMinorAmount: order.expectedMinorAmount, currency: 'GBP', fulfillment: order.status, hasManualSettlement: false }, [proof]);
  await tx.order.update({ where: { id: orderId }, data: { stripeSessionId: sessionId, paymentState: projection.state, paymentHold: projection.hold,
    paymentSummary: json(projection.summary), paymentRevision: { increment: 1 } } });
  return { proof, projection };
}

async function publishFinanceProof(tx: Prisma.TransactionClient, orderId: string, proof: CanonicalPaymentProof) {
  const order = await tx.order.findUniqueOrThrow({ where: { id: orderId } });
  await tx.paymentAttempt.update({ where: { id: proof.attemptId }, data: { providerSnapshot: json(proof), status: proof.status } });
  const projection = projectPayment({ expectedMinorAmount: order.expectedMinorAmount, currency: 'GBP', fulfillment: order.status, hasManualSettlement: false }, [proof]);
  await tx.order.update({ where: { id: orderId }, data: { paymentState: projection.state, paymentHold: projection.hold,
    paymentSummary: json(projection.summary), paymentRevision: { increment: 1 } } });
  return projection;
}
async function stripeFinanceFixture(tx: Prisma.TransactionClient) {
  const f = await settlementFixture(tx, 'digital');
  const { proof } = await canonicalFixture(tx, f.order.id);
  expect(await applyOrderLifecycle(tx, f.order.id, { source: 'stripe' })).toMatchObject({ ok: true, settled: true });
  const item = await tx.orderItem.findFirstOrThrow({ where: { orderId: f.order.id } });
  const reservation = await reserveMarketplaceRefund(tx, f.admin.id, f.order.id, refundInput(item.id, 1));
  return { ...f, proof, item, refund: reservation.refund };
}
function financeClient(tx: Prisma.TransactionClient) {
  return { ...tx, $transaction: (work: (value: Prisma.TransactionClient) => Promise<unknown>) => work(tx) } as unknown as typeof db;
}
function mockRefundProvider(f: Awaited<ReturnType<typeof stripeFinanceFixture>>) {
  vi.stubEnv('MARKETPLACE_STRIPE_ACCOUNT_ID', 'acct_synthetic'); vi.stubEnv('MARKETPLACE_STRIPE_MODE', 'test');
  const account = vi.spyOn(stripeService, 'retrieveStripeAccountContext').mockResolvedValue({ accountId: 'acct_synthetic', livemode: false });
  const discover = vi.spyOn(refundProvider, 'discoverMarketplaceProviderRefund').mockResolvedValue(null);
  const observed = { ...(f.refund.providerRequest as unknown as refundProvider.MarketplaceRefundProviderRequest), id: `re_${randomUUID()}`, status: 'succeeded' };
  const create = vi.spyOn(refundProvider, 'createMarketplaceProviderRefund').mockResolvedValue(observed);
  return { account, discover, observed, create };
}
it('stages a frozen refund dispatch before provider mutation and replays its observed identity without financial postings', async () => rehearsal(async tx => {
  const f = await stripeFinanceFixture(tx), provider = mockRefundProvider(f), client = financeClient(tx);
  provider.create.mockImplementation(async (request, key) => {
    const dispatch = await tx.refundDispatch.findUniqueOrThrow({ where: { refundId: f.refund.id } });
    expect(key).toBe(dispatch.idempotencyKey); expect(request).toEqual(f.refund.providerRequest);
    return provider.observed;
  });
  const result = await issueMarketplaceRefund(f.refund.id, f.admin.id, client);
  expect(result).toMatchObject({ providerRefundId: provider.observed.id, status: 'RECONCILE' });
  expect(await issueMarketplaceRefund(f.refund.id, f.admin.id, client)).toEqual(result);
  expect(provider.create).toHaveBeenCalledTimes(1); expect(provider.account).toHaveBeenCalledTimes(1);
  expect(await tx.refundResolution.findUnique({ where: { refundId: f.refund.id } })).toBeNull();
  expect(await tx.commissionEntry.count({ where: { orderId: f.order.id, kind: 'REVERSAL' } })).toBe(0);
  const dispatch = await tx.refundDispatch.findUniqueOrThrow({ where: { refundId: f.refund.id } });
  await rejected(tx, () => tx.refundDispatch.update({ where: { id: dispatch.id }, data: { idempotencyKey: 'different' } }), 'append-only');
  const fact = { id: provider.observed.id, chargeId: 'ch_synthetic', amountMinor: 1, currency: 'GBP', status: 'succeeded' };
  await publishFinanceProof(tx, f.order.id, { ...f.proof, refunds: [fact] });
  await resolveMarketplaceRefund(tx, f.admin.id, f.refund.id, { source: 'STRIPE', providerRefundId: fact.id });
  expect((await issueMarketplaceRefund(f.refund.id, f.admin.id, client)).status).toBe('RESOLVED');
}));
it('leaves no recovery marker when initial read-only discovery fails', async () => rehearsal(async tx => {
  const f = await stripeFinanceFixture(tx), provider = mockRefundProvider(f), client = financeClient(tx);
  provider.discover.mockRejectedValueOnce(new Error('Synthetic discovery outage'));
  await expect(issueMarketplaceRefund(f.refund.id, f.admin.id, client)).rejects.toThrow('discovery outage');
  expect(await tx.refundDispatch.count({ where: { refundId: f.refund.id } })).toBe(0);
  vi.useFakeTimers(); vi.setSystemTime(Date.now() + REFUND_RECOVERY_WINDOW_MS);
  expect((await issueMarketplaceRefund(f.refund.id, f.admin.id, client)).providerRefundId).toBe(provider.observed.id);
  expect(provider.create).toHaveBeenCalledTimes(1);
}));
it('keeps uncertain refunds reserved and recovers the same request before any repeat create', async () => rehearsal(async tx => {
  const f = await stripeFinanceFixture(tx), provider = mockRefundProvider(f), client = financeClient(tx);
  provider.create.mockRejectedValueOnce(new Error('Synthetic response lost'));
  await expect(issueMarketplaceRefund(f.refund.id, f.admin.id, client)).rejects.toThrow('response lost');
  const before = await tx.refundDispatch.findUniqueOrThrow({ where: { refundId: f.refund.id }, include: { observations: true } });
  expect(before.observations).toMatchObject([{ outcome: 'PROVIDER_OUTCOME_UNKNOWN' }]);
  await expect(reserveMarketplaceRefund(tx, f.admin.id, f.order.id, refundInput(f.item.id, 1))).rejects.toThrow('unresolved');
  provider.discover.mockResolvedValue(provider.observed);
  expect((await issueMarketplaceRefund(f.refund.id, f.admin.id, client)).providerRefundId).toBe(provider.observed.id);
  expect(provider.create).toHaveBeenCalledTimes(1);
  expect((await tx.refundDispatch.findUniqueOrThrow({ where: { refundId: f.refund.id } })).id).toBe(before.id);
}));
it('retries only the exact dispatch key within its bounded recovery window', async () => rehearsal(async tx => {
  const f = await stripeFinanceFixture(tx), provider = mockRefundProvider(f), client = financeClient(tx);
  provider.create.mockRejectedValueOnce(new Error('Synthetic response lost'));
  await expect(issueMarketplaceRefund(f.refund.id, f.admin.id, client)).rejects.toThrow('response lost');
  await issueMarketplaceRefund(f.refund.id, f.admin.id, client);
  expect(provider.create.mock.calls[1]).toEqual(provider.create.mock.calls[0]);
}));
it('never reissues an expired ambiguous dispatch but still recovers a discovered refund identity', async () => rehearsal(async tx => {
  const f = await stripeFinanceFixture(tx), provider = mockRefundProvider(f), client = financeClient(tx);
  provider.create.mockRejectedValueOnce(new Error('Synthetic response lost'));
  await expect(issueMarketplaceRefund(f.refund.id, f.admin.id, client)).rejects.toThrow('response lost');
  const dispatch = await tx.refundDispatch.findUniqueOrThrow({ where: { refundId: f.refund.id } });
  vi.useFakeTimers(); vi.setSystemTime(dispatch.createdAt.getTime() + REFUND_RECOVERY_WINDOW_MS);
  await expect(issueMarketplaceRefund(f.refund.id, f.admin.id, client)).rejects.toThrow('window expired');
  expect(provider.create).toHaveBeenCalledTimes(1);
  provider.discover.mockResolvedValue(provider.observed);
  expect((await issueMarketplaceRefund(f.refund.id, f.admin.id, client)).providerRefundId).toBe(provider.observed.id);
}));
it.each(['lookup', 'account', 'mode'] as const)('keeps %s failures unstarted and does not call refund mutations', async failure => rehearsal(async tx => {
  const f = await stripeFinanceFixture(tx), provider = mockRefundProvider(f);
  if (failure === 'lookup') provider.account.mockRejectedValue(new Error('Synthetic lookup failed'));
  else provider.account.mockResolvedValue({ accountId: failure === 'account' ? 'acct_other' : 'acct_synthetic', livemode: failure === 'mode' });
  await expect(issueMarketplaceRefund(f.refund.id, f.admin.id, financeClient(tx))).rejects.toThrow();
  expect(await tx.refundDispatch.count({ where: { refundId: f.refund.id } })).toBe(0);
  expect(provider.create).not.toHaveBeenCalled(); expect(provider.discover).not.toHaveBeenCalled();
}));
it('rechecks current holds after provider discovery and retains observed identity after a later hold', async () => rehearsal(async tx => {
  const f = await stripeFinanceFixture(tx), provider = mockRefundProvider(f), client = financeClient(tx);
  provider.create.mockRejectedValueOnce(new Error('Synthetic response lost'));
  await expect(issueMarketplaceRefund(f.refund.id, f.admin.id, client)).rejects.toThrow('response lost');
  provider.discover.mockImplementationOnce(async () => { await tx.order.update({ where: { id: f.order.id }, data: { paymentHold: true } }); return null; });
  await expect(issueMarketplaceRefund(f.refund.id, f.admin.id, client)).rejects.toThrow('payment hold');
  expect(provider.create).toHaveBeenCalledTimes(1);
  provider.discover.mockResolvedValue(provider.observed);
  // Lookup-only recovery is allowed under holds; it cannot authorize new money.
  expect((await issueMarketplaceRefund(f.refund.id, f.admin.id, client)).providerRefundId).toBe(provider.observed.id);
}));
it('refuses to bind a dispatch receipt to a different canonical dashboard refund', async () => rehearsal(async tx => {
  const f = await stripeFinanceFixture(tx); mockRefundProvider(f);
  await issueMarketplaceRefund(f.refund.id, f.admin.id, financeClient(tx));
  const id = `re_other_${randomUUID()}`;
  const projection = await publishFinanceProof(tx, f.order.id, { ...f.proof, refunds: [{ id, chargeId: 'ch_synthetic', amountMinor: 1, currency: 'GBP', status: 'succeeded' }] });
  await rejected(tx, () => tx.refundResolution.create({ data: { refundId: f.refund.id, operatorId: f.admin.id, providerRefundId: id,
    status: 'SUCCEEDED', evidence: json({ proof: projection.summary.proofs[0], refund: projection.summary.proofs[0].refunds[0] }) } }), 'issued provider identity');
}));
it('checks real administrator role before dispatch and recovery even during sales shutdown', async () => rehearsal(async tx => {
  const f = await stripeFinanceFixture(tx), provider = mockRefundProvider(f);
  await tx.user.update({ where: { id: f.admin.id }, data: { role: 'USER' } });
  await expect(issueMarketplaceRefund(f.refund.id, f.admin.id, financeClient(tx))).rejects.toThrow('administrator');
  expect(provider.account).not.toHaveBeenCalled(); expect(provider.create).not.toHaveBeenCalled();
}));

it.each(['succeeded', 'failed', 'canceled'] as const)('resolves canonical Stripe %s with optional proof normalization and exact replay', async status => rehearsal(async tx => {
  const f = await stripeFinanceFixture(tx);
  const fact = { id: `re_${randomUUID()}`, chargeId: 'ch_synthetic', amountMinor: f.refund.amountPence, currency: 'GBP', status };
  expect(f.proof.unmatchedSessionIds).toBeUndefined();
  await publishFinanceProof(tx, f.order.id, { ...f.proof, refunds: [fact] });
  const input = { source: 'STRIPE', providerRefundId: fact.id };
  const resolved = await resolveMarketplaceRefund(tx, f.admin.id, f.refund.id, input);
  expect(resolved.resolution.status).toBe(status === 'succeeded' ? 'SUCCEEDED' : 'FAILED');
  expect(await resolveMarketplaceRefund(tx, f.admin.id, f.refund.id, input)).toEqual({ resolution: resolved.resolution, created: false });
  expect(await tx.commissionEntry.count({ where: { orderId: f.order.id, kind: 'REVERSAL' } })).toBe(status === 'succeeded' ? 1 : 0);
}));
// Synthetic persisted review for rollback-only eligibility probes. The owned
// scratch scenario below exercises the actual fresh-fetch hold-release service.
async function reviewFinanceProof(tx: Prisma.TransactionClient, operatorId: string, orderId: string, proof: CanonicalPaymentProof) {
  const projection = await publishFinanceProof(tx, orderId, proof);
  const data = { operatorId, fingerprint: projection.summary.fingerprint, explanation: 'Synthetic explicit financial review only' };
  const latest = await tx.paymentEvent.findFirst({ where: { orderId, source: 'ADMIN_REVIEW' }, orderBy: { createdAt: 'desc' } });
  const createdAt = new Date(Math.max(Date.now(), (latest?.createdAt.getTime() ?? 0) + 1));
  await tx.paymentEvent.create({ data: { providerEventId: `review:${randomUUID()}`, orderId, source: 'ADMIN_REVIEW', createdAt,
    type: 'fulfillment.hold_released', status: 'PROCESSED', processedAt: createdAt, data, dataDigest: createHash('sha256').update(JSON.stringify(data)).digest('hex') } });
  await tx.order.update({ where: { id: orderId }, data: { paymentHold: false, paymentRevision: { increment: 1 } } });
  return projection;
}
async function financeEligibility(tx: Prisma.TransactionClient, orderId: string) {
  return (await tx.$queryRaw<{ clean: boolean }[]>`SELECT "marketplace_finance_payment_clean"(${orderId}) AS clean`)[0].clean;
}
it.each(['succeeded', 'failed', 'canceled'] as const)('restores allocated Stripe %s access and original-term payable balance after reconciliation', async status => rehearsal(async tx => {
  const f = await stripeFinanceFixture(tx);
  const grant = await tx.downloadEntitlement.findUniqueOrThrow({ where: { orderItemId: f.item.id } });
  const purchase = async () => (await findPurchasedEdition(f.buyer.id, grant.id, tx))!;
  const original = await tx.marketplaceSettlement.findUniqueOrThrow({ where: { orderId: f.order.id } });
  const fact = { id: `re_${randomUUID()}`, chargeId: 'ch_synthetic', amountMinor: 1, currency: 'GBP', status };
  const proof: CanonicalPaymentProof = { ...f.proof, refunds: [fact] };
  await publishFinanceProof(tx, f.order.id, proof);
  expect(purchasedEditionView(await purchase(), f.buyer.id).access).toBe('PAYMENT_HOLD');
  await resolveMarketplaceRefund(tx, f.admin.id, f.refund.id, { source: 'STRIPE', providerRefundId: fact.id });
  await tx.order.update({ where: { id: f.order.id }, data: { paymentHold: false } });
  if (status !== 'canceled') {
    expect(purchasedEditionView(await purchase(), f.buyer.id).access).toBe('PAYMENT_HOLD');
    expect(await financeEligibility(tx, f.order.id)).toBe(false);
  }
  await reviewFinanceProof(tx, f.admin.id, f.order.id, proof);
  expect(purchasedEditionView(await purchase(), f.buyer.id).access).toBe('AVAILABLE');
  expect(await financeEligibility(tx, f.order.id)).toBe(true);
  expect((await tx.marketplaceSettlement.findUniqueOrThrow({ where: { orderId: f.order.id } }))).toEqual(original);
  const policy = await recordCommissionPolicy(tx, f.admin.id, { digitalHoldDays: 0, physicalHoldDays: 0, evidenceReference: 'Explicit synthetic allocation policy' });
  const release = (await releaseDigitalCommission(tx, f.admin.id, f.item.id, policy.id)).release;
  expect(release.amountPence + release.reversedPence).toBe(BigInt(f.item.commissionPence));
  const payout = (await reserveAuthorPayout(tx, f.admin.id, f.author.id, { requestKey: randomUUID(), amountPence: '1' })).payout;
  expect(payout.allocations[0].releaseId).toBe(release.id);
  await resolveAuthorPayout(tx, f.admin.id, payout.id, { confirmed: true, status: 'NOT_PAID', externalReference: randomUUID(),
    explanation: 'Synthetic explicit reconciliation proves no transfer', paidAt: null });
  // Later cancellation uses the original remaining balance; it never reprices.
  const full = (await reserveMarketplaceRefund(tx, f.admin.id, f.order.id, refundInput(f.item.id, f.item.grossPence - (status === 'succeeded' ? 1 : 0), 1))).refund;
  const fullFact = { ...fact, id: `re_${randomUUID()}`, amountMinor: full.amountPence, status: 'succeeded' };
  proof.refunds.push(fullFact); await publishFinanceProof(tx, f.order.id, proof);
  await resolveMarketplaceRefund(tx, f.admin.id, full.id, { source: 'STRIPE', providerRefundId: fullFact.id });
  await reviewFinanceProof(tx, f.admin.id, f.order.id, proof);
  expect(await financeEligibility(tx, f.order.id)).toBe(true);
  expect(purchasedEditionView(await purchase(), f.buyer.id).access).toBe('REVOKED');
  expect((await authorCommissionBalances(tx, f.author.id)).availablePence).toBe('0');
}));
it.each(['external', 'pending', 'vanished', 'duplicate', 'amount', 'charge', 'changed-status', 'open-dispute', 'lost-dispute', 'unknown-dispute', 'review-reason', 'stale-review'] as const)
('keeps %s facts held despite reviewed header labels', async fault => rehearsal(async tx => {
  const f = await stripeFinanceFixture(tx), fact = { id: `re_${randomUUID()}`, chargeId: 'ch_synthetic', amountMinor: 1, currency: 'GBP', status: 'succeeded' };
  const proof = { ...f.proof, refunds: [fact] };
  await publishFinanceProof(tx, f.order.id, proof);
  await resolveMarketplaceRefund(tx, f.admin.id, f.refund.id, { source: 'STRIPE', providerRefundId: fact.id });
  await reviewFinanceProof(tx, f.admin.id, f.order.id, proof);
  if (fault === 'external') proof.refunds.push({ ...fact, id: `re_${randomUUID()}` });
  if (fault === 'pending') proof.refunds[0] = { ...fact, status: 'pending' };
  if (fault === 'vanished') proof.refunds = [];
  if (fault === 'duplicate') proof.refunds.push({ ...fact });
  if (fault === 'amount') proof.refunds[0] = { ...fact, amountMinor: 2 };
  if (fault === 'charge') proof.refunds[0] = { ...fact, chargeId: 'ch_foreign' };
  if (fault === 'changed-status') proof.refunds[0] = { ...fact, status: 'failed' };
  if (fault.endsWith('dispute')) proof.disputes = [{ id: `dp_${randomUUID()}`, chargeId: 'ch_synthetic', amountMinor: 1, currency: 'GBP',
    status: fault === 'open-dispute' ? 'under_review' : fault === 'lost-dispute' ? 'lost' : 'unknown' }];
  if (fault === 'review-reason') proof.reviewReasons = ['synthetic-reference-mismatch'];
  if (fault === 'stale-review') {
    proof.refunds.push({ ...fact, id: `re_${randomUUID()}`, status: 'failed' });
    await publishFinanceProof(tx, f.order.id, proof); await tx.order.update({ where: { id: f.order.id }, data: { paymentHold: false } });
  } else await reviewFinanceProof(tx, f.admin.id, f.order.id, proof);
  const grant = await tx.downloadEntitlement.findUniqueOrThrow({ where: { orderItemId: f.item.id } });
  expect(purchasedEditionView((await findPurchasedEdition(f.buyer.id, grant.id, tx))!, f.buyer.id).access).toBe('PAYMENT_HOLD');
  expect(await financeEligibility(tx, f.order.id)).toBe(false);
  await expect(reserveMarketplaceRefund(tx, f.admin.id, f.order.id, refundInput(f.item.id, 1))).rejects.toThrow('payment hold');
  const policy = await recordCommissionPolicy(tx, f.admin.id, { digitalHoldDays: 0, physicalHoldDays: 0, evidenceReference: 'Synthetic held release probe' });
  await expect(releaseDigitalCommission(tx, f.admin.id, f.item.id, policy.id)).rejects.toThrow('clean payment');
  await rejected(tx, () => tx.commissionRelease.create({ data: { orderItemId: f.item.id, policyId: policy.id, operatorId: f.admin.id,
    amountPence: BigInt(f.item.commissionPence), reversedPence: BigInt(0) } }), 'clean');
}));

it.each(['pending', 'requires_action'] as const)('retains %s canonical refunds as unresolved reservations', async status => rehearsal(async tx => {
  const f = await stripeFinanceFixture(tx), id = `re_${randomUUID()}`;
  await publishFinanceProof(tx, f.order.id, { ...f.proof, refunds: [{ id, chargeId: 'ch_synthetic', amountMinor: 1, currency: 'GBP', status }] });
  await expect(resolveMarketplaceRefund(tx, f.admin.id, f.refund.id, { source: 'STRIPE', providerRefundId: id })).rejects.toThrow('Keep its reservation');
  expect(await tx.refundResolution.count({ where: { refundId: f.refund.id } })).toBe(0);
}));
it.each(['unpersisted', 'account', 'mode', 'amount', 'review', 'unmatched'] as const)('rejects %s canonical refund evidence at the database boundary', async change => rehearsal(async tx => {
  const f = await stripeFinanceFixture(tx), id = `re_${randomUUID()}`;
  const proof = { ...f.proof, refunds: [{ id, chargeId: 'ch_synthetic', amountMinor: 1, currency: 'GBP', status: 'succeeded' }] };
  if (change === 'account') proof.accountId = 'acct_foreign';
  if (change === 'mode') proof.livemode = true;
  if (change === 'amount') proof.receivedMinor--;
  if (change === 'review') proof.reviewReasons = ['synthetic-inconsistent-proof'];
  if (change === 'unmatched') proof.unmatchedSessionIds = ['cs_foreign'];
  const projection = await publishFinanceProof(tx, f.order.id, proof);
  if (change === 'unpersisted') await tx.paymentAttempt.update({ where: { id: proof.attemptId }, data: { providerSnapshot: json(f.proof) } });
  // Even a forged status/hold cannot turn the mismatched proof into evidence.
  await tx.order.update({ where: { id: f.order.id }, data: { paymentState: 'PAID', paymentHold: false } });
  await rejected(tx, () => tx.refundResolution.create({ data: { refundId: f.refund.id, operatorId: f.admin.id, status: 'SUCCEEDED',
    providerRefundId: id, evidence: json({ proof: projection.summary.proofs[0], refund: proof.refunds[0] }) } }), 'persisted canonical');
}));
it('rejects money authorization on forged paid headers and preserves existing payout recovery', async () => rehearsal(async tx => {
  const f = await stripeFinanceFixture(tx);
  await resolveMarketplaceRefund(tx, f.admin.id, f.refund.id, { source: 'STRIPE', providerRefundId: 're_missing' }).catch(error => {
    expect(error.message).toContain('canonical terminal');
  });
  // Reconcile a failed result; a header override cannot grant fresh money access.
  const fact = { id: 're_failed_synthetic', chargeId: 'ch_synthetic', amountMinor: 1, currency: 'GBP', status: 'failed' };
  await publishFinanceProof(tx, f.order.id, { ...f.proof, refunds: [fact] });
  await resolveMarketplaceRefund(tx, f.admin.id, f.refund.id, { source: 'STRIPE', providerRefundId: fact.id });
  await tx.order.update({ where: { id: f.order.id }, data: { paymentState: 'PAID', paymentHold: false } });
  await rejected(tx, () => reserveMarketplaceRefund(tx, f.admin.id, f.order.id, refundInput(f.item.id, 1)), 'payment hold');
  const policy = await recordCommissionPolicy(tx, f.admin.id, { physicalHoldDays: 0, digitalHoldDays: 0, evidenceReference: 'Synthetic only' });
  await rejected(tx, () => tx.commissionRelease.create({ data: { orderItemId: f.item.id, policyId: policy.id, operatorId: f.admin.id,
    amountPence: BigInt(f.item.commissionPence), reversedPence: BigInt(0) } }), 'clean original net commission');
}));

async function externalFixture(tx: Prisma.TransactionClient, mode: 'mixed' | 'digital' = 'mixed') {
  const f = await settlementFixture(tx, mode);
  const { proof } = await canonicalFixture(tx, f.order.id);
  expect(await applyOrderLifecycle(tx, f.order.id, { source: 'stripe' })).toMatchObject({ ok: true, settled: true });
  const items = await tx.orderItem.findMany({ where: { orderId: f.order.id } });
  const digitalItem = items.find(item => item.format === 'DIGITAL')!;
  const grant = await tx.downloadEntitlement.findUniqueOrThrow({ where: { orderItemId: digitalItem.id } });
  return { ...f, proof, items, digitalItem, grant };
}
const lossInput = (providerDisputeId: string, fingerprint: string, allocation: unknown = { mode: 'FULL' }) => ({
  providerDisputeId, fingerprint, allocation, reason: 'Synthetic explicit canonical dispute loss accounting',
});
it('reviews fresh dispute accounting without releasing holds and redacts retained loss history', async () => rehearsal(async tx => {
  const f = await externalFixture(tx), fact = { id: `dp_${randomUUID()}`, chargeId: 'ch_synthetic', amountMinor: f.order.expectedMinorAmount!, currency: 'GBP', status: 'lost' };
  const proof = { ...f.proof, disputes: [fact] }, projection = await publishFinanceProof(tx, f.order.id, proof);
  let inside = false;
  const client = { $transaction: async (work: (value: Prisma.TransactionClient) => Promise<unknown>) => {
    inside = true; try { return await work(tx); } finally { inside = false; }
  } } as unknown as typeof db;
  const fresh = vi.spyOn(paymentReconciliation, 'recordAdminReconciliation').mockImplementation(async () => {
    expect(inside).toBe(false);
    const published = await publishFinanceProof(tx, f.order.id, proof);
    return { ...published, settled: false, revision: (await tx.order.findUniqueOrThrow({ where: { id: f.order.id } })).paymentRevision };
  });
  const input = lossInput(fact.id, projection.summary.fingerprint);
  const result = await reconcileMarketplaceDisputeLoss(f.order.id, f.admin.id, input, client);
  expect(result.created).toBe(true); expect(fresh).toHaveBeenCalledOnce();
  const review = await tx.paymentEvent.findFirstOrThrow({ where: { orderId: f.order.id, source: 'ADMIN_REVIEW' } });
  expect(review.type).toBe('finance.dispute_loss_accounted'); expect(review.status).toBe('PROCESSED');
  expect(review.data).toMatchObject({ operatorId: f.admin.id, fingerprint: input.fingerprint, providerDisputeId: fact.id, explanation: input.reason });
  expect(await tx.order.findUniqueOrThrow({ where: { id: f.order.id } })).toMatchObject({ paymentHold: true });
  const view = await adminOrderFinance(tx, f.admin.id, f.order.id);
  expect(view.lossesHasNext).toBe(false); expect(view.losses).toHaveLength(1);
  expect(view.disputes).toEqual([{ id: fact.id, status: 'lost', currency: 'GBP', amountPence: String(fact.amountMinor), recorded: true }]);
  expect(view.losses[0]).toMatchObject({ id: result.loss.id, providerDisputeId: fact.id, reason: input.reason, amountPence: String(fact.amountMinor) });
  expect(view.losses[0].allocations).toHaveLength(f.items.length);
  expect((await adminOrderFinance(tx, f.admin.id, f.order.id, 10000)).losses).toEqual([]);
  for (const value of [view, await authorEarnings(tx, f.author.id)]) {
    expect(JSON.stringify(value)).not.toMatch(/providerSnapshot|expectedAccountId|storageKey|dataDigest|payloadDigest|shippingAddress|passwordHash/);
  }
  await publishFinanceProof(tx, f.order.id, { ...f.proof, disputes: [] });
  fresh.mockClear(); fresh.mockRejectedValue(new Error('Provider unavailable'));
  expect(await reconcileMarketplaceDisputeLoss(f.order.id, f.admin.id, { ...input, fingerprint: '0'.repeat(64) }, client)).toEqual({ ...result, created: false });
  expect(fresh).not.toHaveBeenCalled(); expect(await tx.paymentEvent.count({ where: { orderId: f.order.id, source: 'ADMIN_REVIEW' } })).toBe(1);
  const retained = await adminOrderFinance(tx, f.admin.id, f.order.id);
  expect(retained.disputes).toEqual([]); expect(retained.losses).toEqual(view.losses); expect(retained.cleanPayment).toBe(false);
  await expect(reconcileMarketplaceDisputeLoss(f.order.id, f.admin.id, { ...input, reason: 'Conflicting loss attribution' }, client)).rejects.toThrow('different allocations');
  await tx.user.update({ where: { id: f.admin.id }, data: { role: 'USER' } });
  await expect(reconcileMarketplaceDisputeLoss(f.order.id, f.admin.id, input, client)).rejects.toThrow('administrator');
  expect(fresh).not.toHaveBeenCalled();
}));
it.each(['won', 'stale', 'revision', 'pending-event', 'revoked', 'unallocated-refund', 'omitted-reversal'] as const)
('rolls back the dedicated dispute review and all accounting for %s', async fault => rehearsal(async tx => {
  const f = await externalFixture(tx, 'digital'), fact = { id: `dp_${randomUUID()}`, chargeId: 'ch_synthetic', amountMinor: f.order.expectedMinorAmount!, currency: 'GBP', status: fault === 'won' ? 'won' : 'lost' };
  const proof = { ...f.proof, disputes: [fact] }, projection = await publishFinanceProof(tx, f.order.id, proof);
  const client = { $transaction: (work: (value: Prisma.TransactionClient) => Promise<unknown>) => work(tx) } as unknown as typeof db;
  vi.spyOn(paymentReconciliation, 'recordAdminReconciliation').mockImplementation(async () => {
    if (fault === 'unallocated-refund') proof.refunds.push({ id: `re_${randomUUID()}`, chargeId: 'ch_synthetic', currency: 'GBP', amountMinor: 1, status: 'succeeded' });
    const published = await publishFinanceProof(tx, f.order.id, proof);
    const revision = (await tx.order.findUniqueOrThrow({ where: { id: f.order.id } })).paymentRevision;
    if (fault === 'pending-event') await tx.paymentEvent.create({ data: { orderId: f.order.id, source: 'SIGNED_WEBHOOK', providerEventId: `evt_${randomUUID()}`, type: 'charge.dispute.updated', data: {}, dataDigest: 'a'.repeat(64) } });
    if (fault === 'revoked') await tx.user.update({ where: { id: f.admin.id }, data: { role: 'USER' } });
    return { ...published, settled: false, revision: fault === 'revision' ? revision - 1 : revision };
  });
  if (fault === 'omitted-reversal') vi.spyOn(tx.commissionEntry, 'create').mockResolvedValueOnce({} as never);
  const input = lossInput(fact.id, fault === 'stale' ? '0'.repeat(64) : projection.summary.fingerprint);
  await tx.$executeRawUnsafe('SAVEPOINT invalid_dispute_review');
  await expect(reconcileMarketplaceDisputeLoss(f.order.id, f.admin.id, input, client)).rejects.toThrow();
  await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT invalid_dispute_review');
  expect(await tx.paymentEvent.count({ where: { orderId: f.order.id, source: 'ADMIN_REVIEW' } })).toBe(0);
  expect(await tx.disputeLoss.count({ where: { orderId: f.order.id } })).toBe(0);
  expect(await tx.commissionEntry.count({ where: { orderId: f.order.id, kind: 'REVERSAL' } })).toBe(0);
}));
it.each(['mixed', 'digital'] as const)('posts a conserved full %s dispute loss with exact original attribution and durable replay', async mode => rehearsal(async tx => {
  const f = await externalFixture(tx, mode), before = await settlementState(tx, f.order.id);
  const fact = { id: `dp_${randomUUID()}`, chargeId: 'ch_synthetic', amountMinor: f.order.expectedMinorAmount!, currency: 'GBP', status: 'lost' };
  const proof = { ...f.proof, disputes: [fact] };
  const reviewed = await reviewFinanceProof(tx, f.admin.id, f.order.id, proof);
  await tx.order.update({ where: { id: f.order.id }, data: { paymentHold: true } });
  const input = lossInput(fact.id, reviewed.summary.fingerprint);
  const result = await recordMarketplaceDisputeLoss(tx, f.admin.id, f.order.id, input);
  expect(result.created).toBe(true); expect(result.loss.allocations).toHaveLength(f.items.length);
  expect(result.loss.amountPence).toBe(f.order.expectedMinorAmount);
  for (const allocation of result.loss.allocations) {
    const item = f.items.find(row => row.id === allocation.orderItemId)!;
    expect(allocation).toMatchObject({ grossPence: item.grossPence, taxPence: item.taxPence, netPence: item.netPence,
      eligibleNetPence: item.eligibleNetPence, commissionPence: item.commissionPence, canceledQuantity: item.quantity });
    const entry = await tx.commissionEntry.findUniqueOrThrow({ where: { disputeLossAllocationId: allocation.id } });
    expect(entry).toMatchObject({ economicKey: `dispute-loss:${allocation.id}`, kind: 'REVERSAL', refundAllocationId: null,
      orderId: f.order.id, orderItemId: item.id, authorId: item.authorId, versionId: item.versionId,
      quantity: item.quantity, amountPence: -BigInt(item.commissionPence) });
  }
  expect(await tx.refund.count({ where: { orderId: f.order.id } })).toBe(0);
  const after = await settlementState(tx, f.order.id);
  expect(after.itemsSealedAt).toEqual(before.itemsSealedAt); expect(after.paidAt).toEqual(before.paidAt);
  expect(after.marketplaceSettlement?.fulfillmentJob).toEqual(before.marketplaceSettlement?.fulfillmentJob);
  expect(after.paymentHold).toBe(true);
  expect((await authorCommissionBalances(tx, f.author.id)).earnedPence).toBe('0');
  expect((await authorEarnings(tx, f.buyer.id)).entries).toEqual([]);
  const view = await adminOrderFinance(tx, f.admin.id, f.order.id);
  expect(view.items.every(row => row.remainingGrossPence === '0' && row.remainingQuantity === 0)).toBe(true);
  expect(view.remainingShippingPence).toBe('0');
  expect(purchasedEditionView((await findPurchasedEdition(f.buyer.id, f.grant.id, tx))!, f.buyer.id).access).toBe('REVOKED');
  // Vanished/won evidence must not restore a recorded loss or rewrite its proof.
  await reviewFinanceProof(tx, f.admin.id, f.order.id, { ...f.proof, disputes: [{ ...fact, status: 'won' }] });
  expect(await financeEligibility(tx, f.order.id)).toBe(false);
  expect(await recordMarketplaceDisputeLoss(tx, f.admin.id, f.order.id, { ...input, fingerprint: 'a'.repeat(64) })).toEqual({ ...result, created: false });
  await expect(recordMarketplaceDisputeLoss(tx, f.admin.id, f.order.id, { ...input, reason: 'Different financial attribution' })).rejects.toThrow('different allocations');
  await rejected(tx, () => tx.disputeLoss.update({ where: { id: result.loss.id }, data: { reason: 'Rewrite financial history' } }), 'append-only');
  await rejected(tx, () => tx.disputeLossAllocation.delete({ where: { id: result.loss.allocations[0].id } }), 'append-only');
  await tx.user.update({ where: { id: f.admin.id }, data: { role: 'USER' } });
  await expect(recordMarketplaceDisputeLoss(tx, f.admin.id, f.order.id, input)).rejects.toThrow('administrator');
}));
it('conserves refund-loss-refund targets without overlap or post-payout history changes', async () => rehearsal(async tx => {
  const f = await externalFixture(tx), item = f.digitalItem;
  const firstAmount = Math.floor(item.grossPence / 3), lossAmount = Math.floor(item.grossPence / 3);
  const shipping = (f.order.quoteSnapshot as unknown as { calculation: { shipping: { grossPence: number } } }).calculation.shipping;
  const shippingFirst = Math.floor(shipping.grossPence / 3), shippingLoss = Math.floor(shipping.grossPence / 3);
  const refundFact = { id: `re_${randomUUID()}`, chargeId: 'ch_synthetic', amountMinor: firstAmount + shippingFirst, currency: 'GBP', status: 'succeeded' };
  const proof = { ...f.proof, refunds: [refundFact], disputes: [] as CanonicalPaymentProof['disputes'] };
  const projection = await publishFinanceProof(tx, f.order.id, proof);
  const first = await recordExternalMarketplaceRefund(tx, f.admin.id, f.order.id, externalInput(refundFact.id, projection.summary.fingerprint,
    { mode: 'ITEMS', lines: [{ orderItemId: item.id, grossPence: firstAmount, canceledQuantity: 0 }], shippingPence: shippingFirst }));
  await reviewFinanceProof(tx, f.admin.id, f.order.id, proof);
  const policy = await recordCommissionPolicy(tx, f.admin.id, { digitalHoldDays: 0, physicalHoldDays: 0, evidenceReference: 'Explicit synthetic dispute policy' });
  const release = (await releaseDigitalCommission(tx, f.admin.id, item.id, policy.id)).release;
  const payout = (await reserveAuthorPayout(tx, f.admin.id, f.author.id, { requestKey: randomUUID(), amountPence: release.amountPence.toString() })).payout;
  await resolveAuthorPayout(tx, f.admin.id, payout.id, { confirmed: true, status: 'PAID', externalReference: randomUUID(),
    explanation: 'Synthetic recorded actual transfer evidence', paidAt: new Date(Date.now() - 1000).toISOString() });
  const fact = { id: `dp_${randomUUID()}`, chargeId: 'ch_synthetic', amountMinor: lossAmount + shippingLoss, currency: 'GBP', status: 'lost' };
  proof.disputes.push(fact);
  const review = await reviewFinanceProof(tx, f.admin.id, f.order.id, proof);
  const input = lossInput(fact.id, review.summary.fingerprint, { mode: 'ITEMS', lines: [{ orderItemId: item.id, grossPence: lossAmount, canceledQuantity: 0 }], shippingPence: shippingLoss });
  const loss = await recordMarketplaceDisputeLoss(tx, f.admin.id, f.order.id, input);
  expect(purchasedEditionView((await findPurchasedEdition(f.buyer.id, f.grant.id, tx))!, f.buyer.id).access).toBe('PAYMENT_HOLD');
  expect(await financeEligibility(tx, f.order.id)).toBe(false);
  expect(BigInt((await authorCommissionBalances(tx, f.author.id)).availablePence)).toBe(-BigInt(loss.loss.allocations[0].commissionPence));
  // External historical accounting remains possible under a loss hold, but only
  // for the unconsumed original charge. No additional provider transfer occurs.
  const finalFact = { ...refundFact, id: `re_${randomUUID()}`, amountMinor: f.order.expectedMinorAmount! - first.refund.amountPence - loss.loss.amountPence };
  proof.refunds.push(finalFact); const final = await publishFinanceProof(tx, f.order.id, proof);
  const last = await recordExternalMarketplaceRefund(tx, f.admin.id, f.order.id, externalInput(finalFact.id, final.summary.fingerprint));
  const refundTotals = await tx.refundAllocation.aggregate({ where: { orderItemId: item.id, refund: { resolution: { status: 'SUCCEEDED' } } }, _sum: { grossPence: true, taxPence: true, commissionPence: true } });
  const lossLine = loss.loss.allocations[0];
  expect(refundTotals._sum.grossPence! + lossLine.grossPence).toBe(item.grossPence);
  expect(refundTotals._sum.taxPence! + lossLine.taxPence).toBe(item.taxPence);
  expect(refundTotals._sum.commissionPence! + lossLine.commissionPence).toBe(item.commissionPence);
  expect(first.refund.amountPence + loss.loss.amountPence + last.refund.amountPence).toBe(f.order.expectedMinorAmount);
  expect((await authorCommissionBalances(tx, f.author.id))).toMatchObject({ earnedPence: '0', availablePence: (-release.amountPence).toString(), paidPence: release.amountPence.toString() });
  expect(purchasedEditionView((await findPurchasedEdition(f.buyer.id, f.grant.id, tx))!, f.buyer.id).access).toBe('REVOKED');
}));
it.each(['won', 'warning_closed', 'under_review', 'unknown', 'duplicate', 'foreign-currency', 'missing-review', 'stale', 'unpersisted', 'account', 'mode', 'capture', 'reason', 'unmatched'] as const)
('rejects %s dispute loss evidence without postings', async fault => rehearsal(async tx => {
  const f = await externalFixture(tx, 'digital');
  const fact = { id: `dp_${randomUUID()}`, chargeId: 'ch_synthetic', amountMinor: f.order.expectedMinorAmount!, currency: 'GBP', status: 'lost' };
  const proof = { ...f.proof, disputes: [fact] };
  if (['won', 'warning_closed', 'under_review', 'unknown'].includes(fault)) fact.status = fault;
  if (fault === 'duplicate') proof.disputes.push({ ...fact });
  if (fault === 'foreign-currency') fact.currency = 'EUR';
  if (fault === 'account') proof.accountId = 'acct_foreign';
  if (fault === 'mode') proof.livemode = true;
  if (fault === 'capture') proof.receivedMinor--;
  if (fault === 'reason') proof.reviewReasons = ['synthetic-mismatch'];
  if (fault === 'unmatched') proof.unmatchedSessionIds = ['cs_foreign'];
  const review = fault === 'missing-review' ? await publishFinanceProof(tx, f.order.id, proof) : await reviewFinanceProof(tx, f.admin.id, f.order.id, proof);
  if (fault === 'unpersisted') await tx.paymentAttempt.update({ where: { id: proof.attemptId }, data: { providerSnapshot: json(f.proof) } });
  const input = lossInput(fact.id, fault === 'stale' ? 'a'.repeat(64) : review.summary.fingerprint);
  await expect(recordMarketplaceDisputeLoss(tx, f.admin.id, f.order.id, input)).rejects.toThrow();
  expect(await tx.disputeLoss.count({ where: { orderId: f.order.id } })).toBe(0);
  expect(await tx.commissionEntry.count({ where: { orderId: f.order.id, kind: 'REVERSAL' } })).toBe(0);
  if (fault === 'won' || fault === 'warning_closed') {
    expect(await financeEligibility(tx, f.order.id)).toBe(true);
    expect(purchasedEditionView((await findPurchasedEdition(f.buyer.id, f.grant.id, tx))!, f.buyer.id).access).toBe('AVAILABLE');
  }
}));
it('rejects forged dispute evidence, targets, attribution, incomplete postings and duplicate provider identities in PostgreSQL', async () => rehearsal(async tx => {
  const f = await externalFixture(tx, 'digital');
  const fact = { id: `dp_${randomUUID()}`, chargeId: 'ch_synthetic', amountMinor: Math.floor(f.digitalItem.grossPence / 2), currency: 'GBP', status: 'lost' };
  const proof = { ...f.proof, disputes: [fact] }; const review = await reviewFinanceProof(tx, f.admin.id, f.order.id, proof);
  const input = lossInput(fact.id, review.summary.fingerprint, { mode: 'ITEMS', lines: [{ orderItemId: f.digitalItem.id, grossPence: fact.amountMinor, canceledQuantity: 0 }], shippingPence: 0 });
  await tx.$executeRawUnsafe('SAVEPOINT loss_template');
  const template = await recordMarketplaceDisputeLoss(tx, f.admin.id, f.order.id, input);
  const { allocations, ...header } = template.loss;
  const posting = await tx.commissionEntry.findUniqueOrThrow({ where: { disputeLossAllocationId: allocations[0].id } });
  await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT loss_template');
  const insert = () => tx.disputeLoss.create({ data: { ...header, evidence: json(header.evidence) } });
  for (const field of ['evidence', 'fingerprint', 'operatorId'] as const) await rejected(tx, () => tx.disputeLoss.create({ data: {
    ...header, evidence: json(field === 'evidence' ? { proof, dispute: { ...fact, chargeId: 'ch_foreign' } } : header.evidence),
    fingerprint: field === 'fingerprint' ? 'a'.repeat(64) : header.fingerprint,
    operatorId: field === 'operatorId' ? f.buyer.id : header.operatorId,
  } }), field === 'operatorId' ? 'administrator' : field === 'evidence' ? 'exact canonical' : 'persisted canonical');
  await rejected(tx, async () => { await insert(); await tx.$executeRaw`SET CONSTRAINTS "DisputeLoss_finance_complete" IMMEDIATE`; }, 'complete conserved');
  await rejected(tx, async () => { await insert(); await tx.disputeLossAllocation.create({ data: { ...allocations[0], commissionPence: allocations[0].commissionPence + 1 } }); }, 'cumulative original');
  await rejected(tx, async () => { await insert(); await tx.disputeLossAllocation.create({ data: allocations[0] });
    await tx.commissionEntry.create({ data: { ...posting, commissionRule: json(posting.commissionRule), authorId: f.buyer.id } }); }, 'original author');
  const omitted = vi.spyOn(tx.commissionEntry, 'create').mockResolvedValueOnce({} as never);
  await rejected(tx, () => recordMarketplaceDisputeLoss(tx, f.admin.id, f.order.id, input), 'atomic reversal'); omitted.mockRestore();
  expect(await tx.disputeLoss.count({ where: { orderId: f.order.id } })).toBe(0);
  await recordMarketplaceDisputeLoss(tx, f.admin.id, f.order.id, input);
  await rejected(tx, () => tx.disputeLoss.create({ data: { ...header, id: randomUUID(), evidence: json(header.evidence) } }), 'Unique constraint');
}));
it('does not overlap unallocated refunds or unresolved reservations with dispute losses', async () => rehearsal(async tx => {
  const f = await externalFixture(tx, 'digital');
  const reservation = await reserveMarketplaceRefund(tx, f.admin.id, f.order.id, refundInput(f.digitalItem.id, 1));
  const fact = { id: `dp_${randomUUID()}`, chargeId: 'ch_synthetic', amountMinor: f.order.expectedMinorAmount!, currency: 'GBP', status: 'lost' };
  const proof = { ...f.proof, disputes: [fact], refunds: [] as CanonicalPaymentProof['refunds'] };
  const review = await reviewFinanceProof(tx, f.admin.id, f.order.id, proof);
  await expect(recordMarketplaceDisputeLoss(tx, f.admin.id, f.order.id, lossInput(fact.id, review.summary.fingerprint))).rejects.toThrow('persisted canonical');
  proof.refunds.push({ id: `re_${randomUUID()}`, chargeId: 'ch_synthetic', amountMinor: 1, currency: 'GBP', status: 'failed' });
  await publishFinanceProof(tx, f.order.id, proof);
  await resolveMarketplaceRefund(tx, f.admin.id, reservation.refund.id, { source: 'STRIPE', providerRefundId: proof.refunds[0].id });
  proof.refunds.push({ ...proof.refunds[0], id: `re_${randomUUID()}`, status: 'succeeded' });
  const current = await reviewFinanceProof(tx, f.admin.id, f.order.id, proof);
  await expect(recordMarketplaceDisputeLoss(tx, f.admin.id, f.order.id, lossInput(fact.id, current.summary.fingerprint))).rejects.toThrow('persisted canonical');
  expect(await tx.disputeLoss.count({ where: { orderId: f.order.id } })).toBe(0);
}));

const externalInput = (providerRefundId: string, fingerprint: string, allocation: unknown = { mode: 'FULL' }) => ({
  providerRefundId, fingerprint, allocation, reason: 'Synthetic explicit dashboard refund accounting',
});
it.each(['mixed', 'digital'] as const)('accounts for a full external %s refund without dispatch or rewriting sold delivery', async mode => rehearsal(async tx => {
  const f = await externalFixture(tx, mode), before = await settlementState(tx, f.order.id);
  const fact = { id: `re_${randomUUID()}`, chargeId: 'ch_synthetic', amountMinor: f.order.expectedMinorAmount!, currency: 'GBP', status: 'succeeded' };
  const proof = { ...f.proof, refunds: [fact] };
  const projection = await publishFinanceProof(tx, f.order.id, proof), input = externalInput(fact.id, projection.summary.fingerprint);
  expect(await financeEligibility(tx, f.order.id)).toBe(false);
  const result = await recordExternalMarketplaceRefund(tx, f.admin.id, f.order.id, input);
  expect(result.created).toBe(true); expect(result.refund.resolution?.status).toBe('SUCCEEDED');
  expect(result.refund.allocations).toHaveLength(f.items.length);
  for (const line of result.refund.allocations) {
    const item = f.items.find(item => item.id === line.orderItemId)!;
    expect(line).toMatchObject({ grossPence: item.grossPence, taxPence: item.taxPence, netPence: item.netPence,
      eligibleNetPence: item.eligibleNetPence, commissionPence: item.commissionPence, canceledQuantity: item.quantity });
  }
  expect(await recordExternalMarketplaceRefund(tx, f.admin.id, f.order.id, input)).toEqual({ ...result, created: false });
  await expect(recordExternalMarketplaceRefund(tx, f.admin.id, f.order.id, { ...input, reason: 'Different financial attribution' })).rejects.toThrow('different allocations');
  expect(await tx.refundDispatch.count({ where: { refundId: result.refund.id } })).toBe(0);
  await rejected(tx, () => tx.refundDispatch.create({ data: { refundId: result.refund.id, operatorId: f.admin.id,
    idempotencyKey: `marketplace-refund:${result.refund.id}`, providerAccountId: 'acct_synthetic', livemode: false } }), 'never dispatch');
  const after = await settlementState(tx, f.order.id);
  expect(after.itemsSealedAt).toEqual(before.itemsSealedAt); expect(after.paidAt).toEqual(before.paidAt);
  expect(after.marketplaceSettlement?.fulfillmentJob).toEqual(before.marketplaceSettlement?.fulfillmentJob);
  expect((await authorCommissionBalances(tx, f.author.id)).earnedPence).toBe('0');
  expect(purchasedEditionView((await findPurchasedEdition(f.buyer.id, f.grant.id, tx))!, f.buyer.id).access).toBe('REVOKED');
}));
it('requires explicit partial external allocations and conserves original targets through a later full refund', async () => rehearsal(async tx => {
  const f = await externalFixture(tx), grossPence = Math.max(1, Math.floor(f.digitalItem.grossPence / 2));
  const shipping = (f.order.quoteSnapshot as unknown as { calculation: { shipping: { grossPence: number } } }).calculation.shipping;
  const shippingPence = Math.floor(shipping.grossPence / 2);
  const fact = { id: `re_${randomUUID()}`, chargeId: 'ch_synthetic', amountMinor: grossPence + shippingPence, currency: 'GBP', status: 'succeeded' };
  const proof = { ...f.proof, refunds: [fact] };
  const projection = await publishFinanceProof(tx, f.order.id, proof);
  await expect(recordExternalMarketplaceRefund(tx, f.admin.id, f.order.id, externalInput(fact.id, projection.summary.fingerprint))).rejects.toThrow('explicit item');
  const input = externalInput(fact.id, projection.summary.fingerprint, { mode: 'ITEMS', lines: [{ orderItemId: f.digitalItem.id, grossPence, canceledQuantity: 0 }], shippingPence });
  const partial = await recordExternalMarketplaceRefund(tx, f.admin.id, f.order.id, input);
  expect(partial.refund.amountPence).toBe(grossPence + shippingPence);
  expect(purchasedEditionView((await findPurchasedEdition(f.buyer.id, f.grant.id, tx))!, f.buyer.id).access).toBe('PAYMENT_HOLD');
  expect(await financeEligibility(tx, f.order.id)).toBe(false);
  await reviewFinanceProof(tx, f.admin.id, f.order.id, proof);
  expect(purchasedEditionView((await findPurchasedEdition(f.buyer.id, f.grant.id, tx))!, f.buyer.id).access).toBe('AVAILABLE');
  const policy = await recordCommissionPolicy(tx, f.admin.id, { physicalHoldDays: 0, digitalHoldDays: 0, evidenceReference: 'Synthetic explicit policy' });
  const release = (await releaseDigitalCommission(tx, f.admin.id, f.digitalItem.id, policy.id)).release;
  const paid = (await reserveAuthorPayout(tx, f.admin.id, f.author.id, { requestKey: randomUUID(), amountPence: release.amountPence.toString() })).payout;
  await resolveAuthorPayout(tx, f.admin.id, paid.id, { confirmed: true, status: 'PAID', externalReference: randomUUID(),
    explanation: 'Synthetic actual transfer evidence only', paidAt: new Date(Date.now() - 1000).toISOString() });
  const fullFact = { ...fact, id: `re_${randomUUID()}`, amountMinor: f.order.expectedMinorAmount! - fact.amountMinor };
  proof.refunds.push(fullFact); const finalProjection = await publishFinanceProof(tx, f.order.id, proof);
  const full = await recordExternalMarketplaceRefund(tx, f.admin.id, f.order.id, externalInput(fullFact.id, finalProjection.summary.fingerprint));
  expect(partial.refund.amountPence + full.refund.amountPence).toBe(f.order.expectedMinorAmount);
  expect((await authorCommissionBalances(tx, f.author.id))).toMatchObject({ earnedPence: '0', availablePence: (-release.amountPence).toString(), paidPence: release.amountPence.toString() });
  const totals = await tx.refundAllocation.aggregate({ where: { orderItemId: f.digitalItem.id }, _sum: { grossPence: true, commissionPence: true, taxPence: true } });
  expect(totals._sum).toEqual({ grossPence: f.digitalItem.grossPence, commissionPence: f.digitalItem.commissionPence, taxPence: f.digitalItem.taxPence });
}));
it.each(['pending', 'requires_action', 'failed', 'canceled', 'missing', 'duplicate', 'account', 'mode', 'capture', 'review', 'unpersisted', 'stale'] as const)
('rejects %s external evidence without financial postings', async fault => rehearsal(async tx => {
  const f = await externalFixture(tx, 'digital');
  const fact = { id: `re_${randomUUID()}`, chargeId: 'ch_synthetic', amountMinor: f.order.expectedMinorAmount!, currency: 'GBP', status: 'succeeded' };
  const proof = { ...f.proof, refunds: [fact] };
  if (['pending', 'requires_action', 'failed', 'canceled'].includes(fault)) fact.status = fault;
  if (fault === 'missing') proof.refunds = [];
  if (fault === 'duplicate') proof.refunds.push({ ...fact });
  if (fault === 'account') proof.accountId = 'acct_foreign';
  if (fault === 'mode') proof.livemode = true;
  if (fault === 'capture') proof.receivedMinor--;
  if (fault === 'review') proof.reviewReasons = ['synthetic-billing-mismatch'];
  const projection = await publishFinanceProof(tx, f.order.id, proof);
  if (fault === 'unpersisted') await tx.paymentAttempt.update({ where: { id: proof.attemptId }, data: { providerSnapshot: json(f.proof) } });
  const input = externalInput(fact.id, fault === 'stale' ? 'a'.repeat(64) : projection.summary.fingerprint);
  const message = fault === 'stale' ? 'changed' : ['pending', 'requires_action', 'failed', 'canceled', 'missing', 'duplicate'].includes(fault)
    ? 'unique canonical succeeded' : 'original persisted canonical';
  await rejected(tx, () => recordExternalMarketplaceRefund(tx, f.admin.id, f.order.id, input), message);
  expect(await tx.refund.count({ where: { orderId: f.order.id } })).toBe(0);
  expect(await tx.commissionEntry.count({ where: { orderId: f.order.id, kind: 'REVERSAL' } })).toBe(0);
  // No refund exists in the missing case; a clean original capture stays clean.
  expect(await financeEligibility(tx, f.order.id)).toBe(fault === 'missing');
}));
it('rejects incomplete external accounting and forged original allocations at the PostgreSQL boundary', async () => rehearsal(async tx => {
  const f = await externalFixture(tx, 'digital'), amountMinor = Math.floor(f.digitalItem.grossPence / 2);
  const fact = { id: `re_${randomUUID()}`, chargeId: 'ch_synthetic', amountMinor, currency: 'GBP', status: 'succeeded' };
  const projection = await publishFinanceProof(tx, f.order.id, { ...f.proof, refunds: [fact] });
  await tx.$executeRawUnsafe('SAVEPOINT external_template');
  const result = await recordExternalMarketplaceRefund(tx, f.admin.id, f.order.id, externalInput(fact.id, projection.summary.fingerprint,
    { mode: 'ITEMS', lines: [{ orderItemId: f.digitalItem.id, grossPence: amountMinor, canceledQuantity: 0 }], shippingPence: 0 }));
  const { allocations, resolution, ...header } = result.refund;
  await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT external_template');
  const insert = () => tx.refund.create({ data: { ...header, providerRequest: json(header.providerRequest) } });
  await rejected(tx, async () => {
    await insert();
    await tx.refundAllocation.create({ data: allocations[0] });
    await tx.$executeRaw`SET CONSTRAINTS "Refund_external_complete" IMMEDIATE`;
  }, 'atomic canonical resolution');
  await rejected(tx, async () => {
    await insert();
    await tx.refundAllocation.create({ data: { ...allocations[0], commissionPence: allocations[0].commissionPence + 1 } });
  }, 'cumulative original');
  await rejected(tx, async () => {
    await insert();
    await tx.refundResolution.create({ data: { ...resolution!, providerRefundId: 're_wrong', evidence: json(resolution!.evidence) } });
  }, 'canonical');
  expect(await tx.refund.count({ where: { orderId: f.order.id } })).toBe(0);
}));
it('retains an unresolved initiated refund and rolls back omitted external reversal postings', async () => rehearsal(async tx => {
  const f = await externalFixture(tx, 'digital');
  const pending = await reserveMarketplaceRefund(tx, f.admin.id, f.order.id, refundInput(f.digitalItem.id, 1));
  const fact = { id: `re_${randomUUID()}`, chargeId: 'ch_synthetic', amountMinor: f.order.expectedMinorAmount!, currency: 'GBP', status: 'succeeded' };
  const proof = { ...f.proof, refunds: [fact] }; const projection = await publishFinanceProof(tx, f.order.id, proof);
  const input = externalInput(fact.id, projection.summary.fingerprint);
  await expect(recordExternalMarketplaceRefund(tx, f.admin.id, f.order.id, input)).rejects.toThrow('unresolved');
  const failedFact = { ...fact, id: `re_${randomUUID()}`, amountMinor: 1, status: 'failed' };
  proof.refunds.push(failedFact); await publishFinanceProof(tx, f.order.id, proof);
  await resolveMarketplaceRefund(tx, f.admin.id, pending.refund.id, { source: 'STRIPE', providerRefundId: failedFact.id });
  const current = await publishFinanceProof(tx, f.order.id, proof);
  const omitted = vi.spyOn(tx.commissionEntry, 'create').mockResolvedValueOnce({} as never);
  await rejected(tx, () => recordExternalMarketplaceRefund(tx, f.admin.id, f.order.id, { ...input, fingerprint: current.summary.fingerprint }), 'atomic reversal');
  omitted.mockRestore();
  expect(await tx.refund.count({ where: { orderId: f.order.id } })).toBe(1);
  const result = await recordExternalMarketplaceRefund(tx, f.admin.id, f.order.id, { ...input, fingerprint: current.summary.fingerprint });
  expect(result.refund.resolution?.status).toBe('SUCCEEDED');
  await tx.user.update({ where: { id: f.admin.id }, data: { role: 'USER' } });
  await expect(recordExternalMarketplaceRefund(tx, f.admin.id, f.order.id, input)).rejects.toThrow('administrator');
}));

it.each(['mixed', 'digital', 'physical'] as const)('atomically settles %s with only sold-format side effects and stable replay', async mode => rehearsal(async tx => {
  const f = await settlementFixture(tx, mode);
  await withdrawListing(tx, f.author.id, f.listing.id, 1);
  await retireQuotePricing(tx, f.admin.id, f.selected.profile.id, 'Synthetic sold-price retention');
  vi.restoreAllMocks();
  expect(await applyOrderLifecycle(tx, f.order.id, f.command)).toMatchObject({ ok: true, settled: true });
  const state = await settlementState(tx, f.order.id); const settled = state.marketplaceSettlement!;
  expect(state).toMatchObject({ status: 'PAID', paymentState: 'MANUAL_PAID', paidAt: expect.any(Date), vaultEntries: [] });
  expect(settled).toMatchObject({ source: 'MANUAL', currency: 'GBP', amountPence: f.order.expectedMinorAmount, operatorId: f.admin.id });
  expect(settled.entitlements).toHaveLength(mode === 'physical' ? 0 : 1);
  if (mode !== 'physical') expect(settled.entitlements[0]).toMatchObject({ buyerId: f.buyer.id, versionId: f.version.id, readingArtifactId: null, licenseSnapshot: PERSONAL_USE_LICENSE });
  if (mode === 'digital') expect(settled.fulfillmentJob).toBeNull();
  else {
    expect(settled.fulfillmentJob?.shippingSnapshot).toEqual(f.order.shippingSnapshot);
    expect(settled.fulfillmentJob?.items).toHaveLength(1);
    expect(settled.fulfillmentJob?.items[0]).toMatchObject({ quantity: 3, versionId: f.version.id, manifest: {
      version: 1, orderId: f.order.id, printProfile: 'synthetic-fold', artifact: { sha256: 'a'.repeat(64) } } });
  }
  const items = await tx.orderItem.findMany({ where: { orderId: f.order.id } });
  expect(settled.commissionEntries).toHaveLength(items.length);
  expect(settled.commissionEntries.every(entry => entry.authorId === f.author.id && entry.amountPence === BigInt(items.find(item => item.id === entry.orderItemId)!.commissionPence))).toBe(true);
  expect(await applyOrderLifecycle(tx, f.order.id, { ...f.command, update: { ...f.command.update,
    manualSettlement: { ...f.command.update.manualSettlement, reference: 'A retry cannot rewrite evidence' } } })).toMatchObject({ ok: true, settled: false });
  expect(await settlementState(tx, f.order.id)).toEqual(state);
}));

it('retains explicit zero commission on self purchases without granting author/Vault rights', async () => rehearsal(async tx => {
  const f = await settlementFixture(tx, 'mixed', true);
  expect(await applyOrderLifecycle(tx, f.order.id, f.command)).toMatchObject({ ok: true, settled: true });
  const state = await settlementState(tx, f.order.id);
  expect(state.marketplaceSettlement?.entitlements[0].buyerId).toBe(f.author.id);
  expect(state.marketplaceSettlement?.commissionEntries.every(entry => entry.eligibility === 'SELF_PURCHASE' && entry.amountPence === BigInt(0) && entry.eligibleNetPence === 0)).toBe(true);
  expect(state.vaultEntries).toEqual([]);
}));

it('pins both purchased PDF identities and preserves other authors commission on a mixed self-purchase', async () => rehearsal(async tx => {
  const own = await setup(tx, syntheticMarketplacePricing(), true);
  await retireQuotePricing(tx, own.admin.id, own.selected.profile.id, 'Synthetic mixed-author pricing');
  const other = await setup(tx); enableForTest(); await stageOrdersOnlyInsideRollback(tx);
  const quote = await createCheckoutQuote(tx, own.author.id, { ...other.input, basket: { version: 1, lines: [own.digital, other.physical] } });
  const { order } = await acceptMarketplaceQuote(own.author.id, acceptance(quote.id), transactionClient(tx));
  await applyOrderLifecycle(tx, order.id, { ...manualPayment, operatorId: other.admin.id });
  const state = await settlementState(tx, order.id);
  expect(state.marketplaceSettlement?.entitlements[0]).toMatchObject({ buyerId: own.author.id, versionId: own.version.id, readingArtifactId: expect.any(String) });
  const entries = state.marketplaceSettlement!.commissionEntries;
  expect(entries.find(entry => entry.authorId === own.author.id)).toMatchObject({ eligibility: 'SELF_PURCHASE', amountPence: BigInt(0) });
  expect(entries.find(entry => entry.authorId === other.author.id)).toMatchObject({ eligibility: 'ELIGIBLE', amountPence: BigInt(30) });
}));

it('requires canonical persisted marketplace attempts, not a bare PAID projection or legacy GBP proof', async () => rehearsal(async tx => {
  const f = await settlementFixture(tx);
  await tx.order.update({ where: { id: f.order.id }, data: { paymentState: 'PAID' } });
  expect(await applyOrderLifecycle(tx, f.order.id, { source: 'stripe' })).toMatchObject({ ok: false, reason: 'payment-review' });
  await canonicalFixture(tx, f.order.id, {}, true);
  expect(await applyOrderLifecycle(tx, f.order.id, { source: 'stripe' })).toMatchObject({ ok: false, reason: 'payment-review' });
  expect((await settlementState(tx, f.order.id)).marketplaceSettlement).toBeNull();
}));

it('settles canonical GBP capture and retains immutable provider evidence on replay', async () => rehearsal(async tx => {
  const f = await settlementFixture(tx); await canonicalFixture(tx, f.order.id);
  expect(await applyOrderLifecycle(tx, f.order.id, { source: 'stripe' })).toMatchObject({ ok: true, settled: true });
  const state = await settlementState(tx, f.order.id);
  expect(state.marketplaceSettlement).toMatchObject({ source: 'STRIPE', operatorId: null, evidence: { proof: { currency: 'GBP', status: 'SUCCEEDED' } } });
  expect(await applyOrderLifecycle(tx, f.order.id, f.command)).toMatchObject({ ok: true, settled: false });
  expect(await settlementState(tx, f.order.id)).toEqual(state);
}));

it.each(['billing', 'currency', 'mode', 'account', 'refund', 'dispute', 'processing', 'fingerprint'] as const)('blocks %s proof problems even after a hold override', async problem => rehearsal(async tx => {
  const f = await settlementFixture(tx);
  const change: Partial<CanonicalPaymentProof> = problem === 'billing' ? { reviewReasons: ['marketplace-uk-billing-unverified'] }
    : problem === 'currency' ? { currency: 'EUR' } : problem === 'mode' ? { livemode: true }
    : problem === 'account' ? { accountId: 'acct_other' } : problem === 'processing' ? { status: 'PROCESSING' }
    : problem === 'refund' ? { refunds: [{ id: 're_synthetic', chargeId: 'ch_synthetic', amountMinor: 1, currency: 'GBP', status: 'succeeded' }] }
    : problem === 'dispute' ? { disputes: [{ id: 'dp_synthetic', chargeId: 'ch_synthetic', amountMinor: 1, currency: 'GBP', status: 'under_review' }] } : {};
  const { projection } = await canonicalFixture(tx, f.order.id, change);
  await tx.order.update({ where: { id: f.order.id }, data: { paymentHold: false, paymentState: 'PAID',
    ...(problem === 'fingerprint' ? { paymentSummary: json({ ...projection.summary, fingerprint: 'f'.repeat(64) }) } : {}) } });
  expect(await applyOrderLifecycle(tx, f.order.id, { source: 'stripe' })).toMatchObject({ ok: false, reason: 'payment-review' });
  expect((await settlementState(tx, f.order.id)).marketplaceSettlement).toBeNull();
}));

it('checks actual administrator role, pending attempts, payment holds, stale versions, and forbidden header transitions', async () => rehearsal(async tx => {
  const f = await settlementFixture(tx);
  await tx.user.update({ where: { id: f.admin.id }, data: { role: 'USER' } });
  await expect(applyOrderLifecycle(tx, f.order.id, f.command)).rejects.toThrow('administrator');
  await tx.user.update({ where: { id: f.admin.id }, data: { role: 'ADMIN' } });
  expect(await applyOrderLifecycle(tx, f.order.id, { ...f.command, update: { ...f.command.update, expectedUpdatedAt: '2020-01-01T00:00:00.000Z' } })).toMatchObject({ ok: false, reason: 'conflict' });
  expect(await applyOrderLifecycle(tx, f.order.id, { ...f.command, update: { status: 'CANCELLED' } })).toMatchObject({ ok: false, reason: 'bad-state' });
  await tx.order.update({ where: { id: f.order.id }, data: { paymentHold: true } });
  expect(await applyOrderLifecycle(tx, f.order.id, f.command)).toMatchObject({ ok: false, reason: 'payment-review' });
  await tx.order.update({ where: { id: f.order.id }, data: { paymentHold: false } });
  await tx.paymentAttempt.create({ data: { orderId: f.order.id, sequence: 1, idempotencyKey: randomUUID(), currency: 'GBP',
    expectedMinorAmount: f.order.expectedMinorAmount!, livemode: false, providerRequest: {}, status: 'AMBIGUOUS' } });
  expect(await applyOrderLifecycle(tx, f.order.id, f.command)).toMatchObject({ ok: false, reason: 'payment-review' });
}));

it.each(['entitlement', 'fulfillment', 'commission', 'omit-commission'] as const)('rolls back all settlement effects on %s failure and permits retry', async failure => rehearsal(async tx => {
  const f = await settlementFixture(tx);
  // Fault injection only needs the awaitable create seam, not Prisma's fluent relation client.
  const delegate = (failure === 'entitlement' ? tx.downloadEntitlement : failure === 'fulfillment' ? tx.fulfillmentItem : tx.commissionEntry
  ) as unknown as { create: (args: unknown) => Promise<unknown> };
  const original = delegate.create.bind(delegate);
  const fault = vi.spyOn(delegate, 'create').mockImplementationOnce(async args => {
    if (failure === 'omit-commission') return {} as never;
    await original(args); throw new Error('Injected failure after settlement write');
  });
  await rejected(tx, () => applyOrderLifecycle(tx, f.order.id, f.command), failure === 'omit-commission' ? 'complete atomic settlement' : 'Injected failure');
  fault.mockRestore();
  expect(await settlementState(tx, f.order.id)).toMatchObject({ status: 'PENDING_PAYMENT', paidAt: null, manualSettlement: null, marketplaceSettlement: null });
  expect(await tx.downloadEntitlement.count()).toBe(0); expect(await tx.fulfillmentJob.count()).toBe(0); expect(await tx.commissionEntry.count()).toBe(0);
  expect(await applyOrderLifecycle(tx, f.order.id, f.command)).toMatchObject({ ok: true, settled: true });
}));

it('enforces retained settlement, exact delivery/commission identities, and complete paid records in PostgreSQL', async () => rehearsal(async tx => {
  const f = await settlementFixture(tx);
  await rejected(tx, async () => {
    await tx.order.update({ where: { id: f.order.id }, data: { status: 'PAID', paidAt: new Date() } });
    await tx.$executeRawUnsafe('SET CONSTRAINTS ALL IMMEDIATE');
  }, 'complete atomic settlement');
  await applyOrderLifecycle(tx, f.order.id, f.command);
  const state = await settlementState(tx, f.order.id); const s = state.marketplaceSettlement!;
  const e = s.entitlements[0]; const job = s.fulfillmentJob!; const physical = job.items[0]; const c = s.commissionEntries[0];
  await rejected(tx, () => tx.marketplaceSettlement.delete({ where: { id: s.id } }), 'append-only');
  await rejected(tx, () => tx.downloadEntitlement.update({ where: { id: e.id }, data: { buyerId: f.author.id } }), 'append-only');
  await rejected(tx, () => tx.fulfillmentJob.update({ where: { id: job.id }, data: { shippingSnapshot: {} } }), 'append-only');
  await rejected(tx, () => tx.fulfillmentItem.delete({ where: { id: physical.id } }), 'append-only');
  await rejected(tx, () => tx.commissionEntry.update({ where: { id: c.id }, data: { amountPence: BigInt(1) } }), 'append-only');
  await rejected(tx, () => tx.order.update({ where: { id: f.order.id }, data: { paidAt: null } }), 'immutable');
  await rejected(tx, () => tx.downloadEntitlement.create({ data: { ...e, id: randomUUID(), buyerId: f.author.id, licenseSnapshot: json(e.licenseSnapshot) } }), 'exact sold digital');
  await rejected(tx, () => tx.fulfillmentItem.create({ data: { ...physical, id: randomUUID(), quantity: 99, manifest: json(physical.manifest) } }), 'exact sold physical');
  await rejected(tx, () => tx.commissionEntry.create({ data: { ...c, id: randomUUID(), amountPence: c.amountPence + BigInt(1), commissionRule: json(c.commissionRule) } }), 'sold terms');
  await rejected(tx, () => tx.commissionEntry.create({ data: { ...c, id: randomUUID(), commissionRule: json(c.commissionRule) } }), 'Unique constraint');
}));

// Only the restore orchestrator creates this invocation-owned database and its
// single-use marker. Normal integration runs never disable a committed barrier.
const scratchSource = /^\/batch7_restore_test_[0-9a-f]{24}_source$/.test(new URL(process.env.TEST_DATABASE_URL!).pathname);
it.runIf(scratchSource)('scratch-only committed acceptance races and retained sold editions', async () => {
  const [{ name }] = await db.$queryRaw<Array<{ name: string }>>`SELECT current_database() AS name`;
  expect(`/${name}`).toBe(new URL(process.env.TEST_DATABASE_URL!).pathname);
  expect(name).toMatch(/^batch7_restore_test_[0-9a-f]{24}_source$/);
  const claimed = await db.$queryRaw<Array<{ databaseName: string }>>`
    UPDATE "_RestoreAcceptanceOwner" SET "state" = 'RUNNING'
    WHERE "databaseName" = ${name} AND "state" = 'READY' RETURNING "databaseName"`;
  expect(claimed).toEqual([{ databaseName: name }]);
  expect(await db.order.count({ where: { origin: 'MARKETPLACE' } })).toBe(0);
  const printDoc = await PDFDocument.create(); printDoc.addPage([841.89, 595.28]);
  const readingDoc = await PDFDocument.create(); for (let i = 0; i < 8; i++) readingDoc.addPage([209.76, 297.64]);
  const masters = { print: Buffer.from(await printDoc.save()), reading: Buffer.from(await readingDoc.save()) };
  const f = await db.$transaction(tx => setup(tx, syntheticMarketplacePricing(), true, masters), { timeout: 30000 });
  enableForTest();
  await db.$executeRawUnsafe('ALTER TABLE "Order" DROP CONSTRAINT "Order_marketplace_not_yet_enabled"');
  const quote = () => db.$transaction(tx => createCheckoutQuote(tx, f.buyer.id, f.input));
  const orderIds = new Set<string>();
  const connectionCounts: number[] = [];
  async function race(requests: Array<{ buyerId: string; request: ReturnType<typeof acceptance> }>, conflict?: string) {
    let arrived = 0; let release!: () => void;
    const ready = new Promise<void>(resolve => { release = resolve; });
    const pids = new Set<number>();
    const timer = setTimeout(release, 10000);
    try {
      const results = await Promise.allSettled(requests.map(({ buyerId, request }) => {
        const client = { $transaction: (work: (tx: Prisma.TransactionClient) => Promise<unknown>) => db.$transaction(async tx => {
          const [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
          pids.add(pid);
          if (++arrived === requests.length) release();
          await ready;
          expect(arrived).toBe(requests.length);
          return work(tx);
        }, { timeout: 30000, maxWait: 10000 }) } as unknown as typeof db;
        return acceptMarketplaceQuote(buyerId, request, client);
      }));
      expect(pids.size).toBe(2); connectionCounts.push(pids.size);
      const success = results.filter(result => result.status === 'fulfilled').map(result => result.value);
      const rejected = results.filter(result => result.status === 'rejected');
      expect(success.filter(result => result.created)).toHaveLength(1);
      expect(rejected).toHaveLength(conflict ? 1 : 0);
      if (conflict) expect(String(rejected[0].reason)).toContain(conflict);
      else expect(success[0].order.id).toBe(success[1].order.id);
      orderIds.add(success[0].order.id);
      return success[0].order;
    } finally { clearTimeout(timer); }
  }
  const replayRequest = acceptance((await quote()).id);
  const replayOrder = await race([{ buyerId: f.buyer.id, request: replayRequest }, { buyerId: f.buyer.id, request: replayRequest }]);
  const consumed = await quote();
  await race([acceptance(consumed.id), acceptance(consumed.id)].map(request => ({ buyerId: f.buyer.id, request })), 'already has an order');
  const first = acceptance((await quote()).id);
  await race([first, { ...first, quoteId: (await quote()).id }].map(request => ({ buyerId: f.buyer.id, request })), 'different terms');
  const owned = acceptance((await quote()).id);
  await race([{ buyerId: f.buyer.id, request: owned }, { buyerId: f.author.id, request: owned }], 'Quote not found');

  // An independently committed service transaction must report a seal failure
  // and release both replay and quote-consumption identity before a retry.
  const failedRequest = acceptance((await quote()).id);
  const incomplete = { $transaction: (work: (tx: Prisma.TransactionClient) => Promise<unknown>) => db.$transaction(async tx => {
    const insert = vi.spyOn(tx.orderItem, 'createMany').mockResolvedValueOnce({ count: 0 });
    try {
      const result = await work(tx);
      expect(insert).toHaveBeenCalledOnce();
      expect(await tx.orderItem.count({ where: { order: { checkoutQuoteId: failedRequest.quoteId } } })).toBe(0);
      return result;
    } finally { insert.mockRestore(); }
  }) } as unknown as typeof db;
  const failedResult = await acceptMarketplaceQuote(f.buyer.id, failedRequest, incomplete).then(value => ({ value, error: null }), error => ({ value: null, error }));
  expect(await db.order.count({ where: { checkoutQuoteId: failedRequest.quoteId } })).toBe(0);
  expect(failedResult.error).toBeInstanceOf(Error);
  expect(String(failedResult.error)).toContain('complete sealed item total');
  orderIds.add((await acceptMarketplaceQuote(f.buyer.id, failedRequest, db)).order.id);
  // Separate sold order for external accounting; existing five-order acceptance
  // evidence stays unchanged and all extra rows remain in this owned scratch.
  const externalOrder = (await acceptMarketplaceQuote(f.buyer.id, acceptance((await quote()).id), db)).order;
  const lossOrder = (await acceptMarketplaceQuote(f.buyer.id, acceptance((await quote()).id), db)).order;
  const selfQuote = await db.$transaction(tx => createCheckoutQuote(tx, f.author.id, f.input));
  const selfLossOrder = (await acceptMarketplaceQuote(f.author.id, acceptance(selfQuote.id), db)).order;
  const cancellationOrders = await Promise.all(Array.from({ length: 6 }, async () =>
    (await acceptMarketplaceQuote(f.buyer.id, acceptance((await quote()).id), db)).order));
  const recoveryOrders = await Promise.all(Array.from({ length: 7 }, async () =>
    (await acceptMarketplaceQuote(f.buyer.id, acceptance((await quote()).id), db)).order));

  // Hold a committed withdrawal's transaction open until acceptance is observed
  // waiting on PostgreSQL's real lock, then verify it cannot use a stale listing.
  const withdrawnQuote = await quote();
  let releaseWithdrawal!: () => void; let withdrawalReady!: () => void;
  const release = new Promise<void>(resolve => { releaseWithdrawal = resolve; });
  const ready = new Promise<void>(resolve => { withdrawalReady = resolve; });
  const withdrawal = db.$transaction(async tx => {
    await withdrawListing(tx, f.author.id, f.listing.id, 1);
    withdrawalReady(); await release;
  }, { timeout: 30000 });
  const withdrawalResult = withdrawal.then(() => null, error => { withdrawalReady(); return error; });
  await ready;
  let waitingPid = 0;
  const waitingClient = { $transaction: (work: (tx: Prisma.TransactionClient) => Promise<unknown>) => db.$transaction(async tx => {
    const [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
    waitingPid = pid; return work(tx);
  }, { timeout: 30000 }) } as unknown as typeof db;
  const waiting = acceptMarketplaceQuote(f.buyer.id, acceptance(withdrawnQuote.id), waitingClient);
  const waitingResult = waiting.then(value => ({ value, error: null }), error => ({ value: null, error }));
  try {
    await expect.poll(async () => {
      const activity = await db.$queryRaw<Array<{ waiting: boolean }>>`
        SELECT "wait_event_type" = 'Lock' AS waiting FROM pg_stat_activity WHERE pid = ${waitingPid}`;
      return activity[0]?.waiting;
    }, { timeout: 10000 }).toBe(true);
  } finally { releaseWithdrawal(); }
  expect(await withdrawalResult).toBeNull();
  expect((await waitingResult).error).toMatchObject({ status: 409 });
  expect(await db.order.count({ where: { checkoutQuoteId: withdrawnQuote.id } })).toBe(0);
  await db.$transaction(tx => retireQuotePricing(tx, f.admin.id, f.selected.profile.id, 'End synthetic scratch acceptance scenario'));
  vi.restoreAllMocks();
  expect(await acceptMarketplaceQuote(f.buyer.id, replayRequest, db)).toEqual({ order: replayOrder, created: false });
  expect(await db.order.count({ where: { origin: 'MARKETPLACE' } })).toBe(orderIds.size + 3 + cancellationOrders.length + recoveryOrders.length);
  expect(await db.orderItem.count()).toBe((orderIds.size + 3 + cancellationOrders.length + recoveryOrders.length) * 2);
  expect(await db.paymentAttempt.count({ where: { orderId: { in: [...orderIds] } } })).toBe(0);
  expect(await db.vaultEntry.count({ where: { orderId: { in: [...orderIds] } } })).toBe(0);
  // These committed cases run ONLY in the invocation-owned scratch database.
  // The original accepted-request replay row stays unpaid for restore fidelity.
  const settlementOrderIds = [...orderIds].filter(id => id !== replayOrder.id).slice(0, 3);
  const settlementConnectionCounts: number[] = [];
  const manualCommand = { ...manualPayment, operatorId: f.admin.id };
  const manualRace = await Promise.all([0, 1].map(() => db.$transaction(async tx => {
    const [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
    return { pid, result: await applyOrderLifecycle(tx, settlementOrderIds[0], manualCommand) };
  }, { timeout: 30000 })));
  expect(new Set(manualRace.map(row => row.pid)).size).toBe(2);
  settlementConnectionCounts.push(new Set(manualRace.map(row => row.pid)).size);
  expect(manualRace.every(row => row.result.ok)).toBe(true);
  expect(manualRace.filter(row => row.result.ok && row.result.settled)).toHaveLength(1);

  const canonical = await db.$transaction(tx => canonicalFixture(tx, settlementOrderIds[1]));
  vi.spyOn(stripeService, 'retrieveStripeAccountContext').mockResolvedValue({ accountId: 'acct_synthetic', livemode: false });
  const provider = vi.spyOn(paymentProvider, 'readCanonicalAttempt').mockImplementation(async attempt => {
    expect(attempt.id).toBe(canonical.proof.attemptId);
    return structuredClone(canonical.proof);
  });
  const canonicalRace = await Promise.all([reconcileOrderPayment(settlementOrderIds[1]), recordAdminReconciliation(settlementOrderIds[1], f.admin.id)]);
  expect(canonicalRace.filter(result => result.settled)).toHaveLength(1);
  expect(canonicalRace.every(result => result.state === 'PAID' && !result.hold)).toBe(true);
  expect(provider).toHaveBeenCalled();
  const canonicalState = await db.$transaction(tx => settlementState(tx, settlementOrderIds[1]));
  const canonicalEvidence = canonicalState.marketplaceSettlement!.evidence;
  await reconcileOrderPayment(settlementOrderIds[1]);
  expect((await db.marketplaceSettlement.findUniqueOrThrow({ where: { orderId: settlementOrderIds[1] } })).evidence).toEqual(canonicalEvidence);
  const audit = await db.paymentEvent.findFirstOrThrow({ where: { orderId: settlementOrderIds[1], source: 'ADMIN_RECONCILIATION' } });
  expect(audit.status).toBe('PROCESSED');
  expect(audit.outcome).toContain('PAID');
  await db.user.update({ where: { id: f.admin.id }, data: { role: 'USER' } });
  await expect(recordAdminReconciliation(settlementOrderIds[1], f.admin.id)).rejects.toThrow('administrator');
  await db.user.update({ where: { id: f.admin.id }, data: { role: 'ADMIN' } });
  vi.restoreAllMocks();

  const beforeFailure = await db.$transaction(tx => settlementState(tx, settlementOrderIds[2]));
  const failedSettlement = await db.$transaction(async tx => {
    vi.spyOn(tx.commissionEntry, 'create').mockResolvedValue({} as never);
    return applyOrderLifecycle(tx, settlementOrderIds[2], manualCommand);
  }).then(value => ({ value, error: null }), error => ({ value: null, error }));
  expect(String(failedSettlement.error)).toContain('complete atomic settlement');
  expect(await db.$transaction(tx => settlementState(tx, settlementOrderIds[2]))).toEqual(beforeFailure);
  vi.restoreAllMocks();
  expect(await db.$transaction(tx => applyOrderLifecycle(tx, settlementOrderIds[2], manualCommand))).toMatchObject({ ok: true, settled: true });
  for (const orderId of settlementOrderIds) {
    const settled = await db.$transaction(tx => settlementState(tx, orderId));
    expect(settled.marketplaceSettlement?.entitlements).toHaveLength(1);
    expect(settled.marketplaceSettlement?.fulfillmentJob?.items).toHaveLength(1);
    expect(settled.marketplaceSettlement?.commissionEntries).toHaveLength(2);
    expect(settled.vaultEntries).toEqual([]);
  }
  // Actual purchaser service and durable limiter/audit writes, only in owned
  // scratch. Storage facts are mocked; this is not live S3/customer-save proof.
  const downloadGrant = await db.downloadEntitlement.findFirstOrThrow({ where: { settlement: { orderId: settlementOrderIds[0] } } });
  const downloadRequest = () => new Request(`http://localhost/api/purchases/${downloadGrant.id}/downloads?kind=print`, { headers: { 'sec-fetch-site': 'same-origin', 'x-forwarded-for': '127.0.0.1' } });
  const metadata = (key: string) => ({ size: key.includes('/reading/') ? masters.reading.length : masters.print.length,
    contentType: 'application/pdf', versionId: key.includes('/reading/') ? 'synthetic-reading-v1' : 'synthetic-v1' });
  const headObject = vi.spyOn(storage, 'headS3Object').mockImplementation(async key => metadata(key));
  const corruptBody = Readable.from([Buffer.alloc(masters.print.length, 97)]);
  const openObject = vi.spyOn(storage, 'openS3Object').mockResolvedValue({ body: corruptBody, ...metadata('print') });
  const headResponse = await purchasedPdfResponse(downloadRequest(), downloadGrant.id, downloadGrant.buyerId, 'HEAD');
  expect(headResponse.status).toBe(200); expect(headResponse.body).toBeNull(); expect(openObject).not.toHaveBeenCalled();
  const corruptResponse = await purchasedPdfResponse(downloadRequest(), downloadGrant.id, downloadGrant.buyerId, 'GET');
  expect(corruptResponse.status).toBe(200); await expect(corruptResponse.arrayBuffer()).rejects.toThrow('PDF transfer failed');
  expect(corruptBody.destroyed).toBe(true);
  headObject.mockClear();
  expect((await purchasedPdfResponse(downloadRequest(), downloadGrant.id, f.admin.id, 'GET')).status).toBe(404);
  expect(headObject).not.toHaveBeenCalled();
  await db.order.update({ where: { id: settlementOrderIds[0] }, data: { paymentHold: true } });
  expect((await purchasedPdfResponse(downloadRequest(), downloadGrant.id, downloadGrant.buyerId, 'HEAD')).status).toBe(409);
  expect(headObject).not.toHaveBeenCalled();
  await db.order.update({ where: { id: settlementOrderIds[0] }, data: { paymentHold: false } });
  openObject.mockImplementation(async key => { const bytes = key.includes('/reading/') ? masters.reading : masters.print;
    return { body: Readable.from([bytes.subarray(0, 128), bytes.subarray(128, 256), bytes.subarray(256)]), ...metadata(key) }; });
  // Native Chromium downloads through the actual purchaser service and durable
  // PostgreSQL audits. The adapter supplies a controlled test session only.
  const server = createServer(async (req, res) => {
    try {
      const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      if (req.url === '/') { res.setHeader('Content-Type', 'text/html'); res.end(`<a href="/api/purchases/${downloadGrant.id}/downloads?kind=print">Print PDF</a><a href="/api/purchases/${downloadGrant.id}/downloads?kind=reading">Reading PDF</a>`); return; }
      const headers = new Headers(); for (const [name, value] of Object.entries(req.headers)) if (typeof value === 'string') headers.set(name, value);
      const result = await purchasedPdfResponse(new Request(origin + req.url, { headers }), downloadGrant.id, downloadGrant.buyerId, 'GET');
      res.statusCode = result.status; result.headers.forEach((value, name) => res.setHeader(name, value));
      if (result.body) await pipeline(Readable.fromWeb(result.body as never), res); else res.end();
    } catch { res.destroy(); }
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  const nativeFiles: Array<{ kind: string; bytes: number; sha256: string; pages: number }> = [];
  try {
    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage();
    await page.goto(`http://127.0.0.1:${(server.address() as { port: number }).port}`);
    for (const kind of ['print', 'reading'] as const) {
      const pending = page.waitForEvent('download'); await page.getByRole('link', { name: kind === 'print' ? 'Print PDF' : 'Reading PDF', exact: true }).click();
      const download = await pending; expect(await download.failure()).toBeNull();
      const bytes = await readFile((await download.path())!); expect(bytes).toEqual(masters[kind]);
      const pages = (await PDFDocument.load(bytes)).getPageCount(); expect(pages).toBe(kind === 'print' ? 1 : 8);
      nativeFiles.push({ kind, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), pages });
    }
  } finally { await browser?.close(); await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); }
  // Hold only Date fixed for a complete window, leaving I/O timers real. Earlier
  // downloads may cross a window boundary on a loaded qualification machine.
  let limited: Response | undefined;
  vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date());
  try {
    for (let i = 0; i <= PURCHASE_DOWNLOAD_LIMITS.entitlement; i++) limited = await purchasedPdfResponse(downloadRequest(), downloadGrant.id, downloadGrant.buyerId, 'HEAD');
    expect(limited!.status).toBe(429); expect(limited!.headers.get('retry-after')).toBeTruthy();
  } finally { vi.useRealTimers(); }
  const observations = await db.purchasedDownloadEvent.findMany({ where: { request: { entitlementId: downloadGrant.id } } });
  expect(observations.map(row => row.outcome)).toEqual(expect.arrayContaining(['HEAD_VERIFIED', 'STREAM_STARTED', 'FAILED', 'DENIED', 'RATE_LIMITED', 'SOURCE_VERIFIED']));
  expect(observations.filter(row => row.outcome === 'SOURCE_VERIFIED')).toHaveLength(2);
  // Actual committed production transfers, still only in this owned scratch DB.
  enableForTest();
  vi.stubEnv('MARKETPLACE_PRODUCTION_SECRET', productionSecret);
  const productionJob = await db.fulfillmentJob.findUniqueOrThrow({ where: { orderId: settlementOrderIds[0] }, include: { items: true } });
  const productionItem = productionJob.items[0];
  openObject.mockImplementation(async () => ({ body: Readable.from([masters.print.subarray(0, 128), masters.print.subarray(128, 256), masters.print.subarray(256)]), ...metadata('print') }));
  const productionHead = await productionPdfResponse(productionRequest(productionJob.id, productionItem.id, 'HEAD'), productionJob.id, productionItem.id);
  expect(productionHead.status).toBe(200); expect(productionHead.body).toBeNull();
  const productionGet = await productionPdfResponse(productionRequest(productionJob.id, productionItem.id), productionJob.id, productionItem.id);
  expect(Buffer.from(await productionGet.arrayBuffer())).toEqual(masters.print);
  const interrupted = await productionPdfResponse(productionRequest(productionJob.id, productionItem.id), productionJob.id, productionItem.id);
  const productionReader = interrupted.body!.getReader(); expect((await productionReader.read()).value?.byteLength).toBe(128);
  await db.order.update({ where: { id: productionJob.orderId }, data: { paymentHold: true } });
  await expect(productionReader.read()).rejects.toThrow('PDF transfer failed');
  await db.order.update({ where: { id: productionJob.orderId }, data: { paymentHold: false } });
  const rotated = await productionPdfResponse(productionRequest(productionJob.id, productionItem.id), productionJob.id, productionItem.id);
  const rotatedReader = rotated.body!.getReader(); expect((await rotatedReader.read()).value?.byteLength).toBe(128);
  vi.stubEnv('MARKETPLACE_PRODUCTION_SECRET', 'synthetic-rotated-production-transfer-credential');
  await expect(rotatedReader.read()).rejects.toThrow('PDF transfer failed');
  vi.stubEnv('MARKETPLACE_PRODUCTION_SECRET', productionSecret);
  const productionAudits = await db.productionDownloadRequest.findMany({ where: { jobId: productionJob.id }, include: { events: true } });
  expect(productionAudits).toHaveLength(4);
  const productionVerification = { jobId: productionJob.id, itemId: productionItem.id, artifactId: productionItem.printArtifactId,
    requestIds: productionAudits.map(row => row.id), bytes: masters.print.length, sha256: createHash('sha256').update(masters.print).digest('hex'),
    outcomes: productionAudits.flatMap(row => row.events.map(event => event.outcome)).sort(), holdStopsLaterChunks: true, rotationStopsLaterChunks: true };
  expect(productionVerification.outcomes).toEqual(['FAILED', 'FAILED', 'HEAD_VERIFIED', 'SOURCE_VERIFIED', 'STREAM_STARTED', 'STREAM_STARTED', 'STREAM_STARTED']);
  vi.restoreAllMocks();

  // Finance mutations commit only in this invocation-owned scratch database.
  // Rendezvous occurs before finance locks, never while both hold shared money.
  const financeConnectionCounts: number[] = [];
  async function financeRace<T>(works: Array<(tx: Prisma.TransactionClient) => Promise<T>>, counts = financeConnectionCounts) {
    let arrivals = 0; let release!: () => void;
    const ready = new Promise<void>(resolve => { release = resolve; });
    const pids = new Set<number>(), timer = setTimeout(release, 10000);
    try {
      const results = await Promise.allSettled(works.map(work => db.$transaction(async tx => {
        const [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
        pids.add(pid); if (++arrivals === works.length) release();
        await ready; expect(arrivals).toBe(works.length); return work(tx);
      }, { timeout: 30000, maxWait: 10000 })));
      expect(pids.size).toBe(2); counts.push(pids.size); return results;
    } finally { clearTimeout(timer); }
  }
  function fulfilled<T>(results: PromiseSettledResult<T>[]) {
    return results.map(result => { if (result.status === 'rejected') throw result.reason; return result.value; });
  }
  // Reservation races commit only in the owned scratch. No printer or production start.
  enableForTest(); vi.stubEnv('MARKETPLACE_PRODUCTION_SECRET', productionSecret);
  const leaseCounts: number[] = [], reservationTerms = await db.$transaction(tx => prepareProductionReservation(tx, leaseOperator(), productionJob.id, productionItem.id));
  const reservationInput = { requestKey: randomUUID(), requirementsDigest: reservationTerms.requirementsDigest, leaseSeconds: 60 };
  const reservations = fulfilled(await financeRace([0, 1].map(() => tx => reserveProductionItem(tx, leaseOperator(), productionJob.id, productionItem.id, reservationInput)), leaseCounts));
  expect(reservations.filter(row => row.created)).toHaveLength(1);
  expect(reservations[0].reservation.claimId).toBe(reservations[1].reservation.claimId);
  const reservationId = reservations[0].reservation.claimId;
  const renewInput = { kind: 'RENEW', requestKey: randomUUID(), claimSequence: 1, eventSequence: 0, leaseSeconds: 120 };
  const renewals = fulfilled(await financeRace([0, 1].map(() => tx => updateProductionLease(tx, leaseOperator(), productionJob.id, productionItem.id, reservationId, renewInput)), leaseCounts));
  expect(renewals.filter(row => row.created)).toHaveLength(1);
  const releaseInput = leaseRelease(1, 1);
  const releasesUnstarted = fulfilled(await financeRace([0, 1].map(() => tx => updateProductionLease(tx, leaseOperator(), productionJob.id, productionItem.id, reservationId, releaseInput)), leaseCounts));
  expect(releasesUnstarted.filter(row => row.created)).toHaveLength(1);
  const failedReservationKey = randomUUID(), failedReservation = new Error('SYNTHETIC_RESERVATION_POST_INSERT_FAILURE');
  await expect(db.$transaction(async tx => {
    await reserveProductionItem(tx, leaseOperator(), productionJob.id, productionItem.id, { ...reservationInput, requestKey: failedReservationKey });
    throw failedReservation;
  })).rejects.toBe(failedReservation);
  expect(await db.productionClaim.count({ where: { itemId: productionItem.id, requestKey: failedReservationKey } })).toBe(0);
  let holdReady!: () => void, releaseHold!: () => void;
  const holdReadyPromise = new Promise<void>(resolve => { holdReady = resolve; });
  const holdReleasePromise = new Promise<void>(resolve => { releaseHold = resolve; });
  let holdPid = 0, reservationPid = 0;
  const heldReservation = db.$transaction(async tx => {
    holdPid = (await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`)[0].pid;
    await tx.order.update({ where: { id: productionJob.orderId }, data: { paymentHold: true } });
    holdReady(); await holdReleasePromise;
  }, { timeout: 30000 });
  void heldReservation.catch(() => { holdReady(); releaseHold(); });
  await holdReadyPromise;
  const waitingReservation = db.$transaction(async tx => {
    reservationPid = (await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`)[0].pid;
    return reserveProductionItem(tx, leaseOperator(), productionJob.id, productionItem.id, { ...reservationInput, requestKey: randomUUID() });
  }, { timeout: 30000 }).then(value => ({ value, error: null }), error => ({ value: null, error }));
  try {
    await expect.poll(async () => (await db.$queryRaw<{ waiting: boolean }[]>`SELECT ${holdPid}::integer = ANY(pg_blocking_pids(${reservationPid}::integer)) AS waiting`)[0].waiting).toBe(true);
  } finally { releaseHold(); }
  await heldReservation;
  expect(String((await waitingReservation).error)).toContain('review');
  await db.order.update({ where: { id: productionJob.orderId }, data: { paymentHold: false } });
  const competingReservations = await financeRace([0, 1].map(() => tx => reserveProductionItem(tx, leaseOperator(), productionJob.id, productionItem.id,
    { ...reservationInput, requestKey: randomUUID() })), leaseCounts);
  expect(competingReservations.filter(row => row.status === 'fulfilled')).toHaveLength(1);
  expect(competingReservations.filter(row => row.status === 'rejected')).toHaveLength(1);
  const claimedRows = await db.productionClaim.findMany({ where: { itemId: productionItem.id }, orderBy: { sequence: 'asc' }, include: { events: true } });
  expect(claimedRows).toHaveLength(2); expect(claimedRows[0].events).toHaveLength(2); expect(claimedRows[1].events).toHaveLength(0);
  const leaseVerification = { jobId: productionJob.id, itemId: productionItem.id, claimIds: claimedRows.map(row => row.id),
    eventIds: claimedRows[0].events.map(row => row.id), connectionCounts: leaseCounts, requirementsDigest: reservationTerms.requirementsDigest,
    exactReplayNoExtension: true, explicitClearance: true, competingClaimBlocked: true, failureRollback: true, holdWaitRevalidated: true };

  // Original-run records commit only in this owned scratch; no machine/provider dispatch.
  const executionJob = await db.fulfillmentJob.findUniqueOrThrow({ where: { orderId: settlementOrderIds[2] }, include: { items: true } });
  const executionItem = executionJob.items[0], executionCounts: number[] = [];
  const executionTerms = await db.$transaction(tx => prepareProductionReservation(tx, leaseOperator(), executionJob.id, executionItem.id));
  const claimInput = { requestKey: randomUUID(), requirementsDigest: executionTerms.requirementsDigest, leaseSeconds: 300 };
  let executionClaim = (await db.$transaction(tx => reserveProductionItem(tx, leaseOperator(), executionJob.id, executionItem.id, claimInput))).reservation;
  const recordExecution = (tx: Prisma.TransactionClient, raw: unknown) => recordProductionExecution(tx, leaseOperator(), executionJob.id, executionItem.id, executionClaim.claimId, raw);
  const postStartFailure = new Error('SYNTHETIC_POST_START_INSERT_FAILURE');
  await expect(db.$transaction(async tx => { await recordExecution(tx, executionAction()); throw postStartFailure; })).rejects.toBe(postStartFailure);
  expect(await db.productionExecutionEvent.count({ where: { claimId: executionClaim.claimId } })).toBe(0);
  async function executionWaitProbe(mode: 'HOLD' | 'ROTATE') {
    let ready!: () => void, release!: () => void, blockerPid = 0, waiterPid = 0;
    const readyPromise = new Promise<void>(resolve => { ready = resolve; }), releasePromise = new Promise<void>(resolve => { release = resolve; });
    const blocker = db.$transaction(async tx => {
      blockerPid = (await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`)[0].pid;
      await tx.order.update({ where: { id: executionJob.orderId }, data: { paymentHold: mode === 'HOLD' } });
      ready(); await releasePromise;
    }, { timeout: 30000 });
    void blocker.catch(() => { ready(); release(); }); await readyPromise;
    const waiter = db.$transaction(async tx => {
      waiterPid = (await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`)[0].pid;
      return recordExecution(tx, executionAction());
    }, { timeout: 30000 }).then(value => ({ value, error: null }), error => ({ value: null, error }));
    try {
      await expect.poll(async () => (await db.$queryRaw<{ waiting: boolean }[]>`SELECT ${blockerPid}::integer = ANY(pg_blocking_pids(${waiterPid}::integer)) AS waiting`)[0].waiting).toBe(true);
      if (mode === 'ROTATE') vi.stubEnv('MARKETPLACE_PRODUCTION_SECRET', 'synthetic-rotated-execution-credential');
    } finally { release(); }
    try {
      await blocker;
      const result = await waiter;
      if (mode === 'HOLD') expect(String(result.error)).toContain('review'); else expect(result.error).toMatchObject({ status: 401 });
    } finally {
      vi.stubEnv('MARKETPLACE_PRODUCTION_SECRET', productionSecret);
      await db.order.update({ where: { id: executionJob.orderId }, data: { paymentHold: false } });
    }
  }
  await executionWaitProbe('HOLD'); await executionWaitProbe('ROTATE');
  let startInput = executionAction(), releasedClaimId: string | null = null;
  const startRelease = await financeRace<unknown>([tx => recordExecution(tx, startInput),
    tx => updateProductionLease(tx, leaseOperator(), executionJob.id, executionItem.id, executionClaim.claimId, leaseRelease())], executionCounts);
  expect(startRelease.filter(row => row.status === 'fulfilled')).toHaveLength(1);
  if (startRelease[1].status === 'fulfilled') {
    releasedClaimId = executionClaim.claimId;
    executionClaim = (await db.$transaction(tx => reserveProductionItem(tx, leaseOperator(), executionJob.id, executionItem.id,
      { ...claimInput, requestKey: randomUUID() }))).reservation;
    startInput = { ...executionAction(), claimSequence: executionClaim.claimSequence };
  }
  const startReplays = fulfilled(await financeRace([0, 1].map(() => tx => recordExecution(tx, startInput)), executionCounts));
  expect(startReplays.filter(row => row.created)).toHaveLength(releasedClaimId ? 1 : 0);
  const competingProgress = await financeRace([1, 2].map(quantity => tx => recordExecution(tx,
    { ...executionAction('PRODUCED', 1, quantity), claimSequence: executionClaim.claimSequence })), executionCounts);
  expect(competingProgress.filter(row => row.status === 'fulfilled')).toHaveLength(1);
  for (const [kind, sequence] of [['PRODUCED', 2], ['SHIPPED', 3], ['DELIVERED', 4]] as const) {
    const action = { ...executionAction(kind, sequence), claimSequence: executionClaim.claimSequence };
    const result = fulfilled(await financeRace([0, 1].map(() => tx => recordExecution(tx, action)), executionCounts));
    expect(result.filter(row => row.created)).toHaveLength(1);
  }
  const executionEvents = await db.productionExecutionEvent.findMany({ where: { claimId: executionClaim.claimId }, orderBy: { sequence: 'asc' } });
  expect(executionEvents.map(row => row.kind)).toEqual(['START', 'PRODUCED', 'PRODUCED', 'SHIPPED', 'DELIVERED']);
  expect(executionEvents.at(-1)).toMatchObject({ producedQuantity: 3, shippedQuantity: 3, deliveredQuantity: 3 });
  const executionVerification = { jobId: executionJob.id, itemId: executionItem.id, claimId: executionClaim.claimId,
    claimSequence: executionClaim.claimSequence, releasedClaimId, eventIds: executionEvents.map(row => row.id), connectionCounts: executionCounts,
    atomicStartRelease: true, failureRollback: true, holdWaitRevalidated: true, rotationWaitRevalidated: true };
  vi.restoreAllMocks();
  const policy = await db.$transaction(tx => recordCommissionPolicy(tx, f.admin.id,
    { physicalHoldDays: 0, digitalHoldDays: 0, evidenceReference: 'Explicit synthetic restore policy; not launch approval' }));
  const manualItems = await Promise.all([settlementOrderIds[0], settlementOrderIds[2]].map(orderId =>
    db.orderItem.findFirstOrThrow({ where: { orderId, format: 'DIGITAL' } })));
  const releases: Awaited<ReturnType<typeof releaseDigitalCommission>>['release'][] = [];
  for (const item of manualItems) releases.push((await db.$transaction(tx => releaseDigitalCommission(tx, f.admin.id, item.id, policy.id))).release);
  expect(releases[0].amountPence).toBe(releases[1].amountPence);
  const paidInput = { requestKey: randomUUID(), amountPence: releases[0].amountPence.toString() };
  const paidReservations = fulfilled(await financeRace([0, 1].map(() => tx => reserveAuthorPayout(tx, f.admin.id, f.author.id, paidInput))));
  expect(paidReservations.filter(row => row.created)).toHaveLength(1);
  expect(paidReservations[0].payout.id).toBe(paidReservations[1].payout.id);
  const paidPayout = paidReservations[0].payout;
  expect(paidPayout.allocations[0].releaseId).toBe(releases[0].id);
  const paidEvidence = { confirmed: true, status: 'PAID', externalReference: `synthetic-${randomUUID()}`,
    explanation: 'Synthetic independently verified transfer; no banking operation', paidAt: new Date(Date.now() - 1000).toISOString() };
  const paidResults = fulfilled(await financeRace([0, 1].map(() => tx => resolveAuthorPayout(tx, f.admin.id, paidPayout.id, paidEvidence))));
  expect(paidResults.filter(row => row.created)).toHaveLength(1);
  expect(paidResults[0].resolution.id).toBe(paidResults[1].resolution.id);

  // Distinct keys compete for the same remaining money. Exactly one may reserve.
  const competingInputs = [0, 1].map(() => ({ requestKey: randomUUID(), amountPence: releases[1].amountPence.toString() }));
  const competing = await financeRace(competingInputs.map(input => tx => reserveAuthorPayout(tx, f.admin.id, f.author.id, input)));
  const winner = competing.find(row => row.status === 'fulfilled')!;
  expect(competing.filter(row => row.status === 'fulfilled')).toHaveLength(1);
  expect(competing.filter(row => row.status === 'rejected')).toHaveLength(1);
  expect(String((competing.find(row => row.status === 'rejected') as PromiseRejectedResult).reason)).toContain('available');
  if (winner.status !== 'fulfilled') throw new Error('Missing payout winner');
  const competingPayout = winner.value.payout;
  await db.$transaction(tx => recordUnknownPayout(tx, f.admin.id, competingPayout.id, 'Synthetic bank response unavailable; retain unknown reservation'));
  await db.$transaction(tx => resolveAuthorPayout(tx, f.admin.id, competingPayout.id, { confirmed: true, status: 'NOT_PAID',
    externalReference: `synthetic-${randomUUID()}`, explanation: 'Synthetic bank reconciliation explicitly confirms no competing transfer', paidAt: null }));
  // Leave real positive availability before the reversal, so a stale balance
  // would incorrectly authorize the waiting request. The partial payout remains unknown.
  const partialAmount = releases[1].amountPence / BigInt(2); expect(partialAmount).toBeGreaterThan(BigInt(0));
  const unknownPayout = (await db.$transaction(tx => reserveAuthorPayout(tx, f.admin.id, f.author.id,
    { requestKey: randomUUID(), amountPence: partialAmount.toString() }))).payout;
  await db.$transaction(tx => recordUnknownPayout(tx, f.admin.id, unknownPayout.id, 'Synthetic partial bank transfer response unavailable; retain reservation'));
  const manualRefundInput = refundInput(manualItems[0].id, manualItems[0].grossPence, 1);
  const refundReservations = fulfilled(await financeRace([0, 1].map(() => tx => reserveMarketplaceRefund(tx, f.admin.id, manualItems[0].orderId, manualRefundInput))));
  expect(refundReservations.filter(row => row.created)).toHaveLength(1);
  expect(refundReservations[0].refund.id).toBe(refundReservations[1].refund.id);
  const manualRefund = refundReservations[0].refund, manualEvidence = manualRefundResult();
  // Missing side effects must roll back a real independent commit, not only a savepoint.
  await expect(db.$transaction(async tx => {
    const omission = vi.spyOn(tx.commissionEntry, 'create').mockResolvedValueOnce({} as never);
    try { return await resolveMarketplaceRefund(tx, f.admin.id, manualRefund.id, manualEvidence); }
    finally { omission.mockRestore(); }
  })).rejects.toThrow('atomic reversal');
  expect(await db.refundResolution.findUnique({ where: { refundId: manualRefund.id } })).toBeNull();
  expect(await db.commissionEntry.count({ where: { orderId: manualItems[0].orderId, kind: 'REVERSAL' } })).toBe(0);

  // Observe a genuine PostgreSQL wait, then require fresh balance validation.
  expect(BigInt((await db.$transaction(tx => authorCommissionBalances(tx, f.author.id))).availablePence)).toBeGreaterThan(BigInt(0));
  let letResolutionCommit!: () => void; let resolutionReady!: () => void;
  const commitResolution = new Promise<void>(resolve => { letResolutionCommit = resolve; });
  const readyResolution = new Promise<void>(resolve => { resolutionReady = resolve; });
  let resolutionPid = 0, payoutPid = 0;
  const resolving = db.$transaction(async tx => {
    const [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`; resolutionPid = pid;
    const result = await resolveMarketplaceRefund(tx, f.admin.id, manualRefund.id, manualEvidence);
    resolutionReady(); await commitResolution; return result;
  }, { timeout: 30000 }).then(value => ({ value, error: null }), error => { resolutionReady(); return { value: null, error }; });
  await readyResolution;
  const blockedInput = { requestKey: randomUUID(), amountPence: '1' };
  const waitingPayout = db.$transaction(async tx => {
    const [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`; payoutPid = pid;
    return reserveAuthorPayout(tx, f.admin.id, f.author.id, blockedInput);
  }, { timeout: 30000 }).then(value => ({ value, error: null }), error => ({ value: null, error }));
  try {
    await expect.poll(async () => (await db.$queryRaw<Array<{ waiting: boolean }>>`
      SELECT wait_event_type = 'Lock' AS waiting FROM pg_stat_activity WHERE pid = ${payoutPid}`)[0]?.waiting,
    { timeout: 10000 }).toBe(true);
  } finally { letResolutionCommit(); }
  expect((await resolving).error).toBeNull(); expect(String((await waitingPayout).error)).toContain('available');
  expect(new Set([resolutionPid, payoutPid]).size).toBe(2); financeConnectionCounts.push(2);
  expect(await db.authorPayout.count({ where: { authorId: f.author.id, requestKey: blockedInput.requestKey } })).toBe(0);
  const negativeWhileReserved = await db.$transaction(tx => authorCommissionBalances(tx, f.author.id));
  expect(negativeWhileReserved).toMatchObject({ availablePence: (-partialAmount).toString(),
    paidPence: paidInput.amountPence, reservedPence: partialAmount.toString() });
  const unpaidEvidence = { confirmed: true, status: 'NOT_PAID', externalReference: `synthetic-${randomUUID()}`,
    explanation: 'Synthetic bank reconciliation explicitly confirms no transfer', paidAt: null };
  const unpaidResults = fulfilled(await financeRace([0, 1].map(() => tx => resolveAuthorPayout(tx, f.admin.id, unknownPayout.id, unpaidEvidence))));
  expect(unpaidResults.filter(row => row.created)).toHaveLength(1);
  expect((await db.$transaction(tx => authorCommissionBalances(tx, f.author.id))).availablePence).toBe('0');
  const secondManualRefund = (await db.$transaction(tx => reserveMarketplaceRefund(tx, f.admin.id, manualItems[1].orderId,
    refundInput(manualItems[1].id, manualItems[1].grossPence, 1)))).refund;
  await db.$transaction(tx => resolveMarketplaceRefund(tx, f.admin.id, secondManualRefund.id, manualRefundResult()));
  const carriedBalance = await db.$transaction(tx => authorCommissionBalances(tx, f.author.id));
  expect(carriedBalance).toMatchObject({ availablePence: (-releases[0].amountPence).toString(), paidPence: paidInput.amountPence, reservedPence: '0' });

  // A separate connection must see the committed dispatch, and acquire the
  // order/author locks, inside provider work. A lost response retains its key.
  const stripeItem = await db.orderItem.findFirstOrThrow({ where: { orderId: settlementOrderIds[1], format: 'DIGITAL' } });
  const stripeRefund = (await db.$transaction(tx => reserveMarketplaceRefund(tx, f.admin.id, stripeItem.orderId, refundInput(stripeItem.id, 1)))).refund;
  vi.stubEnv('MARKETPLACE_STRIPE_ACCOUNT_ID', 'acct_synthetic'); vi.stubEnv('MARKETPLACE_STRIPE_MODE', 'test');
  vi.spyOn(stripeService, 'retrieveStripeAccountContext').mockResolvedValue({ accountId: 'acct_synthetic', livemode: false });
  const discovery = vi.spyOn(refundProvider, 'discoverMarketplaceProviderRefund').mockResolvedValue(null);
  const receipt = { ...(stripeRefund.providerRequest as unknown as refundProvider.MarketplaceRefundProviderRequest), id: `re_${randomUUID()}`, status: 'succeeded' };
  let dispatchVisibleBeforeProvider = false;
  const refundCreate = vi.spyOn(refundProvider, 'createMarketplaceProviderRefund').mockImplementation(async (request, key) => {
    await db.$transaction(async tx => {
      await tx.$executeRawUnsafe("SET LOCAL lock_timeout = '2s'");
      await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${stripeItem.orderId} FOR UPDATE NOWAIT`;
      const [{ unlocked }] = await tx.$queryRaw<Array<{ unlocked: boolean }>>`SELECT pg_try_advisory_xact_lock(741005, hashtext(${f.author.id})) AS unlocked`;
      expect(unlocked).toBe(true);
      const dispatch = await tx.refundDispatch.findUniqueOrThrow({ where: { refundId: stripeRefund.id } });
      expect(key).toBe(dispatch.idempotencyKey); expect(request).toEqual(stripeRefund.providerRequest);
      dispatchVisibleBeforeProvider = true;
    });
    throw new Error('Synthetic refund response lost after provider work');
  });
  await expect(issueMarketplaceRefund(stripeRefund.id, f.admin.id, db)).rejects.toThrow('response lost');
  expect(dispatchVisibleBeforeProvider).toBe(true);
  const dispatch = await db.refundDispatch.findUniqueOrThrow({ where: { refundId: stripeRefund.id }, include: { observations: true } });
  expect(dispatch.observations.map(row => row.outcome)).toEqual(['PROVIDER_OUTCOME_UNKNOWN']);
  let discovered = 0; let releaseDiscovery!: () => void;
  const discoveriesReady = new Promise<void>(resolve => { releaseDiscovery = resolve; });
  const discoveryTimer = setTimeout(releaseDiscovery, 10000);
  discovery.mockImplementation(async () => {
    if (++discovered === 2) releaseDiscovery(); await discoveriesReady; expect(discovered).toBe(2); return receipt;
  });
  try {
    const recovered = await Promise.all([0, 1].map(() => issueMarketplaceRefund(stripeRefund.id, f.admin.id, db)));
    expect(recovered[0]).toEqual(recovered[1]); expect(recovered[0].providerRefundId).toBe(receipt.id);
  } finally { clearTimeout(discoveryTimer); }
  expect(refundCreate).toHaveBeenCalledOnce(); expect(await db.refundDispatch.count({ where: { refundId: stripeRefund.id } })).toBe(1);
  expect(await db.refundReceipt.count({ where: { dispatchId: dispatch.id } })).toBe(1);
  expect(await db.refundResolution.count({ where: { refundId: stripeRefund.id } })).toBe(0);
  const canonicalRefund = { id: receipt.id, chargeId: 'ch_synthetic', amountMinor: 1, currency: 'GBP', status: 'pending' };
  const refundFacts = vi.spyOn(paymentProvider, 'readCanonicalAttempt').mockImplementation(async attempt => {
    expect(attempt.id).toBe(canonical.proof.attemptId); return { ...canonical.proof, refunds: [{ ...canonicalRefund }] };
  });
  await expect(reconcileMarketplaceRefund(stripeRefund.id, f.admin.id)).rejects.toThrow('Keep its reservation');
  expect(await db.refundResolution.count({ where: { refundId: stripeRefund.id } })).toBe(0);
  canonicalRefund.status = 'succeeded';
  const reconciled = await Promise.all([0, 1].map(() => reconcileMarketplaceRefund(stripeRefund.id, f.admin.id)));
  expect(reconciled.filter(row => row.created)).toHaveLength(1); expect(reconciled[0].resolution.id).toBe(reconciled[1].resolution.id);
  const refundAuditIds = (await db.paymentEvent.findMany({ where: { orderId: stripeItem.orderId, source: 'ADMIN_RECONCILIATION' } })).map(row => row.id);
  expect(refundFacts).toHaveBeenCalled();
  refundFacts.mockClear(); await db.user.update({ where: { id: f.admin.id }, data: { role: 'USER' } });
  await expect(reconcileMarketplaceRefund(stripeRefund.id, f.admin.id)).rejects.toThrow('administrator');
  expect(refundFacts).not.toHaveBeenCalled(); await db.user.update({ where: { id: f.admin.id }, data: { role: 'ADMIN' } });
  const stripeGrant = await db.downloadEntitlement.findUniqueOrThrow({ where: { orderItemId: stripeItem.id } });
  const purchaseBeforeReview = (await findPurchasedEdition(f.buyer.id, stripeGrant.id, db))!;
  expect(purchasedEditionView(purchaseBeforeReview, f.buyer.id).access).toBe('PAYMENT_HOLD');
  const reviewedFingerprint = (purchaseBeforeReview.settlement.order.paymentSummary as Prisma.JsonObject).fingerprint as string;
  await expect(releasePaymentHold(stripeItem.orderId, f.admin.id, '0'.repeat(64), 'Synthetic obsolete refund review')).rejects.toThrow('changed');
  await releasePaymentHold(stripeItem.orderId, f.admin.id, reviewedFingerprint, 'Synthetic exact allocated refund review, no live money operation');
  expect(purchasedEditionView((await findPurchasedEdition(f.buyer.id, stripeGrant.id, db))!, f.buyer.id).access).toBe('AVAILABLE');
  expect(await db.$transaction(tx => financeEligibility(tx, stripeItem.orderId))).toBe(true);
  const refundEligibilityReview = await db.paymentEvent.findFirstOrThrow({ where: { orderId: stripeItem.orderId, source: 'ADMIN_REVIEW' } });
  releases.push((await db.$transaction(tx => releaseDigitalCommission(tx, f.admin.id, stripeItem.id, policy.id))).release);
  vi.spyOn(storage, 'headS3Object').mockImplementation(async key => metadata(key));
  vi.spyOn(storage, 'openS3Object').mockImplementation(async key => ({ body: Readable.from([masters.print]), ...metadata(key) }));
  const restoredDownload = await purchasedPdfResponse(new Request(`http://localhost/api/purchases/${stripeGrant.id}/downloads?kind=print`,
    { headers: { 'sec-fetch-site': 'same-origin', 'x-forwarded-for': '127.0.0.1' } }), stripeGrant.id, stripeGrant.buyerId, 'GET');
  expect(restoredDownload.status).toBe(200); expect(Buffer.from(await restoredDownload.arrayBuffer())).toEqual(masters.print);
  expect(await db.purchasedDownloadEvent.count({ where: { request: { entitlementId: stripeGrant.id }, outcome: 'SOURCE_VERIFIED' } })).toBe(1);
  vi.restoreAllMocks();

  const externalCanonical = await db.$transaction(tx => canonicalFixture(tx, externalOrder.id));
  expect(await db.$transaction(tx => applyOrderLifecycle(tx, externalOrder.id, { source: 'stripe' }))).toMatchObject({ ok: true, settled: true });
  const externalItem = await db.orderItem.findFirstOrThrow({ where: { orderId: externalOrder.id, format: 'DIGITAL' } });
  const externalGrant = await db.downloadEntitlement.findUniqueOrThrow({ where: { orderItemId: externalItem.id } });
  const externalFact = { id: `re_${randomUUID()}`, chargeId: 'ch_synthetic', amountMinor: 1, currency: 'GBP', status: 'succeeded' };
  const externalProof = { ...externalCanonical.proof, refunds: [externalFact] };
  vi.spyOn(stripeService, 'retrieveStripeAccountContext').mockResolvedValue({ accountId: 'acct_synthetic', livemode: false });
  let externalProviderOutsideLocks = false;
  const externalFacts = vi.spyOn(paymentProvider, 'readCanonicalAttempt').mockImplementation(async attempt => {
    expect(attempt.id).toBe(externalCanonical.proof.attemptId);
    await db.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${externalOrder.id} FOR UPDATE NOWAIT`;
      const [{ unlocked }] = await tx.$queryRaw<Array<{ unlocked: boolean }>>`SELECT pg_try_advisory_xact_lock(741005, hashtext(${f.author.id})) AS unlocked`;
      expect(unlocked).toBe(true); externalProviderOutsideLocks = true;
    });
    return structuredClone(externalProof);
  });
  const externalProjection = await recordAdminReconciliation(externalOrder.id, f.admin.id);
  const partialExternalInput = externalInput(externalFact.id, externalProjection.summary.fingerprint,
    { mode: 'ITEMS', lines: [{ orderItemId: externalItem.id, grossPence: 1, canceledQuantity: 0 }], shippingPence: 0 });
  externalFacts.mockRejectedValueOnce(new Error('Synthetic external canonical lookup unavailable'));
  await expect(reconcileExternalMarketplaceRefund(externalOrder.id, f.admin.id, partialExternalInput)).rejects.toThrow('unavailable');
  expect(await db.order.findUniqueOrThrow({ where: { id: externalOrder.id } })).toMatchObject({ paymentHold: true });
  expect(await db.refund.count({ where: { orderId: externalOrder.id } })).toBe(0);
  await expect(reconcileExternalMarketplaceRefund(externalOrder.id, f.admin.id, { ...partialExternalInput, fingerprint: '0'.repeat(64) })).rejects.toThrow('changed');
  await expect(db.$transaction(async tx => {
    const omitted = vi.spyOn(tx.commissionEntry, 'create').mockResolvedValueOnce({} as never);
    try { return await recordExternalMarketplaceRefund(tx, f.admin.id, externalOrder.id, partialExternalInput); }
    finally { omitted.mockRestore(); }
  })).rejects.toThrow('atomic reversal');
  expect(await db.refund.count({ where: { orderId: externalOrder.id } })).toBe(0);
  const externalResults = fulfilled(await financeRace([0, 1].map(() => tx => recordExternalMarketplaceRefund(tx, f.admin.id, externalOrder.id, partialExternalInput))));
  expect(externalResults.filter(row => row.created)).toHaveLength(1);
  expect(externalResults[0].refund.id).toBe(externalResults[1].refund.id);
  const partialExternal = externalResults[0].refund;
  expect(purchasedEditionView((await findPurchasedEdition(f.buyer.id, externalGrant.id, db))!, f.buyer.id).access).toBe('PAYMENT_HOLD');
  const fullExternalFact = { ...externalFact, id: `re_${randomUUID()}`, amountMinor: externalOrder.expectedMinorAmount! - 1 };
  externalProof.refunds.push(fullExternalFact);
  const finalExternalProjection = await recordAdminReconciliation(externalOrder.id, f.admin.id);
  const fullExternalInput = externalInput(fullExternalFact.id, finalExternalProjection.summary.fingerprint);
  const fullExternal = (await reconcileExternalMarketplaceRefund(externalOrder.id, f.admin.id, fullExternalInput)).refund;
  expect(partialExternal.amountPence + fullExternal.amountPence).toBe(externalOrder.expectedMinorAmount);
  expect(purchasedEditionView((await findPurchasedEdition(f.buyer.id, externalGrant.id, db))!, f.buyer.id).access).toBe('REVOKED');
  expect(await db.refundDispatch.count({ where: { refund: { orderId: externalOrder.id } } })).toBe(0);
  const externalAuditIds = (await db.paymentEvent.findMany({ where: { orderId: externalOrder.id, source: 'ADMIN_RECONCILIATION' } })).map(row => row.id);
  expect(externalProviderOutsideLocks).toBe(true);
  vi.restoreAllMocks();
  const externalVerification = { orderId: externalOrder.id, grantId: externalGrant.id,
    refundIds: [partialExternal.id, fullExternal.id], requests: [partialExternalInput, fullExternalInput], auditIds: externalAuditIds,
    failedFetchHeld: true, failureRollback: true, providerOutsideLocks: externalProviderOutsideLocks };
  // Dispute accounting commits in separate sessions, after canonical lookup and
  // explicit unchanged-fact review. No refund create or provider transfer occurs.
  const lossCanonical = await db.$transaction(tx => canonicalFixture(tx, lossOrder.id));
  expect(await db.$transaction(tx => applyOrderLifecycle(tx, lossOrder.id, { source: 'stripe' }))).toMatchObject({ ok: true, settled: true });
  const lossItem = await db.orderItem.findFirstOrThrow({ where: { orderId: lossOrder.id, format: 'DIGITAL' } });
  const lossGrant = await db.downloadEntitlement.findUniqueOrThrow({ where: { orderItemId: lossItem.id } });
  const priorRefundFact = { id: `re_${randomUUID()}`, chargeId: 'ch_synthetic', amountMinor: 1, currency: 'GBP', status: 'succeeded' };
  const lossProof = { ...lossCanonical.proof, refunds: [priorRefundFact] };
  vi.spyOn(stripeService, 'retrieveStripeAccountContext').mockResolvedValue({ accountId: 'acct_synthetic', livemode: false });
  let lossProviderOutsideLocks = false;
  const lossFacts = vi.spyOn(paymentProvider, 'readCanonicalAttempt').mockImplementation(async attempt => {
    expect(attempt.id).toBe(lossCanonical.proof.attemptId);
    await db.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${lossOrder.id} FOR UPDATE NOWAIT`;
      const [{ unlocked }] = await tx.$queryRaw<Array<{ unlocked: boolean }>>`SELECT pg_try_advisory_xact_lock(741005, hashtext(${f.author.id})) AS unlocked`;
      expect(unlocked).toBe(true); lossProviderOutsideLocks = true;
    });
    return structuredClone(lossProof);
  });
  const priorRefundProjection = await recordAdminReconciliation(lossOrder.id, f.admin.id);
  const priorRefundRequest = externalInput(priorRefundFact.id, priorRefundProjection.summary.fingerprint,
    { mode: 'ITEMS', lines: [{ orderItemId: lossItem.id, grossPence: 1, canceledQuantity: 0 }], shippingPence: 0 });
  const priorRefund = (await db.$transaction(tx => recordExternalMarketplaceRefund(tx, f.admin.id, lossOrder.id, priorRefundRequest))).refund;
  const partialLossFact = { id: `dp_${randomUUID()}`, chargeId: 'ch_synthetic', amountMinor: 1, currency: 'GBP', status: 'lost' };
  lossProof.disputes.push(partialLossFact);
  async function reviewedLoss() {
    const projection = await recordAdminReconciliation(lossOrder.id, f.admin.id);
    await releasePaymentHold(lossOrder.id, f.admin.id, projection.summary.fingerprint, 'Synthetic exact dispute review; no provider money operation');
    // Explicit review changes only the operational header, never loss eligibility.
    await db.order.update({ where: { id: lossOrder.id }, data: { paymentHold: true } });
    return projection.summary.fingerprint;
  }
  const partialLossInput = lossInput(partialLossFact.id, await reviewedLoss(),
    { mode: 'ITEMS', lines: [{ orderItemId: lossItem.id, grossPence: 1, canceledQuantity: 0 }], shippingPence: 0 });
  lossFacts.mockRejectedValueOnce(new Error('Synthetic dispute canonical lookup unavailable'));
  await expect(reconcileMarketplaceDisputeLoss(lossOrder.id, f.admin.id, partialLossInput, db)).rejects.toThrow('unavailable');
  expect(await db.order.findUniqueOrThrow({ where: { id: lossOrder.id } })).toMatchObject({ paymentHold: true });
  expect(await db.paymentEvent.count({ where: { orderId: lossOrder.id, source: 'ADMIN_RECONCILIATION', status: 'FAILED' } })).toBe(1);
  expect(await db.disputeLoss.count({ where: { orderId: lossOrder.id } })).toBe(0);
  await expect(reconcileMarketplaceDisputeLoss(lossOrder.id, f.admin.id, { ...partialLossInput, fingerprint: '0'.repeat(64) }, db)).rejects.toThrow('changed');
  const reviewsBeforeOmission = await db.paymentEvent.count({ where: { orderId: lossOrder.id, source: 'ADMIN_REVIEW' } });
  const omitLossClient = { $transaction: (work: (tx: Prisma.TransactionClient) => Promise<unknown>) => db.$transaction(async tx => {
    const omitted = vi.spyOn(tx.commissionEntry, 'create').mockResolvedValueOnce({} as never);
    try { return await work(tx); } finally { omitted.mockRestore(); }
  }) } as unknown as typeof db;
  await expect(reconcileMarketplaceDisputeLoss(lossOrder.id, f.admin.id, partialLossInput, omitLossClient)).rejects.toThrow('atomic reversal postings');
  expect(await db.paymentEvent.count({ where: { orderId: lossOrder.id, source: 'ADMIN_REVIEW' } })).toBe(reviewsBeforeOmission);
  const beforeLoss = await db.$transaction(tx => settlementState(tx, lossOrder.id));
  await expect(db.$transaction(async tx => {
    const omitted = vi.spyOn(tx.commissionEntry, 'create').mockResolvedValueOnce({} as never);
    try { return await recordMarketplaceDisputeLoss(tx, f.admin.id, lossOrder.id, partialLossInput); }
    finally { omitted.mockRestore(); }
  })).rejects.toThrow('atomic reversal postings');
  expect(await db.disputeLoss.count({ where: { orderId: lossOrder.id } })).toBe(0);
  expect(await db.$transaction(tx => settlementState(tx, lossOrder.id))).toEqual(beforeLoss);
  const lossConnectionsStart = financeConnectionCounts.length;
  const partialLossResults = fulfilled(await financeRace([0, 1].map(() => tx => recordMarketplaceDisputeLoss(tx, f.admin.id, lossOrder.id, partialLossInput))));
  expect(partialLossResults.filter(row => row.created)).toHaveLength(1);
  expect(partialLossResults[0].loss.id).toBe(partialLossResults[1].loss.id);
  const partialLoss = partialLossResults[0].loss;
  expect(purchasedEditionView((await findPurchasedEdition(f.buyer.id, lossGrant.id, db))!, f.buyer.id).access).toBe('PAYMENT_HOLD');
  const finalLossFact = { ...partialLossFact, id: `dp_${randomUUID()}`, amountMinor: lossOrder.expectedMinorAmount! - 2 };
  lossProof.disputes.push(finalLossFact);
  const finalLossInput = lossInput(finalLossFact.id, await reviewedLoss());
  const conflictingLossInput = { ...finalLossInput, reason: 'Conflicting explicit original dispute attribution' };
  const competingLosses = await financeRace([finalLossInput, conflictingLossInput].map(input => tx => recordMarketplaceDisputeLoss(tx, f.admin.id, lossOrder.id, input)));
  expect(competingLosses.filter(row => row.status === 'fulfilled')).toHaveLength(1);
  expect(competingLosses.filter(row => row.status === 'rejected')).toHaveLength(1);
  expect(String((competingLosses.find(row => row.status === 'rejected') as PromiseRejectedResult).reason)).toContain('different allocations');
  const lossWinner = competingLosses.find(row => row.status === 'fulfilled') as PromiseFulfilledResult<Awaited<ReturnType<typeof recordMarketplaceDisputeLoss>>>;
  const fullLoss = lossWinner.value.loss, fullLossRequest = fullLoss.reason === finalLossInput.reason ? finalLossInput : conflictingLossInput;
  expect(priorRefund.amountPence + partialLoss.amountPence + fullLoss.amountPence).toBe(lossOrder.expectedMinorAmount);
  expect(await db.disputeLoss.count({ where: { orderId: lossOrder.id } })).toBe(2);
  expect(await db.$transaction(tx => financeEligibility(tx, lossOrder.id))).toBe(false);
  expect(purchasedEditionView((await findPurchasedEdition(f.buyer.id, lossGrant.id, db))!, f.buyer.id).access).toBe('REVOKED');
  lossFacts.mockClear(); lossFacts.mockRejectedValue(new Error('Synthetic provider offline after committed loss'));
  expect(await reconcileMarketplaceDisputeLoss(lossOrder.id, f.admin.id, fullLossRequest, db)).toMatchObject({ created: false, loss: { id: fullLoss.id } });
  expect(lossFacts).not.toHaveBeenCalled();
  await db.user.update({ where: { id: f.admin.id }, data: { role: 'USER' } });
  await expect(reconcileMarketplaceDisputeLoss(lossOrder.id, f.admin.id, fullLossRequest, db)).rejects.toThrow('administrator');
  expect(lossFacts).not.toHaveBeenCalled(); await db.user.update({ where: { id: f.admin.id }, data: { role: 'ADMIN' } });
  const lossAuditIds = (await db.paymentEvent.findMany({ where: { orderId: lossOrder.id, source: { in: ['ADMIN_RECONCILIATION', 'ADMIN_REVIEW'] } } })).map(row => row.id);
  vi.restoreAllMocks();

  const selfCanonical = await db.$transaction(tx => canonicalFixture(tx, selfLossOrder.id));
  expect(await db.$transaction(tx => applyOrderLifecycle(tx, selfLossOrder.id, { source: 'stripe' }))).toMatchObject({ ok: true, settled: true });
  const selfFact = { ...partialLossFact, id: `dp_${randomUUID()}`, amountMinor: selfLossOrder.expectedMinorAmount! };
  vi.spyOn(stripeService, 'retrieveStripeAccountContext').mockResolvedValue({ accountId: 'acct_synthetic', livemode: false });
  vi.spyOn(paymentProvider, 'readCanonicalAttempt').mockResolvedValue({ ...selfCanonical.proof, disputes: [selfFact] });
  const selfProjection = await recordAdminReconciliation(selfLossOrder.id, f.admin.id);
  const selfLossInput = lossInput(selfFact.id, selfProjection.summary.fingerprint);
  const selfLoss = (await reconcileMarketplaceDisputeLoss(selfLossOrder.id, f.admin.id, selfLossInput, db)).loss;
  expect(await db.order.findUniqueOrThrow({ where: { id: selfLossOrder.id } })).toMatchObject({ paymentHold: true });
  expect(await db.paymentEvent.count({ where: { orderId: selfLossOrder.id, source: 'ADMIN_REVIEW', type: 'finance.dispute_loss_accounted', status: 'PROCESSED' } })).toBe(1);
  const selfEntries = await db.commissionEntry.findMany({ where: { orderId: selfLossOrder.id } });
  expect(selfEntries).toHaveLength(4);
  expect(selfEntries.every(row => row.eligibility === 'SELF_PURCHASE' && row.amountPence === BigInt(0) && row.authorId === f.author.id)).toBe(true);
  expect(selfLoss.allocations.every(row => row.commissionPence === 0 && row.eligibleNetPence === 0)).toBe(true);
  const selfGrant = await db.downloadEntitlement.findFirstOrThrow({ where: { settlement: { orderId: selfLossOrder.id } } });
  expect(purchasedEditionView((await findPurchasedEdition(f.author.id, selfGrant.id, db))!, f.author.id).access).toBe('REVOKED');
  expect(await db.refundDispatch.count({ where: { refund: { orderId: { in: [lossOrder.id, selfLossOrder.id] } } } })).toBe(0);
  vi.restoreAllMocks();
  const lossVerification = { orderId: lossOrder.id, grantId: lossGrant.id, lossIds: [partialLoss.id, fullLoss.id],
    requests: [partialLossInput, fullLossRequest], refundId: priorRefund.id, refundRequest: priorRefundRequest,
    selfOrderId: selfLossOrder.id, selfGrantId: selfGrant.id, selfLossId: selfLoss.id, selfRequest: selfLossInput,
    connectionCounts: financeConnectionCounts.slice(lossConnectionsStart), auditIds: lossAuditIds,
    failureRollback: true, conflictingAttributionRollback: true, providerOutsideLocks: lossProviderOutsideLocks,
    failedFetchHeld: true, accountingReviewRollback: true, accountingOnlyReview: true, replayWithoutProvider: true };
  const financeVerification = { authorId: f.author.id, operatorId: f.admin.id, policyId: policy.id,
    releaseIds: releases.map(row => row.id), manualRefundIds: [manualRefund.id, secondManualRefund.id],
    stripeRefundId: stripeRefund.id, dispatchId: dispatch.id, providerRefundId: receipt.id, refundAuditIds,
    refundEligibilityReviewId: refundEligibilityReview.id, refundEligibilityGrantId: stripeGrant.id, refundEligibilityRestored: true,
    payoutIds: [paidPayout.id, competingPayout.id, unknownPayout.id], connectionCounts: financeConnectionCounts,
    dispatchVisibleBeforeProvider, refundFailureRollback: true, payoutWaitRevalidated: true, carriedBalance, externalVerification, lossVerification };

  // Cancellation qualification uses additional sold orders and its own race
  // evidence; the original acceptance/finance identities are not repurposed.
  enableForTest();
  const cancellationProvider = mockMarketplaceIssuance();
  const cancellationConnectionCounts: number[] = [];
  const [exactOrder, competingOrder, closedBoundaryOrder, startedBoundaryOrder, rollbackOrder, paidCancellationOrder] = cancellationOrders;
  const exactAttempt = await preparePaymentAttempt(exactOrder.id, 'Ignored', null, db);
  const exactCancellationRequest = unpaidCancellation();
  const exactCancellations = fulfilled(await financeRace([0, 1].map(() => tx =>
    requestMarketplaceCancellation(tx, f.admin.id, exactOrder.id, exactCancellationRequest)), cancellationConnectionCounts));
  expect(exactCancellations.filter(row => row.created)).toHaveLength(1);
  expect(exactCancellations[0].cancellation.id).toBe(exactCancellations[1].cancellation.id);
  expect(await db.paymentAttempt.findUniqueOrThrow({ where: { id: exactAttempt.id } })).toEqual(exactAttempt);
  const competingCancellationRequests = [unpaidCancellation(), unpaidCancellation()];
  const competingCancellations = await financeRace(competingCancellationRequests.map(input => tx =>
    requestMarketplaceCancellation(tx, f.admin.id, competingOrder.id, input)), cancellationConnectionCounts);
  expect(competingCancellations.filter(row => row.status === 'fulfilled')).toHaveLength(1);
  expect(String((competingCancellations.find(row => row.status === 'rejected') as PromiseRejectedResult).reason)).toContain('before provider issuance');
  const competingCancellation = (competingCancellations.find(row => row.status === 'fulfilled') as PromiseFulfilledResult<Awaited<ReturnType<typeof requestMarketplaceCancellation>>>).value.cancellation;
  const competingCancellationRequest = competingCancellationRequests.find(input => input.requestKey === competingCancellation.requestKey)!;

  // Observe an actual second PostgreSQL session waiting on the cancellation
  // transaction while account lookup has finished but issuance has not started.
  const closedBoundaryAttempt = await preparePaymentAttempt(closedBoundaryOrder.id, 'Ignored', null, db);
  const closedBoundaryRequest = unpaidCancellation();
  let cancellationReady!: () => void, releaseCancellation!: () => void;
  const cancellationReadyPromise = new Promise<void>(resolve => { cancellationReady = resolve; });
  const cancellationReleasePromise = new Promise<void>(resolve => { releaseCancellation = resolve; });
  let cancelPid = 0, startPid = 0;
  let closing: Promise<Awaited<ReturnType<typeof requestMarketplaceCancellation>>>;
  cancellationProvider.account.mockImplementationOnce(async () => {
    closing = db.$transaction(async tx => {
      cancelPid = (await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`)[0].pid;
      const result = await requestMarketplaceCancellation(tx, f.admin.id, closedBoundaryOrder.id, closedBoundaryRequest);
      cancellationReady(); await cancellationReleasePromise; return result;
    }, { timeout: 30000 });
    void closing.catch(() => { cancellationReady(); releaseCancellation(); });
    await cancellationReadyPromise;
    return { accountId: 'acct_synthetic', livemode: false };
  });
  const observedClient = { order: db.order, paymentAttempt: db.paymentAttempt,
    $transaction: (work: (tx: Prisma.TransactionClient) => Promise<unknown>) => db.$transaction(async tx => {
      startPid = (await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`)[0].pid;
      return work(tx);
    }, { timeout: 30000 }) } as unknown as typeof db;
  const waitingIssuance = issuePaymentAttempt(closedBoundaryAttempt.id, observedClient).then(value => ({ value, error: null }), error => ({ value: null, error }));
  try {
    await cancellationReadyPromise;
    await expect.poll(async () => (await db.$queryRaw<Array<{ waiting: boolean }>>`
      SELECT wait_event_type = 'Lock' AS waiting FROM pg_stat_activity WHERE pid = ${startPid}`)[0]?.waiting,
    { timeout: 10000 }).toBe(true);
    expect(cancelPid).not.toBe(startPid); cancellationConnectionCounts.push(2);
  } finally { releaseCancellation(); }
  const closedBoundaryCancellation = (await closing!).cancellation;
  expect((await waitingIssuance).error).toMatchObject({ code: 'PAYMENT_REVIEW_REQUIRED' });
  expect(cancellationProvider.create).not.toHaveBeenCalled();
  expect(await db.paymentAttempt.findUniqueOrThrow({ where: { id: closedBoundaryAttempt.id } })).toEqual(closedBoundaryAttempt);

  // The inverse boundary uses the real service's committed start marker before
  // the mocked provider attempts a second-connection cancellation. Unknown
  // provider outcome retains the original started attempt and forbids closure.
  const startedBoundaryAttempt = await preparePaymentAttempt(startedBoundaryOrder.id, 'Ignored', null, db);
  cancellationProvider.create.mockImplementationOnce(async () => {
    const started = await db.paymentAttempt.findUniqueOrThrow({ where: { id: startedBoundaryAttempt.id } });
    expect(started.requestStartedAt).not.toBeNull(); expect(started.status).toBe('AMBIGUOUS');
    fulfilled(await financeRace([
      async tx => {
        expect(await tx.paymentAttempt.findUniqueOrThrow({ where: { id: started.id } })).toEqual(started);
        return true;
      },
      async tx => {
        await expect(requestMarketplaceCancellation(tx, f.admin.id, startedBoundaryOrder.id, unpaidCancellation())).rejects.toThrow('before provider issuance');
        return true;
      },
    ], cancellationConnectionCounts));
    throw new Error('Synthetic checkout response lost after committed start');
  });
  await expect(issuePaymentAttempt(startedBoundaryAttempt.id, observedClient)).rejects.toThrow('response lost');
  expect(await db.order.findUniqueOrThrow({ where: { id: startedBoundaryOrder.id } })).toMatchObject({ status: 'PENDING_PAYMENT', stripeSessionId: null });
  expect(await db.marketplaceCancellation.count({ where: { orderId: startedBoundaryOrder.id } })).toBe(0);
  expect(await db.paymentAttempt.findUniqueOrThrow({ where: { id: startedBoundaryAttempt.id } })).toMatchObject({ status: 'AMBIGUOUS', sessionId: null });
  vi.restoreAllMocks();

  // Commit-time completeness rejects a lone intent, then a paid reservation
  // rolls back completely if its independent cancellation record cannot persist.
  const rollbackRequest = unpaidCancellation();
  // Prisma can resolve a callback despite PostgreSQL rejecting its deferred
  // COMMIT. Verify the database rollback independently of that client result.
  const incompleteCancellation = await db.$transaction(async tx => {
    const intent = await tx.marketplaceCancellation.create({ data: {
      orderId: rollbackOrder.id, operatorId: f.admin.id, ...rollbackRequest, priorStatus: 'PENDING_PAYMENT', payloadDigest: 'a'.repeat(64),
    } });
    expect(await tx.marketplaceCancellation.count({ where: { id: intent.id } })).toBe(1);
    return intent;
  }).then(value => ({ value, error: null }), error => ({ value: null, error }));
  if (incompleteCancellation.error) expect(String(incompleteCancellation.error)).toContain('must commit atomically');
  else expect(incompleteCancellation.value).toMatchObject({ orderId: rollbackOrder.id, requestKey: rollbackRequest.requestKey });
  expect(await db.marketplaceCancellation.count({ where: { orderId: rollbackOrder.id } })).toBe(0);
  expect(await db.order.findUniqueOrThrow({ where: { id: rollbackOrder.id } })).toMatchObject({ status: 'PENDING_PAYMENT' });
  // The service forces completeness before returning, so callers receive an
  // error instead of relying on the driver's deferred-COMMIT reporting.
  await expect(db.$transaction(async tx => {
    await tx.marketplaceCancellation.create({ data: {
      orderId: rollbackOrder.id, operatorId: f.admin.id, ...rollbackRequest, priorStatus: 'PENDING_PAYMENT', payloadDigest: 'a'.repeat(64),
    } });
    await tx.$executeRaw`SET CONSTRAINTS "MarketplaceCancellation_complete" IMMEDIATE`;
  })).rejects.toThrow('must commit atomically');
  expect(await db.marketplaceCancellation.count({ where: { orderId: rollbackOrder.id } })).toBe(0);
  expect(await db.$transaction(tx => applyOrderLifecycle(tx, rollbackOrder.id, manualCommand))).toMatchObject({ ok: true, settled: true });
  const rollbackItem = await db.orderItem.findFirstOrThrow({ where: { orderId: rollbackOrder.id, format: 'DIGITAL' } });
  const rollbackPaidRequest = { kind: 'PAID_REFUND_REQUESTED', ...refundInput(rollbackItem.id, rollbackItem.grossPence, 1) };
  await expect(db.$transaction(async tx => {
    const fault = vi.spyOn(tx.marketplaceCancellation, 'create').mockRejectedValueOnce(new Error('Synthetic committed cancellation audit failure'));
    try { return await requestMarketplaceCancellation(tx, f.admin.id, rollbackOrder.id, rollbackPaidRequest); }
    finally { fault.mockRestore(); }
  })).rejects.toThrow('audit failure');
  expect(await db.refund.count({ where: { orderId: rollbackOrder.id } })).toBe(0);

  expect(await db.$transaction(tx => applyOrderLifecycle(tx, paidCancellationOrder.id, manualCommand))).toMatchObject({ ok: true, settled: true });
  await db.order.update({ where: { id: paidCancellationOrder.id }, data: { status: 'SHIPPED' } });
  const paidHistory = await db.order.findUniqueOrThrow({ where: { id: paidCancellationOrder.id } });
  const paidObligations = await db.fulfillmentItem.findMany({ where: { job: { orderId: paidCancellationOrder.id } } });
  const paidItem = await db.orderItem.findFirstOrThrow({ where: { orderId: paidCancellationOrder.id, format: 'DIGITAL' } });
  const paidGrant = await db.downloadEntitlement.findUniqueOrThrow({ where: { orderItemId: paidItem.id } });
  const paidCancellationRequest = { kind: 'PAID_REFUND_REQUESTED' as const, ...refundInput(paidItem.id, paidItem.grossPence, 1) };
  const paidCancellations = fulfilled(await financeRace([0, 1].map(() => tx =>
    requestMarketplaceCancellation(tx, f.admin.id, paidCancellationOrder.id, paidCancellationRequest)), cancellationConnectionCounts));
  expect(paidCancellations.filter(row => row.created)).toHaveLength(1);
  expect(paidCancellations[0].cancellation.id).toBe(paidCancellations[1].cancellation.id);
  const failedPaidCancellation = paidCancellations[0].cancellation;
  expect(purchasedEditionView((await findPurchasedEdition(f.buyer.id, paidGrant.id, db))!, f.buyer.id).access).toBe('PAYMENT_HOLD');
  await db.$transaction(tx => resolveMarketplaceRefund(tx, f.admin.id, failedPaidCancellation.refundId!, manualRefundResult('FAILED')));
  expect(purchasedEditionView((await findPurchasedEdition(f.buyer.id, paidGrant.id, db))!, f.buyer.id).access).toBe('AVAILABLE');
  const paidCompetitors = [0, 1].map(() => ({ ...paidCancellationRequest, requestKey: randomUUID() }));
  const paidCompetition = await financeRace(paidCompetitors.map(input => tx =>
    requestMarketplaceCancellation(tx, f.admin.id, paidCancellationOrder.id, input)), cancellationConnectionCounts);
  expect(paidCompetition.filter(row => row.status === 'fulfilled')).toHaveLength(1);
  expect(String((paidCompetition.find(row => row.status === 'rejected') as PromiseRejectedResult).reason)).toContain('unresolved refund');
  const successfulPaidCancellation = (paidCompetition.find(row => row.status === 'fulfilled') as PromiseFulfilledResult<Awaited<ReturnType<typeof requestMarketplaceCancellation>>>).value.cancellation;
  const successfulPaidRequest = paidCompetitors.find(input => input.requestKey === successfulPaidCancellation.requestKey)!;
  await db.$transaction(tx => resolveMarketplaceRefund(tx, f.admin.id, successfulPaidCancellation.refundId!, manualRefundResult()));
  expect(purchasedEditionView((await findPurchasedEdition(f.buyer.id, paidGrant.id, db))!, f.buyer.id).access).toBe('REVOKED');
  expect(await db.order.findUniqueOrThrow({ where: { id: paidCancellationOrder.id } })).toEqual(paidHistory);
  expect(await db.fulfillmentItem.findMany({ where: { job: { orderId: paidCancellationOrder.id } } })).toEqual(paidObligations);
  expect(await db.commissionEntry.count({ where: { orderId: paidCancellationOrder.id, kind: 'REVERSAL' } })).toBe(1);
  const cancellationVerification = { operatorId: f.admin.id, connectionCounts: cancellationConnectionCounts,
    records: [
      { orderId: exactOrder.id, id: exactCancellations[0].cancellation.id, request: exactCancellationRequest },
      { orderId: competingOrder.id, id: competingCancellation.id, request: competingCancellationRequest },
      { orderId: closedBoundaryOrder.id, id: closedBoundaryCancellation.id, request: closedBoundaryRequest },
      { orderId: paidCancellationOrder.id, id: failedPaidCancellation.id, request: paidCancellationRequest },
      { orderId: paidCancellationOrder.id, id: successfulPaidCancellation.id, request: successfulPaidRequest },
    ], preparedAttemptIds: [exactAttempt.id, closedBoundaryAttempt.id], startedOrderId: startedBoundaryOrder.id,
    startedAttemptId: startedBoundaryAttempt.id, rollbackOrderId: rollbackOrder.id, paidOrderId: paidCancellationOrder.id,
    grantId: paidGrant.id, unpaidFailureRollback: true, paidFailureRollback: true, issuanceWaitObserved: true };

  // Supplemental recovery qualification is confined to these invocation-owned
  // orders. Provider callbacks assert independently committed fences and audits.
  enableForTest();
  const recoveryProvider = mockMarketplaceIssuance();
  const recoveryConnections: number[] = [];
  const recoveryRecords: Array<{ orderId: string; id: string; request: ReturnType<typeof checkoutRequest>; status: string }> = [];
  const [lookupOrder, inflightOrder, paymentOrder, auditOrder, atomicOrder, multipleOrder, competingRecoveryOrder] = recoveryOrders;
  const retainRecovery = async (orderId: string, input = checkoutRequest()) => {
    const { request } = await db.$transaction(tx => requestCheckoutCancellation(tx, f.admin.id, orderId, input));
    recoveryRecords.push({ orderId, id: request.id, request: input, status: 'PENDING_RECOVERY' }); return request;
  };
  const expiredSessions = new Set<string>(); let paymentWon = false;
  const closureReads = vi.spyOn(closureProvider, 'readCanonicalCheckoutClosure').mockImplementation(async a =>
    closureProof(a, a.orderId === paymentOrder.id && paymentWon ? 'complete' : expiredSessions.has(a.id) ? 'expired' : 'open'));
  const expiryWrites = vi.spyOn(stripeService, 'expireCheckoutSession').mockImplementation(async sessionId => {
    const a = await db.paymentAttempt.findUniqueOrThrow({ where: { sessionId } });
    expect(await db.checkoutCancellationObservation.count({ where: { request: { orderId: a.orderId }, outcome: 'EXPIRY_STARTED' } })).toBeGreaterThan(0);
    expiredSessions.add(a.id);
    if (a.orderId === paymentOrder.id) { paymentWon = true; throw new Error('Synthetic expiry lost to clean payment'); }
  });
  recoveryProvider.create.mockImplementation(async input => ({ sessionId: `cs_${input.attemptId}`, url: 'https://checkout.stripe.com/synthetic' }));

  const lookupAttempt = await preparePaymentAttempt(lookupOrder.id, 'Ignored', null, db);
  recoveryProvider.account.mockImplementationOnce(async () => {
    await retainRecovery(lookupOrder.id); return { accountId: 'acct_synthetic', livemode: false };
  });
  await expect(issuePaymentAttempt(lookupAttempt.id, db)).rejects.toMatchObject({ code: 'PAYMENT_REVIEW_REQUIRED' });
  expect(await db.paymentAttemptDispatch.count({ where: { attemptId: lookupAttempt.id } })).toBe(0);
  expect(await db.paymentAttempt.findUniqueOrThrow({ where: { id: lookupAttempt.id } })).toEqual(lookupAttempt);
  expect(await recoverCheckoutCancellation(recoveryRecords[0].id, f.admin.id, db)).toMatchObject({ status: 'CLOSED_UNPAID' });
  recoveryRecords[0].status = 'CLOSED_UNPAID';

  const inflightAttempt = await preparePaymentAttempt(inflightOrder.id, 'Ignored', null, db);
  recoveryProvider.create.mockImplementationOnce(async input => {
    const dispatch = await db.paymentAttemptDispatch.findFirstOrThrow({ where: { attemptId: inflightAttempt.id }, include: { result: true } });
    expect(dispatch.result).toBeNull(); expect(dispatch.initialRequest).toBe(true);
    const same = checkoutRequest();
    const requests = fulfilled(await financeRace([0, 1].map(() => tx => requestCheckoutCancellation(tx, f.admin.id, inflightOrder.id, same)), recoveryConnections));
    expect(requests.filter(row => row.created)).toHaveLength(1); expect(requests[0].request.id).toBe(requests[1].request.id);
    recoveryRecords.push({ orderId: inflightOrder.id, id: requests[0].request.id, request: same, status: 'PENDING_RECOVERY' });
    // Discovery can observe a real session while this create invocation is still
    // unfinished. It can expire that session, but cannot certify final closure.
    const observed = await db.paymentAttempt.findUniqueOrThrow({ where: { id: inflightAttempt.id } });
    expect(observed.requestStartedAt).not.toBeNull(); expiredSessions.add(observed.id);
    expect(await recoverCheckoutCancellation(requests[0].request.id, f.admin.id, db)).toMatchObject({ status: 'PENDING_RECOVERY' });
    expect((await adminOrderFinance(db, f.admin.id, inflightOrder.id)).checkoutRecovery.unfinishedDispatches).toBe('1');
    expect(await db.checkoutCancellationResolution.count({ where: { requestId: requests[0].request.id } })).toBe(0);
    expiredSessions.add(inflightAttempt.id);
    return { sessionId: `cs_${input.attemptId}`, url: 'https://checkout.stripe.com/synthetic' };
  });
  await expect(issuePaymentAttempt(inflightAttempt.id, db)).rejects.toMatchObject({ code: 'PAYMENT_REVIEW_REQUIRED' });
  const retainedInflight = await db.paymentAttempt.findUniqueOrThrow({ where: { id: inflightAttempt.id } });
  expect(retainedInflight.sessionId).toBe(`cs_${inflightAttempt.id}`);
  expect(await db.order.findUniqueOrThrow({ where: { id: inflightOrder.id } })).toMatchObject({ stripeSessionId: null, status: 'PENDING_PAYMENT' });
  const lateDispatch = await db.paymentAttemptDispatch.findFirstOrThrow({ where: { attemptId: inflightAttempt.id }, include: { result: true } });
  expect(lateDispatch.result).toMatchObject({ outcome: 'OBSERVED', sessionId: retainedInflight.sessionId });
  expect(await recoverCheckoutCancellation(recoveryRecords[1].id, f.admin.id, db)).toMatchObject({ status: 'CLOSED_UNPAID' });
  recoveryRecords[1].status = 'CLOSED_UNPAID';

  const paymentAttempt = await preparePaymentAttempt(paymentOrder.id, 'Ignored', null, db); await issuePaymentAttempt(paymentAttempt.id, db);
  const paymentRequest = await retainRecovery(paymentOrder.id);
  vi.spyOn(paymentProvider, 'readCanonicalAttempt').mockImplementation(async a => closureProof(a, 'complete').financialProof);
  const originalReconciliation = paymentReconciliation.recordAdminReconciliation; let paymentRevisionChanged = false;
  const paymentRace = vi.spyOn(paymentReconciliation, 'recordAdminReconciliation').mockImplementation(async (...args) => {
    const published = await originalReconciliation(...args);
    if (!paymentRevisionChanged) {
      paymentRevisionChanged = true;
      fulfilled(await financeRace([
        tx => tx.order.update({ where: { id: paymentOrder.id }, data: { paymentRevision: { increment: 1 } } }),
        tx => tx.order.findUniqueOrThrow({ where: { id: paymentOrder.id } }),
      ], recoveryConnections));
    }
    return published;
  });
  expect(await recoverCheckoutCancellation(paymentRequest.id, f.admin.id, db)).toMatchObject({ status: 'PAYMENT_WON' });
  expect(paymentRace).toHaveBeenCalledTimes(2); paymentRace.mockRestore();
  const paymentHeader = await db.order.findUniqueOrThrow({ where: { id: paymentOrder.id } });
  expect((await db.checkoutCancellationResolution.findUniqueOrThrow({ where: { requestId: paymentRequest.id } })).evidence).toMatchObject({
    version: 1, revision: paymentHeader.paymentRevision });
  recoveryRecords.at(-1)!.status = 'PAYMENT_WON';
  expect(await db.marketplaceSettlement.count({ where: { orderId: paymentOrder.id } })).toBe(1);
  expect(await db.refund.count({ where: { orderId: paymentOrder.id } })).toBe(0);

  const auditAttempt = await preparePaymentAttempt(auditOrder.id, 'Ignored', null, db); await issuePaymentAttempt(auditAttempt.id, db);
  const auditRequest = await retainRecovery(auditOrder.id); const expiryBeforeFailure = expiryWrites.mock.calls.length;
  const failedAuditClient = { $transaction: (work: (tx: Prisma.TransactionClient) => Promise<unknown>) => db.$transaction(async tx => {
    const create = vi.spyOn(tx.checkoutCancellationObservation, 'create').mockImplementationOnce(() => { throw new Error('Synthetic recovery audit unavailable'); });
    try { return await work(tx); } finally { create.mockRestore(); }
  }) } as unknown as typeof db;
  await expect(recoverCheckoutCancellation(auditRequest.id, f.admin.id, failedAuditClient)).rejects.toThrow('audit unavailable');
  expect(expiryWrites).toHaveBeenCalledTimes(expiryBeforeFailure);
  expect(await db.checkoutCancellationResolution.count({ where: { requestId: auditRequest.id } })).toBe(0);
  for (const failedOutcome of ['EXPIRY_STARTED', 'EXPIRY_OBSERVED']) {
    const auditClient = { $transaction: (work: (tx: Prisma.TransactionClient) => Promise<unknown>) => db.$transaction(async tx => {
      const original = tx.checkoutCancellationObservation.create.bind(tx.checkoutCancellationObservation);
      const failure = vi.spyOn(tx.checkoutCancellationObservation, 'create').mockImplementation((args: Parameters<typeof original>[0]) => {
        if (args.data.outcome === failedOutcome) throw new Error('Synthetic expiry audit unavailable');
        return original(args);
      });
      try { return await work(tx); } finally { failure.mockRestore(); }
    }) } as unknown as typeof db;
    await expect(recoverCheckoutCancellation(auditRequest.id, f.admin.id, auditClient)).rejects.toThrow('expiry audit unavailable');
    expect(expiryWrites).toHaveBeenCalledTimes(expiryBeforeFailure + (failedOutcome === 'EXPIRY_STARTED' ? 0 : 1));
    expect(await db.checkoutCancellationResolution.count({ where: { requestId: auditRequest.id } })).toBe(0);
    expect(await db.marketplaceCancellation.count({ where: { orderId: auditOrder.id } })).toBe(0);
    expect(await db.order.findUniqueOrThrow({ where: { id: auditOrder.id } })).toMatchObject({ status: 'PENDING_PAYMENT', paidAt: null });
  }
  expect(await recoverCheckoutCancellation(auditRequest.id, f.admin.id, db)).toMatchObject({ status: 'CLOSED_UNPAID' });
  recoveryRecords.at(-1)!.status = 'CLOSED_UNPAID';

  const atomicAttempt = await preparePaymentAttempt(atomicOrder.id, 'Ignored', null, db); await issuePaymentAttempt(atomicAttempt.id, db);
  const atomicRequest = await retainRecovery(atomicOrder.id); expiredSessions.add(atomicAttempt.id);
  const attemptBeforeFailure = await db.paymentAttempt.findUniqueOrThrow({ where: { id: atomicAttempt.id } });
  const atomicClient = { $transaction: (work: (tx: Prisma.TransactionClient) => Promise<unknown>) => db.$transaction(async tx => {
    const omission = vi.spyOn(tx.marketplaceCancellation, 'create').mockResolvedValueOnce({} as never);
    try { return await work(tx); } finally { omission.mockRestore(); }
  }) } as unknown as typeof db;
  await expect(recoverCheckoutCancellation(atomicRequest.id, f.admin.id, atomicClient)).rejects.toThrow();
  expect(await db.checkoutCancellationResolution.count({ where: { requestId: atomicRequest.id } })).toBe(0);
  expect(await db.paymentAttempt.findUniqueOrThrow({ where: { id: atomicAttempt.id } })).toEqual(attemptBeforeFailure);
  expect(await db.order.findUniqueOrThrow({ where: { id: atomicOrder.id } })).toMatchObject({ status: 'PENDING_PAYMENT' });
  // Mutate a committed revision during the first canonical read: recovery must
  // retry its immutable snapshot instead of publishing stale terminal evidence.
  closureReads.mockImplementationOnce(async a => {
    await db.order.update({ where: { id: a.orderId }, data: { paymentRevision: { increment: 1 } } }); return closureProof(a);
  });
  expect(await recoverCheckoutCancellation(atomicRequest.id, f.admin.id, db)).toMatchObject({ status: 'CLOSED_UNPAID' });
  recoveryRecords.at(-1)!.status = 'CLOSED_UNPAID';

  const firstAttempt = await preparePaymentAttempt(multipleOrder.id, 'Ignored', null, db); await issuePaymentAttempt(firstAttempt.id, db);
  const firstStarted = await db.paymentAttempt.findUniqueOrThrow({ where: { id: firstAttempt.id } });
  await db.paymentAttempt.update({ where: { id: firstAttempt.id }, data: { status: 'EXPIRED', providerSnapshot: json(closureProof(firstStarted).financialProof) } });
  expiredSessions.add(firstAttempt.id);
  const secondAttempt = await preparePaymentAttempt(multipleOrder.id, 'Ignored', null, db); await issuePaymentAttempt(secondAttempt.id, db);
  const multipleRequest = await retainRecovery(multipleOrder.id);
  expect(await recoverCheckoutCancellation(multipleRequest.id, f.admin.id, db)).toMatchObject({ status: 'CLOSED_UNPAID' });
  recoveryRecords.at(-1)!.status = 'CLOSED_UNPAID';
  expect(await db.paymentAttempt.count({ where: { orderId: multipleOrder.id } })).toBe(2);

  const competingAttempt = await preparePaymentAttempt(competingRecoveryOrder.id, 'Ignored', null, db); await issuePaymentAttempt(competingAttempt.id, db);
  const competitors = [checkoutRequest(), checkoutRequest()];
  const competition = await financeRace(competitors.map(input => tx => requestCheckoutCancellation(tx, f.admin.id, competingRecoveryOrder.id, input)), recoveryConnections);
  expect(competition.filter(row => row.status === 'fulfilled')).toHaveLength(1);
  const winningRequest = (competition.find(row => row.status === 'fulfilled') as PromiseFulfilledResult<Awaited<ReturnType<typeof requestCheckoutCancellation>>>).value.request;
  recoveryRecords.push({ orderId: competingRecoveryOrder.id, id: winningRequest.id, request: competitors.find(row => row.requestKey === winningRequest.requestKey)!, status: 'CLOSED_UNPAID' });
  expiredSessions.add(competingAttempt.id);
  const simultaneous = await Promise.all([0, 1].map(() => recoverCheckoutCancellation(winningRequest.id, f.admin.id, db)));
  expect(simultaneous.map(row => row.status)).toEqual(['CLOSED_UNPAID', 'CLOSED_UNPAID']);
  expect(await db.checkoutCancellationResolution.count({ where: { requestId: winningRequest.id } })).toBe(1);
  const unknownRequest = await retainRecovery(startedBoundaryOrder.id);
  expiredSessions.add(startedBoundaryAttempt.id);
  expect(await recoverCheckoutCancellation(unknownRequest.id, f.admin.id, db)).toMatchObject({ status: 'PENDING_RECOVERY' });
  expect(await db.paymentAttemptDispatchResult.findFirstOrThrow({ where: { dispatch: { attemptId: startedBoundaryAttempt.id } } })).toMatchObject({ outcome: 'UNKNOWN', sessionId: null });
  for (let i = 0; i < 23; i++) await db.checkoutCancellationObservation.create({ data: { requestId: recoveryRecords[1].id,
    operatorId: f.admin.id, outcome: 'PENDING_RECOVERY', evidence: { sessionId: 'private-restored-provider', buyer: 'private-restored-buyer' } } });
  const recoveryVerification = { operatorId: f.admin.id, records: recoveryRecords, connectionCounts: recoveryConnections,
    lateDispatchId: lateDispatch.id, lookupAttemptId: lookupAttempt.id, inflightAttemptId: inflightAttempt.id,
    atomicAttemptId: atomicAttempt.id, multipleOrderId: multipleOrder.id, unknownRequestId: unknownRequest.id,
    dispatchVisibleBeforeProvider: true, lateResponseNeverRedirected: true, unfinishedBlocksClosure: true,
    auditFailureBeforeProvider: true, expiryAuditFailureAfterProvider: true, paymentWonFreshnessRetried: true,
    atomicClosureRollback: true, staleRevisionRetried: true };
  vi.restoreAllMocks();

  // Concurrent committed preparation/issuance uses distinct database sessions,
  // one durable key, and a mocked idempotent provider. No commerce gate changes.
  enableForTest();
  const issuanceProvider = mockMarketplaceIssuance();
  const issuanceOrderId = [...orderIds].find(id => id !== replayOrder.id && !settlementOrderIds.includes(id))!;
  let preparedArrivals = 0; let releasePreparation!: () => void;
  const preparationReady = new Promise<void>(resolve => { releasePreparation = resolve; });
  const issuancePids = new Set<number>();
  const preparationTimer = setTimeout(releasePreparation, 10000);
  let prepared;
  try {
    prepared = await Promise.all([0, 1].map(() => {
      const client = { $transaction: (work: (tx: Prisma.TransactionClient) => Promise<unknown>) => db.$transaction(async tx => {
        const [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
        issuancePids.add(pid); if (++preparedArrivals === 2) releasePreparation();
        await preparationReady; expect(preparedArrivals).toBe(2); return work(tx);
      }, { timeout: 30000, maxWait: 10000 }) } as unknown as typeof db;
      return preparePaymentAttempt(issuanceOrderId, 'Ignored current source', f.buyer.email, client);
    }));
  } finally { clearTimeout(preparationTimer); }
  expect(issuancePids.size).toBe(2); expect(prepared[0].id).toBe(prepared[1].id);
  const issuedSessionId = `cs_${prepared[0].id}`;
  issuanceProvider.create.mockResolvedValue({ sessionId: issuedSessionId, url: 'https://checkout.stripe.com/synthetic' });
  vi.spyOn(stripeService, 'retrieveOrderCheckoutSession').mockResolvedValue({ id: issuedSessionId, status: 'open', payment_status: 'unpaid',
    amount_total: prepared[0].expectedMinorAmount, url: 'https://checkout.stripe.com/synthetic' } as Awaited<ReturnType<typeof stripeService.retrieveOrderCheckoutSession>>);
  const issued = await Promise.all([issuePaymentAttempt(prepared[0].id, db), issuePaymentAttempt(prepared[1].id, db)]);
  expect(issued.every(result => result.sessionId === issuedSessionId)).toBe(true);
  for (const [input] of issuanceProvider.create.mock.calls) expect(input).toMatchObject({ idempotencyKey: prepared[0].idempotencyKey,
    providerRequest: prepared[0].providerRequest });
  expect(await db.paymentAttempt.count({ where: { orderId: issuanceOrderId } })).toBe(1);
  expect(await db.order.findUniqueOrThrow({ where: { id: issuanceOrderId } })).toMatchObject({ status: 'PENDING_PAYMENT', paidAt: null,
    stripeSessionId: issuedSessionId, expectedMinorAmount: prepared[0].expectedMinorAmount });
  await db.$transaction(tx => setPublicationSuspension(tx, f.admin.id, f.version.id, { expectedRevision: 0, suspended: true, reason: 'Synthetic retained-edition hold' }));
  issuanceProvider.account.mockClear();
  await expect(issuePaymentAttempt(prepared[0].id, db)).rejects.toMatchObject({ code: 'PAYMENT_REVIEW_REQUIRED' });
  expect(issuanceProvider.account).not.toHaveBeenCalled();
  vi.restoreAllMocks();
  financeVerification.carriedBalance = await db.$transaction(tx => authorCommissionBalances(tx, f.author.id));
  await db.$executeRaw`
    UPDATE "_RestoreAcceptanceOwner" SET "state" = 'COMPLETE', "evidence" = ${json({ orderIds: [...orderIds], connectionCounts,
      replayRequest, replayOrderId: replayOrder.id, buyerId: f.buyer.id, settlementOrderIds, settlementConnectionCounts,
      canonicalAuditId: audit.id, settlementFailureRollback: true, productionVerification, leaseVerification, executionVerification, purchasedDownloadVerification: { nativeFiles, auditOutcomes: [...new Set(observations.map(row => row.outcome))].sort(), storageProviderCalls: 0 },
      issuanceOrderId, issuanceAttemptId: prepared[0].id,
      issuanceConnectionCount: issuancePids.size, issuanceRequest: prepared[0].providerRequest, issuanceSessionId: issuedSessionId, financeVerification, cancellationVerification, recoveryVerification })}::jsonb WHERE "databaseName" = ${name}`;
}, 120000);

it.runIf(scratchSource)('scratch-only committed acceptance production recovery replacement and physical release', async () => {
  const [{ name }] = await db.$queryRaw<Array<{ name: string }>>`SELECT current_database() AS name`;
  expect(`/${name}`).toBe(new URL(process.env.TEST_DATABASE_URL!).pathname);
  const [owner] = await db.$queryRaw<Array<{ state: string }>>`SELECT "state" FROM "_RestoreAcceptanceOwner" WHERE "databaseName" = ${name}`;
  expect(owner.state).toBe('COMPLETE');
  // This fixture is independent of earlier financial balances and held content.
  const f = await db.$transaction(tx => setup(tx, syntheticMarketplacePricing(), true), { timeout: 30000 });
  enableForTest(); vi.stubEnv('MARKETPLACE_PRODUCTION_SECRET', productionSecret);
  const operator = leaseOperator(), reviewer = { kind: 'ADMIN' as const, actorId: f.admin.id };
  const quote = await db.$transaction(tx => createCheckoutQuote(tx, f.buyer.id, f.input));
  const { order } = await acceptMarketplaceQuote(f.buyer.id, acceptance(quote.id), db);
  expect(await db.$transaction(tx => applyOrderLifecycle(tx, order.id, { ...manualPayment, operatorId: f.admin.id }))).toMatchObject({ ok: true });
  const job = await db.fulfillmentJob.findUniqueOrThrow({ where: { orderId: order.id }, include: { items: true } });
  const item = job.items[0], terms = await db.$transaction(tx => prepareProductionReservation(tx, operator, job.id, item.id));
  const originalReservation = { requestKey: randomUUID(), requirementsDigest: terms.requirementsDigest, leaseSeconds: 30 };
  const original = await db.$transaction(tx => reserveProductionItem(tx, operator, job.id, item.id, originalReservation));
  const claimId = original.reservation.claimId;
  const counts: number[] = [];
  async function committed<T>(work: (tx: Prisma.TransactionClient) => Promise<T>) {
    return db.$transaction(async tx => {
      const result = await work(tx); await tx.$executeRawUnsafe('SET CONSTRAINTS ALL IMMEDIATE'); return result;
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, timeout: 30000 });
  }
  async function compete<T>(works: Array<(tx: Prisma.TransactionClient) => Promise<T>>) {
    let arrived = 0; let release!: () => void;
    const ready = new Promise<void>(resolve => { release = resolve; });
    const pids = new Set<number>(), timer = setTimeout(release, 10000);
    try {
      const results = await Promise.allSettled(works.map(work => committed(async tx => {
        const [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
        pids.add(pid); if (++arrived === 2) release(); await ready; expect(arrived).toBe(2); return work(tx);
      })));
      expect(pids.size).toBe(2); counts.push(pids.size); return results;
    } finally { clearTimeout(timer); }
  }
  function successes<T>(results: PromiseSettledResult<T>[]) {
    return results.filter((row): row is PromiseFulfilledResult<T> => row.status === 'fulfilled').map(row => row.value);
  }
  // Observe an actual PostgreSQL lock wait, then commit the conflicting state.
  async function waitBehind<T, U>(holder: (tx: Prisma.TransactionClient) => Promise<T>, waiter: (tx: Prisma.TransactionClient) => Promise<U>) {
    let release!: () => void, announce!: () => void, waitingPid = 0, holdingPid = 0;
    const held = new Promise<void>(resolve => { announce = resolve; });
    const ready = new Promise<void>(resolve => { release = resolve; });
    const holding = committed(async tx => {
      holdingPid = (await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`)[0].pid;
      const value = await holder(tx); announce(); await ready; return value;
    }).then(value => ({ value, error: null }), error => { announce(); return { value: null, error }; });
    await held;
    const waiting = committed(async tx => {
      waitingPid = (await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`)[0].pid;
      return waiter(tx);
    }).then(value => ({ value, error: null }), error => ({ value: null, error }));
    try {
      await expect.poll(async () => (await db.$queryRaw<Array<{ waiting: boolean }>>`
        SELECT wait_event_type = 'Lock' AS waiting FROM pg_stat_activity WHERE pid = ${waitingPid}`)[0]?.waiting,
      { timeout: 10000 }).toBe(true);
      expect(holdingPid).not.toBe(waitingPid); counts.push(2);
    } finally { release(); }
    const holderResult = await holding; expect(holderResult.error).toBeNull();
    return { holder: holderResult.value!, waiter: await waiting };
  }
  await committed(tx => recordProductionExecution(tx, operator, job.id, item.id, claimId, executionAction()));
  await committed(tx => recordProductionExecution(tx, operator, job.id, item.id, claimId, executionAction('PRODUCED', 1, 1)));
  // Real bounded expiry; no trigger is disabled and no audit timestamp is edited.
  await expect.poll(async () => (await db.$queryRaw<Array<{ expired: boolean }>>`
    SELECT "expiresAt" <= clock_timestamp() AS expired FROM "ProductionClaim" WHERE "id" = ${claimId}`)[0].expired,
  { timeout: 35000, interval: 500 }).toBe(true);
  const originalRecovery = recoveryAction(terms.requirementsDigest);
  const refundRequest = () => refundInput(item.orderItemId, 1);
  const refundVsRecovery = await waitBehind(tx => reserveMarketplaceRefund(tx, f.admin.id, order.id, refundRequest()),
    tx => recoverStartedProduction(tx, reviewer, job.id, item.id, claimId, originalRecovery));
  expect(refundVsRecovery.waiter.error).toMatchObject({ status: 409 });
  expect(await db.productionLeaseEvent.count({ where: { claimId } })).toBe(0);
  await committed(tx => resolveMarketplaceRefund(tx, f.admin.id, refundVsRecovery.holder.refund.id, manualRefundResult('FAILED')));
  const recovered = successes(await compete([0, 1].map(() => tx => recoverStartedProduction(tx, reviewer, job.id, item.id, claimId, originalRecovery))));
  expect(recovered).toHaveLength(2); expect(recovered.filter(row => row.created)).toHaveLength(1);
  await expect(committed(tx => recordProductionExecution(tx, reviewer, job.id, item.id, claimId, executionAction('PRODUCED', 2, 3, 1)))).rejects.toMatchObject({ status: 403 });
  const originalReviewVsProgress = await waitBehind(
    tx => recordProductionExecution(tx, operator, job.id, item.id, claimId, executionAction('PRODUCED', 2, 3, 1)),
    tx => recoverStartedProduction(tx, reviewer, job.id, item.id, claimId, { ...originalRecovery, requestKey: randomUUID() }));
  expect(originalReviewVsProgress.waiter.error).toMatchObject({ status: 409 });
  expect(await db.productionLeaseEvent.count({ where: { claimId } })).toBe(1);
  expect(await db.productionExecutionEvent.count({ where: { claimId } })).toBe(3);
  for (const [index, kind] of (['SHIPPED', 'DELIVERED'] as const).entries()) {
    await committed(tx => recordProductionExecution(tx, operator, job.id, item.id, claimId, executionAction(kind, index + 3, 3, 1)));
  }
  const delivery = await db.productionExecutionEvent.findFirstOrThrow({ where: { claimId, kind: 'DELIVERED' } });
  const economicBefore = await db.commissionEntry.findMany({ where: { orderId: order.id }, orderBy: { id: 'asc' } });
  const grantsBefore = await db.downloadEntitlement.findMany({ where: { settlement: { orderId: order.id } } });
  const approvalTerms = await committed(tx => prepareReprintAuthorization(tx, reviewer, job.id, item.id));
  const approval = { requestKey: randomUUID(), expectedAuthorizationSequence: 0, originalDeliveryEventId: delivery.id,
    reviewedRequirementsDigest: approvalTerms.reviewedRequirementsDigest, quantity: 2, incidentReference: 'committed-damaged-copies',
    incidentKind: 'DAMAGED', deliveredCopyReplacementConfirmed: true, reason: 'Synthetic damaged delivered-copy review', evidenceReference: 'scratch-only-damage' };
  const refundVsApproval = await waitBehind(tx => reserveMarketplaceRefund(tx, f.admin.id, order.id, refundRequest()),
    tx => authorizeReprint(tx, reviewer, job.id, item.id, approval));
  expect(refundVsApproval.waiter.error).toMatchObject({ status: 409 });
  expect(await db.reprintAuthorization.count({ where: { itemId: item.id } })).toBe(0);
  await committed(tx => resolveMarketplaceRefund(tx, f.admin.id, refundVsApproval.holder.refund.id, manualRefundResult('FAILED')));
  const approvalResults = await compete([approval, { ...approval, requestKey: randomUUID() }].map(input => tx => authorizeReprint(tx, reviewer, job.id, item.id, input)));
  const approved = successes(approvalResults); expect(approved).toHaveLength(1);
  expect(approvalResults.filter(row => row.status === 'rejected')).toHaveLength(1);
  const authorizationId = approved[0].authorization.authorizationId;
  const persistedApproval = await db.reprintAuthorization.findUniqueOrThrow({ where: { id: authorizationId } });
  const approvalRequest = { ...approval, requestKey: persistedApproval.requestKey };
  const downloads = await committed(async tx => {
    await requireReprintArtifact(tx, reviewer, authorizationId);
    const audit = await tx.productionDownloadRequest.create({ data: { authority: 'ADMIN', actorId: f.admin.id,
      requestedJobId: job.id, requestedItemId: item.id, jobId: job.id, itemId: item.id, artifactId: item.printArtifactId,
      requestedReprintId: authorizationId, reprintAuthorizationId: authorizationId, method: 'HEAD', ipHash: 'a'.repeat(64) } });
    await tx.productionDownloadEvent.create({ data: { requestId: audit.id, outcome: 'HEAD_VERIFIED' } }); return audit.id;
  });
  const replacementTerms = await committed(tx => prepareReprintClaim(tx, operator, authorizationId));
  const reservation = { requestKey: randomUUID(), requirementsDigest: replacementTerms.requirementsDigest, leaseSeconds: 30 };
  const claims = successes(await compete([reservation, { ...reservation, requestKey: randomUUID() }].map(input => tx => reserveReprint(tx, operator, authorizationId, input))));
  expect(claims).toHaveLength(1); const replacementClaimId = claims[0].reservation.claimId;
  const start = executionAction();
  const startResults = await compete([start, { ...start, requestKey: randomUUID() }].map(input =>
    tx => recordReprintExecution(tx, operator, authorizationId, replacementClaimId, input)));
  const starts = successes(startResults);
  expect(starts).toHaveLength(1); expect(starts[0].created).toBe(true);
  expect(startResults.filter(row => row.status === 'rejected')).toHaveLength(1);
  const startReplay = { ...start, requestKey: (await db.reprintExecutionEvent.findFirstOrThrow({
    where: { claimId: replacementClaimId, kind: 'START' } })).requestKey };
  const replayedStarts = successes(await compete([0, 1].map(() => tx =>
    recordReprintExecution(tx, operator, authorizationId, replacementClaimId, startReplay))));
  expect(replayedStarts).toHaveLength(2); expect(replayedStarts.every(row => !row.created)).toBe(true);
  await expect(committed(tx => recordReprintExecution(tx, operator, authorizationId, replacementClaimId, executionAction()))).rejects.toMatchObject({ status: 409 });
  await committed(tx => recordReprintExecution(tx, operator, authorizationId, replacementClaimId, executionAction('PRODUCED', 1, 1)));
  await expect.poll(async () => (await db.$queryRaw<Array<{ expired: boolean }>>`
    SELECT "expiresAt" <= clock_timestamp() AS expired FROM "ReprintClaim" WHERE "id" = ${replacementClaimId}`)[0].expired,
  { timeout: 35000, interval: 500 }).toBe(true);
  const replacementRecovery = recoveryAction(replacementTerms.requirementsDigest);
  const refundVsReplacement = await waitBehind(tx => reserveMarketplaceRefund(tx, f.admin.id, order.id, refundRequest()),
    tx => recoverStartedReprint(tx, reviewer, authorizationId, replacementClaimId, replacementRecovery));
  expect(refundVsReplacement.waiter.error).toMatchObject({ status: 409 });
  expect(await db.reprintLeaseEvent.count({ where: { claimId: replacementClaimId } })).toBe(0);
  await committed(tx => resolveMarketplaceRefund(tx, f.admin.id, refundVsReplacement.holder.refund.id, manualRefundResult('FAILED')));
  const recoveries = successes(await compete([0, 1].map(() => tx => recoverStartedReprint(tx, reviewer, authorizationId, replacementClaimId, replacementRecovery))));
  expect(recoveries).toHaveLength(2); expect(recoveries.filter(row => row.created)).toHaveLength(1);
  const replacementReviewVsProgress = await waitBehind(
    tx => recordReprintExecution(tx, operator, authorizationId, replacementClaimId, executionAction('PRODUCED', 2, 2, 1)),
    tx => recoverStartedReprint(tx, reviewer, authorizationId, replacementClaimId, { ...replacementRecovery, requestKey: randomUUID() }));
  expect(replacementReviewVsProgress.waiter.error).toMatchObject({ status: 409 });
  expect(await db.reprintLeaseEvent.count({ where: { claimId: replacementClaimId } })).toBe(1);
  expect(await db.reprintExecutionEvent.count({ where: { claimId: replacementClaimId } })).toBe(3);
  for (const [index, kind] of (['SHIPPED', 'DELIVERED'] as const).entries()) {
    await committed(tx => recordReprintExecution(tx, operator, authorizationId, replacementClaimId, executionAction(kind, index + 3, 2, 1)));
  }
  const replacementDelivery = await db.reprintExecutionEvent.findFirstOrThrow({ where: { claimId: replacementClaimId, kind: 'DELIVERED' } });
  const policy = await committed(tx => recordCommissionPolicy(tx, f.admin.id, { physicalHoldDays: 0, digitalHoldDays: 0, evidenceReference: 'Explicit synthetic zero-day policy; not launch approval' }));
  const refundVsRelease = await waitBehind(tx => reserveMarketplaceRefund(tx, f.admin.id, order.id, refundRequest()),
    tx => releasePhysicalCommission(tx, f.admin.id, item.orderItemId, policy.id, delivery.id));
  expect(refundVsRelease.waiter.error).toMatchObject({ status: 409 });
  expect(await db.commissionRelease.count({ where: { orderItemId: item.orderItemId } })).toBe(0);
  await committed(tx => resolveMarketplaceRefund(tx, f.admin.id, refundVsRelease.holder.refund.id, manualRefundResult('FAILED')));
  const releases = successes(await compete([0, 1].map(() => tx => releasePhysicalCommission(tx, f.admin.id, item.orderItemId, policy.id, delivery.id))));
  expect(releases).toHaveLength(2); expect(releases.filter(row => row.created)).toHaveLength(1);
  const release = releases[0].release;
  const beforeHold = await committed(tx => physicalReleaseStatus(tx, item.orderItemId, policy.id));
  expect(beforeHold?.completedAt).toEqual(replacementDelivery.createdAt);
  const nextApproval = { ...approvalRequest, requestKey: randomUUID(), expectedAuthorizationSequence: 1, incidentReference: 'committed-second-defect' };
  const payoutRequest = { requestKey: randomUUID(), amountPence: '1' };
  const holdVsPayout = await waitBehind(tx => authorizeReprint(tx, reviewer, job.id, item.id, nextApproval),
    tx => reserveAuthorPayout(tx, f.admin.id, f.author.id, payoutRequest));
  expect(holdVsPayout.waiter.error).toMatchObject({ status: 409 });
  expect(await db.authorPayout.count({ where: { authorId: f.author.id } })).toBe(0);
  const secondId = holdVsPayout.holder.authorization.authorizationId, closureRequest = closeReplacementInput();
  await committed(tx => closeReprintUnstarted(tx, reviewer, secondId, closureRequest));
  expect((await committed(tx => physicalReleaseStatus(tx, item.orderItemId, policy.id)))?.completedAt).toEqual(beforeHold!.completedAt);
  const payout = await committed(tx => reserveAuthorPayout(tx, f.admin.id, f.author.id, payoutRequest));
  const open = await committed(tx => authorizeReprint(tx, reviewer, job.id, item.id, { ...nextApproval,
    requestKey: randomUUID(), expectedAuthorizationSequence: 2, incidentReference: 'committed-post-reservation-defect' }));
  const heldBalance = await committed(tx => authorCommissionBalances(tx, f.author.id));
  expect(heldBalance.availablePence).toBe('0'); expect(heldBalance.reservedPence).toBe('1');
  expect((await committed(tx => reserveAuthorPayout(tx, f.admin.id, f.author.id, payoutRequest))).payout).toEqual(payout.payout);
  expect((await committed(tx => releasePhysicalCommission(tx, f.admin.id, item.orderItemId, policy.id, delivery.id))).release).toEqual(release);
  expect((await committed(tx => recoverStartedProduction(tx, reviewer, job.id, item.id, claimId, originalRecovery))).created).toBe(false);
  expect((await committed(tx => recoverStartedReprint(tx, reviewer, authorizationId, replacementClaimId, replacementRecovery))).created).toBe(false);
  expect(await db.commissionEntry.findMany({ where: { orderId: order.id }, orderBy: { id: 'asc' } })).toEqual(economicBefore);
  expect(await db.downloadEntitlement.findMany({ where: { settlement: { orderId: order.id } } })).toEqual(grantsBefore);
  expect(await db.fulfillmentItem.findUniqueOrThrow({ where: { id: item.id } })).toEqual(item);
  expect(await db.productionExecutionEvent.count({ where: { claimId, kind: 'START' } })).toBe(1);
  expect(await db.reprintExecutionEvent.count({ where: { claimId: replacementClaimId, kind: 'START' } })).toBe(1);
  const evidence = { orderId: order.id, authorId: f.author.id, operatorId: f.admin.id, jobId: job.id, itemId: item.id,
    orderItemId: item.orderItemId, claimId, originalReservation, originalRecovery, deliveryId: delivery.id,
    authorizationId, approvalRequest, replacementClaimId, replacementRecovery, replacementDeliveryId: replacementDelivery.id,
    secondId, closureRequest, openId: open.authorization.authorizationId, downloadRequestId: downloads,
    policyId: policy.id, releaseId: release.id, payoutId: payout.payout.id, payoutRequest, heldBalance, connectionCounts: counts };
  await committed(tx => retireQuotePricing(tx, f.admin.id, f.selected.profile.id, 'End isolated production qualification pricing'));
  await db.$executeRaw`UPDATE "_RestoreAcceptanceOwner" SET "evidence" = "evidence" || ${json({ productionRecoveryVerification: evidence })}::jsonb WHERE "databaseName" = ${name} AND "state" = 'COMPLETE'`;
}, 180000);

const scratchRestored = /^\/batch7_restore_test_[0-9a-f]{24}_restored$/.test(new URL(process.env.TEST_DATABASE_URL!).pathname);
it.runIf(scratchRestored)('scratch-only restored production recovery replacement and physical release guards', async () => {
  const [{ name }] = await db.$queryRaw<Array<{ name: string }>>`SELECT current_database() AS name`;
  expect(`/${name}`).toBe(new URL(process.env.TEST_DATABASE_URL!).pathname);
  const [owner] = await db.$queryRaw<Array<{ state: string; evidence: { productionRecoveryVerification: {
    orderId: string; authorId: string; operatorId: string; jobId: string; itemId: string; orderItemId: string;
    claimId: string; originalRecovery: Prisma.JsonValue; deliveryId: string; authorizationId: string;
    approvalRequest: Prisma.JsonValue; replacementClaimId: string; replacementRecovery: Prisma.JsonValue; replacementDeliveryId: string;
    secondId: string; closureRequest: Prisma.JsonValue; openId: string; downloadRequestId: string;
    policyId: string; releaseId: string; payoutId: string; payoutRequest: Prisma.JsonValue;
    heldBalance: Awaited<ReturnType<typeof authorCommissionBalances>>; connectionCounts: number[];
  } } }>>`SELECT "state", "evidence" FROM "_RestoreAcceptanceOwner" WHERE "databaseName" = ${name.replace(/_restored$/, '_source')}`;
  expect(owner.state).toBe('COMPLETE'); const f = owner.evidence.productionRecoveryVerification;
  expect(f.connectionCounts).toEqual(Array(14).fill(2));
  enableForTest(); vi.stubEnv('MARKETPLACE_PRODUCTION_SECRET', productionSecret);
  const reviewer = { kind: 'ADMIN' as const, actorId: f.operatorId };
  const original = await db.productionClaim.findUniqueOrThrow({ where: { id: f.claimId }, include: { events: true, executionEvents: { orderBy: { sequence: 'asc' } } } });
  const replacement = await db.reprintClaim.findUniqueOrThrow({ where: { id: f.replacementClaimId }, include: { events: true, executionEvents: { orderBy: { sequence: 'asc' } } } });
  for (const claim of [original, replacement]) {
    expect(claim.authority).toBe('INTEGRATION'); expect(claim.actorId).toBeNull();
    expect(claim.events).toHaveLength(1); expect(claim.events[0]).toMatchObject({ kind: 'RECOVER_STARTED', actorId: f.operatorId, sequence: 1, reviewedExecutionEventId: claim.executionEvents[1].id });
    expect(claim.events[0].expiresAt!.getTime() - claim.events[0].createdAt.getTime()).toBe(60000);
    expect(claim.executionEvents.map(row => row.kind)).toEqual(['START', 'PRODUCED', 'PRODUCED', 'SHIPPED', 'DELIVERED']);
    expect(claim.executionEvents.map(row => row.leaseEventSequence)).toEqual([0, 0, 1, 1, 1]);
    expect(claim.executionEvents.every(row => row.principalHash === claim.principalHash)).toBe(true);
  }
  expect(original.quantity).toBe(3); expect(replacement.quantity).toBe(2);
  const delivered = await db.reprintExecutionEvent.findUniqueOrThrow({ where: { id: f.replacementDeliveryId } });
  const release = await db.commissionRelease.findUniqueOrThrow({ where: { id: f.releaseId } });
  expect(release).toMatchObject({ orderItemId: f.orderItemId, policyId: f.policyId, physicalDeliveryEventId: f.deliveryId });
  const status = await db.$transaction(tx => physicalReleaseStatus(tx, f.orderItemId, f.policyId));
  expect(status).toMatchObject({ eligible: false, unresolvedReprints: BigInt(1), remainingQuantity: 3, completedAt: delivered.createdAt, holdUntil: delivered.createdAt });
  expect(await db.$transaction(tx => authorCommissionBalances(tx, f.authorId))).toEqual(f.heldBalance);
  const audit = await db.productionDownloadRequest.findUniqueOrThrow({ where: { id: f.downloadRequestId }, include: { events: true } });
  expect(audit).toMatchObject({ requestedReprintId: f.authorizationId, reprintAuthorizationId: f.authorizationId, itemId: f.itemId });
  expect(audit.events.map(row => row.outcome)).toEqual(['HEAD_VERIFIED']);
  await rehearsal(async tx => {
    expect((await recoverStartedProduction(tx, reviewer, f.jobId, f.itemId, f.claimId, f.originalRecovery)).created).toBe(false);
    expect((await recoverStartedReprint(tx, reviewer, f.authorizationId, f.replacementClaimId, f.replacementRecovery)).created).toBe(false);
    expect((await authorizeReprint(tx, reviewer, f.jobId, f.itemId, f.approvalRequest)).created).toBe(false);
    expect((await closeReprintUnstarted(tx, reviewer, f.secondId, f.closureRequest)).created).toBe(false);
    expect((await releasePhysicalCommission(tx, f.operatorId, f.orderItemId, f.policyId, f.deliveryId)).release).toEqual(release);
    expect((await reserveAuthorPayout(tx, f.operatorId, f.authorId, f.payoutRequest)).payout.id).toBe(f.payoutId);
    await expect(reserveAuthorPayout(tx, f.operatorId, f.authorId, { requestKey: randomUUID(), amountPence: '1' })).rejects.toMatchObject({ status: 409 });
    await expect(requireReprintArtifact(tx, reviewer, f.authorizationId)).rejects.toMatchObject({ status: 409 });
    await requireReprintArtifact(tx, reviewer, f.openId);
    for (const [table, id] of [['ReprintAuthorization', f.authorizationId], ['ReprintClaim', f.replacementClaimId],
      ['ReprintLeaseEvent', replacement.events[0].id], ['ReprintExecutionEvent', delivered.id],
      ['ReprintClosure', (await tx.reprintClosure.findUniqueOrThrow({ where: { authorizationId: f.secondId } })).id]] as const) {
      await rejected(tx, () => tx.$executeRawUnsafe(`DELETE FROM "${table}" WHERE "id" = $1`, id), 'append-only');
    }
    await rejected(tx, () => tx.productionLeaseEvent.delete({ where: { id: original.events[0].id } }), 'append-only');
    await rejected(tx, () => tx.commissionRelease.update({ where: { id: release.id }, data: { policyId: f.policyId } }), 'append-only');
    const request = await tx.productionDownloadRequest.create({ data: { authority: 'ADMIN', actorId: f.operatorId,
      requestedJobId: f.jobId, requestedItemId: f.itemId, jobId: f.jobId, itemId: f.itemId, artifactId: audit.artifactId,
      requestedReprintId: f.authorizationId, reprintAuthorizationId: f.authorizationId, method: 'HEAD', ipHash: 'a'.repeat(64) } });
    await rejected(tx, () => tx.productionDownloadEvent.create({ data: { requestId: request.id, outcome: 'HEAD_VERIFIED' } }), 'fresh eligibility');
    await closeReprintUnstarted(tx, reviewer, f.openId, closeReplacementInput());
    expect((await physicalReleaseStatus(tx, f.orderItemId, f.policyId))?.completedAt).toEqual(delivered.createdAt);
    expect((await physicalReleaseStatus(tx, f.orderItemId, f.policyId))?.eligible).toBe(true);
    // Recompute with an explicitly selected different policy without rebinding the release.
    const heldPolicy = await recordCommissionPolicy(tx, f.operatorId, { digitalHoldDays: 0, physicalHoldDays: 2, evidenceReference: 'Synthetic restored hold-anchor probe only' });
    const renewedHold = await physicalReleaseStatus(tx, f.orderItemId, heldPolicy.id);
    expect(renewedHold?.eligible).toBe(false);
    expect(renewedHold!.holdUntil!.getTime() - renewedHold!.completedAt!.getTime()).toBe(2 * 86400000);
    await expect(releasePhysicalCommission(tx, f.operatorId, f.orderItemId, heldPolicy.id, f.deliveryId)).rejects.toThrow('original policy');
    await tx.user.update({ where: { id: f.operatorId }, data: { role: 'USER' } });
    await expect(recoverStartedProduction(tx, reviewer, f.jobId, f.itemId, f.claimId, f.originalRecovery)).rejects.toThrow('administrator');
    await expect(recoverStartedReprint(tx, reviewer, f.authorizationId, f.replacementClaimId, f.replacementRecovery)).rejects.toThrow('administrator');
    await expect(authorizeReprint(tx, reviewer, f.jobId, f.itemId, f.approvalRequest)).rejects.toThrow('administrator');
    await expect(releasePhysicalCommission(tx, f.operatorId, f.orderItemId, f.policyId, f.deliveryId)).rejects.toThrow('administrator');
  });
}, 30000);
