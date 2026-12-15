import type { Prisma } from '@prisma/client';
import { z } from 'zod';
import { personalLicenseSchema } from './license';
import { readCheckoutShutdownFences } from './checkout-shutdown-fence';
import { lockPricingConfiguration, pricingDependencyVector } from './pricing/profiles';
import { selectedScopedPricingVersion } from './pricing/scopes';
import { readinessDigest, readinessHash, readinessPolicyContentDigest, requiredPolicies, salesScopesForFormats,
  type ReadinessPolicyKind, type ReadinessScope } from './readiness-policy';
import { loadReadinessDeploymentAuthority } from './readiness-deployment';
import { loadScopedReadinessBundle } from './readiness-store';
import { evaluateScopedReadiness, type ReadinessAuthorityBundle, type ReadinessExpectedAuthority,
  type ScopedReadinessGate } from './readiness-authority';
import { evaluateMarketplaceAdmission, MARKETPLACE_BUILD_CAPABILITIES, MarketplaceUnavailable } from './readiness';
import { digitalLaunchEvidence, digitalScopeGate, LAUNCH_AUTHORIZED_SCOPES } from './launch-authority';

export type MarketplaceSalesFormat = 'DIGITAL' | 'PHYSICAL';
const formatsSchema = z.array(z.enum(['DIGITAL', 'PHYSICAL'])).min(1).max(1000);
const economicPolicySchema = z.object({ componentDigests: z.array(readinessDigest).min(1).max(128)
  .refine(values => values.every((value, index) => index === 0 || values[index - 1] < value)) });
const digitalTermsSchema = z.object({ license: personalLicenseSchema });
type CheckoutPolicyBasis = { pricing: ReturnType<typeof pricingDependencyVector>; license: unknown };
/**
 * What a sale path proves about the configuration it is admitting.
 *
 * `pricing` is the dependency vector of the configuration actually being sold,
 * `license` the terms being accepted, and `listingDigests` the approved metadata
 * digests of every listing in the basket. The record binds the first; the other
 * two decide whether this basket is the one the record approved.
 *
 * `listingDigests` is omitted only by the release-first preflight, which runs
 * before a basket's listings are resolved. The final gate on every sale path
 * must supply it.
 */
export interface MarketplaceAdmissionBasis extends CheckoutPolicyBasis {
  listingDigests?: readonly string[];
}
const salesFormatsByScope = { DIGITAL_SALES: 'DIGITAL', PHYSICAL_SALES: 'PHYSICAL' } as const;
type SalesScope = keyof typeof salesFormatsByScope;

/** A manifest names one immutable policy document per kind. Explicitly reviewed
 * variants (e.g. Standard and a promotion) may share that document. Match only
 * the applicable components, and authenticate the entire document before use. */
async function matchesCheckoutPolicies(tx: Prisma.TransactionClient, expected: ReadinessExpectedAuthority,
  basis: CheckoutPolicyBasis): Promise<boolean> {
  const applicable = requiredPolicies(expected.scope);
  const components = basis.pricing.references.filter(ref => applicable.includes(ref.kind));
  const kinds: ReadinessPolicyKind[] = components.map(ref => ref.kind);
  const digital = expected.scope === 'DIGITAL_SALES';
  if (digital) kinds.push('DIGITAL_TERMS');
  const references = expected.references.filter(ref => kinds.includes(ref.kind));
  if (references.length !== kinds.length || new Set(references.map(ref => ref.kind)).size !== kinds.length) return false;
  const rows = await tx.$queryRaw<{ id: string; kind: ReadinessPolicyKind; content: unknown }[]>`
    SELECT "id", "kind", "content" FROM "ReadinessPolicyVersion"
    WHERE "environmentId" = ${expected.environmentId} AND "id" = ANY(${references.map(ref => ref.policyId).sort()}::text[])`;
  if (rows.length !== references.length) return false;
  try {
    return references.every(ref => {
      const row = rows.find(row => row.id === ref.policyId && row.kind === ref.kind);
      if (!row || readinessPolicyContentDigest(expected.environmentId, ref.kind, row.content) !== ref.contentDigest) return false;
      if (ref.kind === 'DIGITAL_TERMS') {
        return readinessHash(digitalTermsSchema.parse(row.content).license) === readinessHash(basis.license);
      }
      const component = components.find(component => component.kind === ref.kind);
      return !!component && economicPolicySchema.parse(row.content).componentDigests.includes(component.componentDigest);
    });
  } catch { return false; }
}

/** Establishes the approved pricing digest from the locked configuration when the
 * caller has not already resolved one.
 *
 * This is what closes the quote-less admission paths. A preflight that runs
 * before a basket is priced must still compare the launch record's pricing
 * digest against the configuration the sale will actually use; comparing against
 * nothing is not a weaker check, it is no check at all, and it made every sale
 * path refuse. Derivation happens inside the same pricing fence the sale uses.
 *
 * Only the scopes this build authorises contribute. A scope the launch record
 * cannot open must never lend a digest that would make an unauthorisable basket
 * look priced, and the pricing composite for such a basket is not the one the
 * record bound anyway.
 *
 * `code` is the selection code the sale will use, so the derived winner is the
 * same composite the final gate will price. An unconfigured or inconsistent
 * scope is a refusal, never a fallback. */
