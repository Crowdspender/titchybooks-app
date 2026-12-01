import { createHash, timingSafeEqual } from 'node:crypto';
import { Prisma, type ProductionClaim, type ProductionLeaseEvent, type ProductionExecutionEvent } from '@prisma/client';
import { z } from 'zod';
import { digest } from '@/lib/pricing/offer';
import { SubmissionError } from '@/lib/editor/submission-store';
import { pricingIdentity } from './pricing/schema';
import { MarketplaceUnavailable, productionCredentialConfigured } from './readiness';
import { requireMarketplaceProductionAdmission } from './readiness-admission';
import { lockPricingConfiguration } from './pricing/profiles';
import { lockAssetReferences } from '@/lib/assets/references';
import { requirePublicationAdmin } from './publications';
import { requireProductionArtifact } from './production';

/** Internal authority only; future HTTP adapters must still validate exact route,
 * method and CSRF scope. Credentials are ephemeral and never persisted or returned. */
export type ProductionOperator = { kind: 'ADMIN'; actorId: string } | { kind: 'INTEGRATION'; credential: string };
const checksum = z.string().regex(/^[a-f0-9]{64}$/);
const leaseSeconds = z.number().int().min(30).max(900);
export const productionClaimSchema = z.object({
  requestKey: pricingIdentity, requirementsDigest: checksum, leaseSeconds,
}).strict();
const eventFence = { requestKey: pricingIdentity, claimSequence: z.number().int().positive(), eventSequence: z.number().int().min(0) };
const clearance = { noProductionConfirmed: z.literal(true), reason: z.string().trim().min(10).max(1000),
  evidenceReference: z.string().trim().min(1).max(500) };
export const productionLeaseActionSchema = z.discriminatedUnion('kind', [
  z.object({ ...eventFence, kind: z.literal('RENEW'), leaseSeconds }).strict(),
  z.object({ ...eventFence, ...clearance, kind: z.literal('RELEASE_UNSTARTED') }).strict(),
  z.object({ ...eventFence, ...clearance, kind: z.literal('CLEAR_EXPIRED_UNSTARTED') }).strict(),
]);
const executionFence = { requestKey: pricingIdentity, claimSequence: z.number().int().positive(),
  leaseEventSequence: z.number().int().min(0), executionSequence: z.number().int().min(0),
  evidenceReference: z.string().trim().min(1).max(500) };
export const productionExecutionActionSchema = z.discriminatedUnion('kind', [
  z.object({ ...executionFence, kind: z.literal('START') }).strict(),
  z.object({ ...executionFence, kind: z.enum(['PRODUCED', 'SHIPPED', 'DELIVERED']), quantity: z.number().int().min(1).max(10000) }).strict(),
]);
export const productionRecoveryActionSchema = z.object({ ...eventFence, kind: z.literal('RECOVER_STARTED'),
  executionSequence: z.number().int().positive(), reviewedRequirementsDigest: checksum, leaseSeconds,
  originalRunContinuationConfirmed: z.literal(true), reason: clearance.reason, evidenceReference: clearance.evidenceReference }).strict();
