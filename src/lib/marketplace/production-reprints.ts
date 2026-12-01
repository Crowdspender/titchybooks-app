import { Prisma, type ReprintAuthorization, type ReprintClaim } from '@prisma/client';
import { z } from 'zod';
import { digest } from '@/lib/pricing/offer';
import { SubmissionError } from '@/lib/editor/submission-store';
import { pricingIdentity } from './pricing/schema';
import { requireProductionArtifact, productionQueueQuerySchema } from './production';
import { authorizeProductionOperator, isProductionClearance, lockProductionItem, productionClaimSchema,
  productionDatabaseTime, productionExecutionActionSchema, productionExecutionView, productionLeaseActionSchema,
  productionPrincipal, productionRecoveryActionSchema, productionReservationTerms, productionClaimView,
  requireOriginalProductionPrincipal, type ProductionOperator } from './production-leases';

const checksum = z.string().regex(/^[a-f0-9]{64}$/);
const review = { reason: z.string().trim().min(10).max(1000), evidenceReference: z.string().trim().min(1).max(500) };
export const reprintAuthorizationSchema = z.object({ requestKey: pricingIdentity, expectedAuthorizationSequence: z.number().int().min(0),
  originalDeliveryEventId: pricingIdentity, reviewedRequirementsDigest: checksum, quantity: z.number().int().min(1).max(10000),
  incidentReference: z.string().trim().min(1).max(160), incidentKind: z.enum(['DAMAGED','DEFECTIVE']),
  deliveredCopyReplacementConfirmed: z.literal(true), ...review }).strict();
export const reprintClosureSchema = z.object({ kind: z.literal('CLOSE_UNSTARTED'), requestKey: pricingIdentity,
  claimSequence: z.number().int().min(0), leaseEventSequence: z.number().int().min(0), executionSequence: z.literal(0),
  noProductionConfirmed: z.literal(true), ...review }).strict();
export { productionClaimSchema as reprintClaimSchema, productionLeaseActionSchema as reprintLeaseActionSchema,
  productionExecutionActionSchema as reprintExecutionActionSchema, productionRecoveryActionSchema as reprintRecoveryActionSchema };
export const reprintListQuerySchema = productionQueueQuerySchema.extend({ itemId: pricingIdentity.optional() });
export const reprintEventQuerySchema = z.object({ limit: z.coerce.number().int().min(1).max(20).default(20),
  leaseBefore: z.coerce.number().int().positive().optional(), executionBefore: z.coerce.number().int().positive().optional() }).strict();
const conflict = (message: string) => new SubmissionError(409, message);
const claimInclude = { events: { orderBy: { sequence: 'desc' as const }, take: 20 },
  executionEvents: { orderBy: { sequence: 'desc' as const }, take: 20 } } satisfies Prisma.ReprintClaimInclude;
