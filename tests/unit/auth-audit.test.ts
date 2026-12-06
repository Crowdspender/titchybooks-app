import { describe, expect, it } from 'vitest';
import {
  canonicalJson,
  minimizeEvidence,
  securityAuditDigest,
  type SecurityAuditDigestInput,
} from '../../src/lib/auth/audit';

/**
 * The audit chain is the evidence that a privileged action happened and who
 * authorized it. Two properties carry the weight: the digest must not depend on
 * how a caller happened to order its object keys, and no credential, bearer
 * material or raw contact detail may survive minimization into the table.
 */
describe('canonical JSON', () => {
  it('orders object keys by code unit rather than locale', () => {
    // A locale-aware comparison would order "a" before "B" and make the digest
    // depend on the host's collation.
    expect(canonicalJson({ b: 1, B: 2, a: 3, A: 4 })).toBe('{"A":4,"B":2,"a":3,"b":1}');
    expect(canonicalJson({ '10': 1, '9': 2 })).toBe('{"10":1,"9":2}');
  });

  it('produces the same string regardless of insertion order', () => {
    const first = { alpha: 1, beta: { gamma: 2, delta: [3, 4] } };
    const second = { beta: { delta: [3, 4], gamma: 2 }, alpha: 1 };
    expect(canonicalJson(first)).toBe(canonicalJson(second));
  });

  it('drops undefined object members but keeps array positions', () => {
    expect(canonicalJson({ a: 1, b: undefined })).toBe('{"a":1}');
    expect(canonicalJson([1, undefined, 3])).toBe('[1,null,3]');
  });

  it('encodes primitives and the absent value', () => {
    expect(canonicalJson(undefined)).toBe('null');
    expect(canonicalJson(null)).toBe('null');
    expect(canonicalJson(true)).toBe('true');
    expect(canonicalJson(0)).toBe('0');
    expect(canonicalJson('a"b')).toBe('"a\\"b"');
    expect(canonicalJson([])).toBe('[]');
    expect(canonicalJson({})).toBe('{}');
  });

  it('escapes a key exactly as a value would be escaped', () => {
    expect(canonicalJson({ 'a"b': 1 })).toBe('{"a\\"b":1}');
  });
});

describe('evidence minimization', () => {
  it('returns null for anything that is not a plain object', () => {
    for (const value of [null, undefined, 'secret', 12, true, [1, 2], []]) {
      expect(minimizeEvidence(value)).toBeNull();
    }
  });

  it('drops every forbidden key outright rather than truncating it', () => {
    // A truncated secret is still a secret fragment, so the whole entry goes.
    const evidence = {
      password: 'p',
      secret: 's',
      token: 't',
      assertion: 'a',
      signature: 'sig',
      authorization: 'Bearer x',
      cookie: 'c',
      email: 'person@example.invalid',
      address: '1 Street',
      phone: '000',
      card: '4242',
      iban: 'GB00',
      payload: { nested: true },
      challenge: 'ch',
      credentialRecordId: 'cred-1',
      revokedElevations: 2,
    };
    const minimized = minimizeEvidence(evidence);
    expect(minimized).toEqual({ credentialRecordId: 'cred-1', revokedElevations: 2 });
  });

  it('matches forbidden keys case-insensitively and by substring', () => {
    const minimized = minimizeEvidence({
      Password: 'p',
      accessToken: 't',
      userEmailAddress: 'e',
      rawPayloadBytes: 'b',
      priorChallengeValue: 'c',
      keptCount: 1,
    });
    expect(minimized).toEqual({ keptCount: 1 });
  });

  it('yields an empty object when every key is forbidden', () => {
    expect(minimizeEvidence({ password: 'p', token: 't' })).toEqual({});
  });

  it('truncates a long string instead of storing it whole', () => {
    const long = 'x'.repeat(300);
    const minimized = minimizeEvidence({ reference: long });
    const reference = minimized?.reference as string;
    expect(reference).toHaveLength(257);
    expect(reference.endsWith('…')).toBe(true);
    expect(minimizeEvidence({ reference: 'x'.repeat(256) })?.reference).toBe('x'.repeat(256));
  });

  it('normalises non-finite numbers rather than emitting invalid JSON', () => {
    expect(minimizeEvidence({
      finite: 1.5,
      nan: Number.NaN,
      infinite: Number.POSITIVE_INFINITY,
      negativeInfinite: Number.NEGATIVE_INFINITY,
      zero: 0,
    })).toEqual({ finite: 1.5, nan: null, infinite: null, negativeInfinite: null, zero: 0 });
  });

  it('stops descending at the depth bound', () => {
    // The fourth level is replaced with null rather than expanded, so a deep
    // provider payload cannot be smuggled in through nesting.
    expect(minimizeEvidence({ a: { b: { c: { d: 'deep' } } } })).toEqual({ a: { b: { c: null } } });
    expect(minimizeEvidence({ a: { b: { c: 'kept' } } })).toEqual({ a: { b: { c: 'kept' } } });
    expect(minimizeEvidence({ a: { b: { c: [1] } } })).toEqual({ a: { b: { c: null } } });
  });

  it('bounds the number of keys and array entries kept', () => {
    const wide: Record<string, number> = {};
    for (let index = 0; index < 40; index += 1) wide[`key${index}`] = index;
    const minimized = minimizeEvidence(wide) as Record<string, number>;
    expect(Object.keys(minimized)).toHaveLength(24);
    expect(minimized.key0).toBe(0);
    expect(minimized.key23).toBe(23);
    expect(minimized.key24).toBeUndefined();

    const long = minimizeEvidence({ list: Array.from({ length: 40 }, (_, index) => index) }) as {
      list: number[];
    };
    expect(long.list).toHaveLength(24);
  });

  it('does not let a forbidden key consume a key slot', () => {
    const evidence: Record<string, number> = { password: 1 };
    for (let index = 0; index < 24; index += 1) evidence[`key${index}`] = index;
    const minimized = minimizeEvidence(evidence) as Record<string, number>;
    expect(Object.keys(minimized)).toHaveLength(24);
    expect(minimized.key23).toBe(23);
  });

  it('treats a null member as null rather than dropping it', () => {
    expect(minimizeEvidence({ absent: null, present: 1 })).toEqual({ absent: null, present: 1 });
  });
});

