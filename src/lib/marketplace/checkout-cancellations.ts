import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '@/lib/prisma';
import { digest } from '@/lib/pricing/offer';
import { SubmissionError } from '@/lib/editor/submission-store';
import { expireCheckoutSession, retrieveStripeAccountContext } from '@/lib/stripe';
import { recordAdminReconciliation } from '@/lib/orders/payment-reconciliation';
import { ProviderSnapshotChanged } from '@/lib/orders/payment-provider';
import { checkoutMayExpire, checkoutClosedUnpaid, readCanonicalCheckoutClosure, type CheckoutClosure } from '@/lib/orders/checkout-cancellation-provider';
import { requirePublicationAdmin } from './publications';
import { pricingIdentity } from './pricing/schema';
import { marketplaceOrderView } from './order-readers';
import { validMarketplaceAttemptTerms } from './payment-terms';
import { lockOrderFinances } from './refunds';
import { refundRequestSchema } from './refund-allocation';
import { marketplacePaymentProofSchema } from './settlement';

const json = (value: unknown) => JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;
const conflict = (message: string) => new SubmissionError(409, message);
export const checkoutCancellationRequestSchema = z.object({ requestKey: pricingIdentity.min(16).max(128),
  reason: refundRequestSchema.shape.reason }).strict();
const include = { resolution: true } satisfies Prisma.CheckoutCancellationRequestInclude;
export function checkoutCancellationResult(request: Prisma.CheckoutCancellationRequestGetPayload<{ include: typeof include }>, created = false) {
  return { id: request.id, orderId: request.orderId, status: request.resolution?.outcome ?? 'PENDING_RECOVERY', created };
}

/** Reserve only. Exact replay has no provider effects and checks fresh authority. */
export async function requestCheckoutCancellation(tx: Prisma.TransactionClient, operatorId: string, orderId: string, raw: unknown) {
  const input = checkoutCancellationRequestSchema.parse(raw);
  await lockOrderFinances(tx, orderId); await requirePublicationAdmin(tx, operatorId);
  const payloadDigest = digest({ origin: 'MARKETPLACE_CHECKOUT_CANCELLATION', orderId, ...input });
  const prior = await tx.checkoutCancellationRequest.findUnique({ where: { orderId }, include });
  if (prior) {
    if (prior.requestKey !== input.requestKey || prior.payloadDigest !== payloadDigest) throw conflict('Recover the original checkout cancellation request; this order already has a permanent issuance fence.');
    return { request: prior, created: false };
  }
  const order = await tx.order.findUnique({ where: { id: orderId }, include: { items: true, marketplaceSettlement: true } });
  if (!order || order.origin !== 'MARKETPLACE') throw new SubmissionError(404, 'Marketplace order not found');
  marketplaceOrderView(order);
  if (order.status !== 'PENDING_PAYMENT' || order.paidAt || order.manualSettlement || order.marketplaceSettlement) throw conflict('Checkout cancellation recovery requires a pending unpaid order. Use the separate paid cancellation workflow.');
  const [snapshot] = await tx.$queryRaw<{ attempts: Prisma.JsonValue }[]>`SELECT "marketplace_checkout_attempt_snapshot"(${orderId}) AS attempts`;
  await tx.$executeRaw`SET CONSTRAINTS "CheckoutCancellationRequest_complete" DEFERRED`;
  const request = await tx.checkoutCancellationRequest.create({ data: { orderId, operatorId, ...input, payloadDigest,
    orderRevision: order.paymentRevision, attemptSnapshot: json(snapshot.attempts) }, include });
  await tx.order.update({ where: { id: orderId }, data: { paymentRevision: { increment: 1 } } });
  await tx.$executeRaw`SET CONSTRAINTS "CheckoutCancellationRequest_complete" IMMEDIATE`;
  return { request, created: true };
}
async function snapshot(tx: Prisma.TransactionClient, operatorId: string, requestId: string) {
  const identity = await tx.checkoutCancellationRequest.findUnique({ where: { id: requestId }, select: { orderId: true } });
  if (!identity) throw new SubmissionError(404, 'Checkout cancellation request not found');
  await lockOrderFinances(tx, identity.orderId); await requirePublicationAdmin(tx, operatorId);
  const request = await tx.checkoutCancellationRequest.findUniqueOrThrow({ where: { id: requestId }, include });
  const order = await tx.order.findUniqueOrThrow({ where: { id: identity.orderId }, include: { items: true, marketplaceSettlement: true } });
  if (order.origin !== 'MARKETPLACE') throw new SubmissionError(404, 'Marketplace order not found');
  marketplaceOrderView(order);
  const attempts = await tx.paymentAttempt.findMany({ where: { orderId: order.id }, orderBy: { sequence: 'asc' }, include: { dispatches: { orderBy: { id: 'asc' }, include: { result: true } } } });
  const [sets] = await tx.$queryRaw<{ attempts: Prisma.JsonValue; dispatches: Prisma.JsonValue }[]>`
    SELECT "marketplace_checkout_attempt_snapshot"(${order.id}) AS attempts, "marketplace_checkout_dispatch_snapshot"(${order.id}) AS dispatches`;
  const events = await tx.paymentEvent.findMany({ where: { orderId: order.id }, orderBy: { id: 'asc' }, select: { id: true, source: true, status: true, dataDigest: true } });
  const fingerprint = digest({ order, attempts, sets, events });
  return { request, order, attempts, sets, events, fingerprint };
}
async function observe(tx: Prisma.TransactionClient, operatorId: string, requestId: string, outcome: string, evidence: unknown) {
  return await tx.checkoutCancellationObservation.create({ data: { requestId, operatorId, outcome, evidence: json(evidence) } });
}
function tracked(state: Awaited<ReturnType<typeof snapshot>>) {
  return state.attempts.every(attempt => !attempt.requestStartedAt ||
    attempt.dispatches.some(dispatch => dispatch.initialRequest) &&
        attempt.dispatches.every(dispatch => dispatch.result?.outcome === 'OBSERVED'));
}