type ClaimHistory = Prisma.ReprintClaimGetPayload<{ include: typeof claimInclude }>;
type Principal = ReturnType<typeof productionPrincipal>;
function administrator(operator: ProductionOperator) {
  if (operator.kind !== 'ADMIN') throw new SubmissionError(403, 'Replacement approval, closure and recovery require an administrator.');
}
function original(claim: ReprintClaim, who: Principal) {
  return claim.authority === who.authority && claim.actorId === who.actorId && claim.principalHash === who.principalHash;
}
function requireOriginal(claim: ReprintClaim, who: Principal) {
  if (!original(claim, who)) throw new SubmissionError(403, 'Only the original replacement principal can operate its run.');
}
async function lockAuthorization(tx: Prisma.TransactionClient, operator: ProductionOperator, rawId: unknown) {
  const id = pricingIdentity.parse(rawId); productionPrincipal(operator);
  const row = await tx.reprintAuthorization.findUnique({ where: { id }, include: { item: true } });
  if (!row) throw new SubmissionError(404, 'Replacement authorization not found.');
  await lockProductionItem(tx, row.item.jobId, row.itemId);
  await tx.$executeRaw`SELECT "marketplace_reprint_lock"(${id})`;
  const who = await authorizeProductionOperator(tx, operator);
  return { authorization: row, who };
}
async function completeOriginal(tx: Prisma.TransactionClient, jobId: string, itemId: string) {
  const terms = await productionReservationTerms(tx, jobId, itemId);
  const [proof] = await tx.$queryRaw<{ originalDeliveryEventId: string | null }[]>`
    SELECT "marketplace_original_delivery_event"(${itemId}) AS "originalDeliveryEventId"`;
  if (!proof?.originalDeliveryEventId) throw conflict('Replacement requires complete verified original-run delivery, not header status or partial counts.');
  return { ...terms, originalDeliveryEventId: proof.originalDeliveryEventId };
}
async function approvedTerms(tx: Prisma.TransactionClient, authorization: ReprintAuthorization) {
  const item = await tx.fulfillmentItem.findUniqueOrThrow({ where: { id: authorization.itemId } });
  await requireProductionArtifact(tx, item.jobId, item.id);
  const [row] = await tx.$queryRaw<{ eligible: boolean; requirementsDigest: string }[]>`
    SELECT "marketplace_reprint_transfer_eligible"(${authorization.id}) AS eligible,
      "marketplace_reprint_requirements_digest"(${authorization.id}) AS "requirementsDigest"`;
  if (!row?.eligible) throw conflict('Replacement is resolved, held, or its exact original requirements changed.');
  return { authorizationId: authorization.id, itemId: item.id, jobId: item.jobId,
    quantity: authorization.quantity, requirementsDigest: checksum.parse(row.requirementsDigest) };
}
async function completedAt(tx: Prisma.TransactionClient, id: string) {
  const [row] = await tx.$queryRaw<{ completedAt: Date | null }[]>`SELECT "marketplace_reprint_completed_at"(${id}) AS "completedAt"`;
  return row.completedAt;
}
function summary(row: ReprintAuthorization, completion: Date | null, closure: { createdAt: Date } | null) {
  return { purpose: 'DELIVERED_COPY_REPLACEMENT_ONLY' as const, executionAuthorized: false as const,
    authorizationId: row.id, itemId: row.itemId, authorizationSequence: row.sequence, versionId: row.versionId,
    printArtifactId: row.printArtifactId, originalDeliveryEventId: row.originalDeliveryEventId,
    replacementQuantity: row.quantity, incidentKind: row.incidentKind, createdAt: row.createdAt.toISOString(),
    completedAt: completion?.toISOString() ?? null, closedAt: closure?.createdAt.toISOString() ?? null,
    state: completion ? 'DELIVERED' : closure ? 'CLOSED_UNSTARTED' : 'UNRESOLVED',
    createsSale: false as const, createsCommission: false as const, changesOriginalCounts: false as const };
}
async function claimView(tx: Prisma.TransactionClient, authorization: ReprintAuthorization, claim: ClaimHistory, who: Principal, latestId?: string) {
  const shaped = { ...claim, itemId: authorization.itemId };
  return { purpose: 'REPLACEMENT_EXECUTION_EVIDENCE_ONLY' as const, executionAuthorized: false as const,
    authorizationId: authorization.id, currentClaim: claim.id === latestId, originalPrincipal: original(claim, who),
    reservation: productionClaimView(shaped, claim.events, await productionDatabaseTime(tx), claim.executionEvents),
    progress: productionExecutionView(shaped, claim.executionEvents),
    recoveryReviews: who.authority === 'ADMIN' ? claim.events.filter(event => event.kind === 'RECOVER_STARTED').map(event => ({
      id: event.id, reviewerId: event.actorId, eventSequence: event.sequence, reviewedExecutionEventId: event.reviewedExecutionEventId,
      reason: event.reason, evidenceReference: event.evidenceReference, createdAt: event.createdAt.toISOString(),
      expiresAt: event.expiresAt?.toISOString() ?? null })) : [] };
}
async function currentClaim(tx: Prisma.TransactionClient, id: string) {
  return tx.reprintClaim.findFirst({ where: { authorizationId: id }, orderBy: { sequence: 'desc' }, include: claimInclude });
}
async function loadClaim(tx: Prisma.TransactionClient, authorizationId: string, rawId: unknown) {
  const id = pricingIdentity.parse(rawId), claim = await tx.reprintClaim.findUnique({ where: { id }, include: claimInclude });
  if (!claim || claim.authorizationId !== authorizationId) throw new SubmissionError(404, 'Replacement claim not found.');
  return claim;
}

