import { describe, expect, it } from 'vitest';
import {
  requireConfiguredWebAuthn,
  resolveAuthEnvironment,
  resolveConfiguredWebAuthn,
  resolveWebAuthnConfig,
  WebAuthnNotConfiguredError,
} from '../../src/lib/auth/environment';
import { offlineTestEnvironment } from '../../scripts/test-environment.mts';

/**
 * The RP ID and allowed origins are explicit, environment-bound configuration and
 * are never inferred from a Host or forwarded header. An undeclared environment
 * must disable every privileged ceremony rather than borrow another
 * environment's values, so each rejection below is a security property rather
 * than input validation.
 */
describe('declared authentication environment', () => {
  it('returns null when the environment is undeclared, blank or unknown', () => {
    expect(resolveAuthEnvironment({})).toBeNull();
    expect(resolveAuthEnvironment({ AUTH_ENVIRONMENT: '' })).toBeNull();
    expect(resolveAuthEnvironment({ AUTH_ENVIRONMENT: '   ' })).toBeNull();
    expect(resolveAuthEnvironment({ AUTH_ENVIRONMENT: 'STAGING' })).toBeNull();
    expect(resolveAuthEnvironment({ AUTH_ENVIRONMENT: 'local-1' })).toBeNull();
  });

  it('accepts only the three declared names, trimmed and case-insensitively', () => {
    expect(resolveAuthEnvironment({ AUTH_ENVIRONMENT: 'LOCAL' })).toBe('LOCAL');
    expect(resolveAuthEnvironment({ AUTH_ENVIRONMENT: ' preview ' })).toBe('PREVIEW');
    expect(resolveAuthEnvironment({ AUTH_ENVIRONMENT: 'Production' })).toBe('PRODUCTION');
  });

  it('leaves the unit lane undeclared so the fail-closed path is the one under test', () => {
    // Declaring AUTH_ENVIRONMENT in the offline lane would silently disable the
    // coverage that proves an unconfigured environment refuses ceremonies.
    expect(offlineTestEnvironment().AUTH_ENVIRONMENT).toBeUndefined();
    expect(offlineTestEnvironment().WEBAUTHN_RP_ID_LOCAL).toBeUndefined();
    expect(offlineTestEnvironment().AUTH_BOOTSTRAP_ROOTS_LOCAL).toBeUndefined();
  });
});

describe('relying-party identifier', () => {
  const origins = 'https://app.titchybooks.com';

  it('accepts a bare hostname', () => {
    for (const rpId of ['localhost', 'app.titchybooks.com', 'LOCALHOST', 'a.b.c.example']) {
      expect(resolveWebAuthnConfig('LOCAL', { WEBAUTHN_RP_ID_LOCAL: rpId, WEBAUTHN_ORIGINS_LOCAL: origins }))
        .toEqual({ environment: 'LOCAL', rpId, origins: [origins] });
    }
  });

  it('rejects anything that is not a hostname', () => {
    // A scheme, port, path or userinfo in the RP ID would let a caller widen or
    // move the ceremony boundary.
    for (const rpId of [
      'https://app.titchybooks.com',
      'app.titchybooks.com:3000',
      'app.titchybooks.com/path',
      'user@app.titchybooks.com',
      'app.titchybooks.com?x=1',
      'app.titchybooks.com#f',
      'app titchybooks.com',
      'app_titchybooks.com',
      '.app.titchybooks.com',
      'app.titchybooks.com.',
      'app..titchybooks.com',
      '',
      '   ',
    ]) {
      expect(resolveWebAuthnConfig('LOCAL', { WEBAUTHN_RP_ID_LOCAL: rpId, WEBAUTHN_ORIGINS_LOCAL: origins }))
        .toBeNull();
    }
    expect(resolveWebAuthnConfig('LOCAL', { WEBAUTHN_ORIGINS_LOCAL: origins })).toBeNull();
  });
});

