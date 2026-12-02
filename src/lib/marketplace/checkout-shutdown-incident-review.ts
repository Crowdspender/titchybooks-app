import { randomUUID } from 'node:crypto';
import type { OrderItemFormat, Prisma } from '@prisma/client';
import { z } from 'zod';
import { SubmissionError } from '@/lib/editor/submission-store';
import { shutdownAccountId } from './checkout-shutdown-fence';
import { lockPricingConfiguration } from './pricing/profiles';
import { pricingIdentity } from './pricing/schema';
import { reviewedPricingFormatsSchema } from './pricing/simulation';
import { requirePublicationAdmin } from './publications';
import { MARKETPLACE_BUILD_CAPABILITIES } from './readiness';

const incidentInput = z.strictObject({ incidentId: pricingIdentity });
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const requestInput = incidentInput.extend({ requestKey: pricingIdentity, reason: z.string().trim().min(1).max(500),
  basisDigest: digest, generation: z.string().regex(/^[1-9][0-9]{0,18}$/), accountId: shutdownAccountId,
  livemode: z.boolean(), formats: reviewedPricingFormatsSchema });
const count = z.number().int().nonnegative();
const countsSchema = z.strictObject({ orders: count, attempts: count, dispatches: count, unresolvedSignedWebhooks: count,
  unclassifiedOrders: count, unboundOrderSessions: count, paymentHoldOrders: count, permanentCancellationOrders: count,
  paymentReviewAttempts: count, neverDispatchedAttempts: count, attemptsRequiringCanonicalReview: count, identityReviewAttempts: count, dispatchReviewAttempts: count,
  expiryRunsAwaitingObservation: count, historicalUnpaidClosureObservations: count });
const basisSchema = z.strictObject({ basisDigest: digest.nullable(), counts: countsSchema });
type Incident = { id: string; providerAccountId: string; livemode: boolean; formats: OrderItemFormat[]; generation: string };
type Request = { id: string; operatorId: string; reason: string; basisDigest: string; localCounts: unknown; createdAt: Date };

const unavailable = () => new SubmissionError(409, 'This checkout shutdown incident is unavailable or its local review changed. Review the incident again.');

async function readIncident(tx: Prisma.TransactionClient, operatorId: string, id: string) {
  await lockPricingConfiguration(tx);
  await requirePublicationAdmin(tx, operatorId);
  const [incident] = await tx.$queryRaw<Incident[]>`SELECT "id", "providerAccountId", "livemode", "formats"::text[] AS "formats",
    "generation"::text AS "generation" FROM "CheckoutShutdownIncident" WHERE "id" = ${id}`;
  if (!incident) throw unavailable();
  return incident;
}

async function readBasis(tx: Prisma.TransactionClient, incident: Incident) {
  const [basis] = await tx.$queryRaw<unknown[]>`SELECT "basisDigest", "counts" FROM "marketplace_shutdown_incident_review"(${incident.id})`;
  if (!basis) throw unavailable();
  return basisSchema.parse(basis);
}

function incidentScope(incident: Incident) {
  return { incidentId: incident.id, generation: incident.generation, accountId: incident.providerAccountId,
    livemode: incident.livemode, formats: incident.formats };
}

/** Local census over affected baskets, not over a page of known remote IDs.
 * The result is point-in-time and does not certify closure or allow resumption. */
export async function reviewCheckoutShutdownIncident(tx: Prisma.TransactionClient, operatorId: string, raw: unknown) {
  const { incidentId } = incidentInput.parse(raw);
  const incident = await readIncident(tx, operatorId, incidentId);
  const basis = await readBasis(tx, incident);
  const blockers = ['ACCOUNT_WIDE_DISCOVERY_UNVERIFIED', 'SCOPED_READINESS_RECHECK_REQUIRED', 'RESUMPTION_NOT_QUALIFIED'];
  if (basis.basisDigest === null) blockers.push('LOCAL_REVIEW_LIMIT_EXCEEDED');
  if (basis.counts.attemptsRequiringCanonicalReview > 0 || basis.counts.unclassifiedOrders > 0 ||
      basis.counts.unboundOrderSessions > 0 || basis.counts.expiryRunsAwaitingObservation > 0) blockers.push('LOCAL_CHECKOUT_REVIEW_REQUIRED');
  if (basis.counts.paymentHoldOrders > 0 || basis.counts.paymentReviewAttempts > 0 || basis.counts.unresolvedSignedWebhooks > 0) {
    blockers.push('LOCAL_PAYMENT_REVIEW_REQUIRED');
  }
  if (!MARKETPLACE_BUILD_CAPABILITIES.checkout) blockers.push('BUILD_NOT_READY');
  return { ...incidentScope(incident), basisDigest: basis.basisDigest, localCounts: basis.counts,
    evidence: 'LOCAL_ONLY' as const, localCoverage: basis.basisDigest === null ? 'LIMIT_EXCEEDED' as const : 'BOUNDED_CENSUS' as const,
    discoveryVerified: false as const, historicalClosureIsCurrent: false as const, resumptionAuthorized: false as const, blockers };
}

/** Persist an explicit, scope-bound request in a short READ COMMITTED transaction.
 * A receipt is historical on exact replay. There is no release path in this build. */
export async function requestCheckoutShutdownResumption(tx: Prisma.TransactionClient, operatorId: string, raw: unknown) {
  const choice = requestInput.parse(raw);
  const incident = await readIncident(tx, operatorId, choice.incidentId);
  if (choice.generation !== incident.generation || choice.accountId !== incident.providerAccountId ||
      choice.livemode !== incident.livemode || [...choice.formats].sort().join(',') !== [...incident.formats].sort().join(',')) throw unavailable();
  const [prior] = await tx.$queryRaw<Request[]>`SELECT "id", "operatorId", "reason", "basisDigest", "localCounts", "createdAt"
    FROM "CheckoutShutdownResumptionRequest" WHERE "incidentId" = ${incident.id} AND "requestKey" = ${choice.requestKey}`;
  let retained = prior;
  if (retained) {
    if (retained.operatorId !== operatorId || retained.reason !== choice.reason || retained.basisDigest !== choice.basisDigest) throw unavailable();
  } else {
    const basis = await readBasis(tx, incident);
    if (basis.basisDigest !== choice.basisDigest) throw unavailable();
    const [created] = await tx.$queryRaw<Request[]>`INSERT INTO "CheckoutShutdownResumptionRequest"
      ("id", "incidentId", "operatorId", "requestKey", "reason", "basisDigest")
      VALUES (${randomUUID()}, ${incident.id}, ${operatorId}, ${choice.requestKey}, ${choice.reason}, ${choice.basisDigest})
      RETURNING "id", "operatorId", "reason", "basisDigest", "localCounts", "createdAt"`;
    if (!created) throw unavailable();
    retained = created;
  }
  return { ...incidentScope(incident), resumptionRequestId: retained.id, basisDigest: retained.basisDigest, created: !prior,
    recordedAt: retained.createdAt.toISOString(), localCounts: countsSchema.parse(retained.localCounts),
    status: 'RECORDED_BLOCKED' as const, discoveryVerified: false as const, resumptionAuthorized: false as const };
}