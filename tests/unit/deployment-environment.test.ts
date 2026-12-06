import { describe, expect, it } from 'vitest';
import {
  assertPreviewWriteAuthority,
  deploymentEnvironment,
  hasLivePaymentCredentials,
  hasStorageWriteCredentials,
  PreviewWriteAuthorityError,
  PREVIEW_WRITE_AUTHORITY,
  NON_PRODUCTION_WRITE_AUTHORITY,
  applicationOrigin,
} from '@/lib/deployment-environment';

const preview = (extra: Record<string, string | undefined> = {}) => ({ VERCEL_ENV: 'preview', ...extra });

describe('deployment environment classification', () => {
  it('reads only VERCEL_ENV and never infers a deployment from NODE_ENV', () => {
    expect(deploymentEnvironment({ VERCEL_ENV: 'production' })).toBe('production');
    expect(deploymentEnvironment({ VERCEL_ENV: 'preview' })).toBe('preview');
    expect(deploymentEnvironment({ VERCEL_ENV: 'development' })).toBe('development');
    // The browser, design and integration lanes all run NODE_ENV=production
    // against non-production data, so it must never classify a deployment.
    expect(deploymentEnvironment({ NODE_ENV: 'production' })).toBe('unknown');
    expect(deploymentEnvironment({})).toBe('unknown');
    expect(deploymentEnvironment({ VERCEL_ENV: 'something-else' })).toBe('unknown');
  });
});

describe('credential classification', () => {
  it('recognises live payment keys by prefix rather than by variable name', () => {
    expect(hasLivePaymentCredentials({ STRIPE_SECRET_KEY: 'sk_live_abc' })).toBe(true);
    expect(hasLivePaymentCredentials({ STRIPE_ACCEPTANCE_SECRET_KEY: 'rk_live_abc' })).toBe(true);
    expect(hasLivePaymentCredentials({ STRIPE_UNPAID_RESTRICTED_TEST_KEY: 'rk_live_abc' })).toBe(true);
    expect(hasLivePaymentCredentials({ STRIPE_DISCOVERY_RESTRICTED_TEST_KEY: 'sk_live_abc' })).toBe(true);
    expect(hasLivePaymentCredentials({ STRIPE_SECRET_KEY: 'sk_test_abc' })).toBe(false);
    expect(hasLivePaymentCredentials({ STRIPE_SECRET_KEY: 'rk_test_abc' })).toBe(false);
    expect(hasLivePaymentCredentials({ STRIPE_SECRET_KEY: '' })).toBe(false);
    expect(hasLivePaymentCredentials({})).toBe(false);
  });

  it('inspects every environment value, so a renamed variable cannot smuggle a live key past', () => {
    // The defect this pins: the guard used to enumerate four known variable
    // names, so a live key under any other name — a rotated credential, a new
    // acceptance script, an operator's ad-hoc variable — was invisible to it
    // while the module's own comment claimed prefix-based detection.
    expect(hasLivePaymentCredentials({ SOME_RENAMED_VARIABLE: 'sk_live_abc' })).toBe(true);
    expect(hasLivePaymentCredentials({ TOTALLY_UNRELATED_NAME: 'rk_live_abc' })).toBe(true);
    expect(hasLivePaymentCredentials({ PATH: '/usr/bin', HOME: '/home/dev', NODE_ENV: 'production' })).toBe(false);
  });

  it('detects whitespace-prefixed and embedded live keys', () => {
    for (const value of [' sk_live_abc', '\n\trk_live_abc', 'prefix-sk_live_abc', 'see sk_live_abc for details',
      '{"credential":"rk_live_abc"}', 'https://sk_live_abc@example.invalid']) {
      expect(hasLivePaymentCredentials({ SOME_VARIABLE: value })).toBe(true);
      expect(() => assertPreviewWriteAuthority(preview({ SOME_VARIABLE: value, PREVIEW_WRITE_AUTHORITY,
        NON_PRODUCTION_WRITE_AUTHORITY }))).toThrow(PreviewWriteAuthorityError);
    }
    // A non-string value cannot be a key and must not throw.
    expect(hasLivePaymentCredentials({ SOME_VARIABLE: undefined })).toBe(false);
  });

  it('treats any storage credential as write authority', () => {
    expect(hasStorageWriteCredentials({ S3_BUCKET_NAME: 'anything' })).toBe(true);
    expect(hasStorageWriteCredentials({ AWS_ACCESS_KEY_ID: 'anything' })).toBe(true);
    expect(hasStorageWriteCredentials({ AWS_SECRET_ACCESS_KEY: 'anything' })).toBe(true);
    expect(hasStorageWriteCredentials({})).toBe(false);
  });
});

