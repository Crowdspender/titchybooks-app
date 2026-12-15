import { describe, expect, it } from 'vitest';
import {
  evaluateMarketplaceReadiness, marketplaceReadiness, stripeMarketplaceConfigurationBlockers,
  type MarketplaceCapability, type MarketplaceControls,
} from '@/lib/marketplace/readiness';

const controls: MarketplaceControls = {
  catalogEnabled: true, listingsEnabled: true, checkoutEnabled: true, productionEnabled: true,
  releaseApprovedAt: new Date('2026-01-01T00:00:00Z'), releaseApprovedById: 'synthetic-admin',
  releaseReference: 'Synthetic release acceptance only',
};
const env = {
  MARKETPLACE_CATALOG_ENABLED: 'true', MARKETPLACE_LISTINGS_ENABLED: 'true',
  MARKETPLACE_CHECKOUT_ENABLED: 'true', MARKETPLACE_PRODUCTION_ENABLED: 'true',
  STRIPE_SECRET_KEY: 'sk_test_synthetic', STRIPE_WEBHOOK_SECRET: 'whsec_synthetic',
  MARKETPLACE_STRIPE_ACCOUNT_ID: 'acct_synthetic', MARKETPLACE_STRIPE_MODE: 'test',
  MARKETPLACE_PRODUCTION_SECRET: 'synthetic-production-credential-for-tests', CRON_SECRET: 'synthetic-cron',
};
const evidence = { commercialConfigurationApproved: true, storageRetentionVerified: true };
const now = new Date('2026-02-01T00:00:00Z');
const capabilities = { catalog: true, listings: true, checkout: true, production: true };
const input = { controls, env, evidence, capabilities, now };

describe('marketplace release gates', () => {
  it('cannot activate unfinished code with environment flags and saved approvals', () => {
    const result = marketplaceReadiness(controls, evidence, env, now);
    // Checkout is the only capability that has reached its regression evidence in
    // this build. Every other capability stays refused however the environment
    // flags and the saved release approval look.
    for (const capability of ['catalog', 'listings', 'production'] as MarketplaceCapability[]) {
      expect(result[capability].ready).toBe(false);
      expect(result[capability].blockers).toContain('BUILD_NOT_READY');
    }
    expect(result.checkout).toEqual({ ready: true, blockers: [] });
  });
  it('evaluates fully configured synthetic capabilities without claiming provider verification', () => {
    for (const gate of Object.values(evaluateMarketplaceReadiness(input))) {
      expect(gate).toEqual({ ready: true, blockers: [] });
    }
  });
  it.each(['', '1', 'TRUE', ' true', 'false', 'yes'])('requires exact opt-in, not truthy flag %j', value => {
    const checkout = evaluateMarketplaceReadiness({ ...input, env: { ...env, MARKETPLACE_CHECKOUT_ENABLED: value } }).checkout;
    expect(checkout).toEqual({ ready: false, blockers: ['DEPLOYMENT_DISABLED'] });
  });
  it('fails closed when the singleton is absent', () => {
    const result = evaluateMarketplaceReadiness({ ...input, controls: null });
    for (const gate of Object.values(result)) expect(gate.blockers).toContain('CONTROL_MISSING');
    expect(result.checkout.blockers).toContain('RELEASE_NOT_APPROVED');
  });
  it.each(['catalog', 'listings', 'checkout', 'production'] as MarketplaceCapability[])(
    'respects the saved %s kill switch', capability => {
      const result = evaluateMarketplaceReadiness({ ...input, controls: { ...controls, [`${capability}Enabled`]: false } });
      expect(result[capability]).toEqual({ ready: false, blockers: ['CONTROL_DISABLED'] });
    },
  );
  it.each([null, new Date('invalid'), new Date('2026-03-01T00:00:00Z')])('rejects missing/invalid/future release approval %s', releaseApprovedAt => {
    expect(evaluateMarketplaceReadiness({ ...input, controls: { ...controls, releaseApprovedAt } }).checkout.blockers)
      .toContain('RELEASE_NOT_APPROVED');
  });
  it('does not infer release, commercial, or retention approval', () => {
    const result = evaluateMarketplaceReadiness({ ...input,
      controls: { ...controls, releaseApprovedById: null, releaseReference: null },
      evidence: { commercialConfigurationApproved: false, storageRetentionVerified: false },
    });
    expect(result.checkout.blockers).toEqual([
      'RELEASE_NOT_APPROVED', 'COMMERCIAL_CONFIGURATION_UNAPPROVED', 'STORAGE_RETENTION_UNVERIFIED',
    ]);
  });
  it.each(['STRIPE_SECRET_KEY', 'STRIPE_WEBHOOK_SECRET', 'MARKETPLACE_STRIPE_ACCOUNT_ID', 'MARKETPLACE_STRIPE_MODE'])(
    'requires %s as well as a Stripe secret key', name => {
      expect(stripeMarketplaceConfigurationBlockers({ ...env, [name]: '' })).toEqual(['STRIPE_CONFIGURATION_MISSING']);
    },
  );
  it('rejects inconsistent test/live configuration', () => {
    expect(stripeMarketplaceConfigurationBlockers({ ...env, MARKETPLACE_STRIPE_MODE: 'live' })).toEqual(['STRIPE_MODE_MISMATCH']);
    expect(stripeMarketplaceConfigurationBlockers({ ...env, MARKETPLACE_STRIPE_MODE: 'live', STRIPE_SECRET_KEY: 'sk_live_synthetic' })).toEqual([]);
  });
  it('requires a dedicated production credential, not the cron secret', () => {
    for (const value of ['', 'too-short', ` ${env.MARKETPLACE_PRODUCTION_SECRET}`]) {
      expect(evaluateMarketplaceReadiness({ ...input, env: { ...env, MARKETPLACE_PRODUCTION_SECRET: value } }).production.blockers)
        .toContain('PRODUCTION_CREDENTIAL_MISSING');
    }
    expect(evaluateMarketplaceReadiness({ ...input, env: { ...env, CRON_SECRET: env.MARKETPLACE_PRODUCTION_SECRET } }).production.ready).toBe(false);
  });
  it('keeps production independent from the new-sales kill switch', () => {
    const result = evaluateMarketplaceReadiness({ ...input, controls: { ...controls, checkoutEnabled: false } });
    expect(result.checkout.ready).toBe(false);
    expect(result.production.ready).toBe(true);
    expect(Object.keys(result).sort()).toEqual(['catalog', 'checkout', 'listings', 'production']);
  });
  it('never returns credential values in blocker output', () => {
    const result = JSON.stringify(evaluateMarketplaceReadiness({ ...input, env: { ...env, STRIPE_SECRET_KEY: 'invalid-sensitive-value' } }));
    expect(result).not.toContain('invalid-sensitive-value');
    expect(result).not.toContain(env.MARKETPLACE_PRODUCTION_SECRET);
  });
});
