import { NextRequest, NextResponse } from "next/server";
import type Stripe from "stripe";
import { getStripeClient } from "@/lib/stripe";
import { processSignedPaymentEvent } from "@/lib/orders/payment-events";
import { CommerceNotificationUnavailable, COMMERCE_NOTIFICATION_MIGRATION, COMMERCE_NOTIFICATION_RECOVERY } from "@/lib/marketplace/notifications";
import { CORRELATION_HEADER, correlationIdFromRequest, marketplaceDiagnostic, runWithCorrelation } from "@/lib/marketplace/diagnostics";

export const dynamic = "force-dynamic";

/**
 * Stripe webhook for Checkout, payments, refunds, and disputes. Authenticity comes solely from the
 * signature (constructed against STRIPE_WEBHOOK_SECRET) - no session cookie
 * or bearer token is involved, and the same-origin proxy pre-check lets
 * this through because Stripe sends no Origin header.
 *
 * Signed deliveries are durably minimized before canonical provider reads.
 * Amount/context/reference checks and settlement share one revision-fenced
 * transaction; payment history never overwrites physical fulfillment.
 */
export async function POST(request: NextRequest) {
  // One id for the whole delivery, so the webhook, the attempt it touches and
  // the reconciliation it triggers are one trace rather than three.
  const correlationId = correlationIdFromRequest(request);
  const respond = (body: unknown, status: number) => {
    const response = NextResponse.json(body, { status });
    response.headers.set(CORRELATION_HEADER, correlationId);
    return response;
  };

  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!webhookSecret) {
    marketplaceDiagnostic({
      event: "stripe-webhook-misconfigured",
      severity: "error",
      correlationId,
      responder: "platform-oncall",
      recovery: "Set STRIPE_WEBHOOK_SECRET to the signing secret of the endpoint in the correct Stripe account and mode. Deliveries are being rejected, so no payment state is advancing.",
      context: { endpoint: "stripe-webhook" },
    });
    return respond({ error: "Webhook endpoint is not configured" }, 503);
  }

  const signature = request.headers.get("stripe-signature");
  if (!signature) {
    marketplaceDiagnostic({
      event: "stripe-webhook-unsigned",
      severity: "warn",
      correlationId,
      context: { endpoint: "stripe-webhook" },
    });
    return respond({ error: "Missing stripe-signature header" }, 400);
  }

  // constructEvent needs the exact raw bytes that Stripe signed.
  const rawBody = await request.text();
  let event: Stripe.Event;
  try {
    event = getStripeClient().webhooks.constructEvent(rawBody, signature, webhookSecret);
  } catch (error) {
    marketplaceDiagnostic({
      event: "stripe-webhook-signature-rejected",
      severity: "warn",
      correlationId,
      responder: "platform-oncall",
      recovery: "Confirm the signing secret matches this endpoint and that no proxy rewrote the raw body. An unsigned delivery is never processed.",
      context: { endpoint: "stripe-webhook", failure: error },
    });
    return respond({ error: "Invalid signature" }, 400);
  }

  try {
    await runWithCorrelation(correlationId, () => processSignedPaymentEvent(event));
  } catch (error) {
    // Non-2xx makes Stripe retry the delivery with backoff.
    const outboxUnavailable = error instanceof CommerceNotificationUnavailable;
    marketplaceDiagnostic({
      event: outboxUnavailable ? "stripe-webhook-outbox-unavailable" : "stripe-webhook-error",
      severity: "error",
      correlationId,
      responder: outboxUnavailable ? "platform-oncall" : "commerce-oncall",
      recovery: outboxUnavailable ? COMMERCE_NOTIFICATION_RECOVERY : "Reconcile the order from canonical provider state. Never create a replacement Checkout session to clear a failed delivery; the durable event and its failure evidence are retained.",
      context: {
        endpoint: "stripe-webhook",
        eventId: event.id,
        eventType: event.type,
        outcome: outboxUnavailable ? "financial-transaction-refused" : "canonical-reconciliation-failed",
        ...(outboxUnavailable ? { migration: COMMERCE_NOTIFICATION_MIGRATION } : {}),
        failure: error,
      },
    });
    return respond({ error: "Processing failed" }, 500);
  }

  return respond({ received: true }, 200);
}
