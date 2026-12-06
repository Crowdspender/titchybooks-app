/**
 * Deployment-environment classification and the preview write-authority guard.
 *
 * Rationale: Vercel preview deployments inherit project environment variables
 * unless they are explicitly scoped. A preview that inherits a live Stripe
 * secret key or the production storage credentials can charge real cards and
 * write retained production objects from a throwaway URL, which is exactly the
 * "preview environments do not inherit production payment/storage write
 * authority" requirement.
 *
 * This module refuses rather than grants. It never enables anything: the only
 * way past opaque-credential checks is an explicit operator assertion that the
 * credentials are non-production. This also covers Vercel development. Live
 * payment credentials are refused unconditionally; assertions are not proof of
 * provider scope and never grant marketplace authority.
 */

/** Vercel sets VERCEL_ENV on every deployment it builds. */
export type DeploymentEnvironment = "production" | "preview" | "development" | "unknown";

export function deploymentEnvironment(env: Record<string, string | undefined> = process.env): DeploymentEnvironment {
  const vercel = env.VERCEL_ENV;
  if (vercel === "production" || vercel === "preview" || vercel === "development") return vercel;
  // Deliberately not inferred from NODE_ENV: `next start`, the browser lane and
  // the integration lane all run with NODE_ENV=production against non-production
  // data, so NODE_ENV is not a deployment signal and must never gate anything.
  return "unknown";
}

/**
 * Live payment credentials are recognised by prefix, not by name, so a renamed
 * variable cannot smuggle a live key past the check. Test and restricted test
 * keys (sk_test_/rk_test_) are not live.
 *
 * Every environment value is inspected, not a fixed list of variable names: a
 * live key under a name this module has never heard of is exactly the case the
 * prefix rule exists to catch, and enumerating names would silently exclude it.
 * Whitespace and embedded values (for example JSON or a connection URL) do not
 * make a live credential safe to inherit.
 */
const LIVE_PAYMENT_KEY = /(?:sk|rk)_live_/;

export function hasLivePaymentCredentials(env: Record<string, string | undefined> = process.env): boolean {
  return Object.values(env).some(value => typeof value === "string" && LIVE_PAYMENT_KEY.test(value));
}

export function hasStorageWriteCredentials(env: Record<string, string | undefined> = process.env): boolean {
  return Boolean(env.S3_BUCKET_NAME || env.AWS_ACCESS_KEY_ID || env.AWS_SECRET_ACCESS_KEY ||
      env.AWS_SESSION_TOKEN || env.AWS_PROFILE || env.AWS_SHARED_CREDENTIALS_FILE || env.AWS_CONFIG_FILE);
}

/** The only value that lets a preview keep storage credentials. */
export const PREVIEW_WRITE_AUTHORITY = "test-only";

// Opaque values cannot reveal which account/data they authorize. A prior
// storage-only assertion does not attest to these additional services.
const OTHER_WRITE_CREDENTIALS = [
  'DATABASE_URL', 'DIRECT_URL', 'SHADOW_DATABASE_URL',
  'STRIPE_WEBHOOK_SECRET', 'RESEND_API_KEY', 'OPENAI_API_KEY',
  'CRON_SECRET', 'MARKETPLACE_PRODUCTION_SECRET',
] as const;
export const NON_PRODUCTION_WRITE_AUTHORITY = "test-only";

export class PreviewWriteAuthorityError extends Error {
  readonly code = "PREVIEW_WRITE_AUTHORITY";

  constructor(message: string) {
    super(message);
    this.name = "PreviewWriteAuthorityError";
  }
}

/**
 * Throws when a Vercel preview deployment holds payment or storage write
 * authority it must not have. Called from the server-start hook, so a
 * misconfigured preview fails loudly at boot instead of silently accepting a
 * real payment or overwriting a retained object.
 *
 * No-op for production and non-Vercel environments. Vercel development is
 * guarded too; NODE_ENV alone never identifies a deployment.
 */
export function assertPreviewWriteAuthority(env: Record<string, string | undefined> = process.env): void {
  const environment = deploymentEnvironment(env);
  if (environment !== "preview" && environment !== "development") return;

  if (hasLivePaymentCredentials(env)) {
    throw new PreviewWriteAuthorityError(
      "Refusing a non-production Vercel deployment holding live payment credentials. " +
        "Scope live Stripe keys to the production environment only; non-production must never charge a card.",
    );
  }

  // Storage credentials cannot be classified as production or test by inspection,
  // so the default is refusal and the operator must assert the credentials are
  // non-production. This assertion is about which credentials are present; it
  // grants no marketplace, readiness or sales authority of any kind.
  if (hasStorageWriteCredentials(env) && env.PREVIEW_WRITE_AUTHORITY !== PREVIEW_WRITE_AUTHORITY) {
    throw new PreviewWriteAuthorityError(
      `Refusing a non-production Vercel deployment holding storage write credentials. ` +
        `Scope them to the production environment, or set PREVIEW_WRITE_AUTHORITY=${PREVIEW_WRITE_AUTHORITY} ` +
        "to assert the credentials this deployment holds are non-production.",
    );
  }
  if (OTHER_WRITE_CREDENTIALS.some(name => Boolean(env[name])) &&
      env.NON_PRODUCTION_WRITE_AUTHORITY !== NON_PRODUCTION_WRITE_AUTHORITY) {
    throw new PreviewWriteAuthorityError(
      "Refusing non-production database, webhook, email, AI, drain or production-worker credentials without " +
      "NON_PRODUCTION_WRITE_AUTHORITY=test-only. Scope every supplied credential to isolated non-production " +
      "accounts and data before asserting this value; it grants no sales authority.",
    );
  }
}

/** Absolute configured origin only; no implicit localhost and no URL credentials. */
export function applicationOrigin(
  raw: string | undefined = process.env.NEXTAUTH_URL,
  env: Record<string, string | undefined> = process.env,
): string | null {
  if (!raw?.trim()) return null;
  try {
    const url = new URL(raw);
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    if (url.username || url.password ||
        (url.protocol !== 'https:' && !(local && url.protocol === 'http:'))) return null;
    if (env.VERCEL_ENV === 'development' && !local) return null;
    if (env.VERCEL_ENV === 'preview') {
      if (!env.VERCEL_URL?.trim()) return null;
      const own = env.VERCEL_URL.trim();
      const ownUrl = new URL(/^https?:\/\//i.test(own) ? own : `https://${own}`);
      if (ownUrl.username || ownUrl.password || url.origin !== ownUrl.origin) return null;
    }
    return url.origin;
  } catch {
    return null;
  }
}

export function requireApplicationOrigin(): string {
  const origin = applicationOrigin();
  if (!origin) throw new Error('Application origin is unconfigured or unsafe');
  return origin;
}
