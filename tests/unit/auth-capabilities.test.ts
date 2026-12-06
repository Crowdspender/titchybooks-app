import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { Prisma } from '@prisma/client';
import {
  activeCapabilities,
  AUTH_CAPABILITIES,
  capabilitiesForAction,
  MissingCapabilityError,
  principalForUser,
  requireActionCapability,
  revokeExpiredGrants,
  UnmappedActionError,
  type AuthCapability,
  type ProtectedSurface,
} from '../../src/lib/auth/capabilities';

/**
 * The action map is server-owned and must stay complete for every protected
 * surface: an action that is not listed is denied rather than defaulted, so
 * adding a branch to a route without adding it here fails closed. The route
 * sources are read directly so this test fails the moment a new action appears
 * without a capability, instead of only asserting what the map happens to hold.
 */
function declaredActions(relativePath: string): string[] {
  const source = readFileSync(new URL(relativePath, import.meta.url), 'utf8');
  const names = new Set<string>();
  for (const match of source.matchAll(/action:\s*z\.literal\('([A-Z_]+)'\)/g)) names.add(match[1]);
  for (const match of source.matchAll(/action:\s*z\.enum\(\[([^\]]+)\]\)/g)) {
    for (const entry of match[1].matchAll(/'([A-Z_]+)'/g)) names.add(entry[1]);
  }
  return [...names].sort();
}

const FINANCE_ROUTE = '../../src/app/api/admin/marketplace/finance/route.ts';
const PRICING_ROUTE = '../../src/app/api/admin/marketplace/pricing/route.ts';

const APPROVAL_ONLY: readonly AuthCapability[] = [
  'ACCOUNT_RECOVERY_APPROVAL',
  'FACTOR_REPLACEMENT_APPROVAL',
  'INCIDENT_OWNER_APPROVAL',
  'INCIDENT_SECURITY_APPROVAL',
];

const SURFACES: readonly ProtectedSurface[] = [
  'marketplace/finance',
  'marketplace/pricing',
  'orders/[id]',
  'orders/[id]/payment',
  'pricing-config',
];

interface FakeOptions {
  principalId?: string | null;
  grants?: readonly AuthCapability[];
}

function fakeTransaction(options: FakeOptions) {
  const queries: Array<{ sql: string; values: unknown[] }> = [];
  const tx = {
    authPrincipalAccount: {
      findUnique: async () =>
        options.principalId ? { principalId: options.principalId } : null,
    },
    authGrant: {
      updateMany: async () => ({ count: 0 }),
    },
    $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
      queries.push({ sql: strings.join(' '), values });
      return (options.grants ?? []).map((capability) => ({ capability }));
    },
  } as unknown as Prisma.TransactionClient;
  return { tx, queries };
}

describe('capability map completeness', () => {
  it('maps every action the finance route accepts', () => {
    const actions = declaredActions(FINANCE_ROUTE);
    expect(actions).toHaveLength(16);
    for (const action of actions) {
      const required = capabilitiesForAction('marketplace/finance', action);
      expect(required, `${action} has no capability`).not.toBeNull();
      expect(required?.length).toBeGreaterThan(0);
    }
  });

  it('maps every action the pricing route accepts', () => {
    const actions = declaredActions(PRICING_ROUTE);
    expect(actions).toEqual(['ACTIVATE', 'DEACTIVATE', 'DRAFT', 'PUBLISH', 'SCENARIO']);
    for (const action of actions) {
      expect(capabilitiesForAction('marketplace/pricing', action)).not.toBeNull();
    }
  });

  it('names only declared capabilities', () => {
    const declared = new Set<string>(AUTH_CAPABILITIES);
    for (const surface of SURFACES) {
      for (const action of [null, 'DRAFT', 'ISSUE_REFUND', 'ACTIVATE', 'ANYTHING']) {
        const required = capabilitiesForAction(surface, action);
        if (required === null) continue;
        for (const capability of required) {
          expect(declared.has(capability), `${surface}:${action} -> ${capability}`).toBe(true);
        }
      }
    }
  });

  it('never lets a recovery or incident approval satisfy a protected surface', () => {
    // Separation of duties: a recovery approver must not be able to move money,
    // change pricing or administer an order, and an incident authority is
    // recovery-only.
    for (const surface of SURFACES) {
      for (const action of [null, 'DRAFT', 'PUBLISH', 'SCENARIO', 'ACTIVATE', 'DEACTIVATE',
        'RESERVE_REFUND', 'POLICY', 'RELEASE_DIGITAL', 'RELEASE_PHYSICAL', 'RESERVE_PAYOUT',
        'CANCEL_ORDER', 'REQUEST_CHECKOUT_CANCELLATION', 'RECOVER_CHECKOUT_CANCELLATION',
        'ISSUE_REFUND', 'RECONCILE_REFUND', 'EXTERNAL_REFUND', 'DISPUTE_LOSS',
        'MANUAL_REFUND_RESULT', 'RECONCILE_ORDER', 'PAYOUT_UNKNOWN', 'PAYOUT_RESULT']) {
        const required = capabilitiesForAction(surface, action) ?? [];
        for (const capability of required) {
          expect(APPROVAL_ONLY).not.toContain(capability);
        }
      }
    }
  });
});

