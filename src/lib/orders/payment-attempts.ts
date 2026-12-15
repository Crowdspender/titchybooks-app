import { randomUUID } from 'node:crypto';
import { Prisma, type Order, type PaymentAttempt } from '@prisma/client';
import type Stripe from 'stripe';
import { prisma } from '@/lib/prisma';
import { isCurrency } from '@/lib/pricing/currency';
import { assertChargeAmount } from '@/lib/pricing/charge';
import { isLegacyPrintOrder } from '@/lib/orders/origin';
import { lockAssetReferences } from '@/lib/assets/references';
import { marketplaceOrderView } from '@/lib/marketplace/order-readers';
import { hasMarketplaceTerminalProof, validMarketplaceAttemptTerms } from '@/lib/marketplace/payment-terms';
import { MarketplaceUnavailable, stripeMarketplaceConfigurationBlockers } from '@/lib/marketplace/readiness';
import { lockPricingConfiguration } from '@/lib/marketplace/pricing/profiles';
import { requireMarketplaceSalesAdmission } from '@/lib/marketplace/readiness-admission';
import { acceptedQuoteAdmissionBasis } from '@/lib/marketplace/checkout-quotes';
import { buildMarketplaceCheckoutRequest, buildCheckoutRequest, CheckoutSessionUnavailable, createCheckoutSession, retrieveOrderCheckoutSession, retrieveStripeAccountContext, stripeLivemode, type CheckoutSessionResult } from '@/lib/stripe';
import { BuyerEmailUnverifiedError, requireVerifiedBuyer } from '@/lib/auth/email-verification';

export class PaymentReviewRequired extends Error {
  readonly code = 'PAYMENT_REVIEW_REQUIRED';
  constructor(message = 'Payment needs review. This order, its accepted charge, and all issued attempts are retained.') { super(message); }
}
// Stripe may discard idempotency keys after 24 hours. Never blindly reissue an
// ambiguous request once the safe recovery window has elapsed.
export const PAYMENT_RECOVERY_WINDOW_MS = 23 * 60 * 60_000;

/** Caller owns configuration/asset fences before the Order lock. Sold terms
 * remain authoritative after listing withdrawal or pricing-profile expiry.
 *
 * Every call site locks the Order first, so the buyer row is always taken last
 * and the lock order stays pricing -> assets -> Order -> User. That keeps this
 * admission serializable against an email change or verification write without
 * introducing a cycle against the acceptance path, which locks
 * pricing -> assets -> User. */