describe('allowed origins', () => {
  const rpId = 'app.titchybooks.com';

  it('accepts exact origins and trims a comma-separated list', () => {
    const config = resolveWebAuthnConfig('LOCAL', {
      WEBAUTHN_RP_ID_LOCAL: rpId,
      WEBAUTHN_ORIGINS_LOCAL: ' http://localhost:3100 , https://app.titchybooks.com ',
    });
    expect(config?.origins).toEqual(['http://localhost:3100', 'https://app.titchybooks.com']);
  });

  it('rejects an origin that is not exactly what the browser would report', () => {
    // A trailing slash, path, query or fragment would silently widen or narrow
    // the allowlist compared with the Origin header the browser sends.
    for (const origin of [
      'https://app.titchybooks.com/',
      'https://app.titchybooks.com/path',
      'https://app.titchybooks.com?q=1',
      'https://app.titchybooks.com#f',
      'https://app.titchybooks.com:443',
      'HTTPS://app.titchybooks.com',
      'ftp://app.titchybooks.com',
      'javascript:alert(1)',
      'app.titchybooks.com',
      'not a url',
    ]) {
      expect(resolveWebAuthnConfig('LOCAL', { WEBAUTHN_RP_ID_LOCAL: rpId, WEBAUTHN_ORIGINS_LOCAL: origin }))
        .toBeNull();
    }
  });

  it('requires HTTPS in production but not in the other environments', () => {
    // A plaintext production origin would let a network attacker observe
    // ceremony traffic, which is why only PRODUCTION is refused.
    const env = { WEBAUTHN_RP_ID_PRODUCTION: rpId, WEBAUTHN_ORIGINS_PRODUCTION: 'http://app.titchybooks.com' };
    expect(resolveWebAuthnConfig('PRODUCTION', env)).toBeNull();

    const preview = { WEBAUTHN_RP_ID_PREVIEW: rpId, WEBAUTHN_ORIGINS_PREVIEW: 'http://preview.titchybooks.com' };
    expect(resolveWebAuthnConfig('PREVIEW', preview))
      .toEqual({ environment: 'PREVIEW', rpId, origins: ['http://preview.titchybooks.com'] });
  });

  it('rejects an absent or effectively empty list', () => {
    for (const origin of [undefined, '', '   ', ',', ' , , ']) {
      expect(resolveWebAuthnConfig('LOCAL', { WEBAUTHN_RP_ID_LOCAL: rpId, WEBAUTHN_ORIGINS_LOCAL: origin }))
        .toBeNull();
    }
  });
});

describe('environment-scoped resolution', () => {
  const local = {
    AUTH_ENVIRONMENT: 'LOCAL',
    WEBAUTHN_RP_ID_LOCAL: 'localhost',
    WEBAUTHN_ORIGINS_LOCAL: 'http://localhost:3100',
    WEBAUTHN_RP_ID_PRODUCTION: 'app.titchybooks.com',
    WEBAUTHN_ORIGINS_PRODUCTION: 'https://app.titchybooks.com',
  };

  it('reads only the keys belonging to the requested environment', () => {
    // A LOCAL ceremony must never be configured from PRODUCTION values.
    expect(resolveWebAuthnConfig('LOCAL', local))
      .toEqual({ environment: 'LOCAL', rpId: 'localhost', origins: ['http://localhost:3100'] });
    expect(resolveWebAuthnConfig('PREVIEW', local)).toBeNull();
  });

  it('returns null when the declared environment has no configuration of its own', () => {
    // Borrowing another environment's values is the failure this prevents.
    expect(resolveConfiguredWebAuthn({
      AUTH_ENVIRONMENT: 'PRODUCTION',
      WEBAUTHN_RP_ID_LOCAL: 'localhost',
      WEBAUTHN_ORIGINS_LOCAL: 'http://localhost:3100',
    })).toBeNull();
  });

  it('returns null when nothing is declared, even if every environment is configured', () => {
    // Every environment's values are present and only the declaration is gone:
    // an undeclared environment must still refuse rather than guess one.
    const configured = Object.fromEntries(
      Object.entries(local).filter(([key]) => key !== 'AUTH_ENVIRONMENT'),
    );
    expect(resolveConfiguredWebAuthn(configured)).toBeNull();
  });

  it('resolves the declared environment when it is complete', () => {
    expect(resolveConfiguredWebAuthn(local))
      .toEqual({ environment: 'LOCAL', rpId: 'localhost', origins: ['http://localhost:3100'] });
  });

  it('throws rather than proceeding unconfigured', () => {
    expect(() => requireConfiguredWebAuthn({})).toThrow(WebAuthnNotConfiguredError);
    try {
      requireConfiguredWebAuthn({ AUTH_ENVIRONMENT: 'LOCAL' });
      throw new Error('expected requireConfiguredWebAuthn to throw');
    } catch (error) {
      expect(error).toBeInstanceOf(WebAuthnNotConfiguredError);
      expect((error as WebAuthnNotConfiguredError).code).toBe('WEBAUTHN_NOT_CONFIGURED');
      expect((error as Error).message).toBe('WebAuthn is not configured for this environment.');
    }
    expect(requireConfiguredWebAuthn(local).rpId).toBe('localhost');
  });
});
