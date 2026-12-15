import type { MarketplaceControl } from '@prisma/client';
import type { ReadinessScope } from './readiness-policy';
import type { ReadinessAuthorityBlocker, ScopedReadinessGate } from './readiness-authority';

export type MarketplaceCapability = 'catalog' | 'listings' | 'checkout' | 'production';

// Environment flags cannot activate a partially implemented release. Advance each
// capability only with its regression evidence.
//
// `checkout` is advanced for the digital pilot: the compiled two-signature
// launch record is the scoped authority for DIGITAL_SALES, and every checkout
// path now verifies it end to end (release identity, pricing digest, approved
// listings, retained evidence) plus the shutdown fence. `production` stays off
// so fulfilment cannot be opened by this build, and `evaluateMarketplaceAdmission`
// independently refuses any scope outside LAUNCH_AUTHORIZED_SCOPES, so physical
// sales and production stay refused structurally rather than incidentally.
export const MARKETPLACE_BUILD_CAPABILITIES: Readonly<Record<MarketplaceCapability, boolean>> = Object.freeze({
  catalog: false,
  listings: false,
  checkout: true,
  production: false,
});

export type MarketplaceBlocker =
  | 'BUILD_NOT_READY' | 'DEPLOYMENT_DISABLED' | 'CONTROL_MISSING' | 'CONTROL_DISABLED'
  | 'RELEASE_NOT_APPROVED' | 'STRIPE_CONFIGURATION_MISSING' | 'STRIPE_MODE_MISMATCH'
  | 'COMMERCIAL_CONFIGURATION_UNAPPROVED' | 'STORAGE_RETENTION_UNVERIFIED'
  | 'PRODUCTION_CREDENTIAL_MISSING';

export interface MarketplaceGate {
  ready: boolean;
  blockers: MarketplaceBlocker[];
}

export type MarketplaceControls = Pick<MarketplaceControl,
  'catalogEnabled' | 'listingsEnabled' | 'checkoutEnabled' | 'productionEnabled' |
  'releaseApprovedAt' | 'releaseApprovedById' | 'releaseReference'>;

/** Server-verified evidence, never supplied from a request body or public DTO. */
export interface MarketplaceReadinessEvidence {
  commercialConfigurationApproved: boolean;
  storageRetentionVerified: boolean;
}

const environmentFlags: Record<MarketplaceCapability, string> = {
  catalog: 'MARKETPLACE_CATALOG_ENABLED',
  listings: 'MARKETPLACE_LISTINGS_ENABLED',
  checkout: 'MARKETPLACE_CHECKOUT_ENABLED',
  production: 'MARKETPLACE_PRODUCTION_ENABLED',
};
const controlFlags = {
  catalog: 'catalogEnabled', listings: 'listingsEnabled',
  checkout: 'checkoutEnabled', production: 'productionEnabled',
} as const;

/** Configuration checks are not provider verification. Issuance must still
 * retrieve and verify the Stripe account and canonical payment facts. */
export function stripeMarketplaceConfigurationBlockers(
  env: Record<string, string | undefined>,
): MarketplaceBlocker[] {
  const key = env.STRIPE_SECRET_KEY ?? '';
  const mode = env.MARKETPLACE_STRIPE_MODE;
  if (!/^sk_(test|live)_[A-Za-z0-9]+$/.test(key) ||
      !/^whsec_[A-Za-z0-9]+$/.test(env.STRIPE_WEBHOOK_SECRET ?? '') ||
      !/^acct_[A-Za-z0-9]+$/.test(env.MARKETPLACE_STRIPE_ACCOUNT_ID ?? '') ||
      !['test', 'live'].includes(mode ?? '')) {
    return ['STRIPE_CONFIGURATION_MISSING'];
  }
  return key.startsWith(`sk_${mode}_`) ? [] : ['STRIPE_MODE_MISMATCH'];
}

/** Shared credential validation for readiness and production request admission. */
export function productionCredentialConfigured(env: Record<string, string | undefined>): boolean {
  const credential = env.MARKETPLACE_PRODUCTION_SECRET ?? '';
  return credential.length >= 32 && credential.length <= 512 && /^[A-Za-z0-9_-]+$/.test(credential) && credential !== env.CRON_SECRET;
}

/** Pure readiness evaluation; no caching or provider calls. Disabling new sales
 * does not gate webhooks, reconciliation, purchased access, or accounting. */
