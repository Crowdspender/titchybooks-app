import { createHash } from 'node:crypto';
import { NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { clientIp, consumeRateLimit } from '@/lib/rate-limit';
import { pdfErrorResponse, privatePdfHeaders } from '@/lib/pdf/download';
import { artifactFilename } from '@/lib/pdf/artifacts';
import { PdfTransferError, preparePdfTransfer, type PdfTransferOutcome } from '@/lib/pdf/transport';
import { findPurchasedEdition, requirePurchasedArtifact } from './purchases';
import { MAX_PUBLICATION_PDF_BYTES } from './retained-storage';
import { CORRELATION_HEADER, currentCorrelationId, marketplaceDiagnostic, newCorrelationId } from './diagnostics';

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
type AuditOutcome = PdfTransferOutcome | 'DENIED' | 'RATE_LIMITED';
export const PURCHASE_DOWNLOAD_LIMITS = { user: 60, entitlement: 12, ip: 120, windowMs: 60_000 };

function sameOrigin(request: Request) {
  const site = request.headers.get('sec-fetch-site');
  if (site && site !== 'same-origin' && site !== 'none') return false;
  const target = new URL(request.url).origin;
  for (const header of ['origin', 'referer']) {
    const value = request.headers.get(header);
    if (value) { try { if (new URL(value).origin !== target) return false; } catch { return false; } }
  }
  return true;
}

/** Buyer-only access: no author/admin fallback, permanent URLs, or sales gate.
 * Storage operations occur outside transactions; every released chunk rechecks
 * current access. Already transferred bytes cannot be recalled. */
export async function purchasedPdfResponse(request: Request, id: string, actorId: string | null, method: 'GET' | 'HEAD') {
  let auditId: string | undefined;
  let retryAfter = 0;
  let transportAuthorized = false;
  const observe = async (outcome: AuditOutcome) => {
    if (!auditId) throw new Error('Download request audit is unavailable');
    await prisma.purchasedDownloadEvent.createMany({ data: [{ requestId: auditId, outcome }], skipDuplicates: true });
  };
  try {
    const query = new URL(request.url).searchParams;
    const kind = query.get('kind');
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(id) || (kind !== 'print' && kind !== 'reading') ||
        [...query.keys()].some(key => key !== 'kind') || query.getAll('kind').length !== 1) {
      throw new PdfTransferError(400, 'Specify one file: ?kind=print or ?kind=reading.');
    }
    const actor = actorId ? await prisma.user.findUnique({ where: { id: actorId }, select: { id: true } }) : null;
    // Log denied guesses without associating another buyer's entitlement/artifact.
    const row = actor ? await findPurchasedEdition(actor.id, id) : null;
    const artifact = row ? kind === 'print' ? row.printArtifact : row.readingArtifact : null;
    const ipHash = hash(clientIp(request).slice(0, 256));
    const audit = await prisma.purchasedDownloadRequest.create({ data: { actorId: actor?.id ?? null,
      requestedEntitlementId: id, entitlementId: row?.id ?? null, artifactId: artifact?.id ?? null,
      kind: kind === 'print' ? 'PRINT' : 'READING', method, ipHash } });
    auditId = audit.id;
    const ipWindow = await consumeRateLimit(`purchase-download:ip:${ipHash}`,
      { limit: PURCHASE_DOWNLOAD_LIMITS.ip, windowMs: PURCHASE_DOWNLOAD_LIMITS.windowMs });
    if (!ipWindow.allowed) retryAfter = Math.max(Math.ceil(ipWindow.retryAfterMs / 1000), 1);
    if (retryAfter) { await observe('RATE_LIMITED'); throw new PdfTransferError(429, 'Too many PDF requests. Please retry shortly.'); }
    if (!actor) throw new PdfTransferError(401, 'Sign in to request purchased PDFs.');
    if (!sameOrigin(request)) throw new PdfTransferError(403, 'Use a same-origin link from your Purchases page.');
    const windows = await Promise.all([
      consumeRateLimit(`purchase-download:user:${actor.id}`, { limit: PURCHASE_DOWNLOAD_LIMITS.user, windowMs: PURCHASE_DOWNLOAD_LIMITS.windowMs }),
      consumeRateLimit(`purchase-download:entitlement:${actor.id}:${hash(id)}`, { limit: PURCHASE_DOWNLOAD_LIMITS.entitlement, windowMs: PURCHASE_DOWNLOAD_LIMITS.windowMs }),
    ]);
    for (const window of windows) if (!window.allowed) retryAfter = Math.max(retryAfter, Math.ceil(window.retryAfterMs / 1000), 1);
    if (retryAfter) { await observe('RATE_LIMITED'); throw new PdfTransferError(429, 'Too many PDF requests. Please retry shortly.'); }
    if (!row) throw new PdfTransferError(404, 'This purchase could not be found.');
    const authorized = requirePurchasedArtifact(row, actor.id, kind);
    transportAuthorized = true;
    const recheck = async () => {
      const current = await findPurchasedEdition(actor.id, id);
      if (!current) throw new PdfTransferError(404, 'This purchase could not be found.');
      const fresh = requirePurchasedArtifact(current, actor.id, kind);
      if (fresh.artifact.id !== authorized.artifact.id || fresh.artifact.storageKey !== authorized.artifact.storageKey ||
          fresh.artifact.storageVersionId !== authorized.artifact.storageVersionId || fresh.artifact.sha256 !== authorized.artifact.sha256 ||
          fresh.artifact.byteLength !== authorized.artifact.byteLength) throw new PdfTransferError(409, 'The purchased file identity needs review.');
    };
    const transfer = await preparePdfTransfer(request, authorized.artifact.storageKey, {
      method, descriptor: { bytes: authorized.artifact.byteLength, sha256: authorized.artifact.sha256 },
      retained: { storageVersionId: authorized.artifact.storageVersionId, maxBytes: MAX_PUBLICATION_PDF_BYTES },
      recheck, recheckEachChunk: true, outcome: observe,
    });
    return new NextResponse(transfer.body, { headers: { ...privatePdfHeaders, 'Content-Type': 'application/pdf',
      'Content-Length': String(transfer.size), 'Content-Disposition': `attachment; filename="${artifactFilename(kind, authorized.view.title)}"` } });
  } catch (cause) {
    const status = cause instanceof PdfTransferError ? cause.status : 503;
    // The durable audit row id is the natural correlation anchor: it ties this
    // log line to the recorded request without exposing the buyer.
    const correlationId = auditId ?? currentCorrelationId() ?? newCorrelationId();
    if (auditId) {
      try { await observe(request.signal.aborted ? 'CANCELED' : status === 429 ? 'RATE_LIMITED' : status < 500 && (status !== 404 || !transportAuthorized) ? 'DENIED' : 'FAILED'); }
      catch (auditError) {
        marketplaceDiagnostic({
          event: 'purchased-download-audit-unavailable',
          severity: 'error',
          correlationId,
          responder: 'storage-oncall',
          recovery: 'The durable download audit row could not be written. Access was already refused or failed; never treat a missing audit row as a completed transfer.',
          context: { entitlementId: id, failure: auditError },
        });
      }
    }
    if (!(cause instanceof PdfTransferError)) {
      marketplaceDiagnostic({
        event: 'purchased-download-unavailable',
        severity: 'error',
        correlationId,
        responder: 'storage-oncall',
        recovery: 'Verify the retained object bytes and version id before concluding anything is wrong with the edition. An AI generation outage does not make an already-qualified stored PDF unsellable: qualification is sealed and its retained bytes do not depend on the AI queue.',
        context: { entitlementId: id, status, failure: cause },
      });
    }
    const response = pdfErrorResponse(request, status, cause instanceof PdfTransferError ? cause.message : 'The PDF request could not be started. Please retry.');
    response.headers.set(CORRELATION_HEADER, correlationId);
    if (retryAfter) response.headers.set('Retry-After', String(retryAfter));
    // HEAD errors remain metadata-only too, even for native browser Accept headers.
    return method === 'HEAD' ? new NextResponse(null, { status: response.status, headers: response.headers }) : response;
  }
}
