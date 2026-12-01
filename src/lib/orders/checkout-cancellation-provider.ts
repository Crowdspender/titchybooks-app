import type { PaymentAttempt } from '@prisma/client';
import type Stripe from 'stripe';
import { z } from 'zod';
import { getStripeClient } from '@/lib/stripe';
import { marketplacePaymentProofSchema } from '@/lib/marketplace/settlement';
import { projectPayment } from './payment-state';
import { discoverAttemptSessions, providerId, readCanonicalAttempt, ProviderSnapshotChanged, type ProviderContext } from './payment-provider';
import { PaymentReviewRequired } from './payment-attempts';

export const checkoutClosureSchema = z.object({
  attemptId: z.string().min(1), sessionId: z.string().min(1), paymentIntentId: z.string().nullable(),
  sessionStatus: z.enum(['open', 'complete', 'expired']).nullable(),
  sessionPaymentStatus: z.enum(['paid', 'unpaid', 'no_payment_required']),
  intentStatus: z.string().nullable(), recoveryEnabled: z.boolean(), financialProof: marketplacePaymentProofSchema,
}).strict();
export type CheckoutClosure = z.infer<typeof checkoutClosureSchema>;
const emptyMoney = (proof: CheckoutClosure['financialProof']) => proof.receivedMinor === 0 &&
  !proof.refunds.length && !proof.disputes.length && !proof.reviewReasons.length && !proof.unmatchedSessionIds.length;
function clean(closure: CheckoutClosure) {
  const proof = closure.financialProof;
  return closure.attemptId === proof.attemptId && closure.sessionId === proof.sessionId &&
    closure.paymentIntentId === proof.paymentIntentId && !closure.recoveryEnabled &&
    !projectPayment({ expectedMinorAmount: proof.expectedMinorAmount, currency: 'GBP',
      fulfillment: 'PENDING_PAYMENT', hasManualSettlement: false }, [proof]).summary.reviewReasons.length;
}
/** Expiry permission is narrower than a generic FAILED or unpaid projection. */
export function checkoutMayExpire(closure: CheckoutClosure): boolean {
  return clean(closure) && emptyMoney(closure.financialProof) && closure.financialProof.status === 'OPEN' &&
    closure.sessionStatus === 'open' && closure.sessionPaymentStatus === 'unpaid' &&
    (closure.intentStatus === null || closure.intentStatus === 'requires_payment_method' || closure.intentStatus === 'canceled');
}
export function checkoutClosedUnpaid(closure: CheckoutClosure): boolean {
  return clean(closure) && emptyMoney(closure.financialProof) && closure.financialProof.status === 'EXPIRED' &&
    closure.sessionStatus === 'expired' && closure.sessionPaymentStatus === 'unpaid' &&
    (closure.paymentIntentId === null ? closure.intentStatus === null : closure.intentStatus === 'canceled');
}
function stamp(session: Stripe.Checkout.Session) {
  return JSON.stringify({ id: session.id, status: session.status, paymentStatus: session.payment_status,
    intent: providerId(session.payment_intent), amount: session.amount_total, subtotal: session.amount_subtotal,
    mode: session.mode, livemode: session.livemode, currency: session.currency, metadata: session.metadata,
    reference: session.client_reference_id, methods: session.payment_method_types,
    billing: session.billing_address_collection, country: session.customer_details?.address?.country,
    tax: session.automatic_tax?.enabled, adaptive: session.adaptive_pricing?.enabled,
    codes: session.allow_promotion_codes, details: session.total_details, recovery: session.after_expiration });
}

/** Every started attempt participates in complete direct discovery, even when a
 * response was already published. No create/search API and no personal data in
 * the returned evidence. Empty discovery never proves that no request exists. */
export async function readCanonicalCheckoutClosure(attempt: PaymentAttempt, context: ProviderContext): Promise<CheckoutClosure> {
  if (!attempt.requestStartedAt || !attempt.providerAccountId || attempt.providerAccountId !== context.accountId ||
      attempt.livemode !== context.livemode || attempt.currency !== 'GBP') throw new PaymentReviewRequired();
  const sessions = await discoverAttemptSessions(attempt);
  if (sessions.length !== 1 || (attempt.sessionId && sessions[0].id !== attempt.sessionId)) throw new PaymentReviewRequired('Checkout identity remains unknown or conflicts. Keep the retained cancellation request.');
  const bound = { ...attempt, sessionId: sessions[0].id };
  const client = getStripeClient(), session = await client.checkout.sessions.retrieve(bound.sessionId);
  const proof = marketplacePaymentProofSchema.parse(await readCanonicalAttempt(bound, context));
  if (session.id !== proof.sessionId || session.amount_total !== proof.amountMinor ||
      session.currency?.toUpperCase() !== proof.currency || session.livemode !== proof.livemode ||
      providerId(session.payment_intent) !== proof.paymentIntentId || session.mode !== 'payment' ||
      session.client_reference_id !== attempt.orderId || session.metadata?.orderId !== attempt.orderId ||
      session.metadata.attemptId !== attempt.id || session.metadata.origin !== 'MARKETPLACE' ||
      session.billing_address_collection !== 'required' || session.allow_promotion_codes !== false ||
      session.payment_method_types?.length !== 1 || session.payment_method_types[0] !== 'card') throw new PaymentReviewRequired();
  const intent = proof.paymentIntentId ? await client.paymentIntents.retrieve(proof.paymentIntentId) : null;
  if (intent && (intent.id !== proof.paymentIntentId || intent.amount_received !== proof.receivedMinor ||
      intent.amount !== proof.amountMinor || intent.currency.toUpperCase() !== proof.currency ||
      intent.livemode !== context.livemode || intent.metadata.orderId !== attempt.orderId ||
      intent.metadata.attemptId !== attempt.id || intent.metadata.origin !== 'MARKETPLACE' ||
      (proof.status === 'SUCCEEDED' && intent.status !== 'succeeded') ||
      (proof.status === 'PROCESSING' && intent.status !== 'processing'))) throw new ProviderSnapshotChanged();
  if (stamp(session) !== stamp(await client.checkout.sessions.retrieve(session.id))) throw new ProviderSnapshotChanged();
  if (intent) {
    const current = await client.paymentIntents.retrieve(intent.id);
    if (current.status !== intent.status || current.amount_received !== intent.amount_received ||
        current.amount !== intent.amount || current.currency !== intent.currency || current.livemode !== intent.livemode ||
        providerId(current.latest_charge) !== providerId(intent.latest_charge) ||
        JSON.stringify(current.metadata) !== JSON.stringify(intent.metadata)) throw new ProviderSnapshotChanged();
  }
  return checkoutClosureSchema.parse({ attemptId: attempt.id, sessionId: session.id,
    paymentIntentId: proof.paymentIntentId, sessionStatus: session.status, sessionPaymentStatus: session.payment_status,
    intentStatus: intent?.status ?? null, recoveryEnabled: session.after_expiration?.recovery?.enabled === true,
    financialProof: proof });
}
