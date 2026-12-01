import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import type { Prisma } from '@prisma/client';
import { db } from '../fixtures/database';
import { updateMarketplaceControls } from '@/lib/marketplace/control';

const evidence = { commercialConfigurationApproved: false, storageRetentionVerified: false };
const disabled = { expectedRevision: 0, catalogEnabled: false, listingsEnabled: false,
  checkoutEnabled: false, productionEnabled: false, reason: ' Synthetic control change ' };
async function rehearsal(work: (tx: Prisma.TransactionClient, adminId: string) => Promise<void>) {
  const rollback = new Error('ROLLBACK_MARKETPLACE_CONTROLS');
  try {
    await db.$transaction(async tx => {
      // Tests require an unused singleton and always roll back: retained audit
      // history is never deleted or bypassed to clean up a fixture.
      expect(await tx.marketplaceControl.count()).toBe(0);
      const admin = await tx.user.create({ data: { email: `sprint-${randomUUID()}@example.invalid`,
        passwordHash: 'not-a-login-password', role: 'ADMIN' } });
      await work(tx, admin.id);
      throw rollback;
    }, { timeout: 30000 });
  } catch (error) { if (error !== rollback) throw error; }
}

it('records disabled controls and the actual administrator atomically, with no automatic launch approval', async () => {
  await rehearsal(async (tx, adminId) => {
    const saved = await updateMarketplaceControls(tx, adminId, disabled, evidence);
    expect(saved).toMatchObject({ id: 'marketplace', revision: 1, releaseApprovedAt: null, releaseApprovedById: null,
      releaseReference: null, checkoutEnabled: false });
    expect(await tx.marketplaceControlEvent.findMany()).toEqual([expect.objectContaining({
      actorId: adminId, revision: 1, reason: 'Synthetic control change', snapshot: expect.objectContaining({ checkoutEnabled: false }),
    })]);
    const unchanged = await updateMarketplaceControls(tx, adminId, { ...disabled, expectedRevision: 1 }, evidence);
    expect(unchanged).toEqual(saved);
    expect(await tx.marketplaceControlEvent.count()).toBe(1);
  });
  expect(await db.marketplaceControl.count()).toBe(0);
});

it('rejects stale writes and enabling incomplete code without creating audit or control rows', async () => {
  await rehearsal(async (tx, adminId) => {
    await expect(updateMarketplaceControls(tx, adminId, { ...disabled, checkoutEnabled: true }, evidence))
      .rejects.toMatchObject({ code: 'MARKETPLACE_UNAVAILABLE' });
    expect(await tx.marketplaceControl.count()).toBe(0);
    await updateMarketplaceControls(tx, adminId, disabled, evidence);
    await expect(updateMarketplaceControls(tx, adminId, disabled, evidence))
      .rejects.toMatchObject({ code: 'MARKETPLACE_CONTROL_CONFLICT' });
    expect(await tx.marketplaceControlEvent.count()).toBe(1);
  });
});

it('uses current database roles and rejects forged release/operator fields', async () => {
  await rehearsal(async (tx, adminId) => {
    await tx.user.update({ where: { id: adminId }, data: { role: 'USER' } });
    await expect(updateMarketplaceControls(tx, adminId, disabled, evidence))
      .rejects.toMatchObject({ code: 'MARKETPLACE_ADMIN_REQUIRED' });
    await expect(updateMarketplaceControls(tx, 'nonexistent-admin', disabled, evidence))
      .rejects.toMatchObject({ code: 'MARKETPLACE_ADMIN_REQUIRED' });
    await tx.user.update({ where: { id: adminId }, data: { role: 'ADMIN' } });
    for (const forged of [{ actorId: 'forged' }, { releaseApprovedAt: new Date() }, { releaseReference: 'unapproved' }]) {
      await expect(updateMarketplaceControls(tx, adminId, { ...disabled, ...forged }, evidence)).rejects.toThrow();
    }
    expect(await tx.marketplaceControl.count()).toBe(0);
  });
});

it('can disable one capability while another unchanged capability is no longer ready', async () => {
  await rehearsal(async (tx, adminId) => {
    await tx.marketplaceControl.create({ data: { catalogEnabled: true, listingsEnabled: true } });
    const result = await updateMarketplaceControls(tx, adminId, { ...disabled,
      expectedRevision: 1, listingsEnabled: true, reason: 'Emergency catalog withdrawal' }, evidence);
    expect(result).toMatchObject({ revision: 2, catalogEnabled: false, listingsEnabled: true });
    expect(await tx.marketplaceControlEvent.count()).toBe(1);
  });
});

it('rolls back the control change if its audit insertion fails', async () => {
  await expect(rehearsal(async (tx, adminId) => {
    const spy = vi.spyOn(tx.marketplaceControlEvent, 'create').mockRejectedValueOnce(new Error('Synthetic audit failure'));
    try { await updateMarketplaceControls(tx, adminId, disabled, evidence); }
    finally { spy.mockRestore(); }
  })).rejects.toThrow('Synthetic audit failure');
  expect(await db.marketplaceControl.count()).toBe(0);
  expect(await db.marketplaceControlEvent.count()).toBe(0);
});
