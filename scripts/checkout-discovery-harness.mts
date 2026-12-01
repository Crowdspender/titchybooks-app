import './offline-credential-guard.mjs';
import './test-network-guard.mjs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { applyTestEnvironment, offlineTestEnvironment } from './test-environment.mts';

const scope = 'CHECKOUT_DISCOVERY_READ_ONLY_HARNESS_V1';
const safety = Object.freeze({ evidence: 'SYNTHETIC_ONLY' as const, providerCalls: 0,
  credentialAccess: false, databaseAccess: false, gatesChanged: false,
  discoveryVerified: false, absenceProven: false, closureProven: false, resumptionAuthorized: false });
const remainingGates = ['Separately authorized exact-account/mode provider discovery and canonical financial review',
  'Trusted evidence custody, coverage and freshness verification',
  'Fresh scoped readiness review and separate explicit checkout release'];
const fixtureSchema = z.strictObject({ source: z.literal('SYNTHETIC_FIXTURE'),
  operatorId: z.string().regex(/^[A-Za-z0-9_-]{1,160}$/), requestedScope: z.unknown(),
  accountRead: z.strictObject({ accountId: z.string().regex(/^acct_[A-Za-z0-9_]{1,120}$/), livemode: z.boolean() }).nullable(),
  localSnapshots: z.tuple([z.unknown(), z.unknown()]), pages: z.array(z.unknown()).max(100) });

type ReadStep = { operation: 'SYNTHETIC_ACCOUNT_READ' | 'SYNTHETIC_LOCAL_READ' | 'SYNTHETIC_PAGE_READ';
  startingAfter?: string | null; limit?: number };
class OfflineInvocationRequired extends Error {}

export function parseDiscoveryHarnessArguments(args: readonly string[]) {
  if (!args.length || args.length === 1 && args[0] === '--preflight') return 'PREFLIGHT' as const;
  if (args.length === 1 && args[0] === '--synthetic') return 'SYNTHETIC' as const;
  throw new OfflineInvocationRequired('SYNTHETIC_ONLY_INVOCATION_REQUIRED');
}

/** In-memory replay data only: no provider callbacks, credential configuration,
 * database clients, file inputs or journals. This is not a runtime authorizer.
 * Never adapt this synthetic collector to authenticated provider observations. */
export async function replaySyntheticDiscovery(raw: unknown) {
  const rejected = (errorCode: string) => ({ scope, status: 'NOT_REPLAYED' as const, ...safety, errorCode, remainingGates });
  let parsed: ReturnType<typeof fixtureSchema.safeParse>;
  try { parsed = fixtureSchema.safeParse(structuredClone(raw)); }
  catch { return rejected('INVALID_SYNTHETIC_FIXTURE'); }
  if (!parsed.success) return rejected('INVALID_SYNTHETIC_FIXTURE');
  const fixture = parsed.data;
  const { collectSyntheticCheckoutDiscovery } = await import('../src/lib/marketplace/checkout-discovery-evidence');
  const syntheticReadTrace: ReadStep[] = [];
  let localReads = 0, pageReads = 0;
  const collection = await collectSyntheticCheckoutDiscovery(fixture.operatorId, fixture.requestedScope, {
    authorizeRead: async ({ scope: requested }) => {
      syntheticReadTrace.push({ operation: 'SYNTHETIC_ACCOUNT_READ' });
      if (!fixture.accountRead || fixture.accountRead.accountId !== requested.accountId ||
          fixture.accountRead.livemode !== false || requested.livemode !== false) return null;
      return { scope: structuredClone(requested), readPage: async input => {
        syntheticReadTrace.push({ operation: 'SYNTHETIC_PAGE_READ', ...input });
        return structuredClone(fixture.pages[pageReads++]);
      } };
    },
    readLocalReview: async () => {
      syntheticReadTrace.push({ operation: 'SYNTHETIC_LOCAL_READ' });
      return structuredClone(fixture.localSnapshots[localReads++]);
    },
  });
  // A replay envelope cannot hide unused pages behind an earlier terminal page.
  if (['PAGINATED', 'EMPTY'].includes(collection.coverage) && pageReads !== fixture.pages.length) {
    return rejected('TRAILING_SYNTHETIC_PAGES');
  }
  return { scope, status: 'SYNTHETIC_REHEARSAL_ONLY' as const, ...safety,
    syntheticReadTrace, collection, remainingGates };
}

