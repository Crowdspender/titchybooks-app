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

export const MARKETPLACE_PRIVATE_HEADERS = { 'Cache-Control': 'private, no-store, max-age=0', 'X-Content-Type-Options': 'nosniff' };
export function marketplaceJson(body: unknown, status = 200) {
  return Response.json(body, { status, headers: MARKETPLACE_PRIVATE_HEADERS });
}
export function marketplaceError(error: unknown) {
  if (error instanceof MarketplacePricingError) return marketplaceJson({ error: error.message, code: error.code },
    error.code === 'PROFITABILITY_LIMIT' ? 409 : error.code === 'MANUAL_QUOTE_REQUIRED' ? 422 : 400);
  if (error instanceof BasketSelectionError) return marketplaceJson({ error: error.message }, 400);
  if (error instanceof SubmissionError || error instanceof MarketplaceAdminRequired || error instanceof MarketplaceUnavailable || error instanceof PublicationStorageError) {
    return marketplaceJson({ error: error.message }, error.status);
  }
  if (error instanceof z.ZodError || error instanceof SyntaxError) return marketplaceJson({ error: 'Invalid marketplace request' }, 400);
  if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
    return marketplaceJson({ error: 'This record already exists. Reload before trying again.' }, 409);
  }
  console.error('Marketplace operation failed', error instanceof Error ? error.name : 'UnknownError');
  return marketplaceJson({ error: 'This operation could not be completed. Please retry.' }, 500);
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
