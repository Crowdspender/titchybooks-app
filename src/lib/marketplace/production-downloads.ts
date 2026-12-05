import { createHash } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { NextResponse } from 'next/server';
import { z } from 'zod';
import { auth } from '@/auth';
import { prisma } from '@/lib/prisma';
import { marketplaceDiagnostic } from './diagnostics';
import { clientIp, consumeRateLimit } from '@/lib/rate-limit';
import { digest } from '@/lib/pricing/offer';
import { SubmissionError } from '@/lib/editor/submission-store';
import { pdfErrorResponse, privatePdfHeaders } from '@/lib/pdf/download';
import { PdfTransferError, preparePdfTransfer, type PdfTransferOutcome } from '@/lib/pdf/transport';
import { marketplaceActor } from './http';
import { MarketplaceAdminRequired } from './control';
import { MarketplaceUnavailable } from './readiness';
import { authorizeProductionArtifactRequest } from './production-http';
import { requireProductionArtifact } from './production';
import { authorizeReprintRequest } from './production-auth';
import { requireReprintArtifact } from './production-reprints';
import type { ProductionOperator } from './production-leases';
import { MAX_PUBLICATION_PDF_BYTES } from './retained-storage';

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
type Outcome = PdfTransferOutcome | 'DENIED' | 'RATE_LIMITED';
export const PRODUCTION_DOWNLOAD_LIMITS = { authority: 60, item: 12, ip: 120, windowMs: 60_000 };
const headers = { ...privatePdfHeaders, Vary: 'Authorization, Cookie, Accept',
  'X-Production-Purpose': 'REQUIREMENTS_ONLY', 'X-Production-Execution-Authorized': 'false' };
function sameOrigin(request: Request) {
  const site = request.headers.get('sec-fetch-site');
  if (site && site !== 'same-origin' && site !== 'none') return false;
  for (const name of ['origin', 'referer']) {
    const value = request.headers.get(name);
    if (value) { try { if (new URL(value).origin !== new URL(request.url).origin) return false; } catch { return false; } }
  }
  return true;
}
function failure(cause: unknown) {
  if (cause instanceof PdfTransferError || cause instanceof SubmissionError || cause instanceof MarketplaceAdminRequired || cause instanceof MarketplaceUnavailable) {
    return { status: cause.status, message: cause.message };
  }
  if (cause instanceof z.ZodError) return { status: 400, message: 'Invalid production file request.' };
  return { status: 503, message: 'The production PDF request could not be started. Please retry.' };
}

/** Artifact inspection, never print/reprint permission. Storage I/O runs outside
 * transactions; every released chunk checks current authority and eligible sold
 * requirements. Earlier bytes cannot be recalled. No source or latest-file lookup. */
