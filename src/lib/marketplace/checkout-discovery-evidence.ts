import { z } from 'zod';
import { digest } from '@/lib/pricing/offer';

const limits = { orders: 1000, attempts: 4000, dispatches: 8000, pages: 100, sessionsPerPage: 100 };
const id = z.string().regex(/^[A-Za-z0-9_-]{1,160}$/);
const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const sessionId = z.string().regex(/^cs_[A-Za-z0-9_]{1,197}$/);
const intentId = z.string().regex(/^pi_[A-Za-z0-9_]{1,197}$/);
const accountMode = { accountId: z.string().regex(/^acct_[A-Za-z0-9_]{1,120}$/), livemode: z.boolean() };
const formats = z.array(z.enum(['DIGITAL', 'PHYSICAL'])).max(2)
  .refine(values => new Set(values).size === values.length).transform(values => values.sort());
const scopeSchema = z.strictObject({ incidentId: id, generation: z.string().regex(/^[1-9][0-9]{0,18}$/),
  ...accountMode, formats: formats.refine(values => values.length > 0) });
const terms = { amountMinor: z.number().int().min(0).max(99_999_999).nullable(), currency: z.string().regex(/^[A-Z]{3}$/).nullable() };
const orderSchema = z.strictObject({ id, formats, sealed: z.boolean(), sessionId: sessionId.nullable(), ...terms });
const attemptSchema = z.strictObject({ id, orderId: id, accountId: accountMode.accountId.nullable(), livemode: z.boolean(),
  sessionId: sessionId.nullable(), paymentIntentId: intentId.nullable(), started: z.boolean(),
  status: z.enum(['PREPARED', 'AMBIGUOUS', 'OPEN', 'PROCESSING', 'SUCCEEDED', 'FAILED', 'EXPIRED', 'REVIEW']),
  requestDigest: sha256.nullable(), providerStateDigest: sha256.nullable(), ...terms });
const dispatchSchema = z.strictObject({ id, attemptId: id, ...accountMode, requestDigest: sha256, initial: z.boolean(),
  result: z.strictObject({ id, outcome: z.enum(['OBSERVED', 'UNKNOWN']), sessionId: sessionId.nullable() }).nullable() });
const localReviewSchema = z.strictObject({ scope: scopeSchema, basisDigest: sha256.nullable(),
  counts: z.strictObject({ orders: z.number().int().nonnegative(), attempts: z.number().int().nonnegative(), dispatches: z.number().int().nonnegative() }),
  orders: z.array(orderSchema).max(limits.orders), attempts: z.array(attemptSchema).max(limits.attempts),
  dispatches: z.array(dispatchSchema).max(limits.dispatches) });

const listedSessionSchema = z.strictObject({ id: sessionId, paymentIntentId: intentId.nullable(), livemode: z.boolean(),
  origin: z.enum(['MARKETPLACE', 'OTHER']).nullable(), metadataOrderId: id.nullable(), metadataAttemptId: id.nullable(),
  clientReferenceId: id.nullable(), mode: z.enum(['payment', 'setup', 'subscription']).nullable(),
  status: z.enum(['open', 'expired', 'complete']).nullable(), paymentStatus: z.enum(['paid', 'unpaid', 'no_payment_required']).nullable(), ...terms });
const pageIdentity = { ...accountMode, startingAfter: sessionId.nullable() };
const pageSchema = z.discriminatedUnion('result', [
  z.strictObject({ ...pageIdentity, result: z.literal('PAGE'), hasMore: z.boolean(),
    sessions: z.array(listedSessionSchema).max(limits.sessionsPerPage) }),
  z.strictObject({ ...pageIdentity, result: z.literal('FAILED') }),
]);
const transcriptSchema = z.strictObject({ version: z.literal(1), scope: scopeSchema, basisDigest: sha256,
  pages: z.array(pageSchema).max(limits.pages) });

