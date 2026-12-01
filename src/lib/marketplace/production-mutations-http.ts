import { createHash } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/prisma';
import { SubmissionError } from '@/lib/editor/submission-store';
import { consumeRateLimit } from '@/lib/rate-limit';
import { boundedRequestBytes, marketplaceActor, marketplaceError, marketplaceJson } from './http';
import { authorizeProductionReservationRequest, requireProductionOrigin } from './production-auth';
import { pricingIdentity } from './pricing/schema';
import { prepareProductionReservation, readProductionClaim, reserveProductionItem, updateProductionLease, recordProductionExecution,
  productionClaimSchema, productionLeaseActionSchema, productionExecutionActionSchema, productionRecoveryActionSchema,
  recoverStartedProduction, type ProductionOperator } from './production-leases';

export type ProductionItemParams = { id: string; itemId: string; claimId?: string };
type Operation = 'reservation' | 'history' | 'lease' | 'execution' | 'recovery';
export const PRODUCTION_BODY_LIMIT = 8 * 1024;

/** Thin, bounded evidence adapters. Each service reacquires locks and revalidates
 * authority/holds inside READ COMMITTED; no provider or hardware work is invoked. */
export async function productionItemResponse(request: Request, params: ProductionItemParams, operation: Operation, admin = false) {
  let response: Response;
  try {
    if (operation === 'recovery' && !admin) throw new SubmissionError(403, 'Started-run recovery requires an administrator.');
    const mutation = request.method === 'POST';
    if (!(operation === 'reservation' ? ['GET', 'HEAD', 'POST'] : operation === 'history' ? ['GET', 'HEAD'] : ['POST']).includes(request.method)) {
      throw new SubmissionError(405, 'Production method is not supported.');
    }
    let operator: ProductionOperator;
    if (admin) {
      requireProductionOrigin(request, mutation);
      const actor = await marketplaceActor(true);
      operator = { kind: 'ADMIN', actorId: actor.id };
    } else operator = { kind: 'INTEGRATION', credential: authorizeProductionReservationRequest(request) };
    const id = pricingIdentity.parse(params.id), itemId = pricingIdentity.parse(params.itemId);
    const claimId = operation === 'reservation' ? undefined : pricingIdentity.parse(params.claimId);
    if (operation === 'reservation' && params.claimId !== undefined) throw new SubmissionError(400, 'Unexpected claim identity.');
    const suffix = operation === 'reservation' ? 'reservation' : `claims/${claimId}${operation === 'history' ? '' : `/${operation}`}`;
    const path = admin ? '/api/admin/marketplace/production' : '/api/production/v1';
    const url = new URL(request.url);
    if (url.pathname !== `${path}/jobs/${id}/items/${itemId}/${suffix}`) throw new SubmissionError(403, 'Production route identity does not match.');
    if (url.search) throw new SubmissionError(400, 'Production item routes do not accept query parameters.');
    if (!mutation && request.body) throw new SubmissionError(400, 'Production reads do not accept a body.');
    const principal = createHash('sha256').update(operator.kind === 'ADMIN' ? `ADMIN:${operator.actorId}` : operator.credential).digest('hex');
    for (const [key, limit] of [[`marketplace:production:evidence:${principal}`, 60], [`marketplace:production:evidence:${principal}:${itemId}`, 30]] as const) {
      if (!(await consumeRateLimit(key, { limit, windowMs: 60_000 })).allowed) throw new SubmissionError(429, 'Too many production requests. Please try again shortly.');
    }
    let input: unknown;
    if (mutation) {
      if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get('content-type') ?? '') ||
        !['', 'identity'].includes(request.headers.get('content-encoding') ?? '')) throw new SubmissionError(415, 'Use an uncompressed JSON production request.');
      const raw = JSON.parse((await boundedRequestBytes(request, PRODUCTION_BODY_LIMIT)).toString('utf8')) as unknown;
      input = (operation === 'reservation' ? productionClaimSchema : operation === 'lease' ? productionLeaseActionSchema
              : operation === 'recovery' ? productionRecoveryActionSchema : productionExecutionActionSchema).parse(raw);
    }
    const result = await prisma.$transaction(async tx => {
      if (operation === 'reservation') return mutation ? reserveProductionItem(tx, operator, id, itemId, input) : prepareProductionReservation(tx, operator, id, itemId);
      if (operation === 'history') return readProductionClaim(tx, operator, id, itemId, claimId);
      if (operation === 'recovery') return recoverStartedProduction(tx, operator, id, itemId, claimId, input);
      return operation === 'lease' ? updateProductionLease(tx, operator, id, itemId, claimId, input) : recordProductionExecution(tx, operator, id, itemId, claimId, input);
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, timeout: 15_000 });
    response = marketplaceJson(result);
  } catch (error) { response = marketplaceError(error); }
  return request.method === 'HEAD' ? new Response(null, { status: response.status, headers: response.headers }) : response;
}
