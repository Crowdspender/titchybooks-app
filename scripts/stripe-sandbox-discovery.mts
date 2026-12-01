import './offline-credential-guard.mjs';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import Stripe from 'stripe';
import { z } from 'zod';
import { applyTestEnvironment, offlineTestEnvironment } from './test-environment.mts';

const DOMAIN = 'STRIPE_SANDBOX_READ_ONLY_DISCOVERY_V1';
export const sandboxReadLimits = Object.freeze({ pages: 100, sessionsPerPage: 100, requests: 500,
  budgetMs: 30_000, requestMs: 5_000, responseBytes: 2 * 1024 * 1024, totalBytes: 16 * 1024 * 1024 });
const accountId = z.string().regex(/^acct_[A-Za-z0-9]{8,120}$/);
const sessionId = z.string().regex(/^cs_[A-Za-z0-9_]{1,197}$/);
const intentId = z.string().regex(/^pi_[A-Za-z0-9_]{1,197}$/);
const identity = z.string().regex(/^[A-Za-z0-9_-]{1,160}$/);
const amount = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
class ReadRefusal extends Error {
  constructor(readonly code: string) { super(code); }
}
function requireRead(condition: unknown, code: string): asserts condition {
  if (!condition) throw new ReadRefusal(code);
}
const noAuthority = Object.freeze({ discoveryVerified: false, absenceProven: false,
  closureProven: false, resumptionAuthorized: false, databaseAccess: false, gatesChanged: false });
const limitations = ['Point-in-time unfiltered test-account Checkout listing only; not atomic account-wide absence proof',
  'Session/PaymentIntent reads do not qualify charges, refunds, disputes, local identity or accepted commercial terms',
  'Restricted-key permissions and dedicated sandbox custody require owner confirmation; key prefix is not permission proof',
  'Unsigned observations are not trusted readiness evidence or authority to settle, expire, refund or release checkout'];

export function parseSandboxDiscoveryArguments(args: readonly string[]) {
  if (!args.length || args.length === 1 && args[0] === '--preflight') return { execute: false as const };
  requireRead(args.length === 6 && args[0] === '--execute' && args[1] === '--confirm-test-account-reads' &&
    args[2] === '--account' && args[4] === '--run-id', 'EXPLICIT_TEST_READ_SCOPE_REQUIRED');
  requireRead(accountId.safeParse(args[3]).success && z.uuid().safeParse(args[5]).success, 'INVALID_TEST_READ_SCOPE');
  return { execute: true as const, accountId: args[3], runId: args[5] };
}

export function sandboxDiscoveryConfiguration(env: Record<string, string | undefined>, confirmedAccount: string) {
  const key = env.STRIPE_DISCOVERY_RESTRICTED_TEST_KEY ?? '';
  requireRead(/^rk_test_[A-Za-z0-9]{16,}$/.test(key), 'RESTRICTED_TEST_KEY_REQUIRED');
  const expected = env.STRIPE_DISCOVERY_ACCOUNT_ID ?? '';
  requireRead(accountId.safeParse(expected).success && expected === confirmedAccount, 'CONFIRMED_ACCOUNT_REQUIRED');
  const approval = env.STRIPE_DISCOVERY_APPROVAL_REFERENCE ?? '';
  requireRead(approval === approval.trim() && approval.length >= 10 && approval.length <= 500 &&
    env.STRIPE_DISCOVERY_READ_ONLY_CONFIRMED === 'true', 'OWNER_READ_ONLY_SCOPE_CONFIRMATION_REQUIRED');
  return { key, accountId: expected, approvalDigest: hash(approval) };
}

/** Defense at the SDK transport boundary: no connected-account switching,
 * mutation methods, status/time/search filters, expansion or redirect URLs. */