describe('preview write authority', () => {
  it('refuses a preview holding live payment credentials, whatever else is asserted', () => {
    // The explicit assertion covers storage only; it can never wave a live
    // payment key through.
    expect(() => assertPreviewWriteAuthority(preview({
      STRIPE_SECRET_KEY: 'sk_live_abc', PREVIEW_WRITE_AUTHORITY,
    }))).toThrow(PreviewWriteAuthorityError);
  });

  it('refuses a preview whose live key sits under a variable name the guard does not know', () => {
    expect(() => assertPreviewWriteAuthority(preview({
      STRIPE_ROTATED_SECRET_KEY: 'sk_live_abc', PREVIEW_WRITE_AUTHORITY,
    }))).toThrow(PreviewWriteAuthorityError);
  });

  it('refuses a preview holding storage credentials by default', () => {
    expect(() => assertPreviewWriteAuthority(preview({ S3_BUCKET_NAME: 'titchybook-uploads' })))
      .toThrow(PreviewWriteAuthorityError);
    expect(() => assertPreviewWriteAuthority(preview({ AWS_ACCESS_KEY_ID: 'key' })))
      .toThrow(PreviewWriteAuthorityError);
  });

  it('allows a preview whose operator asserts its storage credentials are non-production', () => {
    expect(() => assertPreviewWriteAuthority(preview({
      S3_BUCKET_NAME: 'titchybook-preview', PREVIEW_WRITE_AUTHORITY,
    }))).not.toThrow();
  });

  it('rejects any other assertion value', () => {
    expect(() => assertPreviewWriteAuthority(preview({
      S3_BUCKET_NAME: 'b', PREVIEW_WRITE_AUTHORITY: 'all',
    }))).toThrow(PreviewWriteAuthorityError);
    expect(() => assertPreviewWriteAuthority(preview({
      S3_BUCKET_NAME: 'b', PREVIEW_WRITE_AUTHORITY: '',
    }))).toThrow(PreviewWriteAuthorityError);
  });

  it('allows a preview that holds no payment or storage credentials at all', () => {
    expect(() => assertPreviewWriteAuthority(preview())).not.toThrow();
  });

  it.each(['preview', 'development'])('requires a separate opaque-credential assertion in %s', VERCEL_ENV => {
    for (const name of ['DATABASE_URL', 'DIRECT_URL', 'SHADOW_DATABASE_URL', 'STRIPE_WEBHOOK_SECRET',
      'RESEND_API_KEY', 'OPENAI_API_KEY', 'CRON_SECRET', 'MARKETPLACE_PRODUCTION_SECRET']) {
      const env = { VERCEL_ENV, [name]: 'synthetic-opaque', PREVIEW_WRITE_AUTHORITY };
      expect(() => assertPreviewWriteAuthority(env), name).toThrow(PreviewWriteAuthorityError);
      expect(() => assertPreviewWriteAuthority({ ...env, NON_PRODUCTION_WRITE_AUTHORITY: 'all' }), name).toThrow();
      expect(() => assertPreviewWriteAuthority({ ...env, NON_PRODUCTION_WRITE_AUTHORITY }), name).not.toThrow();
    }
  });

  it('refuses inherited storage and live payment credentials in Vercel development', () => {
    for (const extra of [{ AWS_SESSION_TOKEN: 'opaque' }, { AWS_PROFILE: 'default' }, { STRIPE_SECRET_KEY: ' sk_live_abc' }]) {
      expect(() => assertPreviewWriteAuthority({ VERCEL_ENV: 'development', ...extra })).toThrow();
    }
  });

  it('never gates production or non-Vercel environments', () => {
    const dangerous = { STRIPE_SECRET_KEY: 'sk_live_abc', S3_BUCKET_NAME: 'titchybook-uploads' };
    expect(() => assertPreviewWriteAuthority({ VERCEL_ENV: 'production', ...dangerous })).not.toThrow();
    expect(() => assertPreviewWriteAuthority({ VERCEL_ENV: 'development', ...dangerous })).toThrow();
    // The local test and browser lanes must keep booting.
    expect(() => assertPreviewWriteAuthority({ NODE_ENV: 'production', ...dangerous })).not.toThrow();
    expect(() => assertPreviewWriteAuthority(dangerous)).not.toThrow();
  });
});

describe('runtime application origin', () => {
  it.each(['', ' ', 'not a url', '/relative', 'http://example.invalid', 'javascript:alert(1)',
    'https://user:password@example.invalid'])('refuses an absent or unsafe origin: %s', raw => {
    expect(applicationOrigin(raw, {})).toBeNull();
  });
  it('normalizes explicit secure and loopback origins without supplying a fallback', () => {
    expect(applicationOrigin('https://example.invalid/path?q=1', {})).toBe('https://example.invalid');
    expect(applicationOrigin('http://localhost:3100', {})).toBe('http://localhost:3100');
  });
  it('refuses inherited origins in preview and development even at runtime', () => {
    expect(applicationOrigin('https://production.invalid', { VERCEL_ENV: 'preview', VERCEL_URL: 'preview.invalid' })).toBeNull();
    expect(applicationOrigin('https://preview.invalid', { VERCEL_ENV: 'preview' })).toBeNull();
    expect(applicationOrigin('https://preview.invalid', { VERCEL_ENV: 'preview', VERCEL_URL: 'preview.invalid' })).toBe('https://preview.invalid');
    expect(applicationOrigin('https://production.invalid', { VERCEL_ENV: 'development' })).toBeNull();
    expect(applicationOrigin('http://localhost:3000', { VERCEL_ENV: 'development' })).toBe('http://localhost:3000');
  });
});
