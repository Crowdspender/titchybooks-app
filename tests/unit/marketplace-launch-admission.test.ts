import { createHash, createPrivateKey, createPublicKey, sign } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Prisma, PricingProfileVersion } from '@prisma/client';
import { digest } from '@/lib/pricing/offer';
import { pricingActivationEvidence, pricingDependencyVector } from '@/lib/marketplace/pricing/profiles';
import type { PricingConfiguration } from '@/lib/marketplace/pricing/schema';
import type { ScopedPricingState } from '@/lib/marketplace/pricing/scopes';
import { PERSONAL_USE_LICENSE } from '@/lib/marketplace/license';
import { readinessHash } from '@/lib/marketplace/readiness-policy';
import {
  LAUNCH_RECORD_SCHEMA,
  launchRecordApprovalPayload,
  launchRecordDigest,
  type DigitalLaunchRecordContent,
} from '@/lib/marketplace/launch-record';
import { RELEASE_IDENTITY_SCHEMA, type CompiledReleaseIdentity } from '@/lib/release/identity';
import {
  readMarketplaceAdmission,
  requireMarketplaceProductionAdmission,
  requireMarketplaceQuoteAdmission,
  requireMarketplaceSalesAdmission,
} from '@/lib/marketplace/readiness-admission';
import { acceptedQuoteAdmissionBasis } from '@/lib/marketplace/checkout-quotes';
import { syntheticMarketplacePricing } from '../fixtures/marketplace-pricing';

// End-to-end admission against the real digital launch authority.
//
// Every refusal this file asserts comes from the shipped code: the real
// `digitalLaunchEvidence`, the real `digitalScopeGate`, the real
// `evaluateMarketplaceAdmission`, the real `pricingDependencyVector`, the real
// `selectedScopedPricingVersion` and the real `acceptedQuoteAdmissionBasis`.
// Nothing here replaces the pricing-digest comparison, and no gate is stubbed
// out to make a path pass.
//
// Only the two compiled artefacts are substituted, and they have to be: both are
// build outputs that a real release produces from a signing ceremony this
// repository cannot perform. `launch-record.compiled.json` and
// `identity.generated.json` are deliberately checked in unpopulated so an
// unbuilt tree can never satisfy a launch record. The substituted record is
// still signed for real by two distinct Ed25519 roots and still verified for
// real by `verifyDigitalLaunchRecord`, and the substituted identity still goes
// through the real `verifyReleaseIdentity`. Everything downstream of those two
// inputs — retention proofs, the pricing digest, the listing allowlist, the
// scope boundary — is the production implementation.

const state = vi.hoisted(() => ({
  record: {} as Record<string, unknown>,
  identity: null as CompiledReleaseIdentity | null,
}));
vi.mock('@/lib/marketplace/launch-record.compiled.json', () => ({ default: state.record }));
vi.mock('@/lib/release/identity', async original => ({
  ...await original<typeof import('@/lib/release/identity')>(),
  compiledReleaseIdentity: () => state.identity!,
}));
vi.mock('@/lib/prisma', () => ({ prisma: {} }));

const ED25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
function rootFor(keyId: string) {
  const seed = createHash('sha256').update('titchybooks:launch-admission-test:v1').update(keyId).digest();
  const privateKey = createPrivateKey({ key: Buffer.concat([ED25519_PKCS8_PREFIX, seed]), format: 'der', type: 'pkcs8' });
  const publicKey = createPublicKey(privateKey);
  return { keyId, privateKey, spki: publicKey.export({ format: 'der', type: 'spki' }).toString('base64url') };
}
const ROOT_ONE = rootFor('launch-approver-one');
const ROOT_TWO = rootFor('launch-approver-two');

function sha(label: string) {
  return createHash('sha256').update(label).digest('hex');
}

const RELEASE_SHA = 'a'.repeat(40);
const LISTING_DIGEST = sha('approved-listing');
const UNAPPROVED_LISTING_DIGEST = sha('unapproved-listing');
const QUOTE_ID = 'accepted-quote';