/** Public only for transaction-level qualification; HTTP never accepts evidence.
 * The caller's snapshot and all canonical proof publication commit together. */
export async function publishCheckoutCancellationOutcome(tx: Prisma.TransactionClient, operatorId: string, requestId: string,
  expectedFingerprint: string, closures: CheckoutClosure[]) {
  const current = await snapshot(tx, operatorId, requestId);
  if (current.request.resolution) return checkoutCancellationResult(current.request);
  if (current.fingerprint !== expectedFingerprint) throw new ProviderSnapshotChanged();
  if (!tracked(current) || !closures.every(checkoutClosedUnpaid) ||
      closures.length !== current.attempts.filter(attempt => attempt.requestStartedAt).length ||
      new Set(closures.map(closure => closure.attemptId)).size !== closures.length || current.order.paymentHold ||
      current.events.some(event => event.source === 'SIGNED_WEBHOOK' && event.status !== 'PROCESSED')) {
    await observe(tx, operatorId, requestId, 'PENDING_RECOVERY', { reason: 'TERMINAL_PROOF_INCOMPLETE' });
    return checkoutCancellationResult(current.request);
  }
  for (const closure of closures) {
    const attempt = current.attempts.find(attempt => attempt.id === closure.attemptId);
    if (!attempt || !validMarketplaceAttemptTerms(current.order, attempt) ||
        attempt.sessionId && attempt.sessionId !== closure.sessionId ||
        attempt.paymentIntentId && attempt.paymentIntentId !== closure.paymentIntentId) throw new ProviderSnapshotChanged();
    await tx.paymentAttempt.update({ where: { id: attempt.id }, data: { sessionId: closure.sessionId,
      paymentIntentId: closure.paymentIntentId, status: 'EXPIRED', providerSnapshot: json(closure.financialProof), failureCode: null } });
  }
  const evidence = { version: 1, revision: current.order.paymentRevision,
    attemptSnapshot: current.sets.attempts, dispatchSnapshot: current.sets.dispatches, closures };
  const [eligibility] = await tx.$queryRaw<{ safe: boolean }[]>`SELECT "marketplace_checkout_closure_safe"(${requestId},${json(evidence)}::jsonb) AS safe`;
  if (!eligibility.safe) throw conflict('Canonical closure backstops require further recovery. The original issuance fence remains.');
  await tx.$executeRaw`SET CONSTRAINTS "CheckoutCancellationResolution_complete" DEFERRED`;
  const resolution = await tx.checkoutCancellationResolution.create({ data: { requestId, operatorId, outcome: 'CLOSED_UNPAID', evidence: json(evidence) } });
  await tx.marketplaceCancellation.create({ data: { orderId: current.order.id, operatorId, checkoutCancellationId: requestId,
    requestKey: current.request.requestKey, reason: current.request.reason, payloadDigest: current.request.payloadDigest,
    kind: 'UNPAID_RECOVERED_CLOSED', priorStatus: 'PENDING_PAYMENT' } });
  await tx.order.update({ where: { id: current.order.id }, data: { status: 'CANCELLED', paymentRevision: { increment: 1 } } });
  await tx.$executeRaw`SET CONSTRAINTS "CheckoutCancellationResolution_complete" IMMEDIATE`;
  return checkoutCancellationResult({ ...current.request, resolution });
}

/** All provider calls occur after committed fences/audits. Recovery never creates
 * Checkout or treats a timeout, failed request, or empty list as absence proof. */
