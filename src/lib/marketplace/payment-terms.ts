import type { Order, PaymentAttempt } from '@prisma/client';
import { z } from 'zod';

const metadata = z.object({ orderId: z.string().min(1), attemptId: z.string().min(1), origin: z.literal('MARKETPLACE') }).strict();
const requestSchema = z.object({
  mode: z.literal('payment'), client_reference_id: z.string().min(1),
  customer_email: z.string().email().optional(), metadata,
  payment_intent_data: z.object({ metadata }).strict(),
  billing_address_collection: z.literal('required'),
  allowed_payment_method_types: z.tuple([z.literal('card')]).optional(),
  payment_method_types: z.tuple([z.literal('card')]).optional(),
  adaptive_pricing: z.object({ enabled: z.literal(false) }).strict(),
  automatic_tax: z.object({ enabled: z.literal(false) }).strict(), allow_promotion_codes: z.literal(false),
  line_items: z.tuple([z.object({ quantity: z.literal(1), price_data: z.object({
    currency: z.literal('gbp'), unit_amount: z.number().int().min(30).max(99999999),
    product_data: z.object({ name: z.literal('Titchybooks marketplace order · accepted GBP total'),
      description: z.literal('Accepted editions, quantities, tax, shipping, and personal-use PDF licenses are itemized in your order.') }).strict(),
  }).strict() }).strict()]),
  success_url: z.string().url(), cancel_url: z.string().url(),
}).strict().refine(request => (request.allowed_payment_method_types == null) !== (request.payment_method_types == null),
  'Exactly one card payment-method declaration is required.');

/** Inspect stored terms, never reconstruct them from today's prices or URLs.
 * This whitelist excludes provider-side shipping, discounts and tax additions. */
export function validMarketplaceAttemptTerms(order: Pick<Order, 'id' | 'currency' | 'expectedMinorAmount'>, attempt: PaymentAttempt): boolean {
  const parsed = requestSchema.safeParse(attempt.providerRequest);
  if (!parsed.success || attempt.orderId !== order.id || order.currency !== 'GBP' || attempt.currency !== 'GBP' ||
      attempt.expectedMinorAmount !== order.expectedMinorAmount || !attempt.idempotencyKey.trim()) return false;
  const request = parsed.data;
  const sameIdentity = (value: z.infer<typeof metadata>) => value.orderId === order.id && value.attemptId === attempt.id;
  const success = new URL(request.success_url), cancel = new URL(request.cancel_url);
  return sameIdentity(request.metadata) && sameIdentity(request.payment_intent_data.metadata) &&
    request.client_reference_id === order.id && request.line_items[0].price_data.unit_amount === order.expectedMinorAmount &&
    ['http:', 'https:'].includes(success.protocol) && success.origin === cancel.origin &&
    success.pathname === `/dashboard/orders/${order.id}` && cancel.pathname === success.pathname &&
    success.search === '?checkout=success' && cancel.search === '?checkout=canceled' && !success.hash && !cancel.hash &&
    !success.username && !success.password && !cancel.username && !cancel.password;
}

const terminalProof = z.object({
  attemptId: z.string(), sessionId: z.string().min(1), paymentIntentId: z.string().nullable(),
  expectedAccountId: z.string().min(1), accountId: z.string().min(1), expectedLivemode: z.boolean(), livemode: z.boolean(),
  expectedMinorAmount: z.number().int(), amountMinor: z.number().int(), currency: z.literal('GBP'),
  status: z.enum(['EXPIRED', 'FAILED']), receivedMinor: z.literal(0), refunds: z.array(z.unknown()).length(0),
  disputes: z.array(z.unknown()).length(0), reviewReasons: z.array(z.unknown()).length(0),
  unmatchedSessionIds: z.array(z.unknown()).length(0).optional(),
}).strict();

/** A terminal status alone is not authorization to issue another charge. */
export function hasMarketplaceTerminalProof(attempt: PaymentAttempt): boolean {
  const proof = terminalProof.safeParse(attempt.providerSnapshot);
  return proof.success && proof.data.attemptId === attempt.id && proof.data.sessionId === attempt.sessionId &&
    proof.data.paymentIntentId === attempt.paymentIntentId && proof.data.status === attempt.status &&
    proof.data.expectedAccountId === attempt.providerAccountId && proof.data.accountId === attempt.providerAccountId &&
    proof.data.expectedLivemode === attempt.livemode && proof.data.livemode === attempt.livemode &&
    proof.data.expectedMinorAmount === attempt.expectedMinorAmount && proof.data.amountMinor === attempt.expectedMinorAmount;
}