/** Approval preparation cannot create replacement work and accepts no address or PDF override. */
export async function prepareReprintAuthorization(tx: Prisma.TransactionClient, operator: ProductionOperator, rawJobId: unknown, rawItemId: unknown) {
  administrator(operator);
  const selected = await lockProductionItem(tx, rawJobId, rawItemId); await authorizeProductionOperator(tx, operator);
  const terms = await completeOriginal(tx, selected.jobId, selected.itemId);
  const latest = await tx.reprintAuthorization.findFirst({ where: { itemId: selected.itemId }, orderBy: { sequence: 'desc' }, include: { closure: true } });
  return { purpose: 'DELIVERED_COPY_REPLACEMENT_REVIEW' as const, executionAuthorized: false as const, ...terms,
    reviewedRequirementsDigest: terms.requirementsDigest, maximumReplacementQuantity: terms.quantity,
    expectedAuthorizationSequence: latest?.sequence ?? 0,
    latest: latest ? summary(latest, await completedAt(tx, latest.id), latest.closure) : null };
}
export async function authorizeReprint(tx: Prisma.TransactionClient, operator: ProductionOperator, rawJobId: unknown, rawItemId: unknown, raw: unknown) {
  administrator(operator); const input = reprintAuthorizationSchema.parse(raw);
  const selected = await lockProductionItem(tx, rawJobId, rawItemId), who = await authorizeProductionOperator(tx, operator);
  const payloadDigest = digest({ origin: 'REPRINT_AUTHORIZATION_V1', ...selected, ...who, ...input });
  const prior = await tx.reprintAuthorization.findUnique({ where: { itemId_principalHash_requestKey: {
    itemId: selected.itemId, principalHash: who.principalHash, requestKey: input.requestKey } }, include: { closure: true } });
  if (prior) {
    if (prior.payloadDigest !== payloadDigest) throw conflict('Replacement approval request key identifies different terms.');
    return { created: false, authorization: summary(prior, await completedAt(tx, prior.id), prior.closure) };
  }
  const terms = await completeOriginal(tx, selected.jobId, selected.itemId);
  const latest = await tx.reprintAuthorization.findFirst({ where: { itemId: selected.itemId }, orderBy: { sequence: 'desc' }, include: { closure: true } });
  if ((latest?.sequence ?? 0) !== input.expectedAuthorizationSequence) throw conflict('Replacement approval sequence is stale.');
  if (latest && !latest.closure && !await completedAt(tx, latest.id)) throw conflict('An unresolved replacement case already exists.');
  if (await tx.reprintAuthorization.findUnique({ where: { itemId_incidentReference: { itemId: selected.itemId, incidentReference: input.incidentReference } } })) {
    throw conflict('This original item already has an authorization for that incident.');
  }
  if (input.originalDeliveryEventId !== terms.originalDeliveryEventId || input.reviewedRequirementsDigest !== terms.requirementsDigest || input.quantity > terms.quantity) {
    throw conflict('Replacement approval requires the exact reviewed delivery, requirements and bounded noncanceled quantity.');
  }
  const item = await tx.fulfillmentItem.findUniqueOrThrow({ where: { id: selected.itemId }, include: { job: true } });
  await authorizeProductionOperator(tx, operator);
  const row = await tx.reprintAuthorization.create({ data: { itemId: selected.itemId, sequence: input.expectedAuthorizationSequence + 1,
    actorId: who.actorId!, principalHash: who.principalHash, requestKey: input.requestKey, payloadDigest,
    versionId: item.versionId, printArtifactId: item.printArtifactId, shippingSnapshot: item.job.shippingSnapshot as Prisma.InputJsonValue,
    originalDeliveryEventId: terms.originalDeliveryEventId, reviewedRequirementsDigest: terms.requirementsDigest,
    quantity: input.quantity, incidentKind: input.incidentKind, incidentReference: input.incidentReference,
    reason: input.reason, evidenceReference: input.evidenceReference } });
  return { created: true, authorization: summary(row, null, null) };
}