type Scope = z.infer<typeof scopeSchema>;
type LocalReview = z.infer<typeof localReviewSchema>;
type Page = z.infer<typeof pageSchema>;
type ListedSession = z.infer<typeof listedSessionSchema>;
type Attempt = z.infer<typeof attemptSchema>;
type Finding = { attemptId: string; orderId: string; formats: z.infer<typeof formats>;
  disposition: 'NO_RECORDED_DISPATCH' | 'IDENTITY_REVIEW_REQUIRED' | 'DISPATCH_REVIEW_REQUIRED' |
    'SESSION_NOT_LISTED' | 'CANONICAL_REVIEW_REQUIRED' };
type Coverage = 'NOT_EVALUATED' | 'INCOMPLETE' | 'EMPTY' | 'PAGINATED';

function result(coverage: Coverage, blockers: string[], details?: { transcriptDigest: string | null; findings: Finding[]; reviewSessionIds: string[] }) {
  return { evidence: 'SYNTHETIC_ONLY' as const, coverage, transcriptDigest: details?.transcriptDigest ?? null,
    findings: details?.findings ?? [], reviewSessionIds: details?.reviewSessionIds ?? [],
    discoveryVerified: false as const, absenceProven: false as const, closureProven: false as const, resumptionAuthorized: false as const,
    blockers: ['ACCOUNT_WIDE_DISCOVERY_UNVERIFIED', 'CANONICAL_REVIEW_REQUIRED', 'SCOPED_READINESS_RECHECK_REQUIRED', ...blockers] };
}

const sortById = <T extends { id: string }>(rows: T[]) => [...rows].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
const byId = <T extends { id: string }>(rows: T[]) => new Map(rows.map(row => [row.id, row]));
function append<T>(map: Map<string, T[]>, key: string | null, value: T) {
  if (key === null) return;
  const rows = map.get(key);
  if (rows) rows.push(value);
  else map.set(key, [value]);
}

function completeLocalProjection(local: LocalReview) {
  const orders = byId(local.orders), attempts = byId(local.attempts), dispatches = byId(local.dispatches);
  const resultIds = local.dispatches.flatMap(row => row.result ? [row.result.id] : []);
  const sessionIds = local.attempts.flatMap(row => row.sessionId ? [row.sessionId] : []);
  const intentIds = local.attempts.flatMap(row => row.paymentIntentId ? [row.paymentIntentId] : []);
  return orders.size === local.orders.length && orders.size === local.counts.orders &&
    attempts.size === local.attempts.length && attempts.size === local.counts.attempts &&
    dispatches.size === local.dispatches.length && dispatches.size === local.counts.dispatches &&
    new Set(resultIds).size === resultIds.length && new Set(sessionIds).size === sessionIds.length &&
    new Set(intentIds).size === intentIds.length && local.attempts.every(row => orders.has(row.orderId)) &&
    local.dispatches.every(row => attempts.has(row.attemptId)) && local.orders.every(row =>
      !row.sealed || !row.formats.length || row.formats.some(format => local.scope.formats.includes(format)));
}

const sortedProjection = (local: LocalReview) => ({ orders: sortById(local.orders),
  attempts: sortById(local.attempts), dispatches: sortById(local.dispatches) });

function acceptPage(page: Page, scope: Scope, cursor: string | null, sessions: Map<string, ListedSession>) {
  if (page.accountId !== scope.accountId || page.livemode !== scope.livemode) return 'PAGE_SCOPE_MISMATCH';
  if (page.startingAfter !== cursor) return 'PAGINATION_INCOMPLETE';
  if (page.result === 'FAILED') return 'PROVIDER_PAGE_FAILED';
  if (!page.sessions.length && (cursor !== null || page.hasMore)) return 'PAGINATION_INCOMPLETE';
  for (const session of page.sessions) {
    if (sessions.has(session.id)) return 'DUPLICATE_SESSION';
    sessions.set(session.id, session);
  }
  return null;
}

/** Evaluate minimized synthetic data only. The transcript carries the local census
 * digest captured before listing; currentReview represents an independently
 * reread census and its same-snapshot projection. A terminal page is a structural
 * check, not authenticated provider coverage or canonical proof for a session.
 * This helper does not obtain either input or participate in resumption. */