export const isProductionClearance = (kind: string) => ['RELEASE_UNSTARTED', 'CLEAR_EXPIRED_UNSTARTED'].includes(kind);
const conflict = (message: string) => new SubmissionError(409, message);
const hash = (text: string) => createHash('sha256').update(text).digest();
export function productionPrincipal(operator: ProductionOperator) {
  if (operator.kind === 'ADMIN') return { authority: 'ADMIN', actorId: pricingIdentity.parse(operator.actorId),
    principalHash: hash(`ADMIN:${operator.actorId}`).toString('hex') };
  if (!productionCredentialConfigured(process.env)) throw new MarketplaceUnavailable('production');
  if (!/^[A-Za-z0-9_-]{32,512}$/.test(operator.credential) ||
    !timingSafeEqual(hash(operator.credential), hash(process.env.MARKETPLACE_PRODUCTION_SECRET!))) {
    throw new SubmissionError(401, 'Production authentication required.');
  }
  return { authority: 'INTEGRATION', actorId: null, principalHash: hash(operator.credential).toString('hex') };
}
export async function authorizeProductionOperator(tx: Prisma.TransactionClient, operator: ProductionOperator) {
  const who = productionPrincipal(operator);
  await requireMarketplaceProductionAdmission(tx);
  if (who.actorId !== null) await requirePublicationAdmin(tx, who.actorId);
  await requireMarketplaceProductionAdmission(tx);
  return who;
}
export async function lockProductionItem(tx: Prisma.TransactionClient, rawJobId: unknown, rawItemId: unknown) {
  const jobId = pricingIdentity.parse(rawJobId), itemId = pricingIdentity.parse(rawItemId);
  // Configuration precedes assets and the SQL finance/order/content/item fence.
  // Retained-evidence replay still reauthorizes the operator under this fence.
  await lockPricingConfiguration(tx);
  await lockAssetReferences(tx);
  const item = await tx.fulfillmentItem.findUnique({ where: { id: itemId } });
  if (!item || item.jobId !== jobId) throw new SubmissionError(404, 'Fulfillment reservation item not found.');
  await tx.$executeRaw`SELECT "marketplace_production_lock"(${itemId})`;
  return { jobId, itemId };
}
export async function productionReservationTerms(tx: Prisma.TransactionClient, jobId: string, itemId: string) {
  const authorized = await requireProductionArtifact(tx, jobId, itemId);
  const [row] = await tx.$queryRaw<{ requirementsDigest: string }[]>`
    SELECT "marketplace_production_requirements_digest"(${itemId}) AS "requirementsDigest"`;
  return { jobId, itemId, quantity: authorized.requirement.remainingQuantity, requirementsDigest: checksum.parse(row.requirementsDigest) };
}
const claimInclude = { events: { orderBy: { sequence: 'asc' as const } },
  executionEvents: { orderBy: { sequence: 'asc' as const } } } satisfies Prisma.ProductionClaimInclude;
type ClaimHistory = Prisma.ProductionClaimGetPayload<{ include: typeof claimInclude }>;
export async function productionDatabaseTime(tx: Prisma.TransactionClient) {
  const [row] = await tx.$queryRaw<{ now: Date }[]>`SELECT clock_timestamp() AS now`;
  return row.now;
}

/** History DTO only: even a live reservation is not permission to start a printer.
 * A future execution service must check its own fresh holds and fenced start event. */
export function productionClaimView(row: ProductionClaim, events: ProductionLeaseEvent[], now: Date, executionEvents: ProductionExecutionEvent[] = []) {
  const latest = [...events].sort((a, b) => a.sequence - b.sequence).at(-1);
  const expiresAt = latest?.expiresAt ?? row.expiresAt;
  return { version: 1 as const, purpose: 'RESERVATION_ONLY' as const, executionAuthorized: false as const,
    claimId: row.id, itemId: row.itemId, claimSequence: row.sequence, eventSequence: latest?.sequence ?? 0,
    quantity: row.quantity, requirementsDigest: row.requirementsDigest, expiresAt: expiresAt.toISOString(),
    state: executionEvents.length ? (expiresAt <= now ? 'EXPIRED_STARTED_REVIEW_REQUIRED' : 'STARTED')
      : latest && isProductionClearance(latest.kind) ? 'CLEARED_UNSTARTED' : expiresAt <= now ? 'EXPIRED_REVIEW_REQUIRED' : 'RESERVED' };
}

/** All writes use one READ COMMITTED transaction with order/content/item locks.
 * No storage, provider or hardware I/O, fulfillment counters or financial release. */
export async function prepareProductionReservation(tx: Prisma.TransactionClient, operator: ProductionOperator, jobId: unknown, itemId: unknown) {
  productionPrincipal(operator);
  const selected = await lockProductionItem(tx, jobId, itemId);
  const who = await authorizeProductionOperator(tx, operator);
  const current = await productionReservationTerms(tx, selected.jobId, selected.itemId);
  const latest = await tx.productionClaim.findFirst({ where: { itemId: selected.itemId }, orderBy: { sequence: 'desc' }, include: claimInclude });
  return { purpose: 'RESERVATION_ONLY' as const, executionAuthorized: false as const, ...current,
    history: latest && (who.authority === 'ADMIN' || latest.principalHash === who.principalHash)
      ? await claimHistoryView(tx, latest, who, latest.id) : null };
}
/** History remains inspectable during holds/expiry, but grants no new work.
 * Administrators can inspect a foreign run for explicit unstarted clearance;
 * integration callers can inspect only their original credential identity. */
