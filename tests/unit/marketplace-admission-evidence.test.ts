import { describe, expect, it } from 'vitest';
import {
  evaluateMarketplaceAdmission,
  MARKETPLACE_BUILD_CAPABILITIES,
} from '@/lib/marketplace/readiness';
import { LAUNCH_AUTHORIZED_SCOPES } from '@/lib/marketplace/launch-authority';
import type { ScopedReadinessGate } from '@/lib/marketplace/readiness-authority';
import type { ReadinessScope } from '@/lib/marketplace/readiness-policy';

// Regression guard for the vacuous evidence assertion, and for the build's
// scope boundary.
//
// evaluateMarketplaceAdmission used to call evaluateMarketplaceReadiness with
// { commercialConfigurationApproved: true, storageRetentionVerified: true }
// hard-coded, so COMMERCIAL_CONFIGURATION_UNAPPROVED and
// STORAGE_RETENTION_UNVERIFIED were unreachable from any runtime path. The gate
// asserted evidence it had never checked.
//
// `authorizedScopes` is the second half of the same defect class. A scope this
// build did not authorise must be refused structurally, whatever a record, a
// control row, an environment flag or a custody input says about it.

const NOW = new Date('2026-12-11T12:00:00.000Z');

const CONTROLS = {
  catalogEnabled: true,
  listingsEnabled: true,
  checkoutEnabled: true,
  productionEnabled: true,
  releaseApprovedAt: new Date('2026-12-10T00:00:00.000Z'),
  releaseApprovedById: 'account-administrator',
  releaseReference: 'launch-2026-12-11-01',
};

// Every environment flag satisfied, so the only remaining blockers are the ones
// under test.
const ENV = {
  MARKETPLACE_CATALOG_ENABLED: 'true',
  MARKETPLACE_LISTINGS_ENABLED: 'true',
  MARKETPLACE_CHECKOUT_ENABLED: 'true',
  MARKETPLACE_PRODUCTION_ENABLED: 'true',
  STRIPE_SECRET_KEY: 'sk_test_abcdef',
  STRIPE_WEBHOOK_SECRET: 'whsec_abcdef',
  MARKETPLACE_STRIPE_ACCOUNT_ID: 'acct_abcdef',
  MARKETPLACE_STRIPE_MODE: 'test',
  MARKETPLACE_PRODUCTION_SECRET: 'x'.repeat(40),
};

// Annotated rather than `as const`: the gate interface owns a mutable blocker
// array, so a frozen `readonly []` literal is not assignable to it and the
// fixture would silently stop describing what the runtime actually produces.
const READY_SCOPED: Partial<Record<ReadinessScope, ScopedReadinessGate>> = {
  DIGITAL_SALES: { ready: true, blockers: [] },
  PHYSICAL_SALES: { ready: true, blockers: [] },
  PRODUCTION: { ready: true, blockers: [] },
};

const ALL_SCOPES: readonly ReadinessScope[] = ['DIGITAL_SALES', 'PHYSICAL_SALES', 'PRODUCTION'];

function admit(
  evidence: { commercialConfigurationApproved: boolean; storageRetentionVerified: boolean },
  authorizedScopes: readonly ReadinessScope[] = ALL_SCOPES,
) {
  return evaluateMarketplaceAdmission({
    controls: CONTROLS,
    env: ENV,
    capabilities: MARKETPLACE_BUILD_CAPABILITIES,
    now: NOW,
    scoped: READY_SCOPED,
    authorizedScopes,
    evidence,
  });
}

describe('marketplace admission evidence', () => {
  it('reports unapproved commercial configuration instead of assuming it', () => {
    const gates = admit({ commercialConfigurationApproved: false, storageRetentionVerified: true });
    expect(gates.DIGITAL_SALES.blockers).toContain('COMMERCIAL_CONFIGURATION_UNAPPROVED');
    expect(gates.DIGITAL_SALES.ready).toBe(false);
  });

  it('reports unverified storage retention instead of assuming it', () => {
    const gates = admit({ commercialConfigurationApproved: true, storageRetentionVerified: false });
    expect(gates.DIGITAL_SALES.blockers).toContain('STORAGE_RETENTION_UNVERIFIED');
    expect(gates.DIGITAL_SALES.ready).toBe(false);
  });

  it('never reaches ready while either piece of evidence is unverified', () => {
    const gates = admit({ commercialConfigurationApproved: false, storageRetentionVerified: false });
    expect(gates.DIGITAL_SALES.blockers).toEqual(
      expect.arrayContaining(['COMMERCIAL_CONFIGURATION_UNAPPROVED', 'STORAGE_RETENTION_UNVERIFIED']),
    );
  });

  it('fails closed when a scope produced no gate at all', () => {
    const gates = evaluateMarketplaceAdmission({
      controls: CONTROLS,
      env: ENV,
      capabilities: MARKETPLACE_BUILD_CAPABILITIES,
      now: NOW,
      scoped: {},
      authorizedScopes: ALL_SCOPES,
      evidence: { commercialConfigurationApproved: true, storageRetentionVerified: true },
    });
    expect(gates.DIGITAL_SALES.blockers).toContain('TRUST_UNAVAILABLE');
    expect(gates.DIGITAL_SALES.ready).toBe(false);
  });
});

