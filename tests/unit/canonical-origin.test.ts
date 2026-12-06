import { describe, expect, it, vi } from 'vitest';
import { canonicalOriginEnvValue, resolveCanonicalOrigin } from '../../next.config';

/**
 * next.config.ts resolves the canonical origin at build time and substitutes it
 * into the bundle. These cases pin the Vercel behaviour that cannot be observed
 * from a local build, and the rejection that keeps the browser lane's
 * application-triggered queue wake switched off.
 */
describe('canonical origin resolution', () => {
  it('prefers an explicit NEXTAUTH_URL over any Vercel variable', () => {
    expect(resolveCanonicalOrigin({
      NEXTAUTH_URL: 'https://titchybooks.com',
      VERCEL_ENV: 'production',
      VERCEL_PROJECT_PRODUCTION_URL: 'titchybooks-app.vercel.app',
      VERCEL_URL: 'titchybooks-app-abc123.vercel.app',
    })).toBe('https://titchybooks.com');
  });

  it('normalises an explicit origin to scheme + host + port only', () => {
    expect(resolveCanonicalOrigin({ NEXTAUTH_URL: 'https://titchybooks.com/some/path?q=1' }))
      .toBe('https://titchybooks.com');
  });

  it('uses the stable production domain for a Vercel production build', () => {
    // Vercel supplies these as bare hostnames, so the scheme must be added.
    expect(resolveCanonicalOrigin({
      VERCEL_ENV: 'production',
      VERCEL_PROJECT_PRODUCTION_URL: 'titchybooks-app.vercel.app',
      VERCEL_URL: 'titchybooks-app-abc123.vercel.app',
    })).toBe('https://titchybooks-app.vercel.app');
  });

  it('never lets a preview build inherit the production origin', () => {
    const preview = resolveCanonicalOrigin({
      VERCEL_ENV: 'preview',
      VERCEL_PROJECT_PRODUCTION_URL: 'titchybooks-app.vercel.app',
      VERCEL_URL: 'titchybooks-app-abc123.vercel.app',
    });
    expect(preview).toBe('https://titchybooks-app-abc123.vercel.app');
    expect(preview).not.toContain('titchybooks-app.vercel.app');
  });

  it('ignores a project-scoped NEXTAUTH_URL on a preview', () => {
    // The defect this pins: NEXTAUTH_URL is commonly scoped to the whole Vercel
    // project, so a preview build inherits the production origin and would send
    // Stripe return URLs, password-reset links, login links and the queue wake to
    // production from a throwaway URL.
    const preview = resolveCanonicalOrigin({
      NEXTAUTH_URL: 'https://app.titchybooks.com',
      VERCEL_ENV: 'preview',
      VERCEL_PROJECT_PRODUCTION_URL: 'titchybooks-app.vercel.app',
      VERCEL_URL: 'titchybooks-app-abc123.vercel.app',
    });
    expect(preview).toBe('https://titchybooks-app-abc123.vercel.app');
    expect(preview).not.toContain('app.titchybooks.com');
    expect(preview).not.toContain('titchybooks-app.vercel.app');
  });

  it('still honours NEXTAUTH_URL outside a Vercel preview', () => {
    // Local development, CI and the test lanes have no VERCEL_ENV, and a
    // production build keeps the operator's custom domain.
    expect(resolveCanonicalOrigin({ NEXTAUTH_URL: 'https://app.titchybooks.com' }))
      .toBe('https://app.titchybooks.com');
    expect(resolveCanonicalOrigin({
      NEXTAUTH_URL: 'https://app.titchybooks.com', VERCEL_ENV: 'production',
      VERCEL_PROJECT_PRODUCTION_URL: 'titchybooks-app.vercel.app',
    })).toBe('https://app.titchybooks.com');
    // Vercel's own development environment is not a hosted preview deployment.
    expect(resolveCanonicalOrigin({
      NEXTAUTH_URL: 'http://localhost:3000', VERCEL_ENV: 'development', VERCEL_URL: 'localhost:3000',
    })).toBe('http://localhost:3000');
  });

  it('accepts http only on a loopback host, mirroring queueOrigin()', () => {
    expect(resolveCanonicalOrigin({ NEXTAUTH_URL: 'http://localhost:3000' })).toBe('http://localhost:3000');
    expect(resolveCanonicalOrigin({ NEXTAUTH_URL: 'http://127.0.0.1:3100' })).toBe('http://127.0.0.1:3100');
    expect(resolveCanonicalOrigin({ NEXTAUTH_URL: 'http://titchybooks.com' })).toBeUndefined();
  });

  it('declines the browser-lane origin so the wake stays off and the runtime read survives', () => {
    // scripts/test-db.ts sets this for the build and server actions. Because it
    // is neither https nor a loopback host, nothing is substituted and
    // queueOrigin() refuses it at runtime, leaving the scheduled workflow as the
    // only drain path and durable queued state observable.
    expect(resolveCanonicalOrigin({ NEXTAUTH_URL: 'http://browser-lane.invalid' })).toBeUndefined();
  });

  it('falls through an unparseable or blank candidate instead of substituting garbage', () => {
    expect(resolveCanonicalOrigin({ NEXTAUTH_URL: 'not a url', VERCEL_URL: 'preview.vercel.app' }))
      .toBe('https://preview.vercel.app');
    expect(resolveCanonicalOrigin({ NEXTAUTH_URL: '   ' })).toBeUndefined();
  });

  it('warns when a configured candidate is rejected, so the substitution is never silent', () => {
    // The defect this pins: a production NEXTAUTH_URL that fails acceptance used
    // to fall through to VERCEL_PROJECT_PRODUCTION_URL with no signal at all, so
    // the operator's custom domain was silently replaced by the Vercel domain and
    // the wake-origin probe reported the substitute as healthy.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(resolveCanonicalOrigin({
        NEXTAUTH_URL: 'http://titchybooks.com',
        VERCEL_ENV: 'production',
        VERCEL_PROJECT_PRODUCTION_URL: 'titchybooks-app.vercel.app',
      })).toBe('https://titchybooks-app.vercel.app');
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0][0])).toContain('Rejected canonical-origin candidate');

      warn.mockClear();
      expect(resolveCanonicalOrigin({ NEXTAUTH_URL: 'not a url', VERCEL_URL: 'preview.vercel.app' }))
        .toBe('https://preview.vercel.app');
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0][0])).toContain('Rejected canonical-origin candidate');

      // A blank or absent candidate is not a rejection and must stay silent, so
      // an ordinary production build with no NEXTAUTH_URL does not warn.
      warn.mockClear();
      expect(resolveCanonicalOrigin({
        VERCEL_ENV: 'production',
        VERCEL_PROJECT_PRODUCTION_URL: 'titchybooks-app.vercel.app',
      })).toBe('https://titchybooks-app.vercel.app');
      expect(warn).not.toHaveBeenCalled();

      // An accepted candidate must not warn either.
      warn.mockClear();
      expect(resolveCanonicalOrigin({ NEXTAUTH_URL: 'https://app.titchybooks.com' }))
        .toBe('https://app.titchybooks.com');
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('returns undefined when nothing resolves, leaving process.env as a runtime read', () => {
    // This is the no-substitution path: next.config.ts omits the `env` key
    // entirely rather than inlining `undefined`, so behaviour is unchanged.
    expect(resolveCanonicalOrigin({})).toBeUndefined();
    expect(resolveCanonicalOrigin({ VERCEL_ENV: 'production' })).toBeUndefined();
  });
});