export async function readProductionClaim(tx: Prisma.TransactionClient, operator: ProductionOperator,
  jobId: unknown, itemId: unknown, rawClaimId: unknown) {
  const claimId = pricingIdentity.parse(rawClaimId); productionPrincipal(operator);
  const selected = await lockProductionItem(tx, jobId, itemId), who = await authorizeProductionOperator(tx, operator);
  const claim = await tx.productionClaim.findUnique({ where: { id: claimId }, include: claimInclude });
  if (!claim || claim.itemId !== selected.itemId) throw new SubmissionError(404, 'Production reservation not found.');
  if (who.authority !== 'ADMIN' && !originalPrincipal(claim, who)) throw new SubmissionError(403, 'Only the original production principal can inspect its reservation.');
  const latest = await tx.productionClaim.findFirst({ where: { itemId: selected.itemId }, orderBy: { sequence: 'desc' } });
  return claimHistoryView(tx, claim, who, latest?.id);
}
function originalPrincipal(claim: ProductionClaim, who: ReturnType<typeof productionPrincipal>) {
  return claim.principalHash === who.principalHash && claim.authority === who.authority && claim.actorId === who.actorId;
}
async function claimHistoryView(tx: Prisma.TransactionClient, claim: ClaimHistory, who: ReturnType<typeof productionPrincipal>, latestId?: string) {
  return { purpose: 'EXECUTION_EVIDENCE_ONLY' as const, executionAuthorized: false as const,
    currentClaim: latestId === claim.id, originalPrincipal: originalPrincipal(claim, who),
    reservation: productionClaimView(claim, claim.events, await productionDatabaseTime(tx), claim.executionEvents),
    progress: productionExecutionView(claim, claim.executionEvents),
    recoveryReviews: who.authority === 'ADMIN' ? claim.events.filter(event => event.kind === 'RECOVER_STARTED').map(event => ({
      id: event.id, reviewerId: event.actorId, eventSequence: event.sequence,
      executionSequence: claim.executionEvents.find(row => row.id === event.reviewedExecutionEventId)?.sequence ?? null,
      reason: event.reason, evidenceReference: event.evidenceReference, createdAt: event.createdAt.toISOString(),
      expiresAt: event.expiresAt?.toISOString() ?? null })) : [] };
}
export async function reserveProductionItem(tx: Prisma.TransactionClient, operator: ProductionOperator, jobId: unknown, itemId: unknown, raw: unknown) {
  const input = productionClaimSchema.parse(raw); productionPrincipal(operator);
  const selected = await lockProductionItem(tx, jobId, itemId), who = await authorizeProductionOperator(tx, operator);
  const payloadDigest = digest({ origin: 'PRODUCTION_RESERVATION_V1', ...selected, ...who, ...input });
  const prior = await tx.productionClaim.findUnique({ where: { itemId_principalHash_requestKey: {
    itemId: selected.itemId, principalHash: who.principalHash, requestKey: input.requestKey } }, include: claimInclude });
  if (prior) {
    if (prior.payloadDigest !== payloadDigest) throw conflict('Production request key already identifies different terms. Recover the original reservation.');
    return { created: false, reservation: productionClaimView(prior, prior.events, await productionDatabaseTime(tx), prior.executionEvents) };
  }
  const current = await productionReservationTerms(tx, selected.jobId, selected.itemId);
  if (input.requirementsDigest !== current.requirementsDigest) throw conflict('Production requirements changed. Review the exact remaining units again.');
  const latest = await tx.productionClaim.findFirst({ where: { itemId: selected.itemId }, orderBy: { sequence: 'desc' }, include: claimInclude });
  if (latest?.executionEvents.length) throw conflict('Started production cannot be reassigned. Recover the original run.');
  if (latest && !latest.events.some(event => isProductionClearance(event.kind))) {
    throw conflict('An existing reservation requires explicit unstarted clearance, even after expiry.');
  }
  await authorizeProductionOperator(tx, operator);
  const claim = await tx.productionClaim.create({ data: { itemId: selected.itemId, ...who, ...input, payloadDigest,
    quantity: current.quantity, sequence: (latest?.sequence ?? 0) + 1 }, include: claimInclude });
  return { created: true, reservation: productionClaimView(claim, claim.events, await productionDatabaseTime(tx), claim.executionEvents) };
}
export async function updateProductionLease(tx: Prisma.TransactionClient, operator: ProductionOperator, jobId: unknown, itemId: unknown, rawClaimId: unknown, raw: unknown) {
  const input = productionLeaseActionSchema.parse(raw), claimId = pricingIdentity.parse(rawClaimId); productionPrincipal(operator);
  const selected = await lockProductionItem(tx, jobId, itemId), who = await authorizeProductionOperator(tx, operator);
  const claim: ClaimHistory | null = await tx.productionClaim.findUnique({ where: { id: claimId }, include: claimInclude });
  if (!claim || claim.itemId !== selected.itemId) throw new SubmissionError(404, 'Production reservation not found.');
  if (input.kind === 'CLEAR_EXPIRED_UNSTARTED') {
    if (who.authority !== 'ADMIN') throw new SubmissionError(403, 'Expired reservation clearance requires an administrator.');
  } else if (claim.principalHash !== who.principalHash || claim.authority !== who.authority || claim.actorId !== who.actorId) {
    throw new SubmissionError(403, 'Only the original production principal can change its live lease.');
  }
  const payloadDigest = digest({ origin: 'PRODUCTION_LEASE_V1', ...selected, claimId, ...who, ...input });
  const replay = claim.events.find(event => event.requestKey === input.requestKey && event.principalHash === who.principalHash);
  if (replay) {
    if (replay.payloadDigest !== payloadDigest) throw conflict('Production lease request key already identifies different terms.');
    return { created: false, reservation: productionClaimView(claim, claim.events, await productionDatabaseTime(tx), claim.executionEvents) };
  }
  const latest = await tx.productionClaim.findFirst({ where: { itemId: selected.itemId }, orderBy: { sequence: 'desc' } });
  const view = productionClaimView(claim, claim.events, await productionDatabaseTime(tx), claim.executionEvents);
  if (latest?.id !== claimId || input.claimSequence !== claim.sequence || input.eventSequence !== view.eventSequence || view.state === 'CLEARED_UNSTARTED') {
    throw conflict('Production lease version is stale or terminal. Recover current reservation history.');
  }
  if (input.kind !== 'RENEW' && claim.executionEvents.length) throw conflict('Started production cannot be cleared as unstarted.');
  if (input.kind === 'CLEAR_EXPIRED_UNSTARTED' ? view.state !== 'EXPIRED_REVIEW_REQUIRED' : !['RESERVED', 'STARTED'].includes(view.state)) {
    throw conflict('Production lease is not in the required live or expired state.');
  }
  if (input.kind === 'RENEW') {
    if (productionExecutionView(claim, claim.executionEvents).state === 'DELIVERED') throw conflict('Delivered production evidence is terminal.');
    const current = await productionReservationTerms(tx, selected.jobId, selected.itemId);
    if (current.requirementsDigest !== claim.requirementsDigest || current.quantity !== claim.quantity) {
      throw conflict('Production requirements changed. Clear the unstarted reservation and review remaining units.');
    }
  }
  await authorizeProductionOperator(tx, operator);
  const event = await tx.productionLeaseEvent.create({ data: { claimId, ...who, payloadDigest, requestKey: input.requestKey,
    sequence: input.eventSequence + 1, kind: input.kind,
    ...(input.kind === 'RENEW' ? { leaseSeconds: input.leaseSeconds } : { reason: input.reason, evidenceReference: input.evidenceReference }) } });
  return { created: true, reservation: productionClaimView(claim, [...claim.events, event], await productionDatabaseTime(tx), claim.executionEvents) };
}