describe('action discrimination', () => {
  it('separates approval from execution on the finance surface', () => {
    for (const action of ['RESERVE_REFUND', 'POLICY', 'RELEASE_DIGITAL', 'RELEASE_PHYSICAL', 'RESERVE_PAYOUT']) {
      expect(capabilitiesForAction('marketplace/finance', action)).toEqual(['FINANCIAL_APPROVAL']);
    }
    for (const action of ['CANCEL_ORDER', 'REQUEST_CHECKOUT_CANCELLATION', 'RECOVER_CHECKOUT_CANCELLATION',
      'ISSUE_REFUND', 'RECONCILE_REFUND', 'EXTERNAL_REFUND', 'DISPUTE_LOSS', 'MANUAL_REFUND_RESULT',
      'RECONCILE_ORDER', 'PAYOUT_UNKNOWN', 'PAYOUT_RESULT']) {
      expect(capabilitiesForAction('marketplace/finance', action)).toEqual(['FINANCIAL_EXECUTION']);
    }
  });

  it('separates management from the authority-bearing pricing decisions', () => {
    for (const action of ['DRAFT', 'PUBLISH', 'SCENARIO']) {
      expect(capabilitiesForAction('marketplace/pricing', action)).toEqual(['PRICING_MANAGE']);
    }
    for (const action of ['ACTIVATE', 'DEACTIVATE']) {
      expect(capabilitiesForAction('marketplace/pricing', action)).toEqual(['PRICING_APPROVE']);
    }
  });

  it('denies an unlisted or absent action on an action-discriminated surface', () => {
    for (const surface of ['marketplace/finance', 'marketplace/pricing'] as const) {
      expect(capabilitiesForAction(surface, 'NOT_AN_ACTION')).toBeNull();
      expect(capabilitiesForAction(surface, '')).toBeNull();
      expect(capabilitiesForAction(surface, null)).toBeNull();
      expect(capabilitiesForAction(surface, undefined)).toBeNull();
      // Case and padding must not smuggle an action past the map.
      expect(capabilitiesForAction(surface, 'issue_refund')).toBeNull();
      expect(capabilitiesForAction(surface, ' ISSUE_REFUND ')).toBeNull();
    }
  });

  it('applies one surface capability to every action where the route is not discriminated', () => {
    // Every PATCH on the legacy order route is covered, including manual
    // settlement and nonfinancial edits, and an absent action must not escape.
    for (const action of [null, undefined, '', 'ANYTHING', 'status']) {
      expect(capabilitiesForAction('orders/[id]', action)).toEqual(['ORDER_ADMINISTRATION']);
      expect(capabilitiesForAction('orders/[id]/payment', action)).toEqual(['FINANCIAL_EXECUTION']);
      expect(capabilitiesForAction('pricing-config', action)).toEqual(['PRICING_MANAGE']);
    }
  });
});