export async function productionPdfResponse(request: Request, jobId: string, itemId: string, admin = false, reprintId?: string) {
  let actorId: string | undefined, auditId: string | undefined, auditAllowed = false, transportAuthorized = false;
  let retryAfter = 0;
  const authority = admin ? 'ADMIN' : 'INTEGRATION';
  const ipHash = hash(clientIp(request).slice(0, 256));
  const method = request.method === 'HEAD' ? 'HEAD' : 'GET';
  const auditData = () => ({ authority, actorId: actorId ?? null, requestedJobId: jobId, requestedItemId: itemId, method, ipHash,
    ...(reprintId ? { requestedReprintId: reprintId } : {}) });
  const observe = async (outcome: Outcome) => {
    if (!auditId) throw new Error('Production download audit is unavailable');
    await prisma.productionDownloadEvent.createMany({ data: [{ requestId: auditId, outcome }], skipDuplicates: true });
  };
  try {
    if (admin) {
      if (!['GET', 'HEAD'].includes(request.method)) throw new SubmissionError(403, 'Production file reads require GET or HEAD.');
      actorId = (await marketplaceActor(true)).id;
      if (!sameOrigin(request)) throw new SubmissionError(403, 'Use a same-origin administrator link.');
    } else if (reprintId) authorizeReprintRequest(request); else authorizeProductionArtifactRequest(request);
    const prefix = admin ? '/api/admin/marketplace/production' : '/api/production/v1';
    const pattern = reprintId ? `^${prefix}/reprints/([A-Za-z0-9_-]{1,160})/artifact$`
      : `^${prefix}/jobs/([A-Za-z0-9_-]{1,160})/items/([A-Za-z0-9_-]{1,160})/artifact$`;
    const match = new URL(request.url).pathname.match(new RegExp(pattern));
    if (!match || (reprintId ? match[1] !== reprintId : match[1] !== jobId || match[2] !== itemId)) throw new SubmissionError(400, 'Invalid production file identity.');
    auditAllowed = true;
    if (new URL(request.url).search) throw new SubmissionError(400, 'Production file reads do not accept query parameters.');
    if (request.headers.has('range')) throw new SubmissionError(416, 'Production files require a complete transfer; byte ranges are not supported.');
    const subject = actorId ?? 'integration';
    const requestLimits = await Promise.all([
      consumeRateLimit(`production-download:ip:${ipHash}`, { limit: PRODUCTION_DOWNLOAD_LIMITS.ip, windowMs: PRODUCTION_DOWNLOAD_LIMITS.windowMs }),
      consumeRateLimit(`production-download:authority:${subject}`, { limit: PRODUCTION_DOWNLOAD_LIMITS.authority, windowMs: PRODUCTION_DOWNLOAD_LIMITS.windowMs }),
    ]);
    for (const window of requestLimits) if (!window.allowed) retryAfter = Math.max(retryAfter, Math.ceil(window.retryAfterMs / 1000), 1);
    if (retryAfter) throw new SubmissionError(429, 'Too many production PDF requests. Please retry shortly.');
    if (reprintId) {
      const binding = await prisma.reprintAuthorization.findUnique({ where: { id: reprintId }, select: { itemId: true, item: { select: { jobId: true } } } });
      if (!binding) throw new SubmissionError(404,'Replacement authorization not found.');
      jobId = binding.item.jobId; itemId = binding.itemId;
    }
    const operator: ProductionOperator = admin ? { kind: 'ADMIN', actorId: actorId! }
      : { kind: 'INTEGRATION', credential: request.headers.get('authorization')?.slice(7) ?? '' };
    const readArtifact = (tx: Prisma.TransactionClient) => reprintId ? requireReprintArtifact(tx,operator,reprintId) : requireProductionArtifact(tx,jobId,itemId,actorId);
    const isolationLevel = reprintId ? Prisma.TransactionIsolationLevel.ReadCommitted : Prisma.TransactionIsolationLevel.RepeatableRead;
    const itemWindow = await consumeRateLimit(`production-download:item:${subject}:${hash(jobId + ':' + itemId)}`, { limit: PRODUCTION_DOWNLOAD_LIMITS.item, windowMs: PRODUCTION_DOWNLOAD_LIMITS.windowMs });
    if (!itemWindow.allowed) retryAfter = Math.max(retryAfter, Math.ceil(itemWindow.retryAfterMs / 1000), 1);
    if (retryAfter) throw new SubmissionError(429, 'Too many production PDF requests. Please retry shortly.');
    const prepared = await prisma.$transaction(async tx => {
      const authorized = await readArtifact(tx);
      const audit = await tx.productionDownloadRequest.create({ data: { ...auditData(), jobId: authorized.jobId,
        itemId: authorized.itemId, artifactId: authorized.artifact.id, ...(reprintId ? { reprintAuthorizationId: reprintId } : {}) } });
      return { authorized, audit };
    }, { isolationLevel });
    auditId = prepared.audit.id;
    transportAuthorized = true;
    const recheck = async () => {
      if (admin) {
        // Role checks alone cannot observe logout/session revocation. Revalidate
        // the original administrator session before every HEAD and streamed chunk.
        const session = await auth();
        if (session?.user?.id !== actorId) throw new SubmissionError(401, 'Sign in to continue');
      } else if (reprintId) authorizeReprintRequest(request); else authorizeProductionArtifactRequest(request);
      const fresh = await prisma.$transaction(readArtifact,{ isolationLevel });
      if (digest(fresh) !== digest(prepared.authorized)) throw new SubmissionError(409, 'The exact sold production file or remaining quantity needs review.');
    };
    const file = prepared.authorized.artifact;
    const transfer = await preparePdfTransfer(request, file.storageKey, {
      method, descriptor: { bytes: file.byteLength, sha256: file.sha256 },
      retained: { storageVersionId: file.storageVersionId, maxBytes: MAX_PUBLICATION_PDF_BYTES },
      recheck, recheckEachChunk: true, outcome: observe,
    });
    // HEAD observations, like server-byte observations, do not grant execution.
    if (method === 'HEAD') await recheck();
    return new NextResponse(transfer.body, { headers: { ...headers, ...(reprintId ? { 'X-Production-Purpose': 'DELIVERED_COPY_REPLACEMENT_ONLY' } : {}), 'Content-Type': 'application/pdf',
      'Content-Length': String(transfer.size), 'Content-Disposition': 'attachment; filename="titchybook-production-print.pdf"' } });
  } catch (cause) {
    const error = failure(cause);
    // A deliberately closed gate or a rejected request is an expected state, not
    // an incident; only an unclassified failure raises a responder.
    const expected = cause instanceof PdfTransferError || cause instanceof SubmissionError ||
      cause instanceof MarketplaceAdminRequired || cause instanceof MarketplaceUnavailable || cause instanceof z.ZodError;
    if (!expected) {
      marketplaceDiagnostic({
        event: 'production-download-unavailable',
        severity: 'error',
        correlationId: auditId,
        responder: 'storage-oncall',
        recovery: 'Verify the retained production artifact bytes and version id. A read failure is not proof the sold file is unavailable.',
        context: { jobId, itemId, authority, status: error.status, failure: cause },
      });
    }
    if (auditAllowed) {
      try {
        auditId ??= (await prisma.productionDownloadRequest.create({ data: { ...auditData(), jobId: null, itemId: null, artifactId: null } })).id;
        await observe(request.signal.aborted ? 'CANCELED' : error.status === 429 ? 'RATE_LIMITED'
          : error.status < 500 && !transportAuthorized ? 'DENIED' : 'FAILED');
      } catch (auditError) {
        marketplaceDiagnostic({
          event: 'production-download-audit-unavailable',
          severity: 'error',
          correlationId: auditId,
          responder: 'storage-oncall',
          recovery: 'The durable production download audit row could not be written. Never treat a missing audit row as a completed transfer.',
          context: { jobId, itemId, authority, failure: auditError },
        });
      }
    }
    const response = pdfErrorResponse(request, error.status, error.message);
    for (const [key, value] of Object.entries(headers)) response.headers.set(key, value);
    if (retryAfter) response.headers.set('Retry-After', String(retryAfter));
    return method === 'HEAD' ? new NextResponse(null, { status: response.status, headers: response.headers }) : response;
  }
}
