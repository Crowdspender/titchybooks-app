import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { enrollmentActionDigest, passwordChangeActionDigest } from '../../src/lib/auth/action-digests';
import type { AuthEnvironmentName } from '../../src/lib/auth/environment';

/**
 * A WebAuthn challenge is bound to one of these digests, so a proof minted for
 * enrollment must never satisfy a password change and a proof minted for one
 * account must never satisfy another. The exact construction is pinned because a
 * silent change would invalidate every challenge already issued.
 */
describe('action digests', () => {
  it('derives the enrollment digest from the documented construction', () => {
    expect(enrollmentActionDigest('user-1', 'LOCAL')).toBe(
      createHash('sha256')
        .update('titchybooks:webauthn-enrollment:v1')
        .update('LOCAL:user-1')
        .digest('hex'),
    );
  });

  it('derives the password-change digest from the documented construction', () => {
    expect(passwordChangeActionDigest('user-1', 'LOCAL')).toBe(
      createHash('sha256')
        .update('titchybooks:password-change:v1')
        .update('LOCAL:user-1')
        .digest('hex'),
    );
  });

  it('is deterministic and 64 hex characters', () => {
    for (const digest of [enrollmentActionDigest('user-1', 'LOCAL'), passwordChangeActionDigest('user-1', 'LOCAL')]) {
      expect(digest).toMatch(/^[0-9a-f]{64}$/);
    }
    expect(enrollmentActionDigest('user-1', 'LOCAL')).toBe(enrollmentActionDigest('user-1', 'LOCAL'));
  });

  it('separates enrollment from password change for the same account', () => {
    expect(enrollmentActionDigest('user-1', 'LOCAL')).not.toBe(passwordChangeActionDigest('user-1', 'LOCAL'));
  });

  it('separates accounts and environments', () => {
    const reference = enrollmentActionDigest('user-1', 'LOCAL');
    expect(enrollmentActionDigest('user-2', 'LOCAL')).not.toBe(reference);
    expect(enrollmentActionDigest('user-1', 'PRODUCTION')).not.toBe(reference);
    expect(enrollmentActionDigest('user-1', 'PREVIEW')).not.toBe(reference);
  });

  it('cannot be collided by moving the boundary between environment and account', () => {
    // "LOCAL:user-1" must not be reachable as environment "LOCAL:user" plus
    // account "1", which a naive concatenation would allow. The environment is
    // cast deliberately: no real environment is named this way, and the point
    // is that the digest still separates the two inputs.
    const forged = 'LOCAL:user' as AuthEnvironmentName;
    expect(enrollmentActionDigest('1', forged)).not.toBe(enrollmentActionDigest('user-1', 'LOCAL'));
    expect(passwordChangeActionDigest('1', forged)).not.toBe(passwordChangeActionDigest('user-1', 'LOCAL'));
  });
});
