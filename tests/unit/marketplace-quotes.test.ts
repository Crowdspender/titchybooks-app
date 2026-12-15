import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MarketplaceListing, PricingProfileVersion, Prisma } from '@prisma/client';
import { listingMetadata, listingMetadataSchema } from '@/lib/marketplace/listings';
import { PERSONAL_USE_LICENSE } from '@/lib/marketplace/license';
import { pricingActivationEvidence } from '@/lib/marketplace/pricing/profiles';
import { projectContinuity } from '@/lib/marketplace/pricing/continuity';
import type { PricingSalesFormat, ScopedPricingDeclaration, ScopedPricingState } from '@/lib/marketplace/pricing/scopes';
import * as admission from '@/lib/marketplace/readiness-admission';
import { digest } from '@/lib/pricing/offer';
import { pricingInput, syntheticMarketplacePricing } from '../fixtures/marketplace-pricing';
import { checkoutInputDigest, normalizeCheckoutInput } from '@/lib/marketplace/checkout-input';
import { POST } from '@/app/api/marketplace/quotes/route';
import { GET } from '@/app/api/marketplace/quotes/[id]/route';
import { MarketplaceUnavailable } from '@/lib/marketplace/readiness';
import { MarketplacePricingError } from '@/lib/marketplace/pricing/money';
import { SubmissionError } from '@/lib/editor/submission-store';

const mocks = vi.hoisted(() => ({ auth: vi.fn(), user: vi.fn(), rate: vi.fn(), create: vi.fn(), read: vi.fn(), transaction: vi.fn() }));
vi.mock('@/auth', () => ({ auth: mocks.auth }));
vi.mock('@/lib/prisma', () => ({ prisma: { user: { findUnique: mocks.user }, $transaction: mocks.transaction } }));
vi.mock('@/lib/rate-limit', () => ({ consumeRateLimit: mocks.rate }));
vi.mock('@/lib/marketplace/checkout-quotes', () => ({ createCheckoutQuote: mocks.create, readCheckoutQuote: mocks.read }));
const physical = { listingId: 'listing', versionId: 'edition', format: 'PHYSICAL', quantity: 3 };
const digital = { ...physical, format: 'DIGITAL', quantity: 1 };
const address = { name: 'Zoë Reader', line1: '1 Test Lane', line2: null, city: 'London', region: null, postcode: ' sw1a 1aa ', country: 'gb' };
const input = () => ({ basket: { version: 1, lines: [physical, digital] }, billingCountry: ' gb ', shippingAddress: address, code: ' summer ' });
const request = (data: unknown = input()) => new Request('http://localhost/api/marketplace/quotes', { method: 'POST', body: JSON.stringify(data) });
const context = { params: Promise.resolve({ id: 'opaque-quote' }) };
beforeEach(() => {
  Object.values(mocks).forEach(mock => mock.mockReset());
  mocks.auth.mockResolvedValue({ user: { id: 'buyer', role: 'ADMIN' } });
  mocks.user.mockResolvedValue({ id: 'buyer', role: 'USER' });
  mocks.rate.mockResolvedValue({ allowed: true });
  mocks.transaction.mockImplementation(async work => work({}));
  mocks.create.mockResolvedValue({ id: 'opaque-quote', currency: 'GBP', chargePence: 1039 });
  mocks.read.mockResolvedValue({ id: 'opaque-quote' });
});
it('enforces tag length after canonical Unicode normalization', () => {
  const input = { versionId: 'edition', title: 'Title', description: '', categoryId: null, tags: [],
    physicalEnabled: true, digitalEnabled: false, coverMediaId: null, previewMediaId: null };
  expect(() => listingMetadataSchema.parse({ ...input, tags: ['\ufdfa'.repeat(3)] })).toThrow();
  expect(listingMetadataSchema.parse({ ...input, tags: ['Ａ'.repeat(40)] }).tags).toEqual(['a'.repeat(40)]);
});