/** Bounded snapshots; integration callers see only explicitly approved cases, never review evidence. */
export async function listReprints(tx: Prisma.TransactionClient, operator: ProductionOperator, raw: unknown) {
  const input = reprintListQuerySchema.parse(raw); await authorizeProductionOperator(tx, operator);
  const rows = await tx.reprintAuthorization.findMany({ where: input.itemId ? { itemId: input.itemId } : {}, orderBy: { id: 'asc' }, take: input.limit + 1,
    ...(input.cursor ? { cursor: { id: input.cursor }, skip: 1 } : {}), include: { closure: true } });
  const items = await Promise.all(rows.slice(0,input.limit).map(async row => summary(row, await completedAt(tx,row.id),row.closure)));
  await authorizeProductionOperator(tx, operator);
  return { items, nextCursor: rows.length > input.limit ? items.at(-1)?.authorizationId ?? null : null,
    purpose: 'DELIVERED_COPY_REPLACEMENT_ONLY' as const, executionAuthorized: false as const };
}
export async function readReprint(tx: Prisma.TransactionClient, operator: ProductionOperator, rawId: unknown) {
  const { authorization, who } = await lockAuthorization(tx, operator, rawId);
  const closure = await tx.reprintClosure.findUnique({ where: { authorizationId: authorization.id } });
  const claim = await currentClaim(tx, authorization.id);
  return { ...summary(authorization, await completedAt(tx,authorization.id),closure),
    reviewedRequirementsDigest: authorization.reviewedRequirementsDigest,
    review: who.authority === 'ADMIN' ? { reviewerId: authorization.actorId, incidentReference: authorization.incidentReference,
      reason: authorization.reason, evidenceReference: authorization.evidenceReference } : null,
    claim: claim && (who.authority === 'ADMIN' || original(claim,who)) ? await claimView(tx,authorization,claim,who,claim.id) : null };
}
export async function prepareReprintClaim(tx: Prisma.TransactionClient, operator: ProductionOperator, rawId: unknown) {
  const { authorization, who } = await lockAuthorization(tx, operator, rawId), terms = await approvedTerms(tx, authorization);
  const claim = await currentClaim(tx, authorization.id);
  return { ...terms, purpose: 'REPLACEMENT_RESERVATION_ONLY' as const, executionAuthorized: false as const,
    history: claim && (who.authority === 'ADMIN' || original(claim,who)) ? await claimView(tx,authorization,claim,who,claim.id) : null };
}
export async function reserveReprint(tx: Prisma.TransactionClient, operator: ProductionOperator, rawId: unknown, raw: unknown) {
  const input = productionClaimSchema.parse(raw), { authorization, who } = await lockAuthorization(tx, operator, rawId);
  const payloadDigest = digest({ origin: 'REPRINT_CLAIM_V1', authorizationId: authorization.id, ...who, ...input });
  const prior = await tx.reprintClaim.findUnique({ where: { authorizationId_principalHash_requestKey: {
    authorizationId: authorization.id, principalHash: who.principalHash, requestKey: input.requestKey } }, include: claimInclude });
  if (prior) {
    if (prior.payloadDigest !== payloadDigest) throw conflict('Replacement reservation request key identifies different terms.');
    return { created: false, ...(await claimView(tx,authorization,prior,who,(await currentClaim(tx,authorization.id))?.id)) };
  }
  const terms = await approvedTerms(tx,authorization), latest = await currentClaim(tx,authorization.id);
  if (input.requirementsDigest !== terms.requirementsDigest) throw conflict('Replacement requirements changed.');
  if (latest?.executionEvents.length) throw conflict('Started replacement cannot be reassigned or restarted.');
  if (latest && !latest.events.some(event => isProductionClearance(event.kind))) throw conflict('Replacement requires explicit unstarted clearance even after expiry.');
  await authorizeProductionOperator(tx, operator);
  const claim = await tx.reprintClaim.create({ data: { authorizationId: authorization.id, ...who, ...input, payloadDigest,
    quantity: authorization.quantity, sequence: (latest?.sequence ?? 0) + 1 }, include: claimInclude });
  return { created: true, ...(await claimView(tx,authorization,claim,who,claim.id)) };
}
export async function readReprintClaim(tx: Prisma.TransactionClient, operator: ProductionOperator, rawId: unknown, rawClaimId: unknown) {
  const { authorization, who } = await lockAuthorization(tx,operator,rawId), claim = await loadClaim(tx,authorization.id,rawClaimId);
  if (who.authority !== 'ADMIN') requireOriginal(claim,who);
  return claimView(tx,authorization,claim,who,(await currentClaim(tx,authorization.id))?.id);
}
/** Separate bounded history pages never change the latest run fences or grant work. */
export async function readReprintClaims(tx: Prisma.TransactionClient, operator: ProductionOperator, rawId: unknown, raw: unknown) {
  const input = productionQueueQuerySchema.parse(raw), { authorization, who } = await lockAuthorization(tx, operator, rawId);
  const rows = await tx.reprintClaim.findMany({ where: { authorizationId: authorization.id,
    ...(who.authority === 'ADMIN' ? {} : { authority: who.authority, actorId: who.actorId, principalHash: who.principalHash }) },
    orderBy: { id: 'asc' }, take: input.limit + 1, ...(input.cursor ? { cursor: { id: input.cursor }, skip: 1 } : {}), include: claimInclude });
  const latest = await currentClaim(tx, authorization.id);
  const items = await Promise.all(rows.slice(0, input.limit).map(row => claimView(tx, authorization, row, who, latest?.id)));
  return { items, nextCursor: rows.length > input.limit ? items.at(-1)?.reservation.claimId ?? null : null,
    purpose: 'REPLACEMENT_EXECUTION_EVIDENCE_ONLY' as const, executionAuthorized: false as const };
}
export async function readReprintEvents(tx: Prisma.TransactionClient, operator: ProductionOperator, rawId: unknown, rawClaimId: unknown, raw: unknown) {
  const input = reprintEventQuerySchema.parse(raw), { authorization, who } = await lockAuthorization(tx, operator, rawId);
  const claim = await loadClaim(tx, authorization.id, rawClaimId);
  if (who.authority !== 'ADMIN') requireOriginal(claim, who);
  const [leases, executions] = await Promise.all([
    tx.reprintLeaseEvent.findMany({ where: { claimId: claim.id, ...(input.leaseBefore ? { sequence: { lt: input.leaseBefore } } : {}) },
      orderBy: { sequence: 'desc' }, take: input.limit + 1 }),
    tx.reprintExecutionEvent.findMany({ where: { claimId: claim.id, ...(input.executionBefore ? { sequence: { lt: input.executionBefore } } : {}) },
      orderBy: { sequence: 'desc' }, take: input.limit + 1 }),
  ]);
  const leaseEvents = leases.slice(0, input.limit).map(event => ({ id: event.id, kind: event.kind, sequence: event.sequence,
    createdAt: event.createdAt.toISOString(), expiresAt: event.expiresAt?.toISOString() ?? null,
    ...(who.authority === 'ADMIN' ? { reviewerId: event.kind === 'RECOVER_STARTED' ? event.actorId : null,
      reviewedExecutionEventId: event.reviewedExecutionEventId, reason: event.reason, evidenceReference: event.evidenceReference } : {}) }));
  const executionEvents = executions.slice(0, input.limit).map(event => ({ id: event.id, kind: event.kind, sequence: event.sequence,
    leaseEventSequence: event.leaseEventSequence, producedQuantity: event.producedQuantity, shippedQuantity: event.shippedQuantity,
    deliveredQuantity: event.deliveredQuantity, createdAt: event.createdAt.toISOString(),
    ...(who.authority === 'ADMIN' ? { evidenceReference: event.evidenceReference } : {}) }));
  return { purpose: 'REPLACEMENT_EXECUTION_EVIDENCE_ONLY' as const, executionAuthorized: false as const, leaseEvents, executionEvents,
    nextLeaseBefore: leases.length > input.limit ? leaseEvents.at(-1)!.sequence : null,
    nextExecutionBefore: executions.length > input.limit ? executionEvents.at(-1)!.sequence : null };
}
async function fencedClaim(tx: Prisma.TransactionClient, authorization: ReprintAuthorization, claim: ClaimHistory) {
  const latest = await currentClaim(tx,authorization.id), closure = await tx.reprintClosure.findUnique({ where: { authorizationId: authorization.id } });
  if (closure || latest?.id !== claim.id || await completedAt(tx,authorization.id)) throw conflict('Replacement claim is superseded, resolved or terminal.');
  const shaped = { ...claim, itemId: authorization.itemId };
  return { reservation: productionClaimView(shaped,claim.events,await productionDatabaseTime(tx),claim.executionEvents),
    progress: productionExecutionView(shaped,claim.executionEvents) };
}
export async function updateReprintLease(tx: Prisma.TransactionClient, operator: ProductionOperator, rawId: unknown, rawClaimId: unknown, raw: unknown) {
  const input = productionLeaseActionSchema.parse(raw), { authorization, who } = await lockAuthorization(tx,operator,rawId);
  const claim = await loadClaim(tx,authorization.id,rawClaimId);
  if (input.kind === 'CLEAR_EXPIRED_UNSTARTED') administrator(operator); else requireOriginal(claim,who);
  const payloadDigest = digest({ origin: 'REPRINT_LEASE_V1', authorizationId: authorization.id, claimId: claim.id, ...who, ...input });
  const replay = await tx.reprintLeaseEvent.findUnique({ where: { claimId_principalHash_requestKey: { claimId: claim.id, principalHash: who.principalHash, requestKey: input.requestKey } } });
  if (replay) {
    if (replay.payloadDigest !== payloadDigest) throw conflict('Replacement lease request key identifies different terms.');
    return { created: false, ...(await claimView(tx,authorization,claim,who,(await currentClaim(tx,authorization.id))?.id)) };
  }
  const { reservation } = await fencedClaim(tx,authorization,claim);
  if (input.claimSequence !== claim.sequence || input.eventSequence !== reservation.eventSequence || reservation.state === 'CLEARED_UNSTARTED') throw conflict('Replacement lease fence is stale.');
  if (input.kind !== 'RENEW' && claim.executionEvents.length) throw conflict('Started replacement cannot be cleared as unstarted.');
  if (input.kind === 'CLEAR_EXPIRED_UNSTARTED' ? reservation.state !== 'EXPIRED_REVIEW_REQUIRED' : !['RESERVED','STARTED'].includes(reservation.state)) throw conflict('Replacement lease is not in the required live or expired state.');
  if (input.kind === 'RENEW') {
    const terms = await approvedTerms(tx,authorization);
    if (terms.requirementsDigest !== claim.requirementsDigest || terms.quantity !== claim.quantity) throw conflict('Replacement original requirements changed.');
  }
  await authorizeProductionOperator(tx, operator);
  const event = await tx.reprintLeaseEvent.create({ data: { claimId: claim.id, ...who, payloadDigest, requestKey: input.requestKey,
    sequence: input.eventSequence + 1, kind: input.kind,
    ...(input.kind === 'RENEW' ? { leaseSeconds: input.leaseSeconds } : { reason: input.reason, evidenceReference: input.evidenceReference }) } });
  return { created: true, ...(await claimView(tx,authorization,{ ...claim, events: [...claim.events,event] },who,claim.id)) };
}
export async function recoverStartedReprint(tx: Prisma.TransactionClient, operator: ProductionOperator, rawId: unknown, rawClaimId: unknown, raw: unknown) {
  administrator(operator); const input = productionRecoveryActionSchema.parse(raw);
  const { authorization, who } = await lockAuthorization(tx,operator,rawId), claim = await loadClaim(tx,authorization.id,rawClaimId);
  const payloadDigest = digest({ origin: 'REPRINT_RECOVERY_V1', authorizationId: authorization.id, claimId: claim.id, ...who, ...input });
  const replay = await tx.reprintLeaseEvent.findUnique({ where: { claimId_principalHash_requestKey: { claimId: claim.id, principalHash: who.principalHash, requestKey: input.requestKey } } });
  if (replay) {
    if (replay.payloadDigest !== payloadDigest) throw conflict('Replacement recovery request key identifies different terms.');
    return { created: false, ...(await claimView(tx,authorization,claim,who,(await currentClaim(tx,authorization.id))?.id)) };
  }
  const { reservation, progress } = await fencedClaim(tx,authorization,claim);
  if (input.claimSequence !== claim.sequence || input.eventSequence !== reservation.eventSequence || input.executionSequence !== progress.executionSequence
    || reservation.state !== 'EXPIRED_STARTED_REVIEW_REQUIRED') throw conflict('Replacement recovery requires exact expired started execution fences.');
  await requireOriginalProductionPrincipal(tx,claim);
  const terms = await approvedTerms(tx,authorization);
  if (input.reviewedRequirementsDigest !== claim.requirementsDigest || terms.requirementsDigest !== claim.requirementsDigest || terms.quantity !== claim.quantity) throw conflict('Replacement recovery cannot change its original approved requirements.');
  const reviewed = claim.executionEvents.find(event => event.sequence === input.executionSequence)!;
  await authorizeProductionOperator(tx, operator);
  const event = await tx.reprintLeaseEvent.create({ data: { claimId: claim.id, ...who, requestKey: input.requestKey, payloadDigest,
    sequence: input.eventSequence + 1, kind: input.kind, leaseSeconds: input.leaseSeconds, reason: input.reason,
    evidenceReference: input.evidenceReference, reviewedExecutionEventId: reviewed.id } });
  return { created: true, ...(await claimView(tx,authorization,{ ...claim, events: [...claim.events,event] },who,claim.id)) };
}
export async function recordReprintExecution(tx: Prisma.TransactionClient, operator: ProductionOperator, rawId: unknown, rawClaimId: unknown, raw: unknown) {
  const input = productionExecutionActionSchema.parse(raw), { authorization, who } = await lockAuthorization(tx,operator,rawId);
  const claim = await loadClaim(tx,authorization.id,rawClaimId); requireOriginal(claim,who);
  const payloadDigest = digest({ origin: 'REPRINT_EXECUTION_V1', authorizationId: authorization.id, claimId: claim.id, ...who, ...input });
  const replay = await tx.reprintExecutionEvent.findUnique({ where: { claimId_principalHash_requestKey: { claimId: claim.id, principalHash: who.principalHash, requestKey: input.requestKey } } });
  if (replay) {
    if (replay.payloadDigest !== payloadDigest) throw conflict('Replacement execution request key identifies different terms.');
    return { created: false, ...(await claimView(tx,authorization,claim,who,(await currentClaim(tx,authorization.id))?.id)) };
  }
  const { reservation, progress } = await fencedClaim(tx,authorization,claim);
  if (input.claimSequence !== claim.sequence || input.leaseEventSequence !== reservation.eventSequence || input.executionSequence !== progress.executionSequence
    || !['RESERVED','STARTED'].includes(reservation.state)) throw conflict('Replacement execution lease/event fence is stale or expired.');
  const terms = await approvedTerms(tx,authorization);
  if (terms.requirementsDigest !== claim.requirementsDigest || terms.quantity !== claim.quantity) throw conflict('Replacement original requirements changed.');
  const counts = { producedQuantity: progress.producedQuantity, shippedQuantity: progress.shippedQuantity, deliveredQuantity: progress.deliveredQuantity };
  if (input.kind === 'START') {
    if (progress.state !== 'NOT_STARTED') throw conflict('Replacement START is already recorded.');
  } else {
    if (progress.state === 'NOT_STARTED') throw conflict('Replacement evidence requires a recorded START.');
    const field = input.kind === 'PRODUCED' ? 'producedQuantity' : input.kind === 'SHIPPED' ? 'shippedQuantity' : 'deliveredQuantity';
    if (input.quantity <= counts[field]) throw conflict('Replacement cumulative quantity must strictly increase.');
    counts[field] = input.quantity;
    if (counts.producedQuantity > claim.quantity || counts.shippedQuantity > counts.producedQuantity || counts.deliveredQuantity > counts.shippedQuantity) throw conflict('Replacement cumulative quantity exceeds its approved or preceding-phase quantity.');
  }
  await authorizeProductionOperator(tx, operator);
  const event = await tx.reprintExecutionEvent.create({ data: { claimId: claim.id, ...who, requestKey: input.requestKey, payloadDigest,
    sequence: input.executionSequence + 1, leaseEventSequence: input.leaseEventSequence, kind: input.kind, ...counts, evidenceReference: input.evidenceReference } });
  return { created: true, ...(await claimView(tx,authorization,{ ...claim, executionEvents: [...claim.executionEvents,event] },who,claim.id)) };
}
export async function closeReprintUnstarted(tx: Prisma.TransactionClient, operator: ProductionOperator, rawId: unknown, raw: unknown) {
  administrator(operator); const input = reprintClosureSchema.parse(raw);
  const { authorization, who } = await lockAuthorization(tx,operator,rawId);
  const payloadDigest = digest({ origin: 'REPRINT_CLOSURE_V1', authorizationId: authorization.id, ...who, ...input });
  const prior = await tx.reprintClosure.findUnique({ where: { authorizationId: authorization.id } });
  if (prior) {
    if (prior.principalHash !== who.principalHash || prior.requestKey !== input.requestKey || prior.payloadDigest !== payloadDigest) throw conflict('Replacement closure already identifies different reviewed terms.');
    return { created: false, authorization: summary(authorization,null,prior) };
  }
  const claim = await currentClaim(tx,authorization.id);
  if ((claim?.sequence ?? 0) !== input.claimSequence || (claim?.events[0]?.sequence ?? 0) !== input.leaseEventSequence
    || claim?.executionEvents.length || await completedAt(tx,authorization.id)) throw conflict('Replacement closure requires fresh fences and reconciled unstarted evidence.');
  await authorizeProductionOperator(tx, operator);
  const closure = await tx.reprintClosure.create({ data: { authorizationId: authorization.id, actorId: who.actorId!, principalHash: who.principalHash,
    payloadDigest, requestKey: input.requestKey, claimSequence: input.claimSequence, leaseEventSequence: input.leaseEventSequence,
    executionSequence: 0, reason: input.reason, evidenceReference: input.evidenceReference } });
  return { created: true, authorization: summary(authorization,null,closure) };
}

/** Exact retained artifact transport reuses the original sold identity; it never authorizes a run. */
export async function requireReprintArtifact(tx: Prisma.TransactionClient, operator: ProductionOperator, rawId: unknown) {
  const { authorization } = await lockAuthorization(tx,operator,rawId);
  const terms = await approvedTerms(tx,authorization);
  const artifact = await requireProductionArtifact(tx,terms.jobId,terms.itemId);
  return { ...artifact, ...terms };
}
