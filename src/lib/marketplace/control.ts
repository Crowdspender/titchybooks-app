import type { Prisma } from '@prisma/client';
import { z } from 'zod';
import { marketplaceReadiness, MarketplaceUnavailable, type MarketplaceReadinessEvidence } from './readiness';

const controlUpdateSchema = z.object({
  expectedRevision: z.number().int().min(0).max(2_147_483_646),
  catalogEnabled: z.boolean(),
  listingsEnabled: z.boolean(),
  checkoutEnabled: z.boolean(),
  productionEnabled: z.boolean(),
  reason: z.string().trim().min(1).max(2000),
}).strict();
export type MarketplaceControlUpdate = z.infer<typeof controlUpdateSchema>;

export class MarketplaceControlConflict extends Error {
  readonly code = 'MARKETPLACE_CONTROL_CONFLICT';
  readonly status = 409;
  constructor() { super('Marketplace controls changed. Reload before saving.'); }
}
export class MarketplaceAdminRequired extends Error {
  readonly code = 'MARKETPLACE_ADMIN_REQUIRED';
  readonly status = 403;
  constructor() { super('A current administrator is required.'); }
}

/** Caller supplies a transaction and server-derived evidence. This is not a
 * release-approval endpoint: controls cannot create or change launch approval.
 * Disabling is always available; enabling must pass the same runtime gates.
 * Lock order is configuration fence, then current operator role. */
export async function updateMarketplaceControls(
  tx: Prisma.TransactionClient,
  operatorId: string,
  raw: MarketplaceControlUpdate,
  evidence: MarketplaceReadinessEvidence,
) {
  const input = controlUpdateSchema.parse(raw);
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(741010, 1)`;
  await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${operatorId} FOR SHARE`;
  const operator = await tx.user.findUnique({ where: { id: operatorId }, select: { role: true } });
  if (operator?.role !== 'ADMIN') throw new MarketplaceAdminRequired();
  const current = await tx.marketplaceControl.findUnique({ where: { id: 'marketplace' } });
  if ((current?.revision ?? 0) !== input.expectedRevision) throw new MarketplaceControlConflict();

  const flags = {
    catalogEnabled: input.catalogEnabled, listingsEnabled: input.listingsEnabled,
    checkoutEnabled: input.checkoutEnabled, productionEnabled: input.productionEnabled,
  };
  const readiness = marketplaceReadiness({
    releaseApprovedAt: current?.releaseApprovedAt ?? null,
    releaseApprovedById: current?.releaseApprovedById ?? null,
    releaseReference: current?.releaseReference ?? null,
    ...flags,
  }, evidence);
  for (const [capability, enabled] of [
    ['catalog', flags.catalogEnabled], ['listings', flags.listingsEnabled],
    ['checkout', flags.checkoutEnabled], ['production', flags.productionEnabled],
  ] as const) {
    // Unchanged enabled controls must not prevent an emergency disable of another
    // capability when its provider/configuration has become unavailable.
    const changedToEnabled = enabled && !current?.[`${capability}Enabled`];
    if (changedToEnabled && !readiness[capability].ready) throw new MarketplaceUnavailable(capability);
  }
  if (current && Object.entries(flags).every(([key, value]) => current[key as keyof typeof flags] === value)) return current;

  const saved = current
    ? await tx.marketplaceControl.update({ where: { id: current.id }, data: { ...flags, revision: { increment: 1 } } })
    : await tx.marketplaceControl.create({ data: { ...flags } });
  await tx.marketplaceControlEvent.create({ data: {
    controlId: saved.id, revision: saved.revision, actorId: operatorId, reason: input.reason,
    snapshot: {
      revision: saved.revision, ...flags,
      releaseApprovedAt: saved.releaseApprovedAt?.toISOString() ?? null,
      releaseApprovedById: saved.releaseApprovedById, releaseReference: saved.releaseReference,
    },
  } });
  return saved;
}