describe('the value inlined as process.env.NEXTAUTH_URL', () => {
  it('inlines a resolved origin', () => {
    expect(canonicalOriginEnvValue({ NEXTAUTH_URL: 'https://app.titchybooks.com' }))
      .toBe('https://app.titchybooks.com');
  });

  it('leaves the runtime read intact when nothing resolves outside a preview', () => {
    expect(canonicalOriginEnvValue({})).toBeUndefined();
    expect(canonicalOriginEnvValue({ VERCEL_ENV: 'production' })).toBeUndefined();
  });

  it('blocks the runtime fallback on a preview whose own origin is unresolvable', () => {
    // Omitting the `env` key here would leave process.env.NEXTAUTH_URL as a
    // runtime read, and on Vercel that read returns the project-scoped
    // production value — the exact leak the preview rule exists to prevent.
    // URL-producing consumers must also reject this empty string; their
    // behavior is covered by checkout, email, reset-route and wake tests.
    expect(canonicalOriginEnvValue({ VERCEL_ENV: 'preview', NEXTAUTH_URL: 'https://app.titchybooks.com' }))
      .toBe('');
    expect(canonicalOriginEnvValue({ VERCEL_ENV: 'preview' })).toBe('');
    expect(canonicalOriginEnvValue({
      VERCEL_ENV: 'preview', NEXTAUTH_URL: 'https://app.titchybooks.com', VERCEL_URL: 'not a url',
    })).toBe('');
  });

  it('blocks inherited production origins in Vercel development', () => {
    expect(canonicalOriginEnvValue({ VERCEL_ENV: 'development', NEXTAUTH_URL: 'https://production.invalid',
      VERCEL_URL: 'production.vercel.app' })).toBe('');
    expect(canonicalOriginEnvValue({ VERCEL_ENV: 'development', NEXTAUTH_URL: 'https://production.invalid',
      VERCEL_URL: 'http://localhost:3000' })).toBe('http://localhost:3000');
    expect(canonicalOriginEnvValue({ VERCEL_ENV: 'development' })).toBe('');
  });

  it('warns without exposing a rejected URL credential', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(resolveCanonicalOrigin({ NEXTAUTH_URL: 'https://user:synthetic-secret@example.invalid' })).toBeUndefined();
      expect(warn).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(warn.mock.calls)).not.toContain('synthetic-secret');
    } finally { warn.mockRestore(); }
  });

  it('inlines the preview deployment origin when VERCEL_URL resolves', () => {
    expect(canonicalOriginEnvValue({
      VERCEL_ENV: 'preview', NEXTAUTH_URL: 'https://app.titchybooks.com',
      VERCEL_URL: 'titchybooks-app-abc123.vercel.app',
    })).toBe('https://titchybooks-app-abc123.vercel.app');
  });
});