describe('chain digest', () => {
  const base: SecurityAuditDigestInput = {
    environment: 'LOCAL',
    category: 'PRIVILEGED_ADMISSION',
    outcome: 'ALLOWED',
    action: 'ISSUE_REFUND',
    scope: 'marketplace/finance',
    actorUserId: 'user-1',
    actorPrincipalId: 'principal-1',
    subjectUserId: 'user-2',
    correlationId: 'corr-1',
    resultCode: 'ADMITTED',
    evidence: { refundId: 'refund-1', amountPence: 500 },
    occurredAt: new Date('2026-01-01T00:00:00.000Z'),
    previousDigest: null,
  };

  it('is deterministic and 64 hex characters', () => {
    const digest = securityAuditDigest(base);
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    expect(securityAuditDigest({ ...base })).toBe(digest);
  });

  it('ignores the order the evidence keys were built in', () => {
    const reordered = { ...base, evidence: { amountPence: 500, refundId: 'refund-1' } };
    expect(securityAuditDigest(reordered)).toBe(securityAuditDigest(base));
  });

  it('changes when the predecessor changes, so a reordering is detectable', () => {
    const linked = securityAuditDigest({ ...base, previousDigest: 'a'.repeat(64) });
    expect(linked).not.toBe(securityAuditDigest(base));
    expect(securityAuditDigest({ ...base, previousDigest: 'b'.repeat(64) })).not.toBe(linked);
  });

  it('changes when any recorded field changes', () => {
    const digest = securityAuditDigest(base);
    const mutations: Array<Partial<SecurityAuditDigestInput>> = [
      { environment: 'PRODUCTION' },
      { category: 'PRIVILEGED_DENIAL' },
      { outcome: 'DENIED' },
      { action: 'RESERVE_REFUND' },
      { scope: null },
      { actorUserId: 'user-9' },
      { actorPrincipalId: null },
      { subjectUserId: null },
      { correlationId: 'corr-2' },
      { resultCode: 'DENIED' },
      { evidence: null },
      { evidence: { refundId: 'refund-2', amountPence: 500 } },
      { occurredAt: new Date('2026-01-01T00:00:00.001Z') },
    ];
    for (const mutation of mutations) {
      expect(securityAuditDigest({ ...base, ...mutation })).not.toBe(digest);
    }
  });

  it('distinguishes an absent predecessor from an empty one', () => {
    expect(securityAuditDigest({ ...base, previousDigest: '' }))
      .not.toBe(securityAuditDigest(base));
  });

  it('records the instant rather than the local rendering of it', () => {
    // The digest must not depend on the host timezone.
    expect(securityAuditDigest({ ...base, occurredAt: new Date(Date.UTC(2026, 0, 1)) }))
      .toBe(securityAuditDigest(base));
  });
});
