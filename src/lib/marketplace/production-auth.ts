import { createHash, timingSafeEqual } from 'node:crypto';
import { SubmissionError } from '@/lib/editor/submission-store';
import { MarketplaceUnavailable, productionCredentialConfigured } from './readiness';

const identity = '[A-Za-z0-9_-]{1,160}';
const itemPath = `/api/production/v1/jobs/${identity}/items/${identity}`;
const reservationPath = new RegExp(`^${itemPath}/(?:reservation|claims/${identity}(?:/(?:lease|execution))?)$`);
const mutationPath = new RegExp(`^${itemPath}/(?:reservation|claims/${identity}/(?:lease|execution))$`);
const reprintBase = '/api/production/v1/reprints';
const reprintReadPath = new RegExp(`^${reprintBase}(?:/${identity}(?:/(?:reservation|artifact|history)|/claims/${identity}(?:/history)?)?)?$`);
const reprintMutationPath = new RegExp(`^${reprintBase}/${identity}/(?:reservation|claims/${identity}/(?:lease|execution))$`);

/** Browser provenance is checked even with a bearer. Session mutations require
 * usable same-origin evidence; stateless integration requests may omit it. */
export function requireProductionOrigin(request: Request, sessionMutation = false) {
  const site = request.headers.get('sec-fetch-site');
  if (site && !['same-origin', 'none'].includes(site)) throw new SubmissionError(403, 'Use a same-origin production request.');
  let source = false;
  for (const name of ['origin', 'referer']) {
    const value = request.headers.get(name);
    if (!value) continue;
    source = true;
    try {
      if (new URL(value).origin !== new URL(request.url).origin) throw new Error('Foreign origin');
    } catch { throw new SubmissionError(403, 'Use a same-origin production request.'); }
  }
  if (sessionMutation && !source) throw new SubmissionError(403, 'Administrator mutations require same-origin evidence.');
}

function authorizeScopedRequest(request: Request, scope: RegExp, methods: string[], env: Record<string, string | undefined>) {
  if (!methods.includes(request.method) || !scope.test(new URL(request.url).pathname)) {
    throw new SubmissionError(403, 'Production credential is not valid for this operation.');
  }
  if (!productionCredentialConfigured(env)) throw new MarketplaceUnavailable('production');
  const authorization = request.headers.get('authorization') ?? '';
  if (!/^Bearer [A-Za-z0-9_-]{32,512}$/.test(authorization)) throw new SubmissionError(401, 'Production authentication required.');
  const hash = (value: string) => createHash('sha256').update(value).digest();
  if (!timingSafeEqual(hash(authorization.slice(7)), hash(env.MARKETPLACE_PRODUCTION_SECRET!))) {
    throw new SubmissionError(401, 'Production authentication required.');
  }
  return authorization.slice(7);
}

export function authorizeProductionManifestRequest(request: Request, env: Record<string, string | undefined> = process.env) {
  authorizeScopedRequest(request, new RegExp(`^/api/production/v1/jobs(?:/${identity})?$`), ['GET', 'HEAD'], env);
}
export function authorizeProductionArtifactRequest(request: Request, env: Record<string, string | undefined> = process.env) {
  authorizeScopedRequest(request, new RegExp(`^${itemPath}/artifact$`), ['GET', 'HEAD'], env);
}
export function authorizeProductionReservationRequest(request: Request, env: Record<string, string | undefined> = process.env) {
  // Only reservation preparation/claim and the two fenced event adapters mutate.
  const scope = request.method === 'POST' ? mutationPath : reservationPath;
  const credential = authorizeScopedRequest(request, scope, ['GET', 'HEAD', 'POST'], env);
  if (request.method !== 'POST' && /\/(?:lease|execution)$/.test(new URL(request.url).pathname)) {
    throw new SubmissionError(403, 'Production event routes require POST.');
  }
  requireProductionOrigin(request);
  return credential;
}

/** Integration replacement authority is limited to existing approvals and original-principal work. */
export function authorizeReprintRequest(request: Request, env: Record<string, string | undefined> = process.env) {
  const credential = authorizeScopedRequest(request, request.method === 'POST' ? reprintMutationPath : reprintReadPath,
    ['GET', 'HEAD', 'POST'], env);
  requireProductionOrigin(request);
  return credential;
}
export function isAuthorizedReprintMutation(request: Request): boolean {
  if (request.method !== 'POST' || !reprintMutationPath.test(new URL(request.url).pathname)) return false;
  try { authorizeReprintRequest(request); return true; } catch { return false; }
}

/** Exact POST admission only. No database, session, or provider work. The handler
 * validates again; neither this check nor an evidence response dispatches work. */
export function isAuthorizedProductionMutation(request: Request): boolean {
  if (request.method !== 'POST' || !mutationPath.test(new URL(request.url).pathname)) return false;
  try { authorizeProductionReservationRequest(request); return true; } catch { return false; }
}