// The record must be live at the real clock, because `readiness-admission`
// deliberately passes no `now` to `digitalLaunchEvidence`: the runtime reads
// the current time, not a caller-supplied one.
function recordContent(overrides: Partial<DigitalLaunchRecordContent> = {}): DigitalLaunchRecordContent {
  return {
    schema: LAUNCH_RECORD_SCHEMA,
    recordId: 'launch-record-under-test',
    scope: 'DIGITAL_SALES',
    environment: 'LOCAL',
    releaseSha: RELEASE_SHA,
    appointmentManifestDigest: sha('appointment-manifest'),
    beneficiaryAccountId: 'account-administrator',
    signerAccountIds: ['account-holder-one', 'account-holder-two'],
    issuedAt: new Date(Date.now() - 60_000).toISOString(),
    expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60_000).toISOString(),
    pricingDigest: PRICING_DIGEST,
    approvedListingDigests: [LISTING_DIGEST],
    technicalEvidence: [
      { id: 'technical-1', digest: sha('technical-1'), observedAt: '2026-12-01T09:30:00.000Z', retainedRowRef: 'SecurityAuditEvent:evt-1' },
    ],
    retentionEvidence: [
      { id: 'retention-1', digest: sha('retention-1'), observedAt: '2026-12-01T09:30:00.000Z', retainedRowRef: 'AuthBootstrapManifest:man-1' },
    ],
    ...overrides,
  };
}

/** Re-signs the compiled record in place, exactly as a release ceremony would. */
function issue(overrides: Partial<DigitalLaunchRecordContent> = {}) {
  const content = recordContent(overrides);
  const recordDigest = launchRecordDigest(content);
  Object.assign(state.record, content, {
    approvals: [ROOT_ONE, ROOT_TWO].map(root => ({
      keyId: root.keyId,
      signature: sign(null, launchRecordApprovalPayload(recordDigest, root.keyId), root.privateKey).toString('base64url'),
    })),
  });
}

const CONFIGURATION = syntheticMarketplacePricing();
const OTHER_CONFIGURATION = syntheticMarketplacePricing();
OTHER_CONFIGURATION.digital.basePence += 1;

const PRICING_VECTOR = pricingDependencyVector(CONFIGURATION, ['DIGITAL']);
const PRICING_DIGEST = readinessHash(PRICING_VECTOR);
const OTHER_PRICING_DIGEST = readinessHash(pricingDependencyVector(OTHER_CONFIGURATION, ['DIGITAL']));
// The two digests must genuinely differ, otherwise every mismatch test below
// would be asserting nothing.
if (PRICING_DIGEST === OTHER_PRICING_DIGEST) throw new Error('Synthetic pricing configurations are not distinguishable.');

const PROFILE_ID = 'synthetic-standard';
const VERSION_ID = 'synthetic-standard-v1';
const EVENT_ID = 'synthetic-standard-v1-DIGITAL-1';
const ACTIVATED_AT = new Date();

const scopeCache = new Map<string, { version: PricingProfileVersion; state: ScopedPricingState }>();
/** A retained scoped activation for one configuration, built by the real
 * `pricingActivationEvidence` so `reviewedVersion` accepts it unmodified. */
function lockedScope(configuration: PricingConfiguration) {
  const key = digest(configuration);
  let entry = scopeCache.get(key);
  if (!entry) {
    const version = {
      id: VERSION_ID, profileId: PROFILE_ID, number: 1, sourceRevision: 1, name: 'Synthetic pricing',
      configuration, configurationDigest: key, kind: 'STANDARD', code: null, startsAt: null, endsAt: null,
      approvedById: 'synthetic-admin', evidenceReference: 'Synthetic only', createdAt: ACTIVATED_AT,
    } as PricingProfileVersion;
    const row = {
      profileId: PROFILE_ID, format: 'DIGITAL', eventId: EVENT_ID, generation: 1, action: 'ACTIVATE', versionId: VERSION_ID,
      activationEvidence: pricingActivationEvidence(version, {
        expectedRevision: 2, versionId: VERSION_ID, formats: ['DIGITAL'], destinations: [],
        reason: 'Synthetic scoped review', acknowledgeWarnings: true, acknowledgeManualQuotes: true, hardLimitOverrideReason: null,
      }, ACTIVATED_AT),
    } satisfies ScopedPricingState;
    // The database returns parsed JSON, so the fixture must too.
    entry = { version, state: JSON.parse(JSON.stringify(row)) as ScopedPricingState };
    scopeCache.set(key, entry);
  }
  return entry;
}