export function evaluateMarketplaceReadiness(input: {
  controls: MarketplaceControls | null;
  env: Record<string, string | undefined>;
  evidence: MarketplaceReadinessEvidence;
  capabilities: Readonly<Record<MarketplaceCapability, boolean>>;
  now: Date;
}): Record<MarketplaceCapability, MarketplaceGate> {
  const { controls, env, evidence, capabilities, now } = input;
  const result = {} as Record<MarketplaceCapability, MarketplaceGate>;
  for (const capability of Object.keys(environmentFlags) as MarketplaceCapability[]) {
    const blockers: MarketplaceBlocker[] = [];
    if (capabilities[capability] !== true) blockers.push('BUILD_NOT_READY');
    if (env[environmentFlags[capability]] !== 'true') blockers.push('DEPLOYMENT_DISABLED');
    if (!controls) blockers.push('CONTROL_MISSING');
    else if (controls[controlFlags[capability]] !== true) blockers.push('CONTROL_DISABLED');
    if (capability === 'checkout') {
      const approvedAt = controls?.releaseApprovedAt?.getTime();
      if (approvedAt === undefined || !Number.isFinite(approvedAt) || !Number.isFinite(now.getTime()) ||
          approvedAt > now.getTime() || !controls?.releaseApprovedById?.trim() || !controls.releaseReference?.trim()) {
        blockers.push('RELEASE_NOT_APPROVED');
      }
      blockers.push(...stripeMarketplaceConfigurationBlockers(env));
      if (evidence.commercialConfigurationApproved !== true) blockers.push('COMMERCIAL_CONFIGURATION_UNAPPROVED');
      if (evidence.storageRetentionVerified !== true) blockers.push('STORAGE_RETENTION_UNVERIFIED');
    }
    if (capability === 'production') {
      if (!productionCredentialConfigured(env)) {
        blockers.push('PRODUCTION_CREDENTIAL_MISSING');
      }
    }
    result[capability] = { ready: blockers.length === 0, blockers };
  }
  return result;
}

export type MarketplaceAdmissionBlocker = MarketplaceBlocker | ReadinessAuthorityBlocker | 'FULFILLMENT_NOT_READY' | 'CHECKOUT_SUSPENDED';
export interface MarketplaceAdmissionGate { ready: boolean; blockers: MarketplaceAdmissionBlocker[] }

/** Pure composition only. Runtime callers obtain scoped evidence through the
 * server-owned fenced loader. Physical sales require independently ready
 * production; digital sales never depend on physical or production authority.
 *
 * `evidence` has no default. It used to be hard-coded to approved, which made
 * COMMERCIAL_CONFIGURATION_UNAPPROVED and STORAGE_RETENTION_UNVERIFIED
 * unreachable: the gate asserted evidence it had never checked. A caller that
 * cannot produce verified evidence must pass false and take the blockers.
 *
 * `authorizedScopes` is the build's scope boundary and has no default either. A
 * scope outside it is refused with BUILD_NOT_READY whatever its scoped gate
 * says, so no record, control row, environment flag or custody input can open a
 * scope this build did not authorise.
 *
 * The scope's own evidence blockers are still reported alongside BUILD_NOT_READY
 * rather than discarded. Refusing structurally used to return immediately, which
 * threw away the reason the custody evidence would have refused the scope as
 * well: an operator could see that physical sales were outside this build but
 * not that the approval behind them had been revoked or expired. Reporting them
 * grants nothing, because BUILD_NOT_READY alone keeps the gate closed. */
export function evaluateMarketplaceAdmission(input: {
  controls: MarketplaceControls | null; env: Record<string, string | undefined>;
  capabilities: Readonly<Record<MarketplaceCapability, boolean>>; now: Date;
  scoped: Partial<Record<ReadinessScope, ScopedReadinessGate>>;
  evidence: MarketplaceReadinessEvidence;
  authorizedScopes: readonly ReadinessScope[];
}): Record<ReadinessScope, MarketplaceAdmissionGate> {
  const base = evaluateMarketplaceReadiness(input);
  const authorized = new Set<ReadinessScope>(input.authorizedScopes);
  function combine(scope: ReadinessScope, capability: 'checkout' | 'production'): MarketplaceAdmissionGate {
    const scoped = input.scoped[scope];
    const blockers: MarketplaceAdmissionBlocker[] = [...base[capability].blockers,
      ...(scoped?.blockers ?? ['TRUST_UNAVAILABLE' as const])];
    // A malformed synthetic/adapter result must never grant by empty blockers.
    if (scoped?.ready !== true && !blockers.length) blockers.push('TECHNICAL_EVIDENCE_REJECTED');
    // Structural refusal is absolute and is added last, so no combination of
    // evidence can reach an empty blocker list for a scope this build did not
    // authorise.
    if (!authorized.has(scope)) blockers.push('BUILD_NOT_READY');
    return { ready: blockers.length === 0, blockers: [...new Set(blockers)] };
  }
  const production = combine('PRODUCTION', 'production');
  const digital = combine('DIGITAL_SALES', 'checkout');
  const physical = combine('PHYSICAL_SALES', 'checkout');
  if (!production.ready) { physical.blockers.push('FULFILLMENT_NOT_READY'); physical.ready = false; }
  return { DIGITAL_SALES: digital, PHYSICAL_SALES: physical, PRODUCTION: production };
}

/** Runtime entry point always uses this build's capabilities, not caller flags. */
export function marketplaceReadiness(
  controls: MarketplaceControls | null,
  evidence: MarketplaceReadinessEvidence,
  env: Record<string, string | undefined> = process.env,
  now = new Date(),
) {
  return evaluateMarketplaceReadiness({ controls, evidence, env, now, capabilities: MARKETPLACE_BUILD_CAPABILITIES });
}

export class MarketplaceUnavailable extends Error {
  readonly code = 'MARKETPLACE_UNAVAILABLE';
  readonly status = 503;
  constructor(readonly capability: MarketplaceCapability) {
    super('This marketplace operation is not available. Existing purchases and payment history are retained.');
  }
}

export function requireMarketplaceCapability(
  capability: MarketplaceCapability,
  controls: MarketplaceControls | null,
  evidence: MarketplaceReadinessEvidence,
): void {
  if (!marketplaceReadiness(controls, evidence)[capability].ready) throw new MarketplaceUnavailable(capability);
}