export function assertSandboxReadRequest(host: string, port: string | number, path: string, method: string,
  headers: Record<string, unknown>, body: string, protocol: string, key: string) {
  requireRead(host === 'api.stripe.com' && (port === '443' || port === 443) && protocol === 'https' && method === 'GET' && body === '', 'READ_TRANSPORT_SCOPE_REFUSED');
  const url = new URL(path, 'https://api.stripe.com');
  requireRead(path.startsWith('/v1/') && !path.includes('%') && !path.includes('#') &&
    url.origin === 'https://api.stripe.com' && url.pathname === path.split('?')[0], 'READ_PATH_REFUSED');
  const query = [...url.searchParams];
  if (url.pathname === '/v1/checkout/sessions') {
    requireRead(query.length >= 1 && query.length <= 2 && url.searchParams.get('limit') === '100' &&
      new Set(query.map(([name]) => name)).size === query.length && query.every(([name, value]) =>
        name === 'limit' || name === 'starting_after' && sessionId.safeParse(value).success), 'UNFILTERED_LIST_REQUIRED');
  } else {
    requireRead(query.length === 0 && (url.pathname === '/v1/account' ||
      /^\/v1\/checkout\/sessions\/cs_[A-Za-z0-9_]{1,197}$/.test(url.pathname) ||
      /^\/v1\/payment_intents\/pi_[A-Za-z0-9_]{1,197}$/.test(url.pathname)), 'READ_PATH_REFUSED');
  }
  const normalized = Object.fromEntries(Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value]));
  requireRead(normalized.authorization === `Bearer ${key}` && /^rk_test_[A-Za-z0-9]{16,}$/.test(key) &&
    !['stripe-account', 'stripe-context', 'idempotency-key', 'cookie', 'stripe-client-telemetry'].some(name => name in normalized), 'READ_HEADERS_REFUSED');
  return url;
}

type HttpArguments = Parameters<InstanceType<typeof Stripe.HttpClient>['makeRequest']>;
async function waitForRead<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  requireRead(!signal.aborted, 'READ_REQUEST_INTERRUPTED');
  let interrupt!: () => void;
  const aborted = new Promise<never>((_, reject) => {
    interrupt = () => reject(new ReadRefusal('READ_REQUEST_INTERRUPTED'));
    signal.addEventListener('abort', interrupt, { once: true });
  });
  try { return await Promise.race([pending, aborted]); }
  finally { signal.removeEventListener('abort', interrupt); }
}
/** A per-client transport policy; the existing offline network guard is never
 * disabled. Tests inject fetch, while execution uses native fetch with no proxy.
 * All response bytes (including streamed bodies) remain bounded and abortable. */
export function createSandboxReadHttpClient(key: string, signal: AbortSignal, deadline: number,
  stats: { requests: number; bytes: number }, fetchRead: typeof fetch = globalThis.fetch) {
  const checkBudget = () => requireRead(!signal.aborted && performance.now() < deadline, 'READ_BUDGET_EXCEEDED');
  const delegate = Stripe.createFetchHttpClient(async (input, init) => {
    checkBudget();
    const requestSignal = AbortSignal.any([signal, init?.signal ?? new AbortController().signal]);
    const response = await waitForRead(fetchRead(input, { ...init, redirect: 'error', signal: requestSignal,
      // Never pass SDK-added account, telemetry, personal or diagnostic headers.
      headers: { Authorization: `Bearer ${key}`, 'Stripe-Version': Stripe.API_VERSION, Accept: 'application/json' } }).then(value => {
      if (requestSignal.aborted) {
        void value.body?.cancel().catch(() => undefined);
        throw new ReadRefusal('READ_REQUEST_INTERRUPTED');
      }
      return value;
    }), requestSignal);
    checkBudget();
    if (response.status !== 200 || !/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '')) {
      void response.body?.cancel().catch(() => undefined);
      throw new ReadRefusal('PROVIDER_READ_UNCONFIRMED');
    }
    const declared = response.headers.get('content-length');
    if (declared !== null && (!/^[0-9]+$/.test(declared) || Number(declared) > sandboxReadLimits.responseBytes)) {
      void response.body?.cancel().catch(() => undefined);
      throw new ReadRefusal('RESPONSE_BOUND_EXCEEDED');
    }
    const reader = response.body?.getReader();
    requireRead(reader, 'INVALID_PROVIDER_RESPONSE');
    const chunks: Uint8Array[] = []; let bytes = 0;
    try {
      for (;;) {
        const part = await waitForRead(reader.read(), requestSignal);
        checkBudget();
        requireRead(!requestSignal.aborted, 'READ_REQUEST_INTERRUPTED');
        if (part.done) break;
        bytes += part.value.byteLength; stats.bytes += part.value.byteLength;
        requireRead(bytes <= sandboxReadLimits.responseBytes && stats.bytes <= sandboxReadLimits.totalBytes, 'RESPONSE_BOUND_EXCEEDED');
        chunks.push(part.value);
      }
      checkBudget();
      return new Response(Buffer.concat(chunks), { status: 200, headers: { 'content-type': 'application/json' } });
    } finally { void reader.cancel().catch(() => undefined); reader.releaseLock(); }
  });
  return { getClientName: () => 'sandbox-read-only', makeRequest: async (...args: HttpArguments) => {
    const [host, port, path, method, headers, body, protocol] = args;
    assertSandboxReadRequest(host, port, path, method, headers, body, protocol, key);
    checkBudget();
    requireRead(stats.requests < sandboxReadLimits.requests, 'READ_REQUEST_LIMIT_EXCEEDED');
    stats.requests++;
    return delegate.makeRequest(...args);
  } };
}