const PRODUCT = {
  listingId: 'moon-listing', versionId: 'moon-edition', rootId: 'moon', authorId: 'moon-author',
  listingRevision: 1, reviewId: 'moon-review', metadataDigest: LISTING_DIGEST,
  title: 'The accepted moon', authorName: 'Zoe', edition: 2, printProfile: 'standard-fold',
  artifacts: [{ id: 'moon-print', kind: 'PRINT', sha256: sha('print-artifact'), byteLength: 1024, pageCount: 8, widthPt: 800, heightPt: 600 }],
};
const QUOTE_INPUT = {
  basket: { version: 1, lines: [{ listingId: 'moon-listing', versionId: 'moon-edition', format: 'DIGITAL', quantity: 1 }] },
  billingCountry: 'GB', shippingAddress: null, code: null,
};
const PRICING_DECLARATION = {
  domain: 'titchybooks:scoped-pricing-declaration:v1',
  engineVersion: 1,
  profileVersionId: VERSION_ID,
  configurationDigest: digest(CONFIGURATION),
  formats: ['DIGITAL'],
  pricingDependencies: PRICING_VECTOR,
  selections: [{ format: 'DIGITAL', profileId: PROFILE_ID, versionId: VERSION_ID, eventId: EVENT_ID, generation: 1 }],
};

const CONTROLS = {
  catalogEnabled: true, listingsEnabled: true, checkoutEnabled: true, productionEnabled: true,
  releaseApprovedAt: new Date(Date.now() - 24 * 60 * 60_000),
  releaseApprovedById: 'account-administrator',
  releaseReference: 'launch-record-under-test',
};

interface FixtureOptions {
  /** The configuration the locked scoped pricing state currently selects. */
  lockedConfiguration?: PricingConfiguration;
  /** The configuration the accepted quote's own immutable version retains. */
  quoteConfiguration?: PricingConfiguration;
  /** The approved-listing digest the accepted quote's sealed snapshot carries. */
  quoteListingDigest?: string;
  /** Whether every cited evidence row still exists. */
  retained?: boolean;
}

function txFixture(options: FixtureOptions = {}) {
  const locked = lockedScope(options.lockedConfiguration ?? CONFIGURATION);
  const quoteConfiguration = options.quoteConfiguration ?? CONFIGURATION;
  const retained = options.retained ?? true;
  const product = { ...PRODUCT, metadataDigest: options.quoteListingDigest ?? LISTING_DIGEST };
  const sql: string[] = [];
  const tx = {
    $executeRaw: vi.fn(async (parts: TemplateStringsArray) => { sql.push(parts.join('')); return 1; }),
    $queryRaw: vi.fn(async (parts: TemplateStringsArray) => {
      const text = parts.join('');
      sql.push(text);
      if (text.includes('PricingScopeFence')) return [{ format: 'DIGITAL', revision: 1 }];
      if (text.includes('PricingScopeState')) return [locked.state];
      if (text.includes('CheckoutShutdownFence')) {
        return [{ format: 'DIGITAL', incidentGeneration: null }, { format: 'PHYSICAL', incidentGeneration: null }];
      }
      if (text.includes('MarketplaceControl')) return [{ id: 'marketplace' }];
      return [];
    }),
    $queryRawUnsafe: vi.fn(async (_text: string, id: string) => (retained ? [{ id }] : [])),
    marketplaceControl: { findUnique: vi.fn(async () => CONTROLS) },
    pricingProfileVersion: { findMany: vi.fn(async () => [locked.version]) },
    checkoutQuote: { findUnique: vi.fn(async (): Promise<unknown> => ({
      id: QUOTE_ID, input: QUOTE_INPUT,
      snapshot: { version: 2, products: [product], calculation: {}, license: PERSONAL_USE_LICENSE, pricingDeclaration: PRICING_DECLARATION },
      profileVersion: { configuration: quoteConfiguration, configurationDigest: digest(quoteConfiguration) },
    })) },
  };
  return { tx: tx as unknown as Prisma.TransactionClient, mock: tx, sql };
}

