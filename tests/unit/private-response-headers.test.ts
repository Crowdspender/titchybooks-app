import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Private GET responses must state their cache policy explicitly.
 *
 * Route handlers are not edge-cached by default, so this is not about a CDN
 * serving one customer another customer's book. It is about the two caches that
 * do act on an absent `Cache-Control`: the browser's heuristic cache and any
 * intermediary proxy in front of the deployment. A JSON body carrying a
 * customer's name, email, authored pages or an operator QA report must not be
 * eligible for either.
 *
 * The inventory guard below is the durable half: it fails when a new private GET
 * route is added without a no-store source, which is the regression that a
 * per-route behavioural test cannot catch.
 */

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  health: vi.fn(),
  aiQueueSignal: vi.fn(),
  aiJobs: vi.fn(),
  aiJob: vi.fn(),
  renderJobs: vi.fn(),
  drainRuns: vi.fn(),
  submission: vi.fn(),
}));

vi.mock('@/auth', () => ({ auth: mocks.auth }));
vi.mock('@/lib/prisma', () => ({
  prisma: {
    aiBookJob: { findMany: mocks.aiJobs, findUnique: mocks.aiJob },
    renderJob: { findMany: mocks.renderJobs },
    queueDrainRun: { findMany: mocks.drainRuns },
    submission: { findUnique: mocks.submission },
  },
}));
vi.mock('@/lib/queue-health', () => ({
  collectQueueHealth: mocks.health,
  aiQueueSignal: mocks.aiQueueSignal,
}));
vi.mock('@/lib/ai/covers', () => ({ restoreCoverArt: () => null }));

import { PRIVATE_RESPONSE_HEADERS } from '@/lib/constants';
import { GET as adminQueueGET } from '@/app/api/admin/queue/route';
import { GET as aiBookGET } from '@/app/api/ai/books/[id]/route';

const ADMIN = { user: { id: 'admin1', role: 'ADMIN' } };
const CUSTOMER = { user: { id: 'u1', role: 'CUSTOMER' } };

function aiBookJob(overrides: Record<string, unknown> = {}) {
  return {
    id: 'job1',
    userId: 'u1',
    submissionId: 'sub1',
    status: 'COMPLETED',
    stage: 'DONE',
    stageOutput: { qaReport: { verdict: 'PASS' } },
    repairCount: 0,
    errorMessage: null,
    failureCount: 0,
    maxAttempts: 3,
    maxRepairs: 2,
    createdAt: new Date('2026-01-01T00:00:00Z'),
    updatedAt: new Date('2026-01-01T00:01:00Z'),
    deadlineAt: null,
    ...overrides,
  };
}

function expectPrivate(response: Response) {
  expect(response.headers.get('cache-control')).toBe('private, no-store');
  expect(response.headers.get('vary')).toBe('Cookie');
  expect(response.headers.get('x-content-type-options')).toBe('nosniff');
}

beforeEach(() => {
  mocks.auth.mockReset().mockResolvedValue(CUSTOMER);
  mocks.health.mockReset().mockResolvedValue({ healthy: true, queues: [] });
  mocks.aiQueueSignal.mockReset().mockResolvedValue({ depth: 0 });
  mocks.aiJobs.mockReset().mockResolvedValue([]);
  mocks.renderJobs.mockReset().mockResolvedValue([]);
  mocks.drainRuns.mockReset().mockResolvedValue([]);
  mocks.aiJob.mockReset().mockResolvedValue(null);
  mocks.submission.mockReset().mockResolvedValue(null);
});

describe('PRIVATE_RESPONSE_HEADERS', () => {
  it('forbids storage and keys shared caches on the session cookie', () => {
    expect(PRIVATE_RESPONSE_HEADERS).toEqual({
      'Cache-Control': 'private, no-store',
      Vary: 'Cookie',
      'X-Content-Type-Options': 'nosniff',
    });
  });
});

describe('GET /api/admin/queue', () => {
  // This response carries the names and email addresses of the customers whose
  // jobs failed, so it is the strongest reason the header exists at all.
  it('marks the operator PII response private', async () => {
    mocks.auth.mockResolvedValue(ADMIN);
    const response = await adminQueueGET();
    expect(response.status).toBe(200);
    expectPrivate(response);
  });

  it('marks the refusal private too, so a denial is not cached either', async () => {
    mocks.auth.mockResolvedValue(CUSTOMER);
    const response = await adminQueueGET();
    expect(response.status).toBe(403);
    expectPrivate(response);
  });
});