/** Current original identity is checked only for new recovery, not historical replay.
 * An unavailable/rotated operator remains blocked; a reviewer cannot take ownership. */
export async function requireOriginalProductionPrincipal(tx: Prisma.TransactionClient, claim: Pick<ProductionClaim, 'authority' | 'actorId' | 'principalHash'>) {
  if (claim.authority === 'ADMIN' && claim.actorId) {
    await requirePublicationAdmin(tx, claim.actorId);
    if (productionPrincipal({ kind: 'ADMIN', actorId: claim.actorId }).principalHash === claim.principalHash) return;
  } else if (claim.authority === 'INTEGRATION' && claim.actorId === null && productionCredentialConfigured(process.env)) {
    if (hash(process.env.MARKETPLACE_PRODUCTION_SECRET!).toString('hex') === claim.principalHash) return;
  }
  throw conflict('The original production operator is unavailable. Recovery cannot reassign the run.');
}

/** Explicit reviewed lease restoration. It never inserts START or changes quantities. */
export async function recoverStartedProduction(tx: Prisma.TransactionClient, operator: ProductionOperator,
  jobId: unknown, itemId: unknown, rawClaimId: unknown, raw: unknown) {
  if (operator.kind !== 'ADMIN') throw new SubmissionError(403, 'Started-run recovery requires an administrator.');
  const input = productionRecoveryActionSchema.parse(raw), claimId = pricingIdentity.parse(rawClaimId);
  productionPrincipal(operator);
  const selected = await lockProductionItem(tx, jobId, itemId), who = await authorizeProductionOperator(tx, operator);
  const claim = await tx.productionClaim.findUnique({ where: { id: claimId }, include: claimInclude });
  if (!claim || claim.itemId !== selected.itemId) throw new SubmissionError(404, 'Production reservation not found.');
  const payloadDigest = digest({ origin: 'PRODUCTION_RECOVERY_V1', ...selected, claimId, ...who, ...input });
  const replay = claim.events.find(event => event.requestKey === input.requestKey && event.principalHash === who.principalHash);
  if (replay) {
    if (replay.payloadDigest !== payloadDigest) throw conflict('Production recovery request key already identifies different terms.');
    return { created: false, reservation: productionClaimView(claim, claim.events, await productionDatabaseTime(tx), claim.executionEvents) };
  }
  const latest = await tx.productionClaim.findFirst({ where: { itemId: selected.itemId }, orderBy: { sequence: 'desc' } });
  const view = productionClaimView(claim, claim.events, await productionDatabaseTime(tx), claim.executionEvents);
  const progress = productionExecutionView(claim, claim.executionEvents);
  if (latest?.id !== claimId || input.claimSequence !== claim.sequence || input.eventSequence !== view.eventSequence ||
    input.executionSequence !== progress.executionSequence || view.state !== 'EXPIRED_STARTED_REVIEW_REQUIRED' || progress.state === 'DELIVERED') {
    throw conflict('Recovery requires the current expired started nonterminal run and exact lease/execution fences.');
  }
  await requireOriginalProductionPrincipal(tx, claim);
  const current = await productionReservationTerms(tx, selected.jobId, selected.itemId);
  if (input.reviewedRequirementsDigest !== claim.requirementsDigest || current.requirementsDigest !== claim.requirementsDigest || current.quantity !== claim.quantity) {
    throw conflict('Production requirements changed. Recovery cannot change the original run.');
  }
  const reviewed = claim.executionEvents.find(event => event.sequence === input.executionSequence)!;
  await authorizeProductionOperator(tx, operator);
  const event = await tx.productionLeaseEvent.create({ data: { claimId, ...who, payloadDigest, requestKey: input.requestKey,
    sequence: input.eventSequence + 1, kind: input.kind, leaseSeconds: input.leaseSeconds, reason: input.reason,
    evidenceReference: input.evidenceReference, reviewedExecutionEventId: reviewed.id } });
  return { created: true, reservation: productionClaimView(claim, [...claim.events, event], await productionDatabaseTime(tx), claim.executionEvents) };
}