it('normalizes UK facts, identifiers and duplicates before producing a buyer/origin-bound digest', () => {
  const normalized = normalizeCheckoutInput(input());
  expect(normalized).toMatchObject({ billingCountry: 'GB', code: 'SUMMER', shippingAddress: { postcode: 'SW1A1AA', country: 'GB', name: 'Zoë Reader' } });
  const reordered = normalizeCheckoutInput({ ...input(), basket: { version: 1, lines: [digital, { ...physical, quantity: 1 }, { ...physical, quantity: 2 }, digital] } });
  expect(reordered).toEqual(normalized);
  expect(checkoutInputDigest('buyer', normalized)).toBe(checkoutInputDigest('buyer', reordered));
  expect(checkoutInputDigest('another-buyer', normalized)).not.toBe(checkoutInputDigest('buyer', normalized));
  expect(checkoutInputDigest('buyer', { ...normalized, code: null })).not.toBe(checkoutInputDigest('buyer', normalized));
});
it.each(['buyerId', 'origin', 'chargePence', 'profileVersionId', 'evaluatedAt', 'hardLimitOverride', 'pricingDeclaration'])('rejects caller-supplied authority %s', name => {
  expect(() => normalizeCheckoutInput({ ...input(), [name]: 'forged' })).toThrow();
});
it('requires complete physical addresses, UK billing, and no address on digital-only baskets', () => {
  expect(() => normalizeCheckoutInput({ ...input(), shippingAddress: null })).toThrow('UK delivery');
  expect(() => normalizeCheckoutInput({ ...input(), billingCountry: 'US' })).toThrow('UK billing');
  expect(() => normalizeCheckoutInput({ ...input(), shippingAddress: { ...address, line1: '' } })).toThrow();
  expect(() => normalizeCheckoutInput({ ...input(), shippingAddress: { ...address, name: 'Hidden\nHeader' } })).toThrow();
  expect(() => normalizeCheckoutInput({ ...input(), shippingAddress: { ...address, name: '\ud800' } })).toThrow('valid Unicode');
  expect(() => normalizeCheckoutInput({ ...input(), shippingAddress: { ...address, line1: '\udc00' } })).toThrow('valid Unicode');
  expect(() => normalizeCheckoutInput({ ...input(), basket: { version: 1, lines: [] } })).toThrow('Add a book');
  const raw = { ...input(), basket: { version: 1, lines: [digital] } };
  expect(() => normalizeCheckoutInput(raw)).toThrow('Digital-only');
  expect(normalizeCheckoutInput({ ...raw, shippingAddress: null, code: '' }).code).toBeNull();
});
it.each(['post', 'get'])('authenticates %s using the current account before accessing quotes', async method => {
  mocks.auth.mockResolvedValue(null);
  const response = method === 'post' ? await POST(request()) : await GET(request(), context);
  expect(response.status).toBe(401); expect(response.headers.get('Cache-Control')).toContain('no-store');
  expect(mocks.transaction).not.toHaveBeenCalled();
});
it('uses only the session identity and private no-store responses', async () => {
  const response = await POST(request());
  expect(response.status).toBe(201); expect(response.headers.get('Cache-Control')).toContain('private, no-store');
  expect(mocks.create).toHaveBeenCalledWith({}, 'buyer', input());
  expect(await response.json()).toEqual({ quote: { id: 'opaque-quote', currency: 'GBP', chargePence: 1039 } });
  expect((await GET(request(), context)).status).toBe(200);
  expect(mocks.read).toHaveBeenCalledWith({}, 'buyer', 'opaque-quote');
});
it('limits quote requests and rejects oversized or malformed bodies before transactions', async () => {
  mocks.rate.mockResolvedValueOnce({ allowed: false });
  expect((await POST(request())).status).toBe(429);
  expect((await POST(new Request('http://localhost/test', { method: 'POST', body: '{broken' }))).status).toBe(400);
  const huge = new Request('http://localhost/test', { method: 'POST', body: '{}', headers: { 'Content-Length': String(513 * 1024) } });
  expect((await POST(huge)).status).toBe(413); expect(mocks.transaction).not.toHaveBeenCalled();
});
it.each([
  [new MarketplaceUnavailable('checkout'), 503],
  [new MarketplacePricingError('MANUAL_QUOTE_REQUIRED', 'Contact us for this destination.'), 422],
  [new MarketplacePricingError('PROFITABILITY_LIMIT', 'This basket cannot be quoted.'), 409],
  [new MarketplacePricingError('INVALID_CODE', 'Invalid code.'), 400],
  [new SubmissionError(404, 'Quote not found'), 404],
] as const)('returns a safe quote error with private headers %#', async (error, status) => {
  mocks.create.mockRejectedValue(error);
  const response = await POST(request());
  expect(response.status).toBe(status); expect(response.headers.get('Cache-Control')).toContain('no-store');
  expect(await response.json()).toMatchObject({ error: error.message });
});