const sessionSchema = z.object({ object: z.literal('checkout.session'), id: sessionId, livemode: z.literal(false),
  payment_intent: intentId.nullable(), mode: z.enum(['payment', 'setup', 'subscription']),
  status: z.enum(['open', 'expired', 'complete']).nullable(), payment_status: z.enum(['paid', 'unpaid', 'no_payment_required']),
  amount_total: amount.nullable(), currency: z.string().regex(/^[a-z]{3}$/).nullable(),
  metadata: z.record(z.string(), z.unknown()).nullable(), client_reference_id: z.unknown(),
  after_expiration: z.object({ recovery: z.object({ enabled: z.boolean() }).nullable() }).nullable() });
const intentSchema = z.object({ object: z.literal('payment_intent'), id: intentId, livemode: z.literal(false),
  amount, amount_received: amount, currency: z.string().regex(/^[a-z]{3}$/),
  status: z.enum(['requires_payment_method', 'requires_confirmation', 'requires_action', 'processing', 'requires_capture', 'canceled', 'succeeded']) });
function minimizeSession(raw: unknown) {
  const parsed = sessionSchema.safeParse(raw);
  requireRead(parsed.success, 'INVALID_TEST_SESSION');
  const s = parsed.data;
  const safeIdentity = (value: unknown) => identity.safeParse(value).success ? value as string : null;
  return { id: s.id, livemode: false as const, paymentIntentId: s.payment_intent, mode: s.mode,
    status: s.status, paymentStatus: s.payment_status, amountMinor: s.amount_total, currency: s.currency,
    origin: s.metadata?.origin === 'MARKETPLACE' ? 'MARKETPLACE' as const : 'OTHER_OR_UNKNOWN' as const,
    orderId: safeIdentity(s.metadata?.orderId), attemptId: safeIdentity(s.metadata?.attemptId),
    clientReferenceId: safeIdentity(s.client_reference_id), recoveryEnabled: s.after_expiration?.recovery?.enabled ?? false };
}
type SessionObservation = ReturnType<typeof minimizeSession>;
type IntentObservation = { id: string; livemode: false; amount: number; amount_received: number; currency: string; status: string };

/** Standalone test-account observations only. No runtime or synthetic collector
 * imports, database access, signing, persistence, mutations or release decision.
 * Mocked transport qualifies code only, not authenticated provider acceptance. */
