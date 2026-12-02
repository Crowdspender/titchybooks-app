import { createHash } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/prisma';
import { SubmissionError } from '@/lib/editor/submission-store';
import { consumeRateLimit } from '@/lib/rate-limit';
import { marketplaceActor, marketplaceError, marketplaceJson } from './http';
import { authorizeProductionManifestRequest } from './production-auth';
export { authorizeProductionManifestRequest, authorizeProductionArtifactRequest } from './production-auth';
import { adminProductionJobs, adminProductionManifest, adminProductionOverview, listProductionJobs, readProductionManifest } from './production';
import { pricingIdentity } from './pricing/schema';

function queryParameters(request: Request) {
  const parameters = new URL(request.url).searchParams;
  const values: Record<string, string> = {};
  for (const [key, value] of parameters) {
    if (!['cursor', 'limit', 'jobId'].includes(key)) throw new SubmissionError(400, 'Unknown production query parameter.');
    if (Object.hasOwn(values, key)) throw new SubmissionError(400, 'Duplicate production query parameter.');
    values[key] = value;
  }
  return values;
}

export async function productionManifestResponse(request: Request, id?: string) {
  try {
    authorizeProductionManifestRequest(request);
    const query = queryParameters(request);
    const principal = createHash('sha256').update(request.headers.get('authorization') ?? '').digest('hex');
    const rate = await consumeRateLimit(`marketplace:production:manifest-read:${principal}`, { limit: 120, windowMs: 60_000 });
    if (!rate.allowed) throw new SubmissionError(429, 'Too many production requests. Please try again shortly.');
    if (id !== undefined && Object.keys(query).length) throw new SubmissionError(400, 'Manifest detail does not accept query parameters.');
    const result = await prisma.$transaction(async tx => id === undefined ? listProductionJobs(tx, query) : readProductionManifest(tx, id),
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
    return marketplaceJson(result);
  } catch (error) { return marketplaceError(error); }
}

/** Session-backed operators use the same gated manifest service, with current
 * administrator authority rechecked inside the consistent read transaction. */
export async function adminProductionOverviewResponse(request: Request) {
  try {
    if (request.method !== 'GET') throw new SubmissionError(405, 'Production overview is read-only.');
    const actor = await marketplaceActor(true);
    const query = queryParameters(request);
    if (query.jobId !== undefined) {
      pricingIdentity.parse(query.jobId);
      if (query.cursor !== undefined) throw new SubmissionError(400, 'Exact job review does not accept a cursor.');
    }
    const rate = await consumeRateLimit(`marketplace:production:overview:${actor.id}`, { limit: 60, windowMs: 60_000 });
    if (!rate.allowed) throw new SubmissionError(429, 'Too many production requests. Please try again shortly.');
    const result = await prisma.$transaction(tx => adminProductionOverview(tx, actor.id, query),
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
    await marketplaceActor(true);
    return marketplaceJson(result);
  } catch (error) { return marketplaceError(error); }
}
export async function adminProductionManifestResponse(request: Request) {
  try {
    const actor = await marketplaceActor(true);
    const { jobId, ...query } = queryParameters(request);
    if (jobId !== undefined && Object.keys(query).length) throw new SubmissionError(400, 'Manifest detail does not accept query parameters.');
    if (jobId !== undefined) pricingIdentity.parse(jobId);
    const result = await prisma.$transaction(async tx => jobId === undefined ? adminProductionJobs(tx, actor.id, query)
      : adminProductionManifest(tx, actor.id, jobId), { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
    return marketplaceJson(result);
  } catch (error) { return marketplaceError(error); }
}