export function syntheticDiscoveryFixture() {
  const accountId = 'acct_synthetic_discovery', livemode = false;
  const requestedScope = { incidentId: 'synthetic-incident', generation: '1', accountId, livemode, formats: ['PHYSICAL'] };
  const requestDigest = 'b'.repeat(64);
  const order = { id: 'synthetic-order', formats: ['DIGITAL', 'PHYSICAL'], sealed: true,
    sessionId: 'cs_synthetic_known', amountMinor: 2740, currency: 'GBP' };
  const attempt = { id: 'synthetic-attempt', orderId: order.id, accountId, livemode,
    sessionId: order.sessionId, paymentIntentId: null, started: true, status: 'OPEN',
    requestDigest, providerStateDigest: null, amountMinor: order.amountMinor, currency: order.currency };
  const dispatch = { id: 'synthetic-dispatch', attemptId: attempt.id, accountId, livemode, requestDigest, initial: true,
    result: { id: 'synthetic-result', outcome: 'OBSERVED', sessionId: order.sessionId } };
  const local = { scope: requestedScope, basisDigest: 'a'.repeat(64), counts: { orders: 1, attempts: 1, dispatches: 1 },
    orders: [order], attempts: [attempt], dispatches: [dispatch] };
  const session = { id: order.sessionId, paymentIntentId: null, livemode, origin: 'MARKETPLACE',
    metadataOrderId: order.id as string | null, metadataAttemptId: attempt.id as string | null, clientReferenceId: order.id as string | null,
    mode: 'payment', status: 'expired', paymentStatus: 'unpaid', amountMinor: order.amountMinor, currency: order.currency };
  const unknown: typeof session = { ...session, id: 'cs_synthetic_unmatched', origin: 'OTHER',
    metadataOrderId: null, metadataAttemptId: null, clientReferenceId: null };
  return { source: 'SYNTHETIC_FIXTURE', operatorId: 'synthetic-operator', requestedScope,
    accountRead: { accountId, livemode }, localSnapshots: [structuredClone(local), structuredClone(local)],
    pages: [{ accountId, livemode, startingAfter: null as string | null, result: 'PAGE', hasMore: true, sessions: [unknown] },
      { accountId, livemode, startingAfter: unknown.id as string | null, result: 'PAGE', hasMore: false, sessions: [session] }] };
}

export async function runDiscoveryHarnessCli(args: readonly string[]) {
  const mode = parseDiscoveryHarnessArguments(args);
  if (mode === 'SYNTHETIC') return replaySyntheticDiscovery(syntheticDiscoveryFixture());
  return { scope, status: 'OFFLINE_PREFLIGHT_ONLY' as const, ...safety,
    syntheticCommand: 'node --import tsx scripts/checkout-discovery-harness.mts --synthetic',
    supportedOperations: ['In-memory synthetic account binding', 'Bounded synthetic session pagination', 'Two synthetic local census snapshots'],
    unsupportedOperations: ['Provider execution', 'Credential or file input', 'Session creation or expiry',
      'Payment/refund/settlement writes', 'Evidence signing or ingestion', 'Checkout release'],
    limitations: 'Structural replay only. Synthetic read traces are not authenticated reads or account-wide absence/closure proof.',
    remainingGates };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  // Both transport/file guards are already installed. No credentials are captured.
  applyTestEnvironment(offlineTestEnvironment());
  runDiscoveryHarnessCli(args).then(result => console.log(JSON.stringify(result, null, 2))).catch(cause => {
    console.error(JSON.stringify({ scope, status: 'NOT_REPLAYED', ...safety,
      errorCode: cause instanceof OfflineInvocationRequired ? 'SYNTHETIC_ONLY_INVOCATION_REQUIRED' : 'OFFLINE_REHEARSAL_UNCONFIRMED' }));
    process.exitCode = 1;
  });
}
