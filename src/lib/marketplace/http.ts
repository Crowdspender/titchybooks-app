import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { auth } from '@/auth';
import { prisma } from '@/lib/prisma';
import { SubmissionError } from '@/lib/editor/submission-store';
import { consumeRateLimit } from '@/lib/rate-limit';
import { MarketplaceAdminRequired } from './control';
import { MarketplaceUnavailable, requireMarketplaceCapability } from './readiness';
import { PublicationStorageError } from './retained-storage';
import { BasketSelectionError } from './basket';
import { MarketplacePricingError } from './pricing/money';
import { BuyerEmailUnverifiedError } from '@/lib/auth/email-verification';
import { CORRELATION_HEADER, correlationIdFromRequest, marketplaceDiagnostic, type DiagnosticSeverity, type ResponderRole } from './diagnostics';

export const MARKETPLACE_PRIVATE_HEADERS = { 'Cache-Control': 'private, no-store, max-age=0', 'X-Content-Type-Options': 'nosniff' };
export function marketplaceJson(body: unknown, status = 200) {
  return Response.json(body, { status, headers: MARKETPLACE_PRIVATE_HEADERS });
}

/**
 * Identifiers and counts only. Request bodies and provider payloads are never
 * accepted here: `marketplaceDiagnostic` redacts what it is given, but the
 * safest field is the one that was never passed.
 */
export interface MarketplaceErrorContext {
  request?: Request | null;
  correlationId?: string;
  operation?: string;
  ids?: Record<string, string | number | boolean | null | undefined>;
}

/**
 * Severity is chosen per failure, not derived from the status: a closed
 * marketplace gate answers 503 deliberately and is not an incident.
 */
const UNEXPECTED_RECOVERY = 'Correlate by X-Correlation-Id. Re-read canonical payment state before any retry; never create a replacement session to clear a failure.';
const STORAGE_RECOVERY = 'Verify the retained object bytes and version id. A read failure is not proof the edition is unsellable.';

export function marketplaceError(error: unknown, context: MarketplaceErrorContext = {}) {
  const correlationId = context.correlationId ?? correlationIdFromRequest(context.request);
  // The correlation id is returned so a customer report can be tied to the
  // server-side record without exposing anything about the customer.
  const fail = (body: unknown, status: number) =>
    Response.json(body, { status, headers: { ...MARKETPLACE_PRIVATE_HEADERS, [CORRELATION_HEADER]: correlationId } });
  const diagnose = (
    severity: DiagnosticSeverity,
    status: number,
    options: { responder?: ResponderRole; code?: string; recovery?: string } = {},
  ) =>
    marketplaceDiagnostic({
      event: 'marketplace-request-failed',
      severity,
      correlationId,
      ...(options.responder ? { responder: options.responder } : {}),
      ...(options.recovery ? { recovery: options.recovery } : {}),
      context: {
        status,
        ...(options.code ? { code: options.code } : {}),
        ...(context.operation ? { operation: context.operation } : {}),
        ...(context.ids ?? {}),
        failure: error,
      },
    });
  // Authentication, authorization and throttling are worth correlating but are
  // expected operational states, not incidents.
  const clientSeverity = (status: number): DiagnosticSeverity =>
    status === 401 || status === 403 || status === 429 ? 'warn' : 'info';

  if (error instanceof MarketplacePricingError) {
    const status = error.code === 'PROFITABILITY_LIMIT' ? 409 : error.code === 'MANUAL_QUOTE_REQUIRED' ? 422 : 400;
    diagnose('info', status, { code: error.code });
    return fail({ error: error.message, code: error.code }, status);
  }
  if (error instanceof BasketSelectionError) {
    diagnose('info', 400);
    return fail({ error: error.message }, 400);
  }
  if (error instanceof PublicationStorageError) {
    diagnose('error', error.status, { responder: 'storage-oncall', recovery: STORAGE_RECOVERY });
    return fail({ error: error.message }, error.status);
  }
  if (error instanceof SubmissionError || error instanceof MarketplaceAdminRequired || error instanceof MarketplaceUnavailable) {
    diagnose(clientSeverity(error.status), error.status);
    return fail({ error: error.message }, error.status);
  }
  // Verified-email admission. This is an expected, self-service state: the buyer
  // can resolve it without an operator, so it is never an incident.
  if (error instanceof BuyerEmailUnverifiedError) {
    diagnose('warn', error.status, { code: error.code });
    return fail({ error: error.message, code: error.code, verificationPath: '/dashboard/security' }, error.status);
  }
  if (error instanceof z.ZodError || error instanceof SyntaxError) {
    diagnose('info', 400);
    return fail({ error: 'Invalid marketplace request' }, 400);
  }
  if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
    diagnose('info', 409, { code: 'P2002' });
    return fail({ error: 'This record already exists. Reload before trying again.' }, 409);
  }
  diagnose('error', 500, { responder: 'commerce-oncall', recovery: UNEXPECTED_RECOVERY });
  return fail({ error: 'This operation could not be completed. Please retry.' }, 500);
}
export async function marketplaceActor(admin = false) {
  const session = await auth();
  if (!session?.user?.id) throw new SubmissionError(401, 'Sign in to continue');
  const actor = await prisma.user.findUnique({ where: { id: session.user.id }, select: { id: true, role: true } });
  if (!actor) throw new SubmissionError(401, 'Sign in to continue');
  if (admin && actor.role !== 'ADMIN') throw new MarketplaceAdminRequired();
  const rate = await consumeRateLimit(`marketplace:mutation:${actor.id}`, { limit: 60, windowMs: 60_000 });
  if (!rate.allowed) throw new SubmissionError(429, 'Too many requests. Please try again shortly.');
  return actor;
}
export async function requireListings(tx: Prisma.TransactionClient) {
  const controls = await tx.marketplaceControl.findUnique({ where: { id: 'marketplace' } });
  requireMarketplaceCapability('listings', controls, { commercialConfigurationApproved: false, storageRetentionVerified: false });
}
export async function boundedRequestBytes(request: Request, maxBytes: number) {
  const length = request.headers.get('content-length');
  if (length && (!/^\d+$/.test(length) || Number(length) > maxBytes)) throw new SubmissionError(413, 'Request is too large');
  if (!request.body) throw new SubmissionError(400, 'Request body is required');
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = []; let size = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new SubmissionError(413, 'Request is too large');
      }
      chunks.push(next.value);
    }
  } finally { reader.releaseLock(); }
  return Buffer.concat(chunks);
}
export async function marketplaceBody(request: Request) {
  return JSON.parse((await boundedRequestBytes(request, 64 * 1024)).toString('utf8')) as unknown;
}