describe('principal and grant resolution', () => {
  it('reports an unbound account as holding no principal', async () => {
    const { tx } = fakeTransaction({ principalId: null });
    expect(await principalForUser(tx, 'user-1')).toBeNull();
  });

  it('returns the bound principal', async () => {
    const { tx } = fakeTransaction({ principalId: 'principal-1' });
    expect(await principalForUser(tx, 'user-1')).toBe('principal-1');
  });

  it('filters revoked and expired grants in the query itself', async () => {
    // Expiry must be decided by the database, not by a caller that could be
    // handed a stale row, so the predicates and the bound clock are pinned.
    const now = new Date('2026-01-01T00:00:00.000Z');
    const { tx, queries } = fakeTransaction({ grants: ['PRICING_MANAGE', 'PRICING_MANAGE'] });
    const held = await activeCapabilities(tx, 'principal-1', now);

    expect(held).toBeInstanceOf(Set);
    expect([...held]).toEqual(['PRICING_MANAGE']);
    expect(queries).toHaveLength(1);
    expect(queries[0].sql).toContain('"revokedAt" IS NULL');
    expect(queries[0].sql).toContain('"expiresAt" IS NULL OR "expiresAt" >');
    expect(queries[0].values).toEqual(['principal-1', now]);
  });

  it('sweeps only grants whose validity has elapsed, with a reason', async () => {
    const now = new Date('2026-01-01T00:00:00.000Z');
    const calls: Array<{ where: unknown; data: unknown }> = [];
    const tx = {
      authGrant: {
        updateMany: async (args: { where: unknown; data: unknown }) => {
          calls.push(args);
          return { count: 3 };
        },
      },
    } as unknown as Prisma.TransactionClient;

    expect(await revokeExpiredGrants(tx, now)).toBe(3);
    expect(calls).toHaveLength(1);
    expect(calls[0].where).toEqual({ revokedAt: null, expiresAt: { lte: now } });
    expect(calls[0].data).toEqual({ revokedAt: now, revokedReason: 'EXPIRED' });
  });
});

describe('requireActionCapability', () => {
  it('refuses an action no capability covers', async () => {
    const { tx } = fakeTransaction({ principalId: 'principal-1', grants: ['FINANCIAL_EXECUTION'] });
    await expect(requireActionCapability(tx, 'user-1', 'marketplace/finance', 'NOT_AN_ACTION'))
      .rejects.toBeInstanceOf(UnmappedActionError);
    await expect(requireActionCapability(tx, 'user-1', 'marketplace/finance', null))
      .rejects.toBeInstanceOf(UnmappedActionError);
  });

  it('refuses an unbound account even when the route is not discriminated', async () => {
    const { tx } = fakeTransaction({ principalId: null });
    await expect(requireActionCapability(tx, 'user-1', 'orders/[id]', null))
      .rejects.toBeInstanceOf(MissingCapabilityError);
  });

  it('reports only the capabilities that are actually missing', async () => {
    const { tx } = fakeTransaction({ principalId: 'principal-1', grants: ['FINANCIAL_APPROVAL'] });
    const attempt = requireActionCapability(tx, 'user-1', 'marketplace/finance', 'ISSUE_REFUND');
    await expect(attempt).rejects.toBeInstanceOf(MissingCapabilityError);
    await expect(attempt).rejects.toMatchObject({
      code: 'MISSING_CAPABILITY',
      status: 403,
      surface: 'marketplace/finance',
      action: 'ISSUE_REFUND',
      missing: ['FINANCIAL_EXECUTION'],
    });
  });

  it('never downgrades a capability check to the held capability of another surface', async () => {
    // A pricing grant must not authorize an order mutation, and a recovery
    // approval must not authorize either.
    for (const grants of [['PRICING_MANAGE'], ['PRICING_APPROVE'], ['ACCOUNT_RECOVERY_APPROVAL'],
      ['INCIDENT_OWNER_APPROVAL'], ['FINANCIAL_APPROVAL']] as const) {
      const { tx } = fakeTransaction({ principalId: 'principal-1', grants });
      await expect(requireActionCapability(tx, 'user-1', 'orders/[id]', null))
        .rejects.toBeInstanceOf(MissingCapabilityError);
      await expect(requireActionCapability(tx, 'user-1', 'marketplace/finance', 'ISSUE_REFUND'))
        .rejects.toBeInstanceOf(MissingCapabilityError);
    }
  });

  it('authorizes when every required capability is held', async () => {
    const { tx } = fakeTransaction({ principalId: 'principal-1', grants: ['FINANCIAL_EXECUTION', 'AUDIT_ACCESS'] });
    await expect(requireActionCapability(tx, 'user-1', 'marketplace/finance', 'ISSUE_REFUND'))
      .resolves.toEqual({ principalId: 'principal-1', capabilities: ['FINANCIAL_EXECUTION'] });
  });
});