describe('build scope boundary', () => {
  it('authorises digital sales only', () => {
    expect([...LAUNCH_AUTHORIZED_SCOPES]).toEqual(['DIGITAL_SALES']);
    expect(Object.isFrozen(LAUNCH_AUTHORIZED_SCOPES)).toBe(true);
  });

  it('refuses physical sales and production structurally, whatever else is satisfied', () => {
    // Every capability, flag, control row and scoped gate above is satisfied.
    // Only the build's scope boundary can refuse these two, and it must.
    const gates = admit({ commercialConfigurationApproved: true, storageRetentionVerified: true }, LAUNCH_AUTHORIZED_SCOPES);
    expect(gates.DIGITAL_SALES.ready).toBe(true);
    // Physical sales additionally depend on independently ready production, and
    // production is outside this build too, so both reasons are reported.
    expect(gates.PHYSICAL_SALES.ready).toBe(false);
    expect(gates.PHYSICAL_SALES.blockers).toEqual(expect.arrayContaining(['BUILD_NOT_READY', 'FULFILLMENT_NOT_READY']));
    expect(gates.PRODUCTION).toEqual({ ready: false, blockers: ['BUILD_NOT_READY'] });
  });

  it('does not let an unauthorisable scope borrow a satisfied scoped gate', () => {
    const gates = evaluateMarketplaceAdmission({
      controls: CONTROLS,
      env: ENV,
      capabilities: { catalog: true, listings: true, checkout: true, production: true },
      now: NOW,
      scoped: READY_SCOPED,
      authorizedScopes: LAUNCH_AUTHORIZED_SCOPES,
      evidence: { commercialConfigurationApproved: true, storageRetentionVerified: true },
    });
    expect(gates.PHYSICAL_SALES.ready).toBe(false);
    expect(gates.PHYSICAL_SALES.blockers).toEqual(expect.arrayContaining(['BUILD_NOT_READY', 'FULFILLMENT_NOT_READY']));
    expect(gates.PRODUCTION.blockers).toEqual(['BUILD_NOT_READY']);
  });

  it('still reports why an unauthorisable scope would have been refused', () => {
    // A structural refusal must not hide the custody reason behind it. An
    // operator has to see both that this build does not authorise the scope and
    // that its approval was revoked, and the extra detail must never grant.
    const gates = evaluateMarketplaceAdmission({
      controls: CONTROLS,
      env: ENV,
      capabilities: MARKETPLACE_BUILD_CAPABILITIES,
      now: NOW,
      scoped: { ...READY_SCOPED, PHYSICAL_SALES: { ready: false, blockers: ['APPROVAL_REVOKED' as const] } },
      authorizedScopes: LAUNCH_AUTHORIZED_SCOPES,
      evidence: { commercialConfigurationApproved: true, storageRetentionVerified: true },
    });
    expect(gates.PHYSICAL_SALES.ready).toBe(false);
    expect(gates.PHYSICAL_SALES.blockers).toEqual(expect.arrayContaining(['APPROVAL_REVOKED', 'BUILD_NOT_READY']));
  });

  it('refuses production in this build even with a production credential configured', () => {
    expect(MARKETPLACE_BUILD_CAPABILITIES.production).toBe(false);
    const gates = admit({ commercialConfigurationApproved: true, storageRetentionVerified: true }, LAUNCH_AUTHORIZED_SCOPES);
    expect(gates.PRODUCTION.ready).toBe(false);
    expect(gates.PRODUCTION.blockers).toContain('BUILD_NOT_READY');
  });
});