export async function observeSandboxCheckout(runId: string, confirmedAccount: string,
  env: Record<string, string | undefined>, fetchRead: typeof fetch = globalThis.fetch) {
  requireRead(z.uuid().safeParse(runId).success, 'INVALID_TEST_READ_SCOPE');
  const config = sandboxDiscoveryConfiguration(env, confirmedAccount);
  const controller = new AbortController(), deadline = performance.now() + sandboxReadLimits.budgetMs;
  const startedAt = new Date().toISOString(), stats = { requests: 0, bytes: 0 };
  const client = new Stripe(config.key, { typescript: true, host: 'api.stripe.com', protocol: 'https', port: 443,
    apiVersion: Stripe.API_VERSION, timeout: sandboxReadLimits.requestMs, maxNetworkRetries: 0, telemetry: false,
    httpClient: createSandboxReadHttpClient(config.key, controller.signal, deadline, stats, fetchRead) });
  let pages = 0;
  const failed = (code: string) => ({ scope: DOMAIN, runId, accountId: config.accountId, livemode: false,
    evidence: 'TEST_ACCOUNT_OBSERVATIONS_ONLY', status: 'UNCONFIRMED', ...noAuthority,
    listingCoverage: 'INCOMPLETE', observations: [], errorCode: code, requests: stats.requests, pages, limitations });
  const check = () => requireRead(!controller.signal.aborted && performance.now() < deadline, 'READ_BUDGET_EXCEEDED');
  const readAccount = async () => {
    check(); const account = await client.accounts.retrieve(null); check();
    requireRead(account.object === 'account' && account.id === config.accountId, 'PROVIDER_ACCOUNT_MISMATCH');
    // Stripe Account has no livemode field. Restricted test key plus test-only
    // returned session/intent objects establish mode, not an invented account field.
  };
  const read = async () => {
    try {
      await readAccount();
      const sessions: SessionObservation[] = [], seen = new Set<string>();
      let cursor: string | undefined, terminal = false;
      for (let index = 0; index < sandboxReadLimits.pages; index++) {
        check();
        const raw = await client.checkout.sessions.list({ limit: 100, ...(cursor ? { starting_after: cursor } : {}) });
        check();
        const page = z.object({ object: z.literal('list'), has_more: z.boolean(), data: z.array(z.unknown()).max(100), url: z.literal('/v1/checkout/sessions') }).safeParse(raw);
        requireRead(page.success && (page.data.data.length > 0 || !cursor && !page.data.has_more), 'INCOMPLETE_SESSION_LIST');
        for (const item of page.data.data) {
          const session = minimizeSession(item);
          requireRead(!seen.has(session.id), 'DUPLICATE_PROVIDER_SESSION');
          seen.add(session.id); sessions.push(session);
        }
        pages++;
        if (!page.data.has_more) { terminal = true; break; }
        cursor = sessions.at(-1)?.id;
      }
      requireRead(terminal, 'READ_PAGE_LIMIT_EXCEEDED');
      const observations: { session: SessionObservation; intent: IntentObservation | null; reviewRequired: true }[] = [];
      const intentSessions = new Set<string>();
      for (const listed of sessions) {
        check(); const current = minimizeSession(await client.checkout.sessions.retrieve(listed.id)); check();
        requireRead(hash(listed) === hash(current), 'SESSION_CHANGED_DURING_READ');
        let intent: IntentObservation | null = null;
        if (current.paymentIntentId) {
          requireRead(!intentSessions.has(current.paymentIntentId), 'SHARED_PAYMENT_INTENT_REQUIRES_REVIEW');
          intentSessions.add(current.paymentIntentId);
          const parsed = intentSchema.safeParse(await client.paymentIntents.retrieve(current.paymentIntentId)); check();
          requireRead(parsed.success && parsed.data.id === current.paymentIntentId, 'INVALID_TEST_PAYMENT_INTENT');
          const p = parsed.data;
          intent = { id: p.id, livemode: false, amount: p.amount, amount_received: p.amount_received, currency: p.currency, status: p.status };
        }
        observations.push({ session: current, intent, reviewRequired: true });
      }
      await readAccount(); check();
      return { scope: DOMAIN, runId, accountId: config.accountId, livemode: false, status: 'TEST_READS_OBSERVED',
        evidence: 'TEST_ACCOUNT_OBSERVATIONS_ONLY', ...noAuthority,
        listingCoverage: sessions.length ? 'TERMINAL_PAGE_OBSERVED' : 'EMPTY_NOT_ABSENCE_PROOF',
        startedAt, finishedAt: new Date().toISOString(), approvalDigest: config.approvalDigest,
        observationsDigest: hash({ domain: DOMAIN, runId, accountId: config.accountId, observations }),
        observations, requests: stats.requests, responseBytes: stats.bytes, pages, limits: sandboxReadLimits, limitations };
    } catch (cause) {
      return failed(controller.signal.aborted || performance.now() >= deadline ? 'READ_BUDGET_EXCEEDED' :
        cause instanceof ReadRefusal ? cause.code : 'PROVIDER_READ_UNCONFIRMED');
    }
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const budget = new Promise<ReturnType<typeof failed>>(done => {
    timer = setTimeout(() => { controller.abort(); done(failed('READ_BUDGET_EXCEEDED')); }, sandboxReadLimits.budgetMs);
  });
  try { return await Promise.race([read(), budget]); }
  finally { clearTimeout(timer); controller.abort(); }
}

export async function runSandboxDiscoveryCli(args: readonly string[], env: Record<string, string | undefined>) {
  const options = parseSandboxDiscoveryArguments(args);
  if (options.execute) return observeSandboxCheckout(options.runId, options.accountId, env);
  return { scope: DOMAIN, status: 'OFFLINE_PREFLIGHT_ONLY', providerCalls: 0, ...noAuthority,
    requiredEnvironment: ['STRIPE_DISCOVERY_RESTRICTED_TEST_KEY', 'STRIPE_DISCOVERY_ACCOUNT_ID',
      'STRIPE_DISCOVERY_APPROVAL_REFERENCE', 'STRIPE_DISCOVERY_READ_ONLY_CONFIRMED'],
    requiredPermissions: 'Read-only account identity, Checkout Sessions and PaymentIntents; no write permissions',
    execution: '--execute --confirm-test-account-reads --account <confirmed acct_ID> --run-id <UUID>',
    credentialHandling: 'Dedicated restricted test key supplied securely to process environment only; never application .env, CLI arguments, output or journal',
    limits: sandboxReadLimits, limitations };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  try {
    const options = parseSandboxDiscoveryArguments(args);
    // Preflight does not inspect credentials, and malformed invocations stop first.
    const isolated = options.execute ? { STRIPE_DISCOVERY_RESTRICTED_TEST_KEY: process.env.STRIPE_DISCOVERY_RESTRICTED_TEST_KEY,
      STRIPE_DISCOVERY_ACCOUNT_ID: process.env.STRIPE_DISCOVERY_ACCOUNT_ID,
      STRIPE_DISCOVERY_APPROVAL_REFERENCE: process.env.STRIPE_DISCOVERY_APPROVAL_REFERENCE,
      STRIPE_DISCOVERY_READ_ONLY_CONFIRMED: process.env.STRIPE_DISCOVERY_READ_ONLY_CONFIRMED } : {};
    applyTestEnvironment(offlineTestEnvironment());
    if (!options.execute) await import('./test-network-guard.mjs');
    const report = await runSandboxDiscoveryCli(args, isolated);
    console.log(JSON.stringify(report, null, 2));
    if (report.status === 'UNCONFIRMED') process.exitCode = 1;
  } catch (cause) {
    console.error(JSON.stringify({ scope: DOMAIN, status: 'NOT_EXECUTED', ...noAuthority,
      errorCode: cause instanceof ReadRefusal ? cause.code : 'TEST_READ_CONFIGURATION_REFUSED' }));
    process.exitCode = 1;
  }
}