async function lockedPricingDigest(tx: Prisma.TransactionClient,
  formats: readonly MarketplaceSalesFormat[], code: string | null): Promise<string | null> {
  if (!formats.length) return null;
  try {
    const selected = await selectedScopedPricingVersion(tx, formats, code, () => new Date());
    return readinessHash(selected.pricingDependencies);
  } catch { return null; }
}

/** Shared configuration fence must precede order, asset, or operator row locks.
 * Revocation uses this same fence. No provider I/O occurs during admission. */
async function readAdmission(tx: Prisma.TransactionClient, scopes: readonly ReadinessScope[],
  basis?: MarketplaceAdmissionBasis, code: string | null = null) {
  await lockPricingConfiguration(tx);
  await tx.$queryRaw`SELECT "id" FROM "MarketplaceControl" WHERE "id" = 'marketplace' FOR SHARE`;
  const controls = await tx.marketplaceControl.findUnique({ where: { id: 'marketplace' } });
  const now = Date.now();
  const deployment = loadReadinessDeploymentAuthority(now);
  const requested = [...new Set(scopes)];
  // The launch record is the scoped authority for the scopes this build
  // authorises; every other scope keeps the custody chain. The two are never
  // consulted for the same scope, so the record is a replacement rather than a
  // second authority running alongside the old one.
  const launchScopes = requested.filter((scope): scope is SalesScope =>
    scope !== 'PRODUCTION' && LAUNCH_AUTHORIZED_SCOPES.includes(scope));
  const custodyScopes = requested.filter(scope => !LAUNCH_AUTHORIZED_SCOPES.includes(scope));
  // Advisory waits do not refresh RepeatableRead snapshots. A revocation also
  // updates these derived rows; FOR SHARE must fail on an obsolete snapshot.
  // Never catch serialization failures and then evaluate stale evidence.
  const fenceRows = deployment && custodyScopes.length ? await tx.$queryRaw<{ scope: ReadinessScope }[]>`
    SELECT "scope" FROM "ReadinessAdmissionFence"
    WHERE "environmentId" = ${Object.values(deployment.expected)[0]!.environmentId}
      AND "scope" = ANY(${custodyScopes}::"ReadinessScope"[])
    ORDER BY "scope" FOR SHARE` : [];
  const salesScopes = requested.filter(scope => scope !== 'PRODUCTION');
  // Suspension is an independent negative control and must not be conditioned on
  // deployment authority. Previously both the fence read and the suspension loop
  // were skipped whenever that authority was absent, so a raised shutdown fence
  // was invisible: admission reported a generic trust failure instead of
  // CHECKOUT_SUSPENDED, and the emergency control could not be evidenced.
  const shutdownFences = salesScopes.length
    ? await readCheckoutShutdownFences(tx, salesScopes.map(scope => salesFormatsByScope[scope]))
    : [];
  // Commercial and retention evidence comes from the compiled launch record and
  // the retained rows it cites. The record binds a pricing digest, so every
  // admission establishes one before comparing it: from the basis the caller
  // resolved, or from the locked pricing configuration for a preflight that runs
  // before a basket is priced. It is never null by omission.
  const currentPricingDigest = basis
    ? readinessHash(basis.pricing)
    : await lockedPricingDigest(tx, launchScopes.map(scope => salesFormatsByScope[scope]).sort(), code);
  const launch = await digitalLaunchEvidence(tx, { currentPricingDigest });
  const scoped: Partial<Record<ReadinessScope, ScopedReadinessGate>> = {};
  const bundles: Partial<Record<ReadinessScope, ReadinessAuthorityBundle | null>> = {};
  const policyMatches: Partial<Record<ReadinessScope, boolean>> = {};
  for (const scope of custodyScopes) {
    const expected = deployment?.expected[scope];
    if (!deployment || !expected || !fenceRows.some(row => row.scope === scope)) {
      scoped[scope] = { ready: false, blockers: [!deployment || expected ? 'TRUST_UNAVAILABLE' : 'APPROVAL_MISSING'] };
      continue;
    }
    try { bundles[scope] = await loadScopedReadinessBundle(tx, expected, deployment.trust, now); }
    catch { scoped[scope] = { ready: false, blockers: ['TECHNICAL_EVIDENCE_REJECTED'] }; }
    if (basis && scope !== 'PRODUCTION' && bundles[scope]) {
      policyMatches[scope] = await matchesCheckoutPolicies(tx, expected, basis);
    }
  }
  // Evaluate all loaded scopes after every database wait, using one fresh clock.
  const checkedAt = Date.now();
  for (const scope of custodyScopes) {
    const expected = deployment?.expected[scope];
    if (!deployment || !expected || scoped[scope]) continue;
    const gate = evaluateScopedReadiness(bundles[scope], expected, deployment.trust, checkedAt);
    scoped[scope] = gate.ready && basis && scope !== 'PRODUCTION' && policyMatches[scope] !== true
      ? { ready: false, blockers: ['POLICY_CHANGED'] } : gate;
  }
  // Authorised scopes take their gate from the launch record alone: a verified,
  // unexpired, correctly bound record; every cited evidence row retained; the
  // pricing digest equal to the digest of the configuration being admitted; and,
  // on a sale path, every listing in the basket on the record's allowlist.
  for (const scope of launchScopes) scoped[scope] = digitalScopeGate(launch, basis?.listingDigests);
  const gates = evaluateMarketplaceAdmission({ controls, env: process.env, now: new Date(checkedAt),
    capabilities: MARKETPLACE_BUILD_CAPABILITIES, scoped, authorizedScopes: LAUNCH_AUTHORIZED_SCOPES,
    evidence: {
      commercialConfigurationApproved: launch.commercialConfigurationApproved,
      storageRetentionVerified: launch.authorityVerified && launch.retentionVerified,
    } });
  // Suspension is a negative authority only. It applies to each sales format,
  // including when the quote is mixed, and never gates already-paid production.
  // Unconditional: a missing fence row fails closed, and a raised incident is
  // always reported, whether or not deployment authority is present.
  for (const scope of salesScopes) {
    const fence = shutdownFences.find(row => row.format === salesFormatsByScope[scope]);
    if (fence?.incidentGeneration === null) continue;
    const blocker = fence ? 'CHECKOUT_SUSPENDED' : 'TRUST_UNAVAILABLE';
    gates[scope].ready = false;
    if (!gates[scope].blockers.includes(blocker)) gates[scope].blockers.push(blocker);
  }
  return gates;
}