beforeEach(() => {
  vi.stubEnv('AUTH_ENVIRONMENT', 'LOCAL');
  vi.stubEnv('AUTH_BOOTSTRAP_ROOTS_LOCAL', `${ROOT_ONE.keyId}:${ROOT_ONE.spki},${ROOT_TWO.keyId}:${ROOT_TWO.spki}`);
  vi.stubEnv('MARKETPLACE_CHECKOUT_ENABLED', 'true');
  vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_synthetic');
  vi.stubEnv('STRIPE_WEBHOOK_SECRET', 'whsec_synthetic');
  vi.stubEnv('MARKETPLACE_STRIPE_ACCOUNT_ID', 'acct_synthetic');
  vi.stubEnv('MARKETPLACE_STRIPE_MODE', 'test');
  // An empty value is treated as absent, so the deployment cross-check stays out
  // of the way without pretending a platform reported this commit.
  vi.stubEnv('VERCEL_GIT_COMMIT_SHA', '');
  state.identity = {
    schema: RELEASE_IDENTITY_SCHEMA, commitSha: RELEASE_SHA, sourceTreeDirty: false,
    generatedAt: new Date().toISOString(), generator: 'scripts/build-release-identity.mts',
  };
  issue();
});
afterEach(() => { vi.unstubAllEnvs(); });

describe('stage 1 — quote-creation preflight derives the pricing digest from the locked configuration', () => {
  it('admits when the record binds the configuration this scope would actually price', async () => {
    const { tx, mock } = txFixture();
    await requireMarketplaceSalesAdmission(tx, ['DIGITAL'], { code: null });
    // The digest came from the fenced scoped pricing read, not from a caller.
    expect(mock.pricingProfileVersion.findMany).toHaveBeenCalled();
  });

  it('refuses when the record binds a different pricing configuration', async () => {
    issue({ pricingDigest: OTHER_PRICING_DIGEST });
    const { tx } = txFixture();
    await expect(requireMarketplaceSalesAdmission(tx, ['DIGITAL'], { code: null }))
      .rejects.toMatchObject({ code: 'MARKETPLACE_UNAVAILABLE' });
  });

  it('refuses when the live locked configuration is no longer the one the record binds', async () => {
    // Same record, different live pricing: the comparison is against the
    // configuration the sale would use, so a re-priced scope must not admit.
    const { tx } = txFixture({ lockedConfiguration: OTHER_CONFIGURATION });
    await expect(requireMarketplaceSalesAdmission(tx, ['DIGITAL'], { code: null }))
      .rejects.toMatchObject({ code: 'MARKETPLACE_UNAVAILABLE' });
  });
});

describe('stage 2 — the final quote gate checks the priced configuration and the listing allowlist', () => {
  it('admits a basket priced with the bound configuration and containing an approved listing', async () => {
    const { tx } = txFixture();
    await requireMarketplaceQuoteAdmission(tx, ['DIGITAL'], CONFIGURATION, PERSONAL_USE_LICENSE, [LISTING_DIGEST]);
  });

  it('refuses a basket priced with a different configuration', async () => {
    const { tx } = txFixture();
    await expect(requireMarketplaceQuoteAdmission(tx, ['DIGITAL'], OTHER_CONFIGURATION, PERSONAL_USE_LICENSE, [LISTING_DIGEST]))
      .rejects.toMatchObject({ code: 'MARKETPLACE_UNAVAILABLE' });
  });

  it('refuses a listing the record did not approve', async () => {
    const { tx } = txFixture();
    await expect(requireMarketplaceQuoteAdmission(tx, ['DIGITAL'], CONFIGURATION, PERSONAL_USE_LICENSE, [UNAPPROVED_LISTING_DIGEST]))
      .rejects.toMatchObject({ code: 'MARKETPLACE_UNAVAILABLE' });
  });

  it('refuses a mixed basket in which only one listing is approved', async () => {
    const { tx } = txFixture();
    await expect(requireMarketplaceQuoteAdmission(tx, ['DIGITAL'], CONFIGURATION, PERSONAL_USE_LICENSE, [LISTING_DIGEST, UNAPPROVED_LISTING_DIGEST]))
      .rejects.toMatchObject({ code: 'MARKETPLACE_UNAVAILABLE' });
  });

  it('refuses a final gate that names no listing at all, rather than skipping the allowlist', async () => {
    const { tx } = txFixture();
    await expect(requireMarketplaceQuoteAdmission(tx, ['DIGITAL'], CONFIGURATION, PERSONAL_USE_LICENSE, []))
      .rejects.toMatchObject({ code: 'MARKETPLACE_UNAVAILABLE' });
  });
});

