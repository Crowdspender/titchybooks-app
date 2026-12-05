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
 * way past the storage check is for the operator to assert, explicitly, that the
 * credentials a preview holds are non-production. Live payment credentials are
 * refused unconditionally and no assertion can override that.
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
 * The match is anchored, so an unrelated value that merely contains a live key
 * prefix does not trip the guard.
 */
const LIVE_PAYMENT_KEY = /^(sk|rk)_live_/;

export function hasLivePaymentCredentials(env: Record<string, string | undefined> = process.env): boolean {
  return Object.values(env).some(value => typeof value === "string" && LIVE_PAYMENT_KEY.test(value));
}

export function hasStorageWriteCredentials(env: Record<string, string | undefined> = process.env): boolean {
  return Boolean(env.S3_BUCKET_NAME || env.AWS_ACCESS_KEY_ID || env.AWS_SECRET_ACCESS_KEY);
}

/** The only value that lets a preview keep storage credentials. */
export const PREVIEW_WRITE_AUTHORITY = "test-only";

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
 * No-op for production, development and non-Vercel environments.
 */
export function assertPreviewWriteAuthority(env: Record<string, string | undefined> = process.env): void {
  if (deploymentEnvironment(env) !== "preview") return;

  if (hasLivePaymentCredentials(env)) {
    throw new PreviewWriteAuthorityError(
      "Refusing to boot a Vercel preview deployment holding live payment credentials. " +
        "Scope live Stripe keys to the production environment only; a preview must never be able to charge a card.",
    );
  }

  // Storage credentials cannot be classified as production or test by inspection,
  // so the default is refusal and the operator must assert the credentials are
  // non-production. This assertion is about which credentials are present; it
  // grants no marketplace, readiness or sales authority of any kind.
  if (hasStorageWriteCredentials(env) && env.PREVIEW_WRITE_AUTHORITY !== PREVIEW_WRITE_AUTHORITY) {
    throw new PreviewWriteAuthorityError(
      `Refusing to boot a Vercel preview deployment holding storage write credentials. ` +
        `Scope them to the production environment, or set PREVIEW_WRITE_AUTHORITY=${PREVIEW_WRITE_AUTHORITY} ` +
        "to assert the credentials this preview holds are non-production.",
    );
  }
}
