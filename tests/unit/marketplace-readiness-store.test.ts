import { Prisma } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { readinessHash } from '@/lib/marketplace/readiness-policy';
import { approveReadinessCommercialPolicy, approveReadinessLaunch, ingestReadinessReceipt,
  publishReadinessManifest, publishReadinessPolicy, readScopedReadiness, reserveReadinessChallenge,
  revokeReadinessLaunch } from '@/lib/marketplace/readiness-store';
import { readinessFixture } from '../fixtures/readiness';

function mockStore(options: { admin?: boolean; revoked?: boolean; policyReplay?: boolean;
  receiptReplay?: 'exact' | 'mismatch'; launchReplay?: boolean; failCompleteness?: boolean } = {}) {
  const f = readinessFixture();
  const writes: { sql: string; values: unknown[] }[] = [];
  function query(args: unknown[]) {
    const first = args[0];
    if (Array.isArray(first)) return { sql: first.join('?'), values: args.slice(1) };
    return { sql: (first as Prisma.Sql).sql, values: (first as Prisma.Sql).values };
  }
  const receiptRow = { id: f.receipt.body.reportId, challengeId: f.challenge.id, manifestId: f.bundle.manifest.id,
    envelope: f.receipt, generation: 5, receiptDigest: readinessHash(f.receipt), keyId: f.receipt.body.keyId,
    verifierIdentity: f.receipt.body.verifierIdentity, issuedAt: new Date(f.receipt.body.issuedAt), expiresAt: new Date(f.receipt.body.expiresAt) };
  const commercialRow = { ...f.bundle.commercial, approvedAt: new Date(f.bundle.commercial.approvedAt), expiresAt: new Date(f.bundle.commercial.expiresAt) };
  const launchRow = { ...f.bundle.launch, approvedAt: new Date(f.bundle.launch.approvedAt), expiresAt: new Date(f.bundle.launch.expiresAt) };
  const tx = {
    $queryRaw: vi.fn(async (...args: unknown[]) => {
      const { sql } = query(args);
      if (sql.includes('FROM "User"')) return [{ role: options.admin === false ? 'USER' : 'ADMIN' }];
      if (sql.includes('FROM "ReadinessPolicyVersion"')) return options.policyReplay ? [{ id: 'prior-policy', contentDigest: readinessHash({
        domain: 'titchybooks:readiness-policy-content:v1', environmentId: f.expected.environmentId, kind: 'DIGITAL_TERMS', content: { decision: 'synthetic' } }) }] : [];
      if (sql.includes('FROM "ReadinessPolicyDependency"')) return f.expected.references;
      if (sql.includes('FROM "ReadinessPolicyManifest"')) return sql.includes('WHERE "id"') ? [f.bundle.manifest] : [];
      if (sql.includes('FROM "ReadinessVerificationChallenge"')) return [{ ...f.challenge, manifestId: f.bundle.manifest.id, binding: f.challenge }];
      if (sql.includes('FROM "ReadinessTechnicalReceipt"')) {
        if (sql.includes('WHERE "challengeId"')) return options.receiptReplay ? [{ id: receiptRow.id,
          receiptDigest: options.receiptReplay === 'exact' ? receiptRow.receiptDigest : 'a'.repeat(64) }] : [];
        return [receiptRow];
      }
      if (sql.includes('FROM "ReadinessCommercialApproval"')) return [commercialRow];
      if (sql.includes('FROM "ReadinessLaunchApproval"')) return sql.includes('WHERE "manifestId"') ? (options.launchReplay ? [launchRow] : []) : [launchRow];
      if (sql.includes('FROM "ReadinessRevocation"')) return options.revoked ? [{ id: 'revocation-1', launchApprovalId: f.bundle.launch.id }] : [];
      throw new Error(`Unexpected synthetic query: ${sql}`);
    }),
    $executeRaw: vi.fn(async (...args: unknown[]) => {
      const statement = query(args);
      writes.push(statement);
      if (options.failCompleteness && statement.sql.includes(' IMMEDIATE')) throw new Error('Synthetic deferred constraint failure');
      return 1;
    }),
  } as unknown as Prisma.TransactionClient;
  return { ...f, tx, writes, inserts: () => writes.filter(write => write.sql.startsWith('INSERT')) };
}

