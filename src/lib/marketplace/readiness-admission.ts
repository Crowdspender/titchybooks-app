import type { Prisma } from '@prisma/client';
import { z } from 'zod';
import { personalLicenseSchema } from './license';
import { readCheckoutShutdownFences } from './checkout-shutdown-fence';
import { lockPricingConfiguration, pricingDependencyVector } from './pricing/profiles';
import { readinessDigest, readinessHash, readinessPolicyContentDigest, requiredPolicies, salesScopesForFormats,
  type ReadinessPolicyKind, type ReadinessScope } from './readiness-policy';
import { loadReadinessDeploymentAuthority } from './readiness-deployment';
import { loadScopedReadinessBundle } from './readiness-store';
import { evaluateScopedReadiness, type ReadinessAuthorityBundle, type ReadinessExpectedAuthority,
  type ScopedReadinessGate } from './readiness-authority';
import { evaluateMarketplaceAdmission, MARKETPLACE_BUILD_CAPABILITIES, MarketplaceUnavailable } from './readiness';

export type MarketplaceSalesFormat = 'DIGITAL' | 'PHYSICAL';
const formatsSchema = z.array(z.enum(['DIGITAL', 'PHYSICAL'])).min(1).max(1000);
const economicPolicySchema = z.object({ componentDigests: z.array(readinessDigest).min(1).max(128)
  .refine(values => values.every((value, index) => index === 0 || values[index - 1] < value)) });
const digitalTermsSchema = z.object({ license: personalLicenseSchema });
type CheckoutPolicyBasis = { pricing: ReturnType<typeof pricingDependencyVector>; license: unknown };
const salesFormatsByScope = { DIGITAL_SALES: 'DIGITAL', PHYSICAL_SALES: 'PHYSICAL' } as const;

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

/** Shared configuration fence must precede order, asset, or operator row locks.
 * Revocation uses this same fence. No provider I/O occurs during admission. */
async function readAdmission(tx: Prisma.TransactionClient, scopes: readonly ReadinessScope[], quote?: CheckoutPolicyBasis) {
  await lockPricingConfiguration(tx);
  await tx.$queryRaw`SELECT "id" FROM "MarketplaceControl" WHERE "id" = 'marketplace' FOR SHARE`;
  const controls = await tx.marketplaceControl.findUnique({ where: { id: 'marketplace' } });
  const now = Date.now();
  const deployment = loadReadinessDeploymentAuthority(now);
  // Advisory waits do not refresh RepeatableRead snapshots. A revocation also
  // updates these derived rows; FOR SHARE must fail on an obsolete snapshot.
  // Never catch serialization failures and then evaluate stale evidence.
  const fenceRows = deployment ? await tx.$queryRaw<{ scope: ReadinessScope }[]>`
    SELECT "scope" FROM "ReadinessAdmissionFence"
    WHERE "environmentId" = ${Object.values(deployment.expected)[0]!.environmentId}
      AND "scope" = ANY(${[...new Set(scopes)]}::"ReadinessScope"[])
    ORDER BY "scope" FOR SHARE` : [];
  const salesScopes = [...new Set(scopes)].filter(scope => scope !== 'PRODUCTION');
  const shutdownFences = deployment && salesScopes.length ? await readCheckoutShutdownFences(tx, salesScopes.map(scope => salesFormatsByScope[scope])) : [];
  const scoped: Partial<Record<ReadinessScope, ScopedReadinessGate>> = {};
  const bundles: Partial<Record<ReadinessScope, ReadinessAuthorityBundle | null>> = {};
  const policyMatches: Partial<Record<ReadinessScope, boolean>> = {};
  for (const scope of new Set(scopes)) {
    const expected = deployment?.expected[scope];
    if (!deployment || !expected || !fenceRows.some(row => row.scope === scope)) {
      scoped[scope] = { ready: false, blockers: [!deployment || expected ? 'TRUST_UNAVAILABLE' : 'APPROVAL_MISSING'] };
      continue;
    }
    try { bundles[scope] = await loadScopedReadinessBundle(tx, expected, deployment.trust, now); }
    catch { scoped[scope] = { ready: false, blockers: ['TECHNICAL_EVIDENCE_REJECTED'] }; }
    if (quote && scope !== 'PRODUCTION' && bundles[scope]) {
      policyMatches[scope] = await matchesCheckoutPolicies(tx, expected, quote);
    }
  }
  // Evaluate all loaded scopes after every database wait, using one fresh clock.
  const checkedAt = Date.now();
  for (const scope of new Set(scopes)) {
    const expected = deployment?.expected[scope];
    if (!deployment || !expected || scoped[scope]) continue;
    const gate = evaluateScopedReadiness(bundles[scope], expected, deployment.trust, checkedAt);
    scoped[scope] = gate.ready && quote && scope !== 'PRODUCTION' && policyMatches[scope] !== true
      ? { ready: false, blockers: ['POLICY_CHANGED'] } : gate;
  }
  const gates = evaluateMarketplaceAdmission({ controls, env: process.env, now: new Date(checkedAt),
    capabilities: MARKETPLACE_BUILD_CAPABILITIES, scoped });
  // Suspension is a negative authority only. It applies to each sales format,
  // including when the quote is mixed, and never gates already-paid production.
  if (deployment) {
    for (const scope of salesScopes) {
      const fence = shutdownFences.find(row => row.format === salesFormatsByScope[scope]);
      if (fence?.incidentGeneration === null) continue;
      const blocker = fence ? 'CHECKOUT_SUSPENDED' : 'TRUST_UNAVAILABLE';
      gates[scope].ready = false;
      if (!gates[scope].blockers.includes(blocker)) gates[scope].blockers.push(blocker);
    }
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

async function requireSales(tx: Prisma.TransactionClient, formats: readonly MarketplaceSalesFormat[], quote?: CheckoutPolicyBasis) {
  const scopes = salesScopesForFormats(formats);
  const required: ReadinessScope[] = scopes.includes('PHYSICAL_SALES') ? [...scopes, 'PRODUCTION'] : scopes;
  const gates = await readAdmission(tx, required, quote);
  if (scopes.some(scope => !gates[scope].ready)) throw new MarketplaceUnavailable('checkout');
}

/** Format-only preflight and payment admission for already accepted terms. */
export async function requireMarketplaceSalesAdmission(tx: Prisma.TransactionClient,
  formats: readonly MarketplaceSalesFormat[]): Promise<void> {
  await requireSales(tx, salesFormats(formats));
}

/** Mandatory final quote gate. Inputs are from the locked, verified pricing
 * composite and exact quote snapshot, never from a request or payment replay. */
export async function requireMarketplaceQuoteAdmission(tx: Prisma.TransactionClient,
  formats: readonly MarketplaceSalesFormat[], configuration: unknown, license: unknown): Promise<void> {
  const selected = salesFormats(formats);
  const pricing = pricingDependencyVector(configuration, selected);
  await requireSales(tx, selected, { pricing, license });
}

/** Existing paid fulfillment has its own authority, not a sales prerequisite. */
export async function requireMarketplaceProductionAdmission(tx: Prisma.TransactionClient): Promise<void> {
  const gates = await readMarketplaceAdmission(tx, ['PRODUCTION']);
  if (!gates.PRODUCTION.ready) throw new MarketplaceUnavailable('production');
}