export function assessSyntheticCheckoutDiscovery(currentReview: unknown, transcript: unknown) {
  const review = localReviewSchema.safeParse(currentReview);
  const report = transcriptSchema.safeParse(transcript);
  if (!review.success || !report.success) return result('NOT_EVALUATED', ['INVALID_EVIDENCE']);
  const local = review.data, listing = report.data;
  const scope = local.scope;
  if (digest(scope) !== digest(listing.scope)) return result('NOT_EVALUATED', ['INCIDENT_SCOPE_MISMATCH']);
  if (!local.basisDigest || local.basisDigest !== listing.basisDigest) return result('NOT_EVALUATED', ['LOCAL_BASIS_CHANGED_OR_UNAVAILABLE']);

  if (!completeLocalProjection(local)) return result('NOT_EVALUATED', ['LOCAL_PROJECTION_INCOMPLETE_OR_CONFLICTING']);
  const orders = byId(local.orders), attempts = byId(local.attempts);

  if (!listing.pages.length) return result('INCOMPLETE', ['PAGINATION_INCOMPLETE']);
  const sessions = new Map<string, ListedSession>();
  let cursor: string | null = null;
  for (const [index, page] of listing.pages.entries()) {
    const problem = acceptPage(page, scope, cursor, sessions);
    if (problem) return result('INCOMPLETE', [problem]);
    const last = index === listing.pages.length - 1;
    if (page.result !== 'PAGE' || page.hasMore === last) return result('INCOMPLETE', ['PAGINATION_INCOMPLETE']);
    cursor = page.sessions.at(-1)?.id ?? null;
  }
  const attemptsByOrder = new Map<string, Attempt[]>(), attemptsBySession = new Map<string, string>();
  const attemptsByIntent = new Map<string, string>(), dispatchesByAttempt = new Map<string, z.infer<typeof dispatchSchema>[]>();
  const candidatesByAttempt = new Map<string, ListedSession[]>(), claimsBySession = new Map<string, Set<string>>();
  const sessionsByIntent = new Map<string, ListedSession[]>();
  for (const attempt of attempts.values()) {
    append(attemptsByOrder, attempt.orderId, attempt);
    if (attempt.sessionId) attemptsBySession.set(attempt.sessionId, attempt.id);
    if (attempt.paymentIntentId) attemptsByIntent.set(attempt.paymentIntentId, attempt.id);
  }
  const contradictoryDispatchSessions = new Set<string>();
  for (const dispatch of local.dispatches) {
    append(dispatchesByAttempt, dispatch.attemptId, dispatch);
    const session = dispatch.result?.sessionId;
    if (session && attemptsBySession.get(session) !== dispatch.attemptId) contradictoryDispatchSessions.add(session);
  }
  for (const session of sessions.values()) {
    const claims = new Set<string>();
    const owner = attemptsBySession.get(session.id);
    const intentOwner = session.paymentIntentId && attemptsByIntent.get(session.paymentIntentId);
    if (owner) claims.add(owner);
    if (intentOwner) claims.add(intentOwner);
    if (session.metadataAttemptId && attempts.has(session.metadataAttemptId)) claims.add(session.metadataAttemptId);
    claimsBySession.set(session.id, claims);
    for (const claim of claims) append(candidatesByAttempt, claim, session);
    append(sessionsByIntent, session.paymentIntentId, session);
  }

  const blockers: string[] = [];
  if (local.orders.some(row => !row.sealed || !row.formats.length)) blockers.push('UNCLASSIFIED_ORDERS');
  const unboundOrderSessions = new Set(local.orders.flatMap(row => row.sessionId &&
    !attemptsByOrder.get(row.id)?.some(attempt => attempt.sessionId === row.sessionId) ? [row.sessionId] : []));
  if (unboundOrderSessions.size) blockers.push('UNBOUND_ORDER_SESSION');
  const matched = new Set<string>();
  const findings = sortById(local.attempts).map((attempt): Finding => {
    const order = orders.get(attempt.orderId)!;
    const found = { attemptId: attempt.id, orderId: order.id, formats: order.formats };
    const sent = dispatchesByAttempt.get(attempt.id) ?? [];
    const candidates = candidatesByAttempt.get(attempt.id) ?? [];
    const [session] = candidates;
    if (!session && !sent.length && !attempt.started && attempt.status === 'PREPARED' && !attempt.accountId &&
        !attempt.sessionId && !attempt.paymentIntentId && !attempt.providerStateDigest) return { ...found, disposition: 'NO_RECORDED_DISPATCH' };
    if (!order.sealed || !order.formats.length || attempt.accountId !== scope.accountId || attempt.livemode !== scope.livemode ||
        !attempt.sessionId || !attempt.amountMinor || attempt.amountMinor !== order.amountMinor || attempt.currency !== 'GBP' ||
        order.currency !== 'GBP' ||
        (session && (candidates.length !== 1 || claimsBySession.get(session.id)?.size !== 1 || session.id !== attempt.sessionId ||
          unboundOrderSessions.has(session.id) || contradictoryDispatchSessions.has(session.id) ||
          session.livemode !== scope.livemode || session.origin !== 'MARKETPLACE' || session.mode !== 'payment' ||
          session.metadataOrderId !== order.id || session.clientReferenceId !== order.id || session.metadataAttemptId !== attempt.id ||
          session.amountMinor !== attempt.amountMinor || session.currency !== attempt.currency ||
          (attempt.paymentIntentId && attempt.paymentIntentId !== session.paymentIntentId) ||
          (session.paymentIntentId && sessionsByIntent.get(session.paymentIntentId)?.length !== 1)))) {
      return { ...found, disposition: 'IDENTITY_REVIEW_REQUIRED' };
    }
    if (!attempt.started || !attempt.requestDigest || sent.filter(row => row.initial).length !== 1 || sent.some(row =>
      row.accountId !== scope.accountId || row.livemode !== scope.livemode || row.requestDigest !== attempt.requestDigest ||
      row.result?.outcome !== 'OBSERVED' || row.result.sessionId !== attempt.sessionId)) {
      return { ...found, disposition: 'DISPATCH_REVIEW_REQUIRED' };
    }
    if (!session) return { ...found, disposition: 'SESSION_NOT_LISTED' };
    matched.add(session.id);
    return { ...found, disposition: 'CANONICAL_REVIEW_REQUIRED' };
  });
  const reviewSessionIds = [...sessions.keys()].filter(session => !matched.has(session)).sort();
  if (reviewSessionIds.length) blockers.push('UNMATCHED_OR_CONTRADICTORY_SESSIONS');
  if (findings.some(row => !['NO_RECORDED_DISPATCH', 'CANONICAL_REVIEW_REQUIRED'].includes(row.disposition))) blockers.push('LOCAL_ATTEMPT_REVIEW_REQUIRED');
  if (!sessions.size) return result('EMPTY', ['EMPTY_LISTING_NOT_ABSENCE', ...blockers], { transcriptDigest: null, findings, reviewSessionIds });
  const transcriptDigest = digest({ domain: 'marketplace-shutdown-synthetic-discovery/v1', listing, projection: sortedProjection(local) });
  return result('PAGINATED', blockers, { transcriptDigest, findings, reviewSessionIds });
}