describe('stages 3 and 4 — payment admission uses the accepted quote\'s own stored basis', () => {
  it('admits attempt creation and issuance revalidation against the accepted basis', async () => {
    const { tx } = txFixture();
    const basis = await acceptedQuoteAdmissionBasis(tx, QUOTE_ID);
    expect(basis).not.toBeNull();
    await requireMarketplaceSalesAdmission(tx, ['DIGITAL'], { basis: basis! });
    // Issuance revalidation repeats the same check rather than trusting the
    // earlier admission in this transaction.
    await requireMarketplaceSalesAdmission(tx, ['DIGITAL'], { basis: basis! });
  });

  it('refuses when the accepted quote was priced with a configuration the record does not bind', async () => {
    const { tx } = txFixture({ quoteConfiguration: OTHER_CONFIGURATION });
    const basis = await acceptedQuoteAdmissionBasis(tx, QUOTE_ID);
    expect(basis).not.toBeNull();
    await expect(requireMarketplaceSalesAdmission(tx, ['DIGITAL'], { basis: basis! }))
      .rejects.toMatchObject({ code: 'MARKETPLACE_UNAVAILABLE' });
  });

  it('refuses when the accepted quote carries a listing the record did not approve', async () => {
    const { tx } = txFixture({ quoteListingDigest: UNAPPROVED_LISTING_DIGEST });
    const basis = await acceptedQuoteAdmissionBasis(tx, QUOTE_ID);
    expect(basis).not.toBeNull();
    await expect(requireMarketplaceSalesAdmission(tx, ['DIGITAL'], { basis: basis! }))
      .rejects.toMatchObject({ code: 'MARKETPLACE_UNAVAILABLE' });
  });

  it('keeps sold terms authoritative after the live scope is re-priced', async () => {
    // The quote's own immutable version still holds the bound configuration, so
    // payment admits; a fresh preflight against today's configuration refuses.
    const { tx } = txFixture({ lockedConfiguration: OTHER_CONFIGURATION });
    const basis = await acceptedQuoteAdmissionBasis(tx, QUOTE_ID);
    expect(basis).not.toBeNull();
    await requireMarketplaceSalesAdmission(tx, ['DIGITAL'], { basis: basis! });
    await expect(requireMarketplaceSalesAdmission(tx, ['DIGITAL'], { code: null }))
      .rejects.toMatchObject({ code: 'MARKETPLACE_UNAVAILABLE' });
  });

  it('refuses to guess a basis when the accepted quote is unreadable', async () => {
    const { tx, mock } = txFixture();
    // The stored quote row is absent rather than malformed: an unreadable quote
    // must not fall back to the live configuration, so the return type admits
    // null the way the real query does.
    mock.checkoutQuote.findUnique.mockResolvedValue(null);
    expect(await acceptedQuoteAdmissionBasis(tx, QUOTE_ID)).toBeNull();
    expect(await acceptedQuoteAdmissionBasis(tx, null)).toBeNull();
  });
});

