import Stripe from 'stripe';
import { z } from 'zod';
import { marketplaceAcceptanceSchema } from '../../src/lib/marketplace/checkout-contract';
import { normalizeCheckoutInput } from '../../src/lib/marketplace/checkout-input';
import { basketSelectionSchema } from '../../src/lib/marketplace/basket';
import { gatewayOrigin } from './transport.mts';
import { active, limits, refuse, SerialGrant } from './journal.mts';

const id = z.string().regex(/^[A-Za-z0-9_-]{1,160}$/);
export const ingressScopeSchema = z.object({ buyerId: id, actorIds: z.array(id).length(4), slug: id,
  listingId: id, versionId: id, quoteId: id.nullable(), orderId: id.nullable(), purchaseId: id.nullable(),
  staticPaths: z.array(z.string().regex(/^\/(?:_next\/static|fonts)\/[A-Za-z0-9_./-]+$/)).max(10000) }).strict();
export type IngressScope = z.infer<typeof ingressScopeSchema>;
export type IngressRequest = { method: string; target: string; rawHeaders: readonly string[]; body: Uint8Array };
/** Pure, synthetic policy qualification only. The actor is a server-observed real
 * NextAuth identity in a future supervisor, never a client header/session mock.
 * Permitting a path does not replace the application's authorization decision. */
export function inspectIngress(request: IngressRequest, rawScope: IngressScope, actorId: string | null) {
  const scope = ingressScopeSchema.parse(rawScope);
  if (new Set(scope.actorIds).size !== 4 || !scope.actorIds.includes(scope.buyerId) || (actorId && !scope.actorIds.includes(actorId))) refuse('INGRESS_ACTOR_FORBIDDEN');
  const { method, target, body, rawHeaders } = request;
  if (!['GET', 'HEAD', 'POST'].includes(method) || !/^\/[A-Za-z0-9_/?=&.-]*$/.test(target) || target.startsWith('//') || target.includes('..') || target.length > 2048) refuse('INGRESS_TARGET_FORBIDDEN');
  const headers = new Map<string, string>();
  if (rawHeaders.length % 2 || rawHeaders.length > 128) refuse('INGRESS_HEADERS_FORBIDDEN');
  for (let i = 0; i < rawHeaders.length; i += 2) {
    const name = rawHeaders[i].toLowerCase(), value = rawHeaders[i + 1];
    if (!/^[a-z0-9-]+$/.test(name) || /[\r\n\x00]/.test(value) || headers.has(name) ||
        /^(forwarded|x-forwarded-|x-real-ip|proxy-|authorization|x-rehearsal|stripe-signature|transfer-encoding|connection|upgrade|next-action)/.test(name)) refuse('INGRESS_HEADERS_FORBIDDEN');
    headers.set(name, value);
  }
  if (headers.get('host') !== '127.0.0.1:3107' || (headers.has('origin') && headers.get('origin') !== gatewayOrigin) ||
      (method === 'POST' && headers.get('origin') !== gatewayOrigin)) refuse('INGRESS_ORIGIN_FORBIDDEN');
  const length = headers.get('content-length');
  if (body.byteLength > 512 * 1024 || (length !== undefined && (!/^(0|[1-9][0-9]*)$/.test(length) || Number(length) !== body.byteLength)) ||
      (method !== 'POST' && body.byteLength)) refuse('INGRESS_BODY_FORBIDDEN');
  const url = new URL(target, gatewayOrigin), path = url.pathname, keys = [...url.searchParams.keys()];
  const query = (...allowed: string[]) => {
    if (keys.length !== new Set(keys).size || keys.some(k => !allowed.includes(k))) refuse('INGRESS_QUERY_FORBIDDEN');
  };
  if (method === 'GET' && (['/api/auth/csrf', '/api/auth/session', '/api/auth/providers'].includes(path))) { query(); return { category: 'REAL_NEXTAUTH' }; }
  if (method === 'POST' && path === '/api/auth/callback/credentials') {
    query(); if (headers.get('content-type') !== 'application/x-www-form-urlencoded' || body.byteLength > 16 * 1024) refuse('INGRESS_AUTH_BODY_FORBIDDEN');
    return { category: 'REAL_NEXTAUTH' }; // Real handler retains CSRF/password/rate-limit checks.
  }
  if (method === 'GET' && scope.staticPaths.includes(path)) { query(); return { category: 'STAGED_ASSET' }; }
  if (method === 'GET' && ['/shop', `/shop/${scope.slug}`, '/basket', '/login', '/dashboard', '/dashboard/orders', '/dashboard/purchases', '/checkout'].includes(path)) {
    query('_rsc'); return { category: 'REAL_APPLICATION_PAGE' };
  }
  if (scope.orderId && method === 'GET' && path === `/dashboard/orders/${scope.orderId}`) {
    query('checkout', '_rsc'); if (url.searchParams.has('checkout') && !['success', 'canceled'].includes(url.searchParams.get('checkout')!)) refuse('INGRESS_QUERY_FORBIDDEN');
    return { category: 'REAL_APPLICATION_PAGE' };
  }
  if (method === 'GET' && ['/api/shop', `/api/shop/${scope.slug}`].includes(path)) { query(); return { category: 'REAL_CATALOG' }; }
  if (scope.orderId && method === 'GET' && path === `/api/orders/${scope.orderId}`) { query(); return { category: 'REAL_ORDER_READ' }; }
  if (scope.purchaseId && ['GET', 'HEAD'].includes(method) && path === `/api/purchases/${scope.purchaseId}/downloads`) {
    query('kind'); if (!['reading', 'print'].includes(url.searchParams.get('kind') ?? '')) refuse('INGRESS_QUERY_FORBIDDEN');
    return { category: 'REAL_PURCHASE_AUTHORIZATION' }; // All scoped roles reach the real denial checks.
  }
  if (method !== 'POST') refuse('INGRESS_PATH_FORBIDDEN');
  query();
  if (path === '/api/shop/basket' || path === '/api/marketplace/quotes') {
    if (headers.get('content-type') !== 'application/json') refuse('INGRESS_CONTENT_TYPE_FORBIDDEN');
    const raw: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
    const basket = path === '/api/shop/basket' ? basketSelectionSchema.parse(raw) : normalizeCheckoutInput(raw).basket;
    if (basket.lines.length !== 1 || basket.lines[0].listingId !== scope.listingId || basket.lines[0].versionId !== scope.versionId ||
        basket.lines[0].format !== 'DIGITAL' || basket.lines[0].quantity !== 1) refuse('INGRESS_FIXTURE_REQUIRED');
    if (path === '/api/marketplace/quotes' && (actorId !== scope.buyerId || scope.orderId || (raw as { code?: unknown }).code !== null)) refuse('INGRESS_BUYER_REQUIRED');
    return { category: 'REAL_DIGITAL_SELECTION' };
  }
  if (path === '/api/marketplace/checkout') {
    if (headers.get('content-type') !== 'application/json' || actorId !== scope.buyerId || !scope.quoteId || scope.orderId) refuse('INGRESS_ACCEPTANCE_FORBIDDEN');
    const input = marketplaceAcceptanceSchema.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body)));
    if (input.quoteId !== scope.quoteId) refuse('INGRESS_FIXTURE_REQUIRED');
    return { category: 'REAL_ACCEPTANCE' };
  }
  if (scope.orderId && path === `/api/orders/${scope.orderId}/pay` && actorId === scope.buyerId && !body.byteLength) return { category: 'REAL_PAYMENT_ISSUANCE' };
  refuse('INGRESS_PATH_FORBIDDEN');
}

