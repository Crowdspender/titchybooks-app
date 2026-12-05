import { expect, it } from 'vitest';
import { sessionBinding, verifySessionBinding, verifySessionEpoch } from '@/lib/session-binding';

const env = { AUTH_SECRET: 'unit-fixture-session-secret-value' };
const rotated = { NEXTAUTH_SECRET: 'different-fixture-session-secret-value' };
const secretless = { AUTH_SECRET: '', NEXTAUTH_SECRET: '', AUTH_SECRET_1: '', AUTH_SECRET_2: '', AUTH_SECRET_3: '' };

it('binds deterministically to one credential and changes with it', () => {
  expect(sessionBinding('hash-a', env)).toBe(sessionBinding('hash-a', env));
  expect(sessionBinding('hash-a', env)).not.toBe(sessionBinding('hash-b', env));
  expect(sessionBinding('hash-a', env)).not.toBe(sessionBinding('hash-a', rotated));
});
it('never discloses the stored hash through the claim', () => {
  expect(sessionBinding('hash-a', env)).not.toContain('hash-a');
});
it('skips enforcement only when no session secret is configured', () => {
  expect(sessionBinding('hash-a', secretless)).toBeNull();
  expect(verifySessionBinding(sessionBinding('hash-a', env), 'hash-a', secretless)).toBe('UNENFORCED');
});
it('accepts only the binding issued for the account current credential', () => {
  expect(verifySessionBinding(sessionBinding('hash-a', env), 'hash-a', env)).toBe('VALID');
  expect(verifySessionBinding(sessionBinding('hash-a', env), 'hash-b', env)).toBe('REVOKED');
  expect(verifySessionBinding(sessionBinding('hash-a', rotated), 'hash-a', env)).toBe('REVOKED');
});
it('revokes unverifiable claims and unusable account rows', () => {
  expect(verifySessionBinding(undefined, 'hash-a', env)).toBe('REVOKED');
  expect(verifySessionBinding(null, 'hash-a', env)).toBe('REVOKED');
  expect(verifySessionBinding('shorter-than-the-expected-digest', 'hash-a', env)).toBe('REVOKED');
  expect(verifySessionBinding(sessionBinding('hash-a', env), undefined, env)).toBe('REVOKED');
  expect(verifySessionBinding(sessionBinding('hash-a', env), '', env)).toBe('REVOKED');
});

it('treats a token minted before the epoch column existed as epoch 0', () => {
  // Adding the column must not sign anyone out: every pre-existing row takes 0
  // and every pre-existing token carries no claim.
  expect(verifySessionEpoch(undefined, 0)).toBe('CURRENT');
  expect(verifySessionEpoch(null, 0)).toBe('CURRENT');
});

it('revokes a token issued before the account epoch moved', () => {
  expect(verifySessionEpoch(0, 1)).toBe('STALE');
  expect(verifySessionEpoch(1, 2)).toBe('STALE');
  expect(verifySessionEpoch(1, 1)).toBe('CURRENT');
  expect(verifySessionEpoch(0, 0)).toBe('CURRENT');
});

it('never reads a stale epoch forward, so a revoked token cannot be re-adopted', () => {
  // The epoch is monotonic. A token carrying an epoch AHEAD of the account is
  // not evidence of a future revocation; it is a forged or corrupted claim.
  expect(verifySessionEpoch(2, 1)).toBe('STALE');
});

it('revokes rather than trusts anything unreadable on either side', () => {
  expect(verifySessionEpoch(undefined, undefined)).toBe('STALE');
  expect(verifySessionEpoch(0, null)).toBe('STALE');
  expect(verifySessionEpoch(0, '0')).toBe('STALE');
  expect(verifySessionEpoch('0', 0)).toBe('STALE');
  expect(verifySessionEpoch(0, 0.5)).toBe('STALE');
  expect(verifySessionEpoch(0.5, 0)).toBe('STALE');
  expect(verifySessionEpoch(0, -1)).toBe('STALE');
  expect(verifySessionEpoch(-1, 0)).toBe('STALE');
  expect(verifySessionEpoch(0, Number.NaN)).toBe('STALE');
  expect(verifySessionEpoch(Number.NaN, 0)).toBe('STALE');
  expect(verifySessionEpoch(0, Number.MAX_SAFE_INTEGER + 2)).toBe('STALE');
});

it('enforces the epoch even where the credential binding cannot be verified', () => {
  // The binding needs a session secret and reports UNENFORCED without one. The
  // epoch comparison needs nothing, so a revocation must still take effect in a
  // secretless environment rather than being skipped alongside the binding.
  expect(verifySessionBinding(sessionBinding('hash-a', env), 'hash-a', secretless)).toBe('UNENFORCED');
  expect(verifySessionEpoch(0, 1)).toBe('STALE');
});

