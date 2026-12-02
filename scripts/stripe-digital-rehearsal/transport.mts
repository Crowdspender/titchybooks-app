import Stripe from 'stripe';
import { buildMarketplaceCheckoutRequest } from '../../src/lib/stripe';
import { readinessCanonicalJson } from '../../src/lib/marketplace/readiness-policy';
import { active, limits, refuse, sha256, SerialGrant, type Grant } from './journal.mts';

export const gatewayOrigin = 'http://127.0.0.1:3107';
export type WireRequest = { host: string; port: string | number; path: string; method: string;
  headers: Record<string, string | number | readonly string[]>; body: string; protocol: string };
export type SyntheticResponse = { status: number; chunks: AsyncIterable<Uint8Array> };
export type SyntheticExchange = (request: WireRequest, signal: AbortSignal) => Promise<SyntheticResponse>;
export function approvedRequest(orderId: string, attemptId: string, email: string) {
  if (!/^[A-Za-z0-9_-]{1,160}$/.test(orderId) || !/^[A-Za-z0-9_-]{1,160}$/.test(attemptId) || !/^[a-z0-9.-]+@example\.invalid$/.test(email)) refuse('FIXTURE_IDENTITY_REQUIRED');
  const request = buildMarketplaceCheckoutRequest({ orderId, attemptId, customerEmail: email, amountMinor: 100, idempotencyKey: `order:${orderId}:initial` });
  request.success_url = `${gatewayOrigin}/dashboard/orders/${orderId}?checkout=success`;
  request.cancel_url = `${gatewayOrigin}/dashboard/orders/${orderId}?checkout=canceled`;
  return request;
}
export async function captureSdkWire(request: Stripe.Checkout.SessionCreateParams, idempotencyKey: string) {
  let captured: WireRequest | undefined;
  const delegate = Stripe.createFetchHttpClient(async (url, init) => {
    if (captured) refuse('UNEXPECTED_SDK_REPLAY');
    const target = new URL(String(url));
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    captured = { host: target.hostname, port: target.port || 443, path: target.pathname + target.search,
      method: init?.method ?? '', headers: { 'Idempotency-Key': headers['idempotency-key'] ?? '' },
      body: String(init?.body ?? ''), protocol: 'https' };
    return new Response('{"id":"cs_test_synthetic"}', { status: 200, headers: { 'Content-Type': 'application/json' } });
  });
  const client = new Stripe('rk_test_syntheticofflineonly', { httpClient: delegate, maxNetworkRetries: 0, timeout: limits.requestMs, telemetry: false });
  await client.checkout.sessions.create(request, { idempotencyKey });
  if (!captured) refuse('SDK_WIRE_NOT_CAPTURED');
  return captured;
}
export async function bindSyntheticRequest(g: Grant, orderId: string, attemptId: string, email: string, clock = Date.now) {
  active(g, clock());
  if (g.orderId || g.creates) refuse('REQUEST_ALREADY_BOUND');
  const request = approvedRequest(orderId, attemptId, email), idempotencyKey = `order:${orderId}:initial`;
  const json = readinessCanonicalJson(request), captured = await captureSdkWire(request, idempotencyKey);
  active(g, clock());
  return { ...g, orderId, attemptId, idempotencyKey, requestJson: json, requestHash: sha256(json), wire: captured.body, wireHash: sha256(captured.body) };
}
export function assertWire(request: WireRequest, g: Grant): URL {
  if (request.host !== 'api.stripe.com' || ![443, '443'].includes(request.port) || request.protocol !== 'https' ||
      !request.path.startsWith('/v1/') || request.path.includes('#') || request.path.includes('\\') || request.path.includes('%')) refuse('UNSAFE_PROVIDER_TARGET');
  const headers = new Map<string, string>();
  for (const [key, value] of Object.entries(request.headers)) {
    const normalized = key.toLowerCase();
    if (headers.has(normalized) || Array.isArray(value) || !['authorization', 'content-type', 'content-length', 'idempotency-key',
      'stripe-version', 'user-agent', 'x-stripe-client-user-agent', 'accept'].includes(normalized)) refuse('UNSAFE_PROVIDER_HEADERS');
    if (/[\r\n]/.test(String(value))) refuse('UNSAFE_PROVIDER_HEADERS');
    headers.set(normalized, String(value));
  }
  if (request.method === 'POST') {
    if (request.path !== '/v1/checkout/sessions' || g.creates || !g.requestJson || !g.wire || request.body !== g.wire ||
        sha256(request.body) !== g.wireHash || headers.get('idempotency-key') !== g.idempotencyKey) refuse('CREATE_NOT_AUTHORIZED');
    const stored = JSON.parse(g.requestJson), email = stored.customer_email;
    if (g.requestJson !== readinessCanonicalJson(approvedRequest(g.orderId!, g.attemptId!, email))) refuse('REQUEST_TERMS_CHANGED');
    return new URL(request.path, 'https://api.stripe.com');
  }
  if (request.method !== 'GET' || request.body || headers.has('idempotency-key')) refuse('PROVIDER_WRITE_FORBIDDEN');
  const url = new URL(request.path, 'https://api.stripe.com');
  if (url.pathname === '/v1/account' && !url.search) return url;
  if (!g.sessionId) refuse('RETAINED_SESSION_REQUIRED');
  if (url.pathname === `/v1/checkout/sessions/${g.sessionId}` && !url.search) return url;
  if (g.intentId && url.pathname === `/v1/payment_intents/${g.intentId}` && !url.search) return url;
  if (g.chargeIds.some(id => url.pathname === `/v1/charges/${id}`) && !url.search) return url;
  const query = url.searchParams, keys = [...query.keys()];
  if (keys.length !== new Set(keys).size || keys.some(k => !['payment_intent', 'charge', 'limit', 'starting_after'].includes(k)) || query.get('limit') !== '100') refuse('UNSCOPED_PROVIDER_READ');
  const prefix = url.pathname === '/v1/charges' ? 'ch' : url.pathname === '/v1/refunds' ? 're' : 'dp';
  if (query.has('starting_after') && !new RegExp(`^${prefix}_[A-Za-z0-9]+$`).test(query.get('starting_after')!)) refuse('UNSCOPED_PROVIDER_READ');
  if (url.pathname === '/v1/charges' && keys.every(k => k !== 'charge') && g.intentId && query.get('payment_intent') === g.intentId) return url;
  if (['/v1/refunds', '/v1/disputes'].includes(url.pathname) && !query.has('payment_intent') && g.chargeIds.includes(query.get('charge') ?? '')) return url;
  refuse('UNSCOPED_PROVIDER_READ');
}
export function validateSession(raw: unknown, g: Grant, creation: boolean) {
  const s = raw as Stripe.Checkout.Session;
  if (!s || !/^cs_test_[A-Za-z0-9]+$/.test(s.id ?? '') || (g.sessionId && s.id !== g.sessionId) || s.livemode !== false ||
      s.mode !== 'payment' || s.client_reference_id !== g.orderId || s.metadata?.orderId !== g.orderId ||
      s.metadata.attemptId !== g.attemptId || s.metadata.origin !== 'MARKETPLACE' || s.currency !== 'gbp' ||
      s.amount_total !== 100 || s.amount_subtotal !== 100 || s.billing_address_collection !== 'required' ||
      s.allow_promotion_codes !== false || JSON.stringify(s.payment_method_types) !== '["card"]' ||
      s.automatic_tax?.enabled !== false || s.adaptive_pricing?.enabled !== false ||
      !s.total_details || s.total_details.amount_discount !== 0 || s.total_details.amount_tax !== 0 || s.total_details.amount_shipping !== 0) refuse('UNSAFE_SESSION_RESPONSE');
  if (creation) {
    if (s.status !== 'open' || s.payment_status !== 'unpaid' || s.payment_intent !== null || typeof s.url !== 'string') refuse('UNSAFE_SESSION_RESPONSE');
    const url = new URL(s.url!);
    if (url.protocol !== 'https:' || url.hostname !== 'checkout.stripe.com' || url.port || url.username || url.password ||
        url.pathname !== `/c/pay/${s.id}` || url.search) refuse('UNSAFE_CHECKOUT_URL');
  }
  return s;
}
function responseRecord(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) refuse('UNSAFE_PROVIDER_RESPONSE');
  return raw as Record<string, unknown>;
}
function responseIdentity(value: unknown): string | null {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object' && typeof (value as { id?: unknown }).id === 'string') return (value as { id: string }).id;
  return null;
}
function validateFinancialRead(raw: unknown, route: URL, g: Grant): string[] {
  const value = responseRecord(raw);
  if (route.pathname.startsWith('/v1/payment_intents/')) {
    if (value.object !== 'payment_intent' || value.id !== g.intentId || value.livemode !== false) refuse('UNSAFE_PROVIDER_RESPONSE');
    return [];
  }
  if (route.pathname.startsWith('/v1/charges/')) {
    const id = route.pathname.slice('/v1/charges/'.length);
    if (value.object !== 'charge' || value.id !== id || value.livemode !== false || responseIdentity(value.payment_intent) !== g.intentId) refuse('UNSAFE_PROVIDER_RESPONSE');
    return [id];
  }
  if (value.object !== 'list' || !Array.isArray(value.data) || typeof value.has_more !== 'boolean') refuse('UNSAFE_PROVIDER_RESPONSE');
  const items = value.data.map(responseRecord);
  if (route.pathname === '/v1/charges') {
    const ids = items.map(item => {
      if (item.object !== 'charge' || item.livemode !== false || typeof item.id !== 'string' || !/^ch_[A-Za-z0-9]+$/.test(item.id) ||
          responseIdentity(item.payment_intent) !== g.intentId) refuse('UNSAFE_PROVIDER_RESPONSE');
      return item.id;
    });
    return ids;
  }
  const charge = route.searchParams.get('charge');
  const prefix = route.pathname === '/v1/refunds' ? 're' : 'dp';
  for (const item of items) {
    if (item.livemode !== false || typeof item.id !== 'string' || !new RegExp(`^${prefix}_[A-Za-z0-9]+$`).test(item.id) ||
        responseIdentity(item.charge) !== charge) refuse('UNSAFE_PROVIDER_RESPONSE');
  }
  return [];
}
/** Synthetic qualification boundary: there is deliberately no native/provider
 * delegate. Connecting this to Stripe requires later separately qualified custody. */