describe('the launch record is the authority, not an evidence side-channel', () => {
  it('admits an approved digital listing end to end', async () => {
    const { tx } = txFixture();
    await requireMarketplaceQuoteAdmission(tx, ['DIGITAL'], CONFIGURATION, PERSONAL_USE_LICENSE, [LISTING_DIGEST]);
    const gates = await readMarketplaceAdmission(tx, ['DIGITAL_SALES']);
    expect(gates.DIGITAL_SALES).toEqual({ ready: true, blockers: [] });
  });

  it('refuses when a cited evidence row is no longer retained', async () => {
    const { tx } = txFixture({ retained: false });
    await expect(requireMarketplaceSalesAdmission(tx, ['DIGITAL'], { code: null }))
      .rejects.toMatchObject({ code: 'MARKETPLACE_UNAVAILABLE' });
  });

  it('refuses when the environment is not declared', async () => {
    vi.stubEnv('AUTH_ENVIRONMENT', '');
    const { tx } = txFixture();
    await expect(requireMarketplaceSalesAdmission(tx, ['DIGITAL'], { code: null }))
      .rejects.toMatchObject({ code: 'MARKETPLACE_UNAVAILABLE' });
  });

  it('refuses when only one approval root is configured', async () => {
    vi.stubEnv('AUTH_BOOTSTRAP_ROOTS_LOCAL', `${ROOT_ONE.keyId}:${ROOT_ONE.spki}`);
    const { tx } = txFixture();
    await expect(requireMarketplaceSalesAdmission(tx, ['DIGITAL'], { code: null }))
      .rejects.toMatchObject({ code: 'MARKETPLACE_UNAVAILABLE' });
  });

  it('refuses a record bound to a release other than the running build', async () => {
    issue({ releaseSha: 'b'.repeat(40) });
    const { tx } = txFixture();
    await expect(requireMarketplaceSalesAdmission(tx, ['DIGITAL'], { code: null }))
      .rejects.toMatchObject({ code: 'MARKETPLACE_UNAVAILABLE' });
  });

  it('refuses a record that has expired', async () => {
    issue({
      issuedAt: new Date(Date.now() - 40 * 24 * 60 * 60_000).toISOString(),
      expiresAt: new Date(Date.now() - 10 * 24 * 60 * 60_000).toISOString(),
    });
    const { tx } = txFixture();
    await expect(requireMarketplaceSalesAdmission(tx, ['DIGITAL'], { code: null }))
      .rejects.toMatchObject({ code: 'MARKETPLACE_UNAVAILABLE' });
  });

  it('refuses a record whose content was altered after signing', async () => {
    issue();
    state.record.pricingDigest = PRICING_DIGEST; // unchanged digest, changed content
    (state.record as Record<string, unknown>).beneficiaryAccountId = 'account-someone-else';
    const { tx } = txFixture();
    await expect(requireMarketplaceSalesAdmission(tx, ['DIGITAL'], { code: null }))
      .rejects.toMatchObject({ code: 'MARKETPLACE_UNAVAILABLE' });
  });
});

describe('physical sales and production stay refused by this build', () => {
  it('refuses a physical sale even though the record verifies and pricing matches', async () => {
    const { tx } = txFixture();
    await expect(requireMarketplaceSalesAdmission(tx, ['PHYSICAL'], { code: null }))
      .rejects.toMatchObject({ code: 'MARKETPLACE_UNAVAILABLE' });
  });

  it('refuses production admission', async () => {
    const { tx } = txFixture();
    await expect(requireMarketplaceProductionAdmission(tx))
      .rejects.toMatchObject({ code: 'MARKETPLACE_UNAVAILABLE' });
  });

  it('reports digital sales ready while physical sales and production stay structurally refused', async () => {
    const { tx } = txFixture();
    const gates = await readMarketplaceAdmission(tx);
    expect(gates.DIGITAL_SALES.ready).toBe(true);
    expect(gates.PHYSICAL_SALES.ready).toBe(false);
    expect(gates.PHYSICAL_SALES.blockers).toContain('BUILD_NOT_READY');
    expect(gates.PRODUCTION.ready).toBe(false);
    expect(gates.PRODUCTION.blockers).toContain('BUILD_NOT_READY');
  });
});