/** Whitelisted operator evidence, not a hardware dispatch or a commission release.
 * Quantities always describe the original reserved run, never replacement copies. */
export function productionExecutionView(claim: ProductionClaim, events: ProductionExecutionEvent[]) {
  const latest = [...events].sort((a, b) => a.sequence - b.sequence).at(-1);
  return { version: 1 as const, purpose: 'EXECUTION_EVIDENCE_ONLY' as const, executionAuthorized: false as const,
    claimId: claim.id, itemId: claim.itemId, claimSequence: claim.sequence, executionSequence: latest?.sequence ?? 0,
    reservedQuantity: claim.quantity, producedQuantity: latest?.producedQuantity ?? 0,
    shippedQuantity: latest?.shippedQuantity ?? 0, deliveredQuantity: latest?.deliveredQuantity ?? 0,
    state: !latest ? 'NOT_STARTED' : latest.deliveredQuantity === claim.quantity ? 'DELIVERED'
      : latest.shippedQuantity === claim.quantity ? 'SHIPPED' : latest.producedQuantity === claim.quantity ? 'PRODUCED' : 'IN_PRODUCTION' };
}

/** Internal READ COMMITTED boundary only. Replay records no new work, even after
 * expiry/holds; new evidence requires fresh authority, live fencing and exact terms.
 * Started expiry/changed requirements fail closed pending a separate audited recovery. */