/** Unit-qualified raw-delivery limiter, not a running listener or canonical
 * settlement implementation. Raw payloads/URLs/billing never enter the ledger. */
export class SignedDeliveryBoundary {
  private retained: { bytes: Buffer; signature: string; receivedAt: number } | null = null;
  private replayed = false;
  constructor(private ledger: SerialGrant, private clock = Date.now) {}
  accept(bytes: Buffer, signature: string, secret: string) {
    return this.ledger.run(async (g, save) => {
      const receivedAt = this.clock();
      active(g, receivedAt);
      if (g.deliveries >= limits.deliveries || !bytes.length || bytes.length > limits.webhookBytes || signature.length > 1024 || !secret.startsWith('whsec_')) refuse('DELIVERY_NOT_AUTHORIZED');
      // Own the exact bytes that are verified. The caller may reuse or mutate its
      // buffer while the journal save is awaiting disk I/O.
      const verified = Buffer.from(bytes);
      const event = Stripe.webhooks.constructEvent(verified, signature, secret, 300, undefined, receivedAt);
      const session = event.data.object as Stripe.Checkout.Session;
      if (event.type !== 'checkout.session.completed' || event.livemode !== false || (event.account !== undefined && event.account !== g.accountId) ||
          !g.sessionId || session.id !== g.sessionId || session.livemode !== false || session.client_reference_id !== g.orderId ||
          session.metadata?.origin !== 'MARKETPLACE' || session.metadata.orderId !== g.orderId || session.metadata.attemptId !== g.attemptId) refuse('DELIVERY_IDENTITY_CHANGED');
      await save({ ...g, deliveries: g.deliveries + 1 });
      if (!this.retained && !this.replayed) this.retained = { bytes: verified, signature, receivedAt };
      return { bytes: Buffer.from(verified), signature, evidence: 'SIGNED_DELIVERY_REQUIRES_REAL_HANDLER' as const };
    });
  }
  replay(secret: string) {
    if (!this.retained || this.replayed || this.clock() < this.retained.receivedAt || this.clock() - this.retained.receivedAt >= 300_000) refuse('LOCAL_REPLAY_NOT_AUTHORIZED');
    const retained = this.retained; this.replayed = true; this.retained = null;
    return this.accept(retained.bytes, retained.signature, secret).then(result => ({ ...result, evidence: 'LOCAL AUTHENTIC-DELIVERY REPLAY' as const }));
  }
  stop() { this.retained?.bytes.fill(0); this.retained = null; this.replayed = true; }
}
