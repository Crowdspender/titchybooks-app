import { createHash } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/prisma';
import { SubmissionError } from '@/lib/editor/submission-store';
import { consumeRateLimit } from '@/lib/rate-limit';
import { boundedRequestBytes, marketplaceActor, marketplaceError, marketplaceJson } from './http';
import { authorizeReprintRequest, requireProductionOrigin } from './production-auth';
import type { ProductionOperator } from './production-leases';
import { PRODUCTION_BODY_LIMIT } from './production-mutations-http';
import { productionQueueQuerySchema } from './production';
import { productionPdfResponse } from './production-downloads';
import { authorizeReprint, closeReprintUnstarted, listReprints, prepareReprintAuthorization, prepareReprintClaim,
  readReprint, readReprintClaim, readReprintClaims, readReprintEvents, recordReprintExecution, recoverStartedReprint, reserveReprint, updateReprintLease,
  reprintAuthorizationSchema, reprintClosureSchema, reprintClaimSchema, reprintLeaseActionSchema,
  reprintExecutionActionSchema, reprintRecoveryActionSchema, reprintListQuerySchema, reprintEventQuerySchema } from './production-reprints';

const identity = '([A-Za-z0-9_-]{1,160})';
type Target = { operation: 'list' | 'authorization' | 'detail' | 'reservation' | 'history' | 'claims' | 'events' | 'lease' | 'execution' | 'recovery' | 'closure' | 'artifact';
  id?: string; claimId?: string; jobId?: string; itemId?: string };
function target(request: Request, admin: boolean): Target {
  const prefix = admin ? '/api/admin/marketplace/production/reprints' : '/api/production/v1/reprints';
  const path = new URL(request.url).pathname;
  if (path === prefix) return { operation: 'list' };
  const approval = path.match(new RegExp(`^${prefix}/jobs/${identity}/items/${identity}/authorization$`));
  if (admin && approval) return { operation: 'authorization', jobId: approval[1], itemId: approval[2] };
  const match = path.match(new RegExp(`^${prefix}/${identity}(?:/(reservation|closure|artifact|history)|/claims/${identity}(?:/(lease|execution|recovery|history))?)?$`));
  if (!match) throw new SubmissionError(404, 'Replacement route not found.');
  const operation = (match[4] === 'history' ? 'events' : match[2] === 'history' ? 'claims'
    : match[4] ?? (match[3] ? 'history' : match[2] ?? 'detail')) as Target['operation'];
  if (!admin && ['closure','recovery'].includes(operation)) throw new SubmissionError(403, 'Replacement review requires an administrator.');
  return { operation, id: match[1], claimId: match[3] };
}

/** Exact method/path admission even though the namespace uses a catch-all route. */
export async function reprintResponse(request: Request, admin = false) {
  let response: Response;
  try {
    const selected = target(request,admin), mutation = request.method === 'POST';
    const methods = ['authorization','reservation'].includes(selected.operation) ? ['GET','HEAD','POST']
      : ['list','detail','history','claims','events','artifact'].includes(selected.operation) ? ['GET','HEAD'] : ['POST'];
    if (!methods.includes(request.method)) throw new SubmissionError(405, 'Replacement method is not supported.');
    let operator: ProductionOperator;
    if (admin) {
      requireProductionOrigin(request,mutation); operator = { kind: 'ADMIN', actorId: (await marketplaceActor(true)).id };
    } else operator = { kind: 'INTEGRATION', credential: authorizeReprintRequest(request) };
    if (selected.operation === 'artifact') return productionPdfResponse(request,'reprint','reprint',admin,selected.id);
    const url = new URL(request.url);
    let input: unknown;
    if (['list','claims','events'].includes(selected.operation)) {
      const query: Record<string,string> = {};
      for (const [key,value] of url.searchParams) {
        if (Object.hasOwn(query,key)) throw new SubmissionError(400,'Duplicate replacement query parameter.');
        query[key] = value;
      }
      input = (selected.operation === 'list' ? reprintListQuerySchema : selected.operation === 'events'
        ? reprintEventQuerySchema : productionQueueQuerySchema).parse(query);
    } else if (url.search) throw new SubmissionError(400,'Replacement operations do not accept query parameters.');
    if (!mutation && request.body) throw new SubmissionError(400,'Replacement reads do not accept bodies.');
    const principal = createHash('sha256').update(operator.kind === 'ADMIN' ? `ADMIN:${operator.actorId}` : operator.credential).digest('hex');
    for (const [key,limit] of [[`marketplace:reprints:${principal}`,60], [`marketplace:reprints:${principal}:${selected.id ?? selected.itemId ?? 'list'}`,30]] as const) {
      if (!(await consumeRateLimit(key,{ limit,windowMs: 60000 })).allowed) throw new SubmissionError(429,'Too many replacement requests. Please retry shortly.');
    }
    if (mutation) {
      if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get('content-type') ?? '')
        || !['','identity'].includes(request.headers.get('content-encoding') ?? '')) throw new SubmissionError(415,'Use an uncompressed JSON replacement request.');
      const raw = JSON.parse((await boundedRequestBytes(request,PRODUCTION_BODY_LIMIT)).toString('utf8')) as unknown;
      const schema = selected.operation === 'authorization' ? reprintAuthorizationSchema : selected.operation === 'reservation' ? reprintClaimSchema
        : selected.operation === 'closure' ? reprintClosureSchema : selected.operation === 'lease' ? reprintLeaseActionSchema
        : selected.operation === 'recovery' ? reprintRecoveryActionSchema : reprintExecutionActionSchema;
      input = schema.parse(raw);
    }
    const result = await prisma.$transaction(async tx => {
      let value: unknown;
      if (selected.operation === 'list') value = await listReprints(tx,operator,input);
      else if (selected.operation === 'authorization') value = mutation ? await authorizeReprint(tx,operator,selected.jobId,selected.itemId,input)
        : await prepareReprintAuthorization(tx,operator,selected.jobId,selected.itemId);
      else if (selected.operation === 'detail') value = await readReprint(tx,operator,selected.id);
      else if (selected.operation === 'reservation') value = mutation ? await reserveReprint(tx,operator,selected.id,input) : await prepareReprintClaim(tx,operator,selected.id);
      else if (selected.operation === 'history') value = await readReprintClaim(tx,operator,selected.id,selected.claimId);
      else if (selected.operation === 'claims') value = await readReprintClaims(tx,operator,selected.id,input);
      else if (selected.operation === 'events') value = await readReprintEvents(tx,operator,selected.id,selected.claimId,input);
      else if (selected.operation === 'closure') value = await closeReprintUnstarted(tx,operator,selected.id,input);
      else if (selected.operation === 'recovery') value = await recoverStartedReprint(tx,operator,selected.id,selected.claimId,input);
      else if (selected.operation === 'lease') value = await updateReprintLease(tx,operator,selected.id,selected.claimId,input);
      else value = await recordReprintExecution(tx,operator,selected.id,selected.claimId,input);
      if (mutation) await tx.$executeRawUnsafe('SET CONSTRAINTS ALL IMMEDIATE');
      return value;
    }, { isolationLevel: selected.operation === 'list' ? Prisma.TransactionIsolationLevel.RepeatableRead : Prisma.TransactionIsolationLevel.ReadCommitted, timeout: 15000 });
    if (admin && !mutation) await marketplaceActor(true);
    response = marketplaceJson(result);
  } catch (error) { response = marketplaceError(error); }
  return request.method === 'HEAD' ? new Response(null,{ status: response.status, headers: response.headers }) : response;
}