describe('checkout quote service requires the scoped pricing basis for fresh sales', () => {
  // Verified-email admission is a new-sale gate. Acceptance reads the account's
  // current-address proof; every other operation must be unaffected by it.
  let buyerVerified = true;
  beforeEach(() => { buyerVerified = true; });
  async function fixture() {
    const service = await vi.importActual<typeof import('@/lib/marketplace/checkout-quotes')>('@/lib/marketplace/checkout-quotes');
    const gate = vi.spyOn(admission, 'requireMarketplaceSalesAdmission').mockResolvedValue();
    const quoteGate = vi.spyOn(admission, 'requireMarketplaceQuoteAdmission').mockResolvedValue();
    const configuration = syntheticMarketplacePricing();
    const createdAt = new Date();
    const version: PricingProfileVersion = { id: 'synthetic-price-v1', profileId: 'synthetic-standard', configuration,
      configurationDigest: digest(configuration), kind: 'STANDARD', code: null, startsAt: null, endsAt: null,
      number: 1, sourceRevision: 1, name: 'Synthetic pricing', approvedById: 'test-admin', evidenceReference: 'Synthetic only', createdAt };
    const listing: MarketplaceListing = { id: 'listing', authorId: 'author', rootSubmissionId: 'root', versionId: 'edition', slug: 'synthetic-story',
      title: 'Synthetic story', description: 'Test only', categoryId: 'stories', tags: [], physicalEnabled: true, digitalEnabled: true,
      coverMediaId: 'cover', previewMediaId: null, revision: 1, status: 'ACTIVE', createdAt, updatedAt: createdAt };
    const product = {
      ...listing, category: { enabled: true }, reviews: [{ id: 'review', listingRevision: 1,
        metadataDigest: digest(listingMetadata(listing)), versionId: listing.versionId }],
      version: { id: listing.versionId, authorId: listing.authorId, rootSubmissionId: listing.rootSubmissionId, authorNameSnapshot: 'Zoë', edition: 1,
        qualification: { printProfile: 'synthetic-fold' }, safetyState: null, artifacts: [{ id: 'print', kind: 'PRINT', sha256: 'a'.repeat(64),
          byteLength: 100, pageCount: 1, widthPt: 841.89, heightPt: 595.28 }] },
    };
    const formats: PricingSalesFormat[] = ['DIGITAL', 'PHYSICAL'];
    const evidence = pricingActivationEvidence(version, { versionId: version.id, expectedRevision: 2, formats, destinations: [pricingInput().destination],
      reason: 'Synthetic declaration test', acknowledgeWarnings: true, acknowledgeManualQuotes: true, hardLimitOverrideReason: null }, createdAt);
    const current: ScopedPricingState[] = formats.map(format => ({ profileId: version.profileId, versionId: version.id,
      eventId: `synthetic-${format}`, format, generation: 1, action: 'ACTIVATE', activationEvidence: evidence }));
    const facts = { current, events: current.map(row => ({ ...row, createdAt })), fences: formats, versions: [version] };
    // Continuity authority is projected from every currently active scoped version,
    // exactly as a governed activation establishes it. Nothing is ever backfilled,
    // so a pair nobody has activated simply has no row and fails closed.
    const activeScoped = () => facts.current.filter(row => row.action === 'ACTIVATE')
      .map(row => ({ profileId: row.profileId, format: row.format, version: facts.versions.find(candidate => candidate.id === row.versionId)! }));
    const dependencyStates = () => {
      const projection = projectContinuity(activeScoped());
      return [...projection.digests.entries()].map(([id, contentDigest]) => {
        const [dependencyKey, scope] = id.split('/');
        return { dependencyKey, scope, generation: 0, eventId: `synthetic-${id}`, active: projection.active.get(id) === true, contentDigest };
      });
    };
    type RecordedDependency = { quoteId: string; dependencyKey: string; scope: string; generation: number; contentDigest: string };
    const recorded: RecordedDependency[] = [];
    let issuedQuotes = 0;
    type CheckoutQuoteData = Prisma.CheckoutQuoteUncheckedCreateInput & { evaluatedAt: Date };
    const tx = {
      $executeRaw: vi.fn().mockResolvedValue(1), $queryRaw: vi.fn(async (query: TemplateStringsArray | Prisma.Sql, selected?: readonly string[]) => {
        const sql = ('strings' in query ? query.strings : query).join('');
        // The coordinated-write handshake reads the installed schema protocol.
        if (sql.includes('SchemaProtocol')) return [{ version: 2 }];
        if (sql.includes('FROM "PricingScopeEvent"')) return facts.events.filter(row => selected?.includes(row.eventId));
        // Continuity reads every live activation, independent of the basket.
        if (sql.includes(`e."action" = 'ACTIVATE'`)) {
          return facts.current.filter(row => row.action === 'ACTIVATE')
            .map(row => ({ profileId: row.profileId, format: row.format, versionId: row.versionId }));
        }
        if (sql.includes('PricingDependencyState')) return dependencyStates();
        if (sql.includes('PricingScopeState')) return facts.current.filter(row => selected?.includes(row.format));
        if (sql.includes('PricingScopeFence')) return facts.fences.filter(format => selected?.includes(format)).map(format => ({ format, revision: 1 }));
        // Verified-buyer admission reads the account's current-address proof.
        if (sql.includes('emailVerifiedAt')) return [{ verified: buyerVerified }];
        return [{ id: 'buyer' }];
      }),
      marketplaceControl: { findUnique: vi.fn().mockResolvedValue({ revision: 9 }) },
      marketplaceListing: { findMany: vi.fn().mockResolvedValue([product]) },
      pricingProfile: { findMany: vi.fn().mockResolvedValue([{ activeVersion: version }]) },
      pricingProfileVersion: { findMany: vi.fn(async ({ where }: { where?: { id?: { in?: string[] } } } = {}) =>
        where?.id?.in ? facts.versions.filter(candidate => where.id!.in!.includes(candidate.id)) : facts.versions) },
      // Historical reconstruction reads the retained immutable event chain at the
      // quote's own timepoint, newest generation first per (profileId, format).
      pricingScopeEvent: { findMany: vi.fn(async ({ where }: { where: { format: { in: string[] }; createdAt: { lte: Date } } }) =>
        facts.events.filter(row => where.format.in.includes(row.format) && row.createdAt <= where.createdAt.lte)
          .map(row => ({ id: row.eventId, profileId: row.profileId, format: row.format, action: row.action, versionId: row.versionId, generation: row.generation }))
          .sort((a, b) => (a.profileId < b.profileId ? -1 : a.profileId > b.profileId ? 1 : a.format < b.format ? -1 : a.format > b.format ? 1 : b.generation - a.generation))) },
      checkoutQuote: { create: vi.fn(async ({ data }: { data: CheckoutQuoteData }) => ({ ...data, id: issuedQuotes++ === 0 ? 'opaque-quote' : `opaque-quote-${issuedQuotes}`, profileVersion: version })),
        findFirst: vi.fn() },
      checkoutQuoteDependency: {
        create: vi.fn(async ({ data }: { data: RecordedDependency }) => { recorded.push(data); return data; }),
        findMany: vi.fn(async ({ where }: { where: { quoteId: string } }) => recorded.filter(row => row.quoteId === where.quoteId)) },
      order: { findFirst: vi.fn().mockResolvedValue(null) },
    };
    const client = tx as unknown as Prisma.TransactionClient;
    const dto = await service.createCheckoutQuote(client, 'buyer', { ...input(), code: null });
    const issued = await tx.checkoutQuote.create.mock.results[0].value as Awaited<ReturnType<typeof tx.checkoutQuote.create>>;
    const snapshot = issued.snapshot as { version: number; pricingDeclaration: ScopedPricingDeclaration; controlDependencies: unknown };
    const declaration = snapshot.pricingDeclaration;
    const withSnapshot = (replacement: unknown) => ({ ...issued, snapshot: replacement, snapshotDigest: digest(replacement) });
    tx.checkoutQuote.findFirst.mockResolvedValue(issued);
    gate.mockClear(); tx.$queryRaw.mockClear(); tx.pricingProfileVersion.findMany.mockClear();
    return { service, client, tx, dto, issued, snapshot, declaration, facts, withSnapshot, gate, quoteGate, version, formats, createdAt,
      listingDigest: digest(listingMetadata(listing)) };
  }
  it('issues and accepts the exact version 2 basis with no global pricing lookup', async () => {
    const f = await fixture();
    expect(f.snapshot).toMatchObject({ version: 2, pricingDeclaration: { profileVersionId: f.version.id,
      formats: ['DIGITAL', 'PHYSICAL'], selections: [{ eventId: 'synthetic-DIGITAL' }, { eventId: 'synthetic-PHYSICAL' }] } });
    expect(f.issued.snapshotDigest).toBe(digest(f.snapshot));
    expect(f.issued.evidenceSchemaVersion).toBe(2);
    // The final quote gate also carries the approved metadata digests of every
    // listing in the basket, so the launch record's allowlist is checked here.
    const args = [f.client, ['DIGITAL', 'PHYSICAL'], f.version.configuration, PERSONAL_USE_LICENSE, [f.listingDigest]];
    expect(f.quoteGate.mock.calls).toEqual([args]);
    expect(f.quoteGate.mock.invocationCallOrder[0]).toBeLessThan(f.tx.checkoutQuote.create.mock.invocationCallOrder[0]);
    expect(await f.service.validateCheckoutQuoteForAcceptance(f.client, 'buyer', f.dto.id)).toMatchObject({ snapshotVersion: 2, pricingDeclaration: f.declaration });
    expect(f.quoteGate.mock.calls).toEqual([args, args]);
    expect(f.tx.pricingProfile.findMany).not.toHaveBeenCalled();
  });
  it.each([true, false])('reads version 1 (declared: %s) but requires fresh review for unconsumed previews', async declared => {
    const f = await fixture();
    const { pricingDeclaration, ...terms } = f.snapshot;
    const snapshot = { ...terms, version: 1, ...(declared ? { pricingDeclaration } : {}) };
    f.tx.checkoutQuote.findFirst.mockResolvedValue(f.withSnapshot(snapshot));
    expect(await f.service.readCheckoutQuote(f.client, 'buyer', f.dto.id)).toEqual(f.dto);
    await expect(f.service.validateCheckoutQuoteForAcceptance(f.client, 'buyer', f.dto.id)).rejects.toMatchObject({ code: 'QUOTE_REVIEW_REQUIRED' });
    expect(f.tx.pricingProfileVersion.findMany).not.toHaveBeenCalled();
    expect(f.tx.pricingProfile.findMany).not.toHaveBeenCalled();
    const queries = f.tx.$queryRaw.mock.calls.map(([query]) => ('strings' in query ? query.strings : query).join('')).join('\n');
    expect(queries).not.toContain('PricingScopeState');
    if (!declared) expect(queries).not.toContain('PricingScopeEvent');
  });
  it('quotes digital independently after physical withdrawal without falling back for a mixed basket', async () => {
    const f = await fixture();
    f.facts.fences = ['DIGITAL'];
    f.facts.current = f.facts.current.filter(row => row.format === 'DIGITAL');
    await expect(f.service.createCheckoutQuote(f.client, 'buyer', { ...input(), code: null })).rejects.toMatchObject({ status: 409 });
    expect(f.tx.checkoutQuote.create).toHaveBeenCalledOnce();
    const raw = { ...input(), code: null, basket: { version: 1, lines: [digital] }, shippingAddress: null };
    expect(await f.service.createCheckoutQuote(f.client, 'buyer', raw)).toMatchObject({ chargePence: 199, shippingPence: 0 });
    expect(f.tx.checkoutQuote.create.mock.lastCall?.[0].data.snapshot).toMatchObject({ version: 2, pricingDeclaration: { formats: ['DIGITAL'] } });
    expect(f.tx.pricingProfile.findMany).not.toHaveBeenCalled();
  });
  it('refuses to combine divergent scope winners and never persists a fallback quote', async () => {
    const f = await fixture();
    const version = { ...f.version, id: 'synthetic-physical-v2', number: 2 };
    f.facts.versions = [...f.facts.versions, version];
    const physical = f.facts.current[1];
    f.facts.current[1] = { ...physical, versionId: version.id, eventId: 'synthetic-physical-new', generation: 2,
      activationEvidence: { ...(physical.activationEvidence as object), versionId: version.id } };
    await expect(f.service.createCheckoutQuote(f.client, 'buyer', { ...input(), code: null })).rejects.toThrow('coordinated pricing composite');
    expect(f.tx.checkoutQuote.create).toHaveBeenCalledOnce();
    expect(f.tx.pricingProfile.findMany).not.toHaveBeenCalled();
  });
  it('keeps retained reviews readable after withdrawal and redacts declaration details from the customer', async () => {
    const f = await fixture(); f.facts.current = [];
    expect(await f.service.readCheckoutQuote(f.client, 'buyer', f.dto.id)).toEqual(f.dto);
    expect(f.dto).not.toHaveProperty('pricingDeclaration');
    expect(f.gate).not.toHaveBeenCalled();
    expect(f.quoteGate).toHaveBeenCalledOnce();
    expect(f.tx.$queryRaw).toHaveBeenCalledOnce();
    expect(f.tx.pricingProfileVersion.findMany).not.toHaveBeenCalled();
    expect(f.tx.checkoutQuote.findFirst).toHaveBeenCalledWith({ where: { id: f.dto.id, buyerId: 'buyer' }, include: { profileVersion: true } });
  });
  it.each(['DIGEST', 'REORDERED_FORMATS', 'GENERATION', 'NULL', 'MISSING'] as const)('rejects a stored %s declaration on both read and acceptance', async change => {
    const f = await fixture(), declaration = structuredClone(f.declaration);
    if (change === 'REORDERED_FORMATS') declaration.formats.reverse();
    if (change === 'GENERATION') declaration.selections[0].generation++;
    const snapshot = { ...f.snapshot, pricingDeclaration: change === 'NULL' ? null : change === 'MISSING' ? undefined : declaration };
    if (change === 'MISSING') delete snapshot.pricingDeclaration;
    const row = f.withSnapshot(snapshot);
    if (change === 'DIGEST') row.snapshotDigest = 'a'.repeat(64);
    f.tx.checkoutQuote.findFirst.mockResolvedValue(row);
    await expect(f.service.readCheckoutQuote(f.client, 'buyer', f.dto.id)).rejects.toThrow();
    await expect(f.service.validateCheckoutQuoteForAcceptance(f.client, 'buyer', f.dto.id)).rejects.toThrow();
    expect(f.gate).not.toHaveBeenCalled();
  });
  it('keeps a quote across a later same-composite reactivation but invalidates a relevant content change', async () => {
    const f = await fixture();
    expect(await f.service.validateCheckoutQuoteForAcceptance(f.client, 'buyer', f.dto.id)).toMatchObject({ pricingDeclaration: f.declaration });
    expect(f.gate.mock.calls).toEqual([[f.client, ['DIGITAL', 'PHYSICAL'], { code: null }]]);
    // A later reactivation of the same composite records new provenance, but it does
    // not move any dependency generation or digest this basket depends on, so the
    // quote survives. Historical reconstruction still reads the retained chain at the
    // quote's own timepoint and therefore still sees the original review.
    f.facts.events.push({ ...f.facts.current[0], eventId: 'synthetic-DIGITAL-new', generation: 2,
      createdAt: new Date(f.issued.evaluatedAt.getTime() + 60_000) });
    f.facts.current[0] = { ...f.facts.current[0], eventId: 'synthetic-DIGITAL-new', generation: 2 };
    expect(await f.service.validateCheckoutQuoteForAcceptance(f.client, 'buyer', f.dto.id)).toMatchObject({ snapshotVersion: 2 });
    // A relevant content change does move the applicable digests, so the recorded
    // evidence no longer describes live continuity and the quote must be refused.
    const changed = syntheticMarketplacePricing();
    changed.digital.basePence += 1;
    const replacement = { ...f.version, id: 'synthetic-price-v2', number: 2, configuration: changed, configurationDigest: digest(changed) };
    f.facts.versions = [...f.facts.versions, replacement];
    f.facts.current = f.facts.current.map(row => ({ ...row, versionId: replacement.id,
      activationEvidence: pricingActivationEvidence(replacement, { versionId: replacement.id, expectedRevision: 2, formats: f.formats,
        destinations: [pricingInput().destination], reason: 'Synthetic replacement review', acknowledgeWarnings: true,
        acknowledgeManualQuotes: true, hardLimitOverrideReason: null }, f.createdAt) }));
    await expect(f.service.validateCheckoutQuoteForAcceptance(f.client, 'buyer', f.dto.id)).rejects.toMatchObject({ code: 'QUOTE_REVIEW_REQUIRED' });
    expect(await f.service.readCheckoutQuote(f.client, 'buyer', f.dto.id)).toEqual(f.dto);
  });
  it('checks expiry after loading current scoped pricing and propagates serialization errors', async () => {
    const f = await fixture();
    const expired = new Date(0);
    const serializationFailure = Object.assign(new Error('Serialization failure'), { code: '40001' });
    f.tx.pricingProfileVersion.findMany.mockRejectedValueOnce(serializationFailure);
    await expect(f.service.validateCheckoutQuoteForAcceptance(f.client, 'buyer', f.dto.id)).rejects.toBe(serializationFailure);
    f.tx.checkoutQuote.findFirst.mockResolvedValue({ ...f.issued, expiresAt: expired });
    await expect(f.service.validateCheckoutQuoteForAcceptance(f.client, 'buyer', f.dto.id)).rejects.toThrow('expired');
    // Historical provenance, current applicable selection, then the continuity
    // projection — the second attempt stops at the current-selection clock.
    expect(f.tx.pricingProfileVersion.findMany).toHaveBeenCalledTimes(3);
  });
  it('seals acceptance against the applicable control authority and keeps both readiness barriers', async () => {
    const f = await fixture();
    expect(f.snapshot).toMatchObject({ version: 2, controlDependencies: { checkoutEnabled: false, productionEnabled: false,
      releaseApprovedAt: null, releaseApprovedById: null, releaseReference: null } });
    // A revision bump that leaves every applicable fact unchanged is not a review event.
    f.tx.marketplaceControl.findUnique.mockResolvedValueOnce({ revision: 10, checkoutEnabled: false, productionEnabled: false });
    expect(await f.service.validateCheckoutQuoteForAcceptance(f.client, 'buyer', f.dto.id)).toMatchObject({ snapshotVersion: 2 });
    expect(f.tx.pricingProfileVersion.findMany).toHaveBeenCalledTimes(3);
    // A mixed basket depends on production authority, so withdrawing it must invalidate.
    f.tx.marketplaceControl.findUnique.mockResolvedValueOnce({ revision: 11, checkoutEnabled: false, productionEnabled: true });
    await expect(f.service.validateCheckoutQuoteForAcceptance(f.client, 'buyer', f.dto.id)).rejects.toMatchObject({ code: 'QUOTE_REVIEW_REQUIRED' });
    f.tx.pricingProfileVersion.findMany.mockClear();
    // Checkout authority gates every sale, so granting it after issuance must invalidate.
    f.tx.marketplaceControl.findUnique.mockResolvedValueOnce({ revision: 12, checkoutEnabled: true, productionEnabled: false });
    await expect(f.service.validateCheckoutQuoteForAcceptance(f.client, 'buyer', f.dto.id)).rejects.toMatchObject({ code: 'QUOTE_REVIEW_REQUIRED' });
    expect(f.tx.pricingProfileVersion.findMany).not.toHaveBeenCalled();
    f.quoteGate.mockRejectedValueOnce(new MarketplaceUnavailable('checkout'));
    await expect(f.service.validateCheckoutQuoteForAcceptance(f.client, 'buyer', f.dto.id)).rejects.toMatchObject({ status: 503 });
  });
  it('never lets a production-only control change invalidate a digital quote', async () => {
    const f = await fixture();
    f.facts.fences = ['DIGITAL'];
    f.facts.current = f.facts.current.filter(row => row.format === 'DIGITAL');
    await f.service.createCheckoutQuote(f.client, 'buyer', { ...input(), code: null, basket: { version: 1, lines: [digital] }, shippingAddress: null });
    const issued = await f.tx.checkoutQuote.create.mock.results[1].value as Awaited<ReturnType<typeof f.tx.checkoutQuote.create>>;
    f.tx.checkoutQuote.findFirst.mockResolvedValue(issued);
    expect((issued.snapshot as { controlDependencies: unknown }).controlDependencies).toEqual({ checkoutEnabled: false, productionEnabled: null,
      releaseApprovedAt: null, releaseApprovedById: null, releaseReference: null });
    f.tx.marketplaceControl.findUnique.mockResolvedValueOnce({ revision: 10, productionEnabled: true });
    expect(await f.service.validateCheckoutQuoteForAcceptance(f.client, 'buyer', issued.id)).toMatchObject({ snapshotVersion: 2 });
    f.tx.marketplaceControl.findUnique.mockResolvedValueOnce({ revision: 11, productionEnabled: true, releaseReference: 'Synthetic release' });
    await expect(f.service.validateCheckoutQuoteForAcceptance(f.client, 'buyer', issued.id)).rejects.toMatchObject({ code: 'QUOTE_REVIEW_REQUIRED' });
  });
  it('requires a fresh review when a quote predates recorded control dependencies', async () => {
    const f = await fixture();
    const { controlDependencies: _recorded, ...terms } = f.snapshot;
    void _recorded;
    f.tx.checkoutQuote.findFirst.mockResolvedValue(f.withSnapshot({ ...terms, version: 2 }));
    expect(await f.service.readCheckoutQuote(f.client, 'buyer', f.dto.id)).toEqual(f.dto);
    await expect(f.service.validateCheckoutQuoteForAcceptance(f.client, 'buyer', f.dto.id)).rejects.toMatchObject({ code: 'QUOTE_REVIEW_REQUIRED' });
  });
  it('does not persist a quote when the exact policies fail the final gate', async () => {
    const f = await fixture();
    f.quoteGate.mockRejectedValueOnce(new MarketplaceUnavailable('checkout'));
    await expect(f.service.createCheckoutQuote(f.client, 'buyer', { ...input(), code: null })).rejects.toMatchObject({ status: 503 });
    expect(f.gate).toHaveBeenCalledOnce();
    expect(f.tx.checkoutQuote.create).toHaveBeenCalledOnce();
  });
  it.each(['issuance', 'acceptance'] as const)('rechecks preview expiry after the policy wait for %s', async operation => {
    const f = await fixture();
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      f.quoteGate.mockImplementationOnce(async () => { vi.setSystemTime(Date.now() + 11 * 60 * 1000); });
      const work = operation === 'issuance'
        ? f.service.createCheckoutQuote(f.client, 'buyer', { ...input(), code: null })
        : f.service.validateCheckoutQuoteForAcceptance(f.client, 'buyer', f.dto.id);
      await expect(work).rejects.toMatchObject({ code: 'QUOTE_REVIEW_REQUIRED', message: expect.stringContaining('expired') });
      expect(f.tx.checkoutQuote.create).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });
  it('refuses new acceptance for an unverified buyer without touching the quote or pricing', async () => {
    const f = await fixture();
    buyerVerified = false;
    const quoteGateCalls = f.quoteGate.mock.calls.length;
    await expect(f.service.validateCheckoutQuoteForAcceptance(f.client, 'buyer', f.dto.id))
      .rejects.toMatchObject({ code: 'BUYER_EMAIL_UNVERIFIED', status: 403 });
    expect(f.tx.order.findFirst).not.toHaveBeenCalled();
    expect(f.tx.pricingProfileVersion.findMany).not.toHaveBeenCalled();
    expect(f.gate).not.toHaveBeenCalled();
    expect(f.quoteGate.mock.calls.length).toBe(quoteGateCalls);
  });
  it('keeps browsing, quote creation and quote reads available to an unverified buyer', async () => {
    buyerVerified = false;
    const f = await fixture();
    expect(f.dto).toMatchObject({ id: 'opaque-quote' });
    expect(await f.service.readCheckoutQuote(f.client, 'buyer', f.dto.id)).toEqual(f.dto);
    expect(await f.service.createCheckoutQuote(f.client, 'buyer', { ...input(), code: null })).toMatchObject({ id: 'opaque-quote-2' });
  });
  it('gates acceptance on the account holding a verified current address, not on a stale verification', async () => {
    const f = await fixture();
    // The service never trusts a caller-supplied flag; only the stored revision
    // agreement decides, and a mismatch reads as unverified.
    buyerVerified = false;
    await expect(f.service.validateCheckoutQuoteForAcceptance(f.client, 'buyer', f.dto.id))
      .rejects.toMatchObject({ code: 'BUYER_EMAIL_UNVERIFIED' });
    buyerVerified = true;
    expect(await f.service.validateCheckoutQuoteForAcceptance(f.client, 'buyer', f.dto.id)).toMatchObject({ snapshotVersion: 2 });
  });
});