async function requireMarketplaceIssuance(tx: Prisma.TransactionClient, order: Order, attempt?: PaymentAttempt) {
  if (await tx.checkoutCancellationRequest.findUnique({ where: { orderId: order.id }, select: { id: true } })) throw new PaymentReviewRequired('Checkout cancellation permanently fences new issuance. Recover the retained cancellation request.');
  await lockAssetReferences(tx);
  const items = await tx.orderItem.findMany({ where: { orderId: order.id } });
  try { marketplaceOrderView({ ...order, items }); } catch { throw new PaymentReviewRequired(); }
  // The launch record binds the pricing the buyer accepted and the listings in
  // the basket, so admission is checked against the accepted quote's own stored
  // basis. Sold terms stay authoritative after listing withdrawal or
  // pricing-profile expiry, and a re-priced profile must not silently re-open a
  // sale the record never approved. An order whose accepted basis is unreadable
  // has nothing to admit, so it is held for review rather than guessed at.
  const basis = await acceptedQuoteAdmissionBasis(tx, order.checkoutQuoteId);
  if (!basis) throw new PaymentReviewRequired();
  // Release first: a marketplace that cannot sell must answer the same way for
  // every buyer, so its closed state never depends on per-account verification.
  await requireMarketplaceSalesAdmission(tx, items.map(item => item.format), { basis });
  // The buyer is the immutable order user, never a session, JWT or acting
  // administrator: an administrator issuing on a buyer's behalf cannot substitute
  // their own verified address. Holding the row also stops an address change from
  // committing between this decision and the pointer this transaction writes.
  await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${order.userId} FOR NO KEY UPDATE`;
  await requireVerifiedBuyer(tx, order.userId);
  if (stripeMarketplaceConfigurationBlockers(process.env).length || order.status !== 'PENDING_PAYMENT' ||
      order.paymentHold || order.manualSettlement || !['UNPAID', 'FAILED'].includes(order.paymentState ?? '')) throw new PaymentReviewRequired();
  const ids = [...new Set(items.map(item => item.versionId))].sort();
  const versions = await tx.publicationVersion.findMany({ where: { id: { in: ids } }, select: {
    id: true, qualification: { select: { versionId: true } }, safetyState: { select: { suspended: true } },
  } });
  if (versions.length !== ids.length || versions.some(version => !version.qualification || version.safetyState?.suspended)) throw new PaymentReviewRequired();
  const attempts = await tx.paymentAttempt.findMany({ where: { orderId: order.id }, orderBy: { sequence: 'asc' } });
  const latest = attempts.at(-1);
  if (attempt && (latest?.id !== attempt.id || !['PREPARED', 'AMBIGUOUS', 'OPEN'].includes(latest.status) ||
      !['PREPARED', 'AMBIGUOUS', 'OPEN'].includes(attempt.status))) throw new PaymentReviewRequired();
  for (const saved of attempts) {
    if (!validMarketplaceAttemptTerms(order, saved) || saved.livemode !== stripeLivemode() ||
        (saved.providerAccountId && saved.providerAccountId !== process.env.MARKETPLACE_STRIPE_ACCOUNT_ID) ||
        (saved.id !== latest?.id && !hasMarketplaceTerminalProof(saved))) throw new PaymentReviewRequired();
  }
  if (attempt && !validMarketplaceAttemptTerms(order, attempt)) throw new PaymentReviewRequired();
  // Issuance revalidation. This is the last gate before a payable URL is
  // published, so it re-checks the record against the same accepted basis
  // rather than trusting the earlier admission in this transaction.
  await requireMarketplaceSalesAdmission(tx, items.map(item => item.format), { basis });
}
function requireMarketplaceAccount(order: Pick<Order, 'origin'>, context: { accountId: string; livemode: boolean }) {
  if (order.origin === 'MARKETPLACE' && (stripeMarketplaceConfigurationBlockers(process.env).length ||
      context.accountId !== process.env.MARKETPLACE_STRIPE_ACCOUNT_ID ||
      context.livemode !== (process.env.MARKETPLACE_STRIPE_MODE === 'live'))) throw new PaymentReviewRequired();
}

async function lockPaymentOrder(tx: Prisma.TransactionClient, orderId: string) {
  await lockPricingConfiguration(tx);
  await lockAssetReferences(tx);
  await tx.$queryRaw`SELECT "id" FROM "Order" WHERE "id" = ${orderId} FOR UPDATE`;
}

/** Configuration -> assets -> Order serializes issuance with revocation and
 * quote/production writers. No provider calls occur here. */
export async function preparePaymentAttempt(orderId: string, submissionTitle: string, customerEmail?: string | null, client = prisma) {
  return client.$transaction(async tx => {
    await lockPaymentOrder(tx, orderId);
    const order = await tx.order.findUniqueOrThrow({ where: { id: orderId } });
    if (order.origin === 'MARKETPLACE') await requireMarketplaceIssuance(tx, order);
    else if (!isLegacyPrintOrder(order)) throw new PaymentReviewRequired();
    const livemode = stripeLivemode();
    if (order.status !== 'PENDING_PAYMENT' || order.paymentHold || order.expectedMinorAmount === null || !isCurrency(order.currency)) throw new PaymentReviewRequired();
    assertChargeAmount(order.expectedMinorAmount, order.currency);
    const previous = await tx.paymentAttempt.findFirst({ where: { orderId }, orderBy: { sequence: 'desc' } });
    if (previous && !['EXPIRED', 'FAILED'].includes(previous.status)) {
      if (previous.livemode !== livemode || ['SUCCEEDED', 'REVIEW'].includes(previous.status)) throw new PaymentReviewRequired();
      return previous;
    }
    // A pre-migration session must be canonically imported before replacing it.
    if (!previous && (order.stripeSessionId || order.paymentState === null)) throw new PaymentReviewRequired();
    if (previous && (!previous.sessionId || !previous.providerSnapshot || previous.livemode !== livemode ||
        (order.origin === 'MARKETPLACE' && !hasMarketplaceTerminalProof(previous)))) throw new PaymentReviewRequired();
    const sequence = (previous?.sequence ?? 0) + 1;
    const id = randomUUID();
    const idempotencyKey = `order:${orderId}:${previous?.sessionId ? `after:${previous.sessionId}` : 'initial'}`;
    // The marketplace request is frozen from the address that just passed the
    // verified-buyer gate, read under the same lock, so an address supplied by the
    // caller or read before this transaction can never stand in for the buyer's
    // own. The request is written once and never rewritten by a later retry.
    const marketplaceEmail = order.origin === 'MARKETPLACE'
      ? (await tx.$queryRaw<{ email: string }[]>`SELECT "email" FROM "User" WHERE "id" = ${order.userId}`)[0]?.email ?? null
      : null;
    const providerRequest = order.origin === 'MARKETPLACE'
      ? buildMarketplaceCheckoutRequest({ orderId, customerEmail: marketplaceEmail, amountMinor: order.expectedMinorAmount, idempotencyKey, attemptId: id })
      : buildCheckoutRequest({ orderId, submissionTitle, customerEmail,
        amountMinor: order.expectedMinorAmount, currency: order.currency, idempotencyKey, attemptId: id });
    const attempt = await tx.paymentAttempt.create({ data: { id, orderId, sequence, idempotencyKey,
      expectedMinorAmount: order.expectedMinorAmount, currency: order.currency, livemode,
      providerRequest: JSON.parse(JSON.stringify(providerRequest)) as Prisma.InputJsonValue } });
    await tx.order.update({ where: { id: orderId }, data: { paymentState: 'UNPAID', paymentRevision: { increment: 1 } } });
    return attempt;
  });
}

/** Recover exactly the recorded request. Request/account/session publication is
 * fenced by short transactions, but all Stripe calls happen after those commits.
 */
export async function issuePaymentAttempt(attemptId: string, client = prisma): Promise<CheckoutSessionResult & { attemptId: string }> {
  const loaded = await client.paymentAttempt.findUniqueOrThrow({ where: { id: attemptId }, include: { order: true } });
  if (loaded.order.origin === 'MARKETPLACE') await client.$transaction(async tx => {
    await lockPaymentOrder(tx, loaded.orderId);
    await requireMarketplaceIssuance(tx, await tx.order.findUniqueOrThrow({ where: { id: loaded.orderId } }), loaded);
  });
  else if (!isLegacyPrintOrder(loaded.order)) throw new PaymentReviewRequired();
  let attempt: PaymentAttempt = loaded;
  let dispatchId: string | null = null, observedSessionId: string | null = null;
  async function retainDispatchResult() {
    if (!dispatchId) return;
    const id = dispatchId;
    await client.$transaction(async tx => {
      await lockPaymentOrder(tx, loaded.orderId);
      const prior = await tx.paymentAttemptDispatchResult.findUnique({ where: { dispatchId: id } });
      if (prior) {
        if (prior.sessionId !== observedSessionId) throw new PaymentReviewRequired();
        return;
      }
      await tx.paymentAttemptDispatchResult.create({ data: { dispatchId: id,
        outcome: observedSessionId ? 'OBSERVED' : 'UNKNOWN', sessionId: observedSessionId } });
      await tx.order.update({ where: { id: loaded.orderId }, data: { paymentRevision: { increment: 1 } } });
    });
  }
  if (!isCurrency(attempt.currency) || attempt.livemode !== stripeLivemode()) throw new PaymentReviewRequired();
  if (attempt.sessionId) {
    if (attempt.status !== 'OPEN') throw new PaymentReviewRequired();
    const context = await retrieveStripeAccountContext();
    requireMarketplaceAccount(loaded.order, context);
    if (context.accountId !== attempt.providerAccountId || context.livemode !== attempt.livemode) throw new PaymentReviewRequired();
    const session = await retrieveOrderCheckoutSession(attempt.sessionId, attempt.orderId, attempt.currency,
      loaded.order.origin === 'MARKETPLACE' ? { origin: 'MARKETPLACE', attemptId: attempt.id } : undefined);
    const order = await client.order.findUniqueOrThrow({ where: { id: attempt.orderId } });
    if (order.origin === 'MARKETPLACE') await client.$transaction(async tx => {
      await lockPaymentOrder(tx, order.id);
      await requireMarketplaceIssuance(tx, await tx.order.findUniqueOrThrow({ where: { id: order.id } }),
        await tx.paymentAttempt.findUniqueOrThrow({ where: { id: attempt.id } }));
    });
    if (order.status !== 'PENDING_PAYMENT' || order.paymentHold || order.stripeSessionId !== session.id ||
        session.status !== 'open' || session.payment_status !== 'unpaid' || session.amount_total !== attempt.expectedMinorAmount || !session.url) throw new PaymentReviewRequired();
    return { url: session.url, sessionId: session.id, attemptId: attempt.id };
  }
  try {
    // Validate under the order lock without writing anything: an attempt whose
    // provider request never started must survive a failed account lookup
    // untouched, so a later retry can still issue the identical frozen request.
    attempt = await client.$transaction(async tx => {
      await lockPaymentOrder(tx, attempt.orderId);
      const [order, current] = await Promise.all([
        tx.order.findUniqueOrThrow({ where: { id: attempt.orderId } }),
        tx.paymentAttempt.findUniqueOrThrow({ where: { id: attempt.id } }),
      ]);
      if (order.origin === 'MARKETPLACE') await requireMarketplaceIssuance(tx, order, current);
      if (order.status !== 'PENDING_PAYMENT' || order.paymentHold || current.livemode !== stripeLivemode() ||
          order.expectedMinorAmount !== current.expectedMinorAmount || order.currency !== current.currency) throw new PaymentReviewRequired();
      if (current.sessionId) return current;
      if (!['PREPARED', 'AMBIGUOUS'].includes(current.status) || (current.requestStartedAt && Date.now() - current.requestStartedAt.getTime() >= PAYMENT_RECOVERY_WINDOW_MS)) throw new PaymentReviewRequired();
      return current;
    });
    if (attempt.sessionId) return issuePaymentAttempt(attempt.id, client);
    const context = await retrieveStripeAccountContext();
    requireMarketplaceAccount(loaded.order, context);
    if (context.livemode !== attempt.livemode || (attempt.providerAccountId && attempt.providerAccountId !== context.accountId)) throw new PaymentReviewRequired();
    // Bind the account and mark the request started only after the lookup
    // succeeded. Re-read under the lock so a competing writer's binding or
    // published session is never overwritten; immutable fields pass through.
    const dispatch = await client.$transaction(async tx => {
      await lockPaymentOrder(tx, attempt.orderId);
      const [order, current] = await Promise.all([
        tx.order.findUniqueOrThrow({ where: { id: attempt.orderId } }),
        tx.paymentAttempt.findUniqueOrThrow({ where: { id: attempt.id } }),
      ]);
      if (order.origin === 'MARKETPLACE') await requireMarketplaceIssuance(tx, order, current);
      if (order.status !== 'PENDING_PAYMENT' || order.paymentHold) throw new PaymentReviewRequired();
      if (current.sessionId) return { attempt: current, dispatchId: null };
      if ((current.providerAccountId && current.providerAccountId !== context.accountId) ||
          !['PREPARED', 'AMBIGUOUS'].includes(current.status) ||
          (current.requestStartedAt && Date.now() - current.requestStartedAt.getTime() >= PAYMENT_RECOVERY_WINDOW_MS)) throw new PaymentReviewRequired();
      if (order.origin === 'MARKETPLACE') await tx.$executeRaw`SET CONSTRAINTS "PaymentAttemptDispatch_complete" DEFERRED`;
      const marker = order.origin === 'MARKETPLACE' ? await tx.paymentAttemptDispatch.create({ data: {
        attemptId: current.id, providerAccountId: context.accountId, livemode: context.livemode,
        initialRequest: current.requestStartedAt === null,
        requestDigest: (await tx.$queryRaw<{ digest: string }[]>`SELECT "marketplace_checkout_request_digest"("providerRequest") AS digest FROM "PaymentAttempt" WHERE "id" = ${current.id}`)[0].digest,
      } }) : null;
      const started = await tx.paymentAttempt.update({ where: { id: current.id }, data: {
        providerAccountId: current.providerAccountId ?? context.accountId,
        requestStartedAt: current.requestStartedAt ?? new Date(), status: 'AMBIGUOUS', failureCode: null,
      } });
      await tx.order.update({ where: { id: order.id }, data: { paymentRevision: { increment: 1 } } });
      if (marker) await tx.$executeRaw`SET CONSTRAINTS "PaymentAttemptDispatch_complete" IMMEDIATE`;
      return { attempt: started, dispatchId: marker?.id ?? null };
    });
    attempt = dispatch.attempt; dispatchId = dispatch.dispatchId;
    if (attempt.sessionId) return issuePaymentAttempt(attempt.id, client);
    const result = await createCheckoutSession({ orderId: attempt.orderId, submissionTitle: 'TitchyBook',
      amountMinor: attempt.expectedMinorAmount, currency: attempt.currency as 'HUF' | 'EUR' | 'GBP',
      idempotencyKey: attempt.idempotencyKey, attemptId: attempt.id,
      providerRequest: attempt.providerRequest as unknown as Stripe.Checkout.SessionCreateParams });
    observedSessionId = result.sessionId;
    await retainDispatchResult();
    const publicationFailure = await client.$transaction(async tx => {
      await lockPaymentOrder(tx, attempt.orderId);
      const order = await tx.order.findUniqueOrThrow({ where: { id: attempt.orderId } });
      const current = await tx.paymentAttempt.findUniqueOrThrow({ where: { id: attempt.id } });
      if (current.sessionId && current.sessionId !== result.sessionId) throw new PaymentReviewRequired();
      // A webhook may already have published and reconciled this same session.
      await tx.paymentAttempt.update({ where: { id: attempt.id }, data: {
        sessionId: result.sessionId,
        status: !current.sessionId && ['PREPARED', 'AMBIGUOUS'].includes(current.status) ? 'OPEN' : current.status,
        failureCode: null,
      } });
      const latest = await tx.paymentAttempt.findFirst({ where: { orderId: order.id }, orderBy: { sequence: 'desc' } });
      let failure: PaymentReviewRequired | MarketplaceUnavailable | BuyerEmailUnverifiedError | null = null;
      if (order.origin === 'MARKETPLACE') {
        try { await requireMarketplaceIssuance(tx, order, current); }
        catch (error) {
          // Recording a provider result and publishing a payable URL are separate
          // decisions. A verification refusal is a handled publication outcome:
          // the observed session, the dispatch record and the attempt's canonical
          // session id are all retained above, and only the order's payable pointer
          // and the returned URL are withheld. A later retry after verification
          // resumes this same session instead of minting a blind successor.
          if (!(error instanceof PaymentReviewRequired || error instanceof MarketplaceUnavailable || error instanceof BuyerEmailUnverifiedError)) throw error;
          failure = error;
        }
      }
      const eligible = !failure && (isLegacyPrintOrder(order) || order.origin === 'MARKETPLACE') &&
        order.status === 'PENDING_PAYMENT' && !order.paymentHold && latest?.id === attempt.id &&
        ['PREPARED', 'AMBIGUOUS', 'OPEN'].includes(current.status);
      await tx.order.update({ where: { id: order.id }, data: {
        ...(eligible ? { stripeSessionId: result.sessionId } : {}), paymentRevision: { increment: 1 },
      } });
      return eligible ? null : failure ?? new PaymentReviewRequired();
    });
    if (publicationFailure) throw publicationFailure;
    return { ...result, attemptId: attempt.id };
  } catch (error) {
    if (error instanceof CheckoutSessionUnavailable) observedSessionId = error.sessionId;
    // A returned/failed provider invocation is finished locally, not proof of a
    // financial outcome. Keep its identity even when later publication fails.
    await retainDispatchResult();
    // Never overwrite a session/reconciliation another writer already committed,
    // and never condemn an attempt whose provider request never started: an
    // unstarted PREPARED attempt stays retryable instead of being held for review.
    await client.$transaction(async tx => {
      await lockPaymentOrder(tx, attempt.orderId);
      const review = error instanceof PaymentReviewRequired || error instanceof CheckoutSessionUnavailable;
      // A verification refusal is deliberately absent from `review`: it must never
      // hold the order or condemn the attempt. The attempt keeps its recorded
      // session and stays OPEN, so the buyer can verify and resume the same
      // session rather than have a replacement minted for them.
      const changed = await tx.paymentAttempt.updateMany({ where: { id: attempt.id, sessionId: null,
        requestStartedAt: { not: null }, status: { in: ['PREPARED', 'AMBIGUOUS'] } }, data: {
        ...(error instanceof CheckoutSessionUnavailable ? { sessionId: error.sessionId } : {}),
        status: review ? 'REVIEW' : 'AMBIGUOUS',
        failureCode: review ? 'REVIEW_REQUIRED' : 'PROVIDER_REQUEST_UNCONFIRMED',
      } });
      if (changed.count) await tx.order.update({ where: { id: attempt.orderId }, data: {
        ...(review ? { paymentState: 'REVIEW', paymentHold: true } : {}), paymentRevision: { increment: 1 },
      } });
    });
    if (error instanceof CheckoutSessionUnavailable) throw new PaymentReviewRequired();
    throw error;
  }
}