describe('readiness persistence library', () => {
  it('publishes scoped immutable policies with server-derived identity and digest, without enabling controls', async () => {
    const f = mockStore();
    const result = await publishReadinessPolicy(f.tx, 'synthetic-admin', f.expected.environmentId,
      { kind: 'DIGITAL_TERMS', version: 1, content: { decision: 'synthetic' }, reason: 'Synthetic draft policy' });
    expect(result.contentDigest).toBe(readinessHash({ domain: 'titchybooks:readiness-policy-content:v1',
      environmentId: f.expected.environmentId, kind: 'DIGITAL_TERMS', content: { decision: 'synthetic' } }));
    expect(f.inserts()).toHaveLength(1);
    expect(f.writes[0].sql).toContain('pg_advisory_xact_lock(741010, 1)');
    expect(f.writes.some(write => write.sql.includes('MarketplaceControl'))).toBe(false);
  });
  it('returns exact published policy replay but never silently replaces a version', async () => {
    const f = mockStore({ policyReplay: true });
    const raw = { kind: 'DIGITAL_TERMS', version: 1, content: { decision: 'synthetic' }, reason: 'Synthetic policy' };
    expect((await publishReadinessPolicy(f.tx, 'synthetic-admin', f.expected.environmentId, raw)).id).toBe('prior-policy');
    await expect(publishReadinessPolicy(f.tx, 'synthetic-admin', f.expected.environmentId, { ...raw, content: { decision: 'changed' } })).rejects.toMatchObject({ code: 'READINESS_RECORD_CONFLICT' });
    expect(f.inserts()).toHaveLength(0);
  });
  it('rejects forged actor/approval fields, empty policies and current non-admin roles', async () => {
    const f = mockStore({ admin: false });
    const raw = { kind: 'DIGITAL_TERMS', version: 1, content: { decision: 'synthetic' }, reason: 'Synthetic' };
    await expect(publishReadinessPolicy(f.tx, 'synthetic-admin', f.expected.environmentId, raw)).rejects.toThrow();
    for (const extra of [{ actorId: 'forged' }, { verified: true }, { content: {} }]) {
      await expect(publishReadinessPolicy(f.tx, 'synthetic-admin', f.expected.environmentId, { ...raw, ...extra })).rejects.toThrow();
    }
    expect(f.inserts()).toHaveLength(0);
  });
  it('seals every required policy reference and surfaces deferred completeness failure before returning', async () => {
    const f = mockStore();
    await publishReadinessManifest(f.tx, 'synthetic-admin', f.expected);
    expect(f.inserts()).toHaveLength(1 + f.expected.references.length);
    expect(f.writes.at(-1)?.sql).toContain(' IMMEDIATE');
    const failed = mockStore({ failCompleteness: true });
    await expect(publishReadinessManifest(failed.tx, 'synthetic-admin', failed.expected)).rejects.toThrow('Synthetic deferred constraint failure');
  });
  it('reserves a fresh random challenge bound to the governed target and generation, not a client nonce', async () => {
    const f = mockStore();
    const input = { manifestId: f.bundle.manifest.id, verifierIdentity: 'verifier-workload' };
    const challenge = await reserveReadinessChallenge(f.tx, 'synthetic-admin', input, f.trust(), f.now);
    expect(challenge).toMatchObject({ generation: 5, dependencyDigest: f.expected.dependencyDigest, targetDigest: f.expected.targetDigest });
    expect(challenge.nonce).toHaveLength(43);
    expect(challenge.nonce).not.toBe(f.challenge.nonce);
    await expect(reserveReadinessChallenge(f.tx, 'synthetic-admin', { ...input, nonce: f.challenge.nonce }, f.trust(), f.now)).rejects.toThrow();
    expect(f.inserts()).toHaveLength(1);
  });
  it('ingests only an authenticated verifier result and does not permit administrator-manufactured evidence', async () => {
    const f = mockStore();
    await expect(ingestReadinessReceipt(f.tx, 'synthetic-admin', f.receipt, f.trust(), f.now)).rejects.toThrow();
    await expect(ingestReadinessReceipt(f.tx, 'verifier-workload', { verified: true }, f.trust(), f.now)).rejects.toThrow();
    expect(f.inserts()).toHaveLength(0);
    expect(await ingestReadinessReceipt(f.tx, 'verifier-workload', f.receipt, f.trust(), f.now)).toEqual({
      id: f.receipt.body.reportId, receiptDigest: readinessHash(f.receipt) });
    expect(f.inserts()).toHaveLength(1);
  });
  it.each(['exact', 'mismatch'] as const)('handles %s receipt replay without a second receipt or overwriting the challenge', async mode => {
    const f = mockStore({ receiptReplay: mode });
    const result = ingestReadinessReceipt(f.tx, 'verifier-workload', f.receipt, f.trust(), f.now);
    if (mode === 'exact') expect(await result).toEqual({ id: f.receipt.body.reportId, receiptDigest: readinessHash(f.receipt) });
    else await expect(result).rejects.toMatchObject({ code: 'READINESS_RECORD_CONFLICT' });
    expect(f.inserts()).toHaveLength(0);
  });
  it('commercial approval requires independently assigned scope/action authority in addition to ADMIN', async () => {
    const f = mockStore();
    const input = { manifestId: f.bundle.manifest.id, expiresAt: f.iso(20000), reason: 'Synthetic review' };
    await expect(approveReadinessCommercialPolicy(f.tx, 'synthetic-launch-admin', input, f.trust(), f.now)).rejects.toThrow();
    expect(f.inserts()).toHaveLength(0);
    await approveReadinessCommercialPolicy(f.tx, 'synthetic-commercial-admin', input, f.trust(), f.now);
    expect(f.inserts()).toHaveLength(1);
  });
  it('samples approval time after the configuration lock and rejects expired authority', async () => {
    const f = mockStore();
    const trust = f.trust();
    vi.spyOn(Date, 'now').mockReturnValue(f.now + 50001);
    const input = { manifestId: f.bundle.manifest.id, expiresAt: f.iso(20000), reason: 'Synthetic review' };
    await expect(approveReadinessCommercialPolicy(f.tx, 'synthetic-commercial-admin', input, trust)).rejects.toThrow();
    expect(f.inserts()).toHaveLength(0);
    vi.restoreAllMocks();
  });
  it('records launch review without enabling sales or naming itself in the independent checkpoint', async () => {
    const f = mockStore();
    f.checkpoint.scopes[0].launchApprovalId = null;
    const result = await approveReadinessLaunch(f.tx, 'synthetic-launch-admin', {
      manifestId: f.bundle.manifest.id, commercialApprovalId: f.bundle.commercial.id, receiptId: f.receipt.body.reportId,
      expiresAt: f.iso(20000), reason: 'Synthetic launch review' }, f.trust(), f.now);
    expect(result.id).toBeTruthy();
    expect(f.checkpoint.scopes[0].launchApprovalId).toBeNull();
    expect(f.inserts()).toHaveLength(1);
    expect(f.writes.some(write => /MarketplaceControl|UPDATE/.test(write.sql))).toBe(false);
    expect((await readScopedReadiness(f.tx, f.expected, f.trust(), f.now)).ready).toBe(false);
  });
  it('returns exact launch replay and rejects mutation of its bound evidence', async () => {
    const f = mockStore({ launchReplay: true });
    const input = { manifestId: f.bundle.manifest.id, commercialApprovalId: f.bundle.commercial.id,
      receiptId: f.receipt.body.reportId, expiresAt: f.bundle.launch.expiresAt, reason: f.bundle.launch.reason };
    expect(await approveReadinessLaunch(f.tx, 'synthetic-launch-admin', input, f.trust(), f.now)).toEqual({ id: 'launch-1' });
    await expect(approveReadinessLaunch(f.tx, 'synthetic-launch-admin', { ...input, reason: 'changed' }, f.trust(), f.now)).rejects.toThrow();
    expect(f.inserts()).toHaveLength(0);
  });
  it('records revocation without cancelling orders, expiring sessions or calling a provider', async () => {
    const f = mockStore();
    const result = await revokeReadinessLaunch(f.tx, 'synthetic-revoker', { launchApprovalId: 'launch-1', reason: 'Synthetic incident' }, f.trust(), f.now);
    expect(result).toMatchObject({ previouslyIssuedSessionsMayRemainPayable: true });
    expect(f.inserts()[0].sql).toContain('ReadinessRevocation');
    expect(f.writes.some(write => /UPDATE|Order|PaymentAttempt|Cancellation/.test(write.sql))).toBe(false);
  });
  it('reads fresh scoped evidence and local revocation under the shared configuration fence', async () => {
    const f = mockStore();
    expect(await readScopedReadiness(f.tx, f.expected, f.trust(), f.now)).toEqual({ ready: true, blockers: [] });
    const revoked = mockStore({ revoked: true });
    expect((await readScopedReadiness(revoked.tx, revoked.expected, revoked.trust(), revoked.now)).blockers).toEqual(['APPROVAL_REVOKED']);
    expect((await readScopedReadiness(f.tx, f.expected, null, f.now)).blockers).toEqual(['TRUST_UNAVAILABLE']);
    expect(f.inserts()).toHaveLength(0);
  });
});