const discoveryBudgetMs = 30_000;
interface SyntheticDiscoveryDependencies {
  authorizeRead: (input: { operatorId: string; scope: Scope }, signal: AbortSignal) => Promise<{
    scope: unknown;
    readPage: (input: { startingAfter: string | null; limit: number }, signal: AbortSignal) => Promise<unknown>;
  } | null>;
  readLocalReview: (scope: Scope, signal: AbortSignal) => Promise<unknown>;
}

/** Exercise collection with synthetic adapters only. Each local read must return
 * a separate committed snapshot; nothing here opens a transaction. The injected
 * authorizer controls the read capability. This is not a runtime role check or
 * provider qualification and must not be wired to live credentials. */
export async function collectSyntheticCheckoutDiscovery(operatorId: string, requestedScope: unknown, deps: SyntheticDiscoveryDependencies) {
  const requested = scopeSchema.safeParse(requestedScope);
  if (!id.safeParse(operatorId).success || !requested.success) return result('NOT_EVALUATED', ['INVALID_DISCOVERY_REQUEST']);
  const scope = requested.data, scopeDigest = digest(scope);
  const controller = new AbortController(), { signal } = controller;
  const deadline = performance.now() + discoveryBudgetMs;
  const expired = () => signal.aborted || performance.now() >= deadline;
  const timedOut = () => result('INCOMPLETE', ['DISCOVERY_BUDGET_EXCEEDED']);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const budget = new Promise<ReturnType<typeof result>>(resolve => {
    timer = setTimeout(() => { resolve(timedOut()); controller.abort(); }, discoveryBudgetMs);
  });

  async function collect() {
    let failure = 'DISCOVERY_NOT_AUTHORIZED';
    try {
      const grant = await deps.authorizeRead({ operatorId, scope: structuredClone(scope) }, signal);
      if (expired()) return timedOut();
      const granted = scopeSchema.safeParse(grant?.scope);
      if (!grant || typeof grant.readPage !== 'function' || !granted.success || digest(granted.data) !== scopeDigest) {
        return result('NOT_EVALUATED', [failure]);
      }
      const readPage = grant.readPage;

      failure = 'LOCAL_REVIEW_UNAVAILABLE';
      const beforeSnapshot = await deps.readLocalReview(structuredClone(scope), signal);
      if (expired()) return timedOut();
      const before = localReviewSchema.safeParse(beforeSnapshot);
      if (!before.success || !before.data.basisDigest) return result('NOT_EVALUATED', [failure]);
      const basisDigest = before.data.basisDigest;
      if (digest(before.data.scope) !== scopeDigest) return result('NOT_EVALUATED', ['INCIDENT_SCOPE_MISMATCH']);
      if (!completeLocalProjection(before.data)) return result('NOT_EVALUATED', ['LOCAL_PROJECTION_INCOMPLETE_OR_CONFLICTING']);
      const projectionDigest = digest(sortedProjection(before.data));

      failure = 'PROVIDER_PAGE_FAILED';
      const sessions = new Map<string, ListedSession>(), pages: Page[] = [];
      let cursor: string | null = null;
      for (let index = 0; index < limits.pages; index++) {
        if (expired()) return timedOut();
        const rawPage = await readPage({ startingAfter: cursor, limit: limits.sessionsPerPage }, signal);
        if (expired()) return timedOut();
        const page = pageSchema.safeParse(rawPage);
        if (!page.success) return result('INCOMPLETE', ['INVALID_EVIDENCE']);
        const problem = acceptPage(page.data, scope, cursor, sessions);
        if (problem) return result('INCOMPLETE', [problem]);
        if (page.data.result !== 'PAGE') return result('INCOMPLETE', [failure]);
        pages.push(page.data);
        if (!page.data.hasMore) {
          failure = 'LOCAL_REVIEW_UNAVAILABLE';
          const currentSnapshot = await deps.readLocalReview(structuredClone(scope), signal);
          if (expired()) return timedOut();
          const current = localReviewSchema.safeParse(currentSnapshot);
          if (!current.success) return result('NOT_EVALUATED', [failure]);
          if (digest(current.data.scope) !== scopeDigest) return result('NOT_EVALUATED', ['INCIDENT_SCOPE_MISMATCH']);
          if (!completeLocalProjection(current.data)) return result('NOT_EVALUATED', ['LOCAL_PROJECTION_INCOMPLETE_OR_CONFLICTING']);
          if (current.data.basisDigest !== basisDigest || digest(sortedProjection(current.data)) !== projectionDigest) {
            return result('NOT_EVALUATED', ['LOCAL_BASIS_CHANGED_OR_UNAVAILABLE']);
          }
          const assessment = assessSyntheticCheckoutDiscovery(current.data, { version: 1, scope, basisDigest, pages });
          return expired() ? timedOut() : assessment;
        }
        cursor = page.data.sessions.at(-1)!.id;
      }
      return result('INCOMPLETE', ['DISCOVERY_PAGE_LIMIT_EXCEEDED']);
    } catch {
      return expired() ? timedOut() : result(failure === 'PROVIDER_PAGE_FAILED' ? 'INCOMPLETE' : 'NOT_EVALUATED', [failure]);
    }
  }

  try { return await Promise.race([collect(), budget]); }
  finally { clearTimeout(timer); }
}