describe('GET /api/ai/books/[id]', () => {
  const context = { params: Promise.resolve({ id: 'job1' }) };

  it('marks the polled success response private', async () => {
    mocks.aiJob.mockResolvedValue(aiBookJob());
    const response = await aiBookGET(new Request('http://localhost/api/ai/books/job1'), context);
    expect(response.status).toBe(200);
    expectPrivate(response);
  });

  it('marks the response private on the path that exposes the operator QA report', async () => {
    mocks.auth.mockResolvedValue(ADMIN);
    mocks.aiJob.mockResolvedValue(aiBookJob({ userId: 'someone-else' }));
    const response = await aiBookGET(new Request('http://localhost/api/ai/books/job1'), context);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ qaReport: { verdict: 'PASS' } });
    expectPrivate(response);
  });

  it.each([
    ['unauthenticated', null, null, 401],
    ['missing job', CUSTOMER, null, 404],
    ['another customer', CUSTOMER, aiBookJob({ userId: 'u2' }), 403],
  ])('marks the %s refusal private', async (_label, session, job, status) => {
    mocks.auth.mockResolvedValue(session);
    mocks.aiJob.mockResolvedValue(job);
    const response = await aiBookGET(new Request('http://localhost/api/ai/books/job1'), context);
    expect(response.status).toBe(status);
    expectPrivate(response);
  });
});

describe('private GET route inventory', () => {
  const API_ROOT = join(process.cwd(), 'src', 'app', 'api');

  /**
   * GET routes that are deliberately public: every row is either an anonymous
   * read or an opt-in public directory, so a shared cache may hold them.
   * Adding a name here is a deliberate decision to publish a response.
   */
  const PUBLIC_GET_ROUTES = new Set([
    'pricing/public/route.ts',
    'templates/public/route.ts',
    'vault/route.ts',
  ]);

  /**
   * Sources that apply an explicit no-store policy, directly or through a
   * helper that owns the response. Helper names are listed because the header
   * is applied inside the helper, not in the route file.
   */
  const NO_STORE_SOURCES = [
    'PRIVATE_RESPONSE_HEADERS',
    'MARKETPLACE_PRIVATE_HEADERS',
    // The account security console owns its response inside security-http.ts,
    // which applies `private, no-store, max-age=0` to every success and refusal.
    'SECURITY_PRIVATE_HEADERS',
    'securityJson',
    'securityError',
    'privatePdfHeaders',
    'no-store',
    'marketplaceJson',
    'marketplaceError',
    'submissionPdfResponse',
    'pdfErrorResponse',
    'productionPdfResponse',
    'productionManifestResponse',
    'adminProductionOverviewResponse',
    'productionItemResponse',
    'reprintResponse',
  ];

  function routeFiles(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) return routeFiles(full);
      return entry.name === 'route.ts' ? [full] : [];
    });
  }

  it('finds GET routes to check', () => {
    expect(routeFiles(API_ROOT).length).toBeGreaterThan(0);
  });

  it('gives every non-public GET route an explicit no-store source', () => {
    const offenders: string[] = [];
    const checked: string[] = [];

    for (const file of routeFiles(API_ROOT)) {
      const source = readFileSync(file, 'utf8');
      if (!/export\s+async\s+function\s+GET\b/.test(source)) continue;

      const route = relative(API_ROOT, file).split(sep).join('/');
      if (PUBLIC_GET_ROUTES.has(route)) continue;

      checked.push(route);
      if (!NO_STORE_SOURCES.some(name => source.includes(name))) offenders.push(route);
    }

    expect(checked.length).toBeGreaterThan(30);
    expect(offenders).toEqual([]);
  });

  it('keeps the public allowlist honest by asserting each entry still exists', () => {
    const present = new Set(routeFiles(API_ROOT).map(file => relative(API_ROOT, file).split(sep).join('/')));
    for (const route of PUBLIC_GET_ROUTES) {
      expect(present.has(route), `${route} is allowlisted but no longer exists`).toBe(true);
    }
  });
});