export async function recordProductionExecution(tx: Prisma.TransactionClient, operator: ProductionOperator,
  jobId: unknown, itemId: unknown, rawClaimId: unknown, raw: unknown) {
  const input = productionExecutionActionSchema.parse(raw), claimId = pricingIdentity.parse(rawClaimId); productionPrincipal(operator);
  const selected = await lockProductionItem(tx, jobId, itemId), who = await authorizeProductionOperator(tx, operator);
  const claim = await tx.productionClaim.findUnique({ where: { id: claimId }, include: claimInclude });
  if (!claim || claim.itemId !== selected.itemId) throw new SubmissionError(404, 'Production reservation not found.');
  if (claim.principalHash !== who.principalHash || claim.authority !== who.authority || claim.actorId !== who.actorId) {
    throw new SubmissionError(403, 'Only the original production principal can record its execution.');
  }
  const payloadDigest = digest({ origin: 'PRODUCTION_EXECUTION_V1', ...selected, claimId, ...who, ...input });
  const replay = claim.executionEvents.find(event => event.requestKey === input.requestKey && event.principalHash === who.principalHash);
  if (replay) {
    if (replay.payloadDigest !== payloadDigest) throw conflict('Production execution request key already identifies different terms.');
    return { created: false, progress: productionExecutionView(claim, claim.executionEvents) };
  }
  const latestClaim = await tx.productionClaim.findFirst({ where: { itemId: selected.itemId }, orderBy: { sequence: 'desc' } });
  const lease = productionClaimView(claim, claim.events, await productionDatabaseTime(tx), claim.executionEvents);
  const progress = productionExecutionView(claim, claim.executionEvents);
  if (latestClaim?.id !== claimId || input.claimSequence !== claim.sequence || input.leaseEventSequence !== lease.eventSequence ||
    input.executionSequence !== progress.executionSequence || !['RESERVED', 'STARTED'].includes(lease.state) || progress.state === 'DELIVERED') {
    throw conflict('Production execution lease/event fence is stale, expired, or terminal. Recover current history.');
  }
  const current = await productionReservationTerms(tx, selected.jobId, selected.itemId);
  if (current.requirementsDigest !== claim.requirementsDigest || current.quantity !== claim.quantity) {
    throw conflict('Production requirements changed. The original started run needs audited review.');
  }
  const counts = { producedQuantity: progress.producedQuantity, shippedQuantity: progress.shippedQuantity, deliveredQuantity: progress.deliveredQuantity };
  if (input.kind === 'START') {
    if (progress.state !== 'NOT_STARTED') throw conflict('Production START is already recorded; replay cannot authorize another run.');
  } else {
    if (progress.state === 'NOT_STARTED') throw conflict('Production evidence requires a recorded START.');
    const field = input.kind === 'PRODUCED' ? 'producedQuantity' : input.kind === 'SHIPPED' ? 'shippedQuantity' : 'deliveredQuantity';
    if (input.quantity <= counts[field]) throw conflict('Production cumulative quantity must strictly increase.');
    counts[field] = input.quantity;
    if (counts.producedQuantity > claim.quantity || counts.shippedQuantity > counts.producedQuantity || counts.deliveredQuantity > counts.shippedQuantity) {
      throw conflict('Production cumulative quantity exceeds the original reserved or preceding-phase quantity.');
    }
  }
  await authorizeProductionOperator(tx, operator);
  const event = await tx.productionExecutionEvent.create({ data: { claimId, ...who, payloadDigest, requestKey: input.requestKey,
    sequence: input.executionSequence + 1, leaseEventSequence: input.leaseEventSequence, kind: input.kind, ...counts,
    evidenceReference: input.evidenceReference } });
  return { created: true, progress: productionExecutionView(claim, [...claim.executionEvents, event]) };
}