export function syntheticBroker(ledger: SerialGrant, exchange: SyntheticExchange, clock = Date.now) {
  return (request: WireRequest) => ledger.run(async (g, save) => {
    const authorized = { ...request, headers: { ...request.headers } };
    active(g, clock()); const route = assertWire(authorized, g);
    if (g.calls >= limits.calls || g.responseBytes >= limits.totalBytes) refuse('PROVIDER_BUDGET_EXHAUSTED');
    const post = authorized.method === 'POST';
    g = { ...g, calls: g.calls + 1, creates: post ? 1 : g.creates, pending: true };
    await save(g);
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      active({ ...g, pending: false }, clock());
      const deadline = new Promise<never>((_, reject) => { timer = setTimeout(() => { abort.abort(); reject(new Error('TIMEOUT')); }, limits.requestMs); });
      // The raced task collects bytes only. It cannot publish state after losing
      // the deadline race, even if an injected exchange ignores AbortSignal.
      const { raw, size } = await Promise.race([(async () => {
        const response = await exchange(authorized, abort.signal);
        if (response.status !== 200) refuse('PROVIDER_RESPONSE_REJECTED');
        const chunks: Buffer[] = []; let size = 0;
        for await (const chunk of response.chunks) {
          size += chunk.byteLength;
          if (size > limits.responseBytes || size + g.responseBytes > limits.totalBytes) refuse('PROVIDER_RESPONSE_TOO_LARGE');
          chunks.push(Buffer.from(chunk));
        }
        const raw: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        return { raw, size };
      })(), deadline]);
      active({ ...g, pending: false }, clock());
      if (post || route.pathname.startsWith('/v1/checkout/sessions/')) {
        const session = validateSession(raw, g, post);
        const intent = typeof session.payment_intent === 'string' ? session.payment_intent : session.payment_intent?.id ?? null;
        if (g.intentId && intent !== g.intentId) refuse('INTENT_IDENTITY_CHANGED');
        if (intent !== null && !/^pi_[A-Za-z0-9]+$/.test(intent)) refuse('UNSAFE_INTENT_IDENTITY');
        g = { ...g, sessionId: session.id, intentId: intent, stage: 'BOUND' };
      } else if (route.pathname === '/v1/account' && (raw as { id?: string }).id !== g.accountId) refuse('ACCOUNT_IDENTITY_CHANGED');
      else {
        const chargeIds = validateFinancialRead(raw, route, g);
        g = { ...g, chargeIds: [...new Set([...g.chargeIds, ...chargeIds])] };
      }
      await save({ ...g, pending: false, responseBytes: g.responseBytes + size });
      return raw;
    } catch {
      abort.abort();
      await save({ ...g, pending: true, stage: 'STOPPED', errorCode: 'PROVIDER_REQUEST_UNCONFIRMED' });
      refuse('PROVIDER_REQUEST_UNCONFIRMED');
    } finally { clearTimeout(timer); }
  });
}
/** A staged build can construct the SDK, but no credential/configuration can turn
 * this Phase A factory into a network-capable client. */
export function createRehearsalStripeClient(): InstanceType<typeof Stripe.HttpClient> {
  return { getClientName: () => 'phase-a-provider-disabled', makeRequest: async () => refuse('PHASE_C_D_AUTHORIZATION_REQUIRED') };
}