export async function recoverCheckoutCancellation(requestId: string, operatorId: string, client = prisma) {
  await client.$transaction(async tx => {
    const state = await snapshot(tx, operatorId, requestId);
    if (!state.request.resolution) await observe(tx, operatorId, requestId, 'RECOVERY_STARTED', { revision: state.order.paymentRevision });
  });
  for (let retry = 0; retry < 4; retry++) {
    const state = await client.$transaction(tx => snapshot(tx, operatorId, requestId));
    if (state.request.resolution) return checkoutCancellationResult(state.request);
    try {
      const context = await retrieveStripeAccountContext();
      const started = state.attempts.filter(attempt => attempt.requestStartedAt);
      if (started.some(attempt => !validMarketplaceAttemptTerms(state.order, attempt))) throw conflict('Frozen marketplace attempt terms require review.');
      const closures: CheckoutClosure[] = [];
      for (const attempt of started) {
        let closure = await readCanonicalCheckoutClosure(attempt, context);
        if (checkoutMayExpire(closure)) {
          await client.$transaction(async tx => {
            const current = await snapshot(tx, operatorId, requestId);
            if (current.request.resolution || current.fingerprint !== state.fingerprint) throw new ProviderSnapshotChanged();
            await observe(tx, operatorId, requestId, 'EXPIRY_STARTED', { attemptId: attempt.id, sessionId: closure.sessionId });
          });
          try { await expireCheckoutSession(closure.sessionId); }
          catch {
            await client.$transaction(async tx => { await snapshot(tx, operatorId, requestId);
              await observe(tx, operatorId, requestId, 'EXPIRY_UNCONFIRMED', { attemptId: attempt.id, sessionId: closure.sessionId }); });
          }
          closure = await readCanonicalCheckoutClosure(attempt, context);
          await client.$transaction(async tx => {
            const current = await snapshot(tx, operatorId, requestId);
            if (current.request.resolution || current.fingerprint !== state.fingerprint) throw new ProviderSnapshotChanged();
            await observe(tx, operatorId, requestId, 'EXPIRY_OBSERVED', { attemptId: attempt.id, sessionId: closure.sessionId,
              sessionStatus: closure.sessionStatus, paymentStatus: closure.sessionPaymentStatus, intentStatus: closure.intentStatus,
              proofDigest: digest(closure) });
          });
        }
        closures.push(closure);
      }
      // Reread the entire set after all expiry calls. An earlier session/intent
      // can change while a later attempt is being checked.
      const freshClosures = await Promise.all(started.map(attempt => readCanonicalCheckoutClosure(attempt, context)));
      if (digest(closures) !== digest(freshClosures)) throw new ProviderSnapshotChanged();
      if (freshClosures.some(closure => closure.financialProof.status === 'SUCCEEDED' && closure.financialProof.receivedMinor > 0) || state.order.marketplaceSettlement) {
        await client.$transaction(async tx => {
          const current = await snapshot(tx, operatorId, requestId);
          if (current.request.resolution || current.fingerprint !== state.fingerprint) throw new ProviderSnapshotChanged();
        });
        const reconciled = await recordAdminReconciliation(state.order.id, operatorId, client);
        return await client.$transaction(async tx => {
          const current = await snapshot(tx, operatorId, requestId);
          if (current.request.resolution) return checkoutCancellationResult(current.request);
          // Reconciliation legitimately advances revision and attempt projections.
          // Its exact published revision and the retained identity/dispatch sets
          // must still match; unrelated changes require a fresh recovery pass.
          if (current.order.paymentRevision !== reconciled.revision || digest(current.sets) !== digest(state.sets)) throw new ProviderSnapshotChanged();
          const settlement = current.order.marketplaceSettlement;
          const [payment] = await tx.$queryRaw<{ clean: boolean }[]>`SELECT "marketplace_finance_payment_clean"(${current.order.id}) AS clean`;
          if (!payment.clean || settlement?.source !== 'STRIPE' || current.order.paymentState !== 'PAID') {
            await observe(tx, operatorId, requestId, 'PENDING_RECOVERY', { reason: 'PAYMENT_REVIEW_REQUIRED' });
            return checkoutCancellationResult(current.request);
          }
          if (freshClosures.some(closure => {
            const attempt = current.attempts.find(row => row.id === closure.attemptId);
            const published = marketplacePaymentProofSchema.safeParse(attempt?.providerSnapshot);
            return !published.success || digest(published.data) !== digest(marketplacePaymentProofSchema.parse(closure.financialProof));
          })) throw new ProviderSnapshotChanged();
          const resolution = await tx.checkoutCancellationResolution.create({ data: { requestId, operatorId, outcome: 'PAYMENT_WON',
            evidence: json({ version: 1, revision: current.order.paymentRevision, attemptSnapshot: current.sets.attempts,
              dispatchSnapshot: current.sets.dispatches, closures: freshClosures,
              settlementId: settlement.id, settlementEvidence: settlement.evidence }) } });
          await tx.$executeRaw`SET CONSTRAINTS "CheckoutCancellationResolution_complete" IMMEDIATE`;
          return checkoutCancellationResult({ ...current.request, resolution });
        });
      }
      return await client.$transaction(tx => publishCheckoutCancellationOutcome(tx, operatorId, requestId, state.fingerprint, freshClosures));
    } catch (error) {
      if (error instanceof ProviderSnapshotChanged && retry < 3) continue;
      // Authorization failures escape; a revoked operator cannot append an audit.
      await client.$transaction(async tx => { await snapshot(tx, operatorId, requestId);
        await observe(tx, operatorId, requestId, error instanceof ProviderSnapshotChanged ? 'PROVIDER_CHANGED' : 'CANONICAL_FAILED',
          { reason: 'RECOVER_ORIGINAL_REQUEST' }); });
      throw error;
    }
  }
  throw new ProviderSnapshotChanged();
}