export function readMarketplaceAdmission(tx: Prisma.TransactionClient,
  scopes: readonly ReadinessScope[] = ['DIGITAL_SALES', 'PHYSICAL_SALES', 'PRODUCTION']) {
  return readAdmission(tx, scopes);
}

function salesFormats(formats: readonly MarketplaceSalesFormat[]) {
  let selected: MarketplaceSalesFormat[];
  try { selected = formatsSchema.parse(formats); }
  catch { throw new MarketplaceUnavailable('checkout'); }
  return [...new Set(selected)].sort();
}

async function requireSales(tx: Prisma.TransactionClient, formats: readonly MarketplaceSalesFormat[],
  basis?: MarketplaceAdmissionBasis, code: string | null = null) {
  const scopes = salesScopesForFormats(formats);
  const required: ReadinessScope[] = scopes.includes('PHYSICAL_SALES') ? [...scopes, 'PRODUCTION'] : scopes;
  const gates = await readAdmission(tx, required, basis, code);
  if (scopes.some(scope => !gates[scope].ready)) throw new MarketplaceUnavailable('checkout');
}

/** What a caller proves about the sale it is admitting.
 *
 * `basis` is the resolved configuration and, on a sale path, the basket's
 * listing digests. `code` is the selection code used to derive the digest from
 * the locked pricing configuration when `basis` is absent, which only the
 * release-first preflight does: it runs before a basket is priced, so it cannot
 * supply a basis, but it must still check the record's pricing binding. */
export interface MarketplaceSalesAdmission {
  basis?: MarketplaceAdmissionBasis;
  code?: string | null;
}

/** Release-first preflight and payment admission.
 *
 * There is no basis-free call any more: the parameter is required so a new sale
 * path cannot reintroduce the quote-less admission that made every basket
 * refuse. A preflight supplies `code` and lets the digest be derived inside the
 * pricing fence; a payment path supplies the accepted quote's stored `basis`. */
export async function requireMarketplaceSalesAdmission(tx: Prisma.TransactionClient,
  formats: readonly MarketplaceSalesFormat[], admission: MarketplaceSalesAdmission): Promise<void> {
  await requireSales(tx, salesFormats(formats), admission.basis, admission.code ?? null);
}

/** Mandatory final quote gate. Inputs are from the locked, verified pricing
 * composite and exact quote snapshot, never from a request or payment replay.
 *
 * `listingDigests` is required rather than optional: this is the gate every sale
 * path must pass, so it must always check the record's approved-listing
 * allowlist against the basket actually being sold. */
export async function requireMarketplaceQuoteAdmission(tx: Prisma.TransactionClient,
  formats: readonly MarketplaceSalesFormat[], configuration: unknown, license: unknown,
  listingDigests: readonly string[]): Promise<void> {
  const selected = salesFormats(formats);
  const pricing = pricingDependencyVector(configuration, selected);
  await requireSales(tx, selected, { pricing, license, listingDigests });
}

/** Existing paid fulfillment has its own authority, not a sales prerequisite. */
export async function requireMarketplaceProductionAdmission(tx: Prisma.TransactionClient): Promise<void> {
  const gates = await readMarketplaceAdmission(tx, ['PRODUCTION']);
  if (!gates.PRODUCTION.ready) throw new MarketplaceUnavailable('production');
}
