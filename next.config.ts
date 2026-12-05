import type { NextConfig } from "next";

// Exact S3 origin for browser-side uploads (presigned PUT) and asset reads
// (presigned GET). Both env vars exist at build time on Vercel and locally
// (.env). Without them we fall back to a wildcard that only matches the
// global endpoint, so regional deployments require the vars at build.
const s3Host =
  process.env.S3_BUCKET_NAME && process.env.AWS_REGION
    ? `https://${process.env.S3_BUCKET_NAME}.s3.${process.env.AWS_REGION}.amazonaws.com`
    : "https://*.s3.amazonaws.com";

// Applied only in production: Next dev (HMR websockets, eval) and preview
// tooling would break under a strict policy. 'unsafe-inline' for scripts is
// required by Next's inline bootstrap; revisit with nonces if we tighten.
const productionCsp = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  // https: for presigned S3 GETs shown as images (renders, previews).
  "img-src 'self' data: blob: https:",
  "font-src 'self' data:",
  `connect-src 'self' ${s3Host}`,
  `frame-ancestors 'none'`,
  "form-action 'self'",
  "base-uri 'self'",
  "object-src 'none'",
  "upgrade-insecure-requests",
].join("; ");

/**
 * Canonical origin, resolved once at build time and substituted into the bundle.
 *
 * Why build time: five readers depend on it — queueOrigin() in
 * src/lib/queue-trigger.ts, the Stripe success/cancel URLs in
 * src/lib/stripe.ts, the password-reset link, the login link in
 * src/lib/email.ts, and the wake-origin probe in
 * src/app/api/health/dependencies/route.ts. A deployment that resolves its own
 * origin correctly at build time cannot later serve a Stripe return URL or a
 * reset link pointing at the wrong host.
 *
 * Resolution order, deployment identity first:
 *   1. A Vercel preview build uses only its own VERCEL_URL. NEXTAUTH_URL is
 *      excluded entirely there, because it is commonly project-scoped: honouring
 *      it on a preview would let a throwaway URL inherit the production origin
 *      and send Stripe return URLs, password-reset links, login links and the
 *      queue wake to production.
 *   2. A Vercel production build prefers NEXTAUTH_URL (the operator's custom
 *      domain), then the stable VERCEL_PROJECT_PRODUCTION_URL.
 *   3. Every other build — local development, CI and the test lanes — prefers
 *      NEXTAUTH_URL and falls back to VERCEL_URL.
 *
 * Vercel supplies VERCEL_URL and VERCEL_PROJECT_PRODUCTION_URL as bare
 * hostnames, so the scheme is added before validation.
 *
 * Deliberately does not throw: an unresolvable origin leaves the key unsubstituted
 * so process.env is still read at runtime, which is exactly the previous
 * behaviour (wake refused, scheduled drain workflow remains). Failing the build
 * would be a new deploy blocker that cannot be verified from here. A preview is
 * the one case that must not fall back to that runtime read — see
 * canonicalOriginEnvValue().
 */
export function resolveCanonicalOrigin(
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  const preview = env.VERCEL_ENV === "preview";
  const candidates = [
    // Excluded on a preview: a project-scoped NEXTAUTH_URL is the production
    // origin, and a preview must never resolve to it.
    ...(preview ? [] : [env.NEXTAUTH_URL]),
    env.VERCEL_ENV === "production"
      ? env.VERCEL_PROJECT_PRODUCTION_URL
      : env.VERCEL_URL,
  ];
  for (const candidate of candidates) {
    if (!candidate?.trim()) continue;
    const raw = /^https?:\/\//i.test(candidate.trim())
      ? candidate.trim()
      : `https://${candidate.trim()}`;
    try {
      const url = new URL(raw);
      const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
      // Mirrors queueOrigin(): https always, http only on a loopback host.
      if (url.protocol === "https:" || (local && url.protocol === "http:")) return url.origin;
      // A configured candidate that fails acceptance must never be replaced
      // silently. Without this warning a stale `http://` on the custom domain
      // quietly resolves to VERCEL_PROJECT_PRODUCTION_URL, so Stripe return
      // URLs and email links move to the Vercel domain while the operator
      // believes the custom domain is in force — and the wake-origin probe
      // reads the substituted value and reports it healthy. A build-time
      // warning is the only available signal, because the substituted value
      // cannot be compared with the configured one at runtime.
      console.warn(
        `[next.config] Rejected canonical-origin candidate "${candidate}": it is not an ` +
          "https origin and not an http origin on a loopback host. Falling through to the " +
          "next candidate — verify the origin this deployment actually serves.",
      );
    } catch {
      console.warn(
        `[next.config] Rejected canonical-origin candidate "${candidate}": it is not a ` +
          "parseable URL. Falling through to the next candidate rather than substituting garbage.",
      );
    }
  }
  return undefined;
}

/**
 * The value inlined as process.env.NEXTAUTH_URL, or undefined to leave the
 * runtime read intact.
 *
 * A preview that cannot resolve its own origin must not fall back to a runtime
 * read of NEXTAUTH_URL: on Vercel that read returns whatever the project scope
 * supplies, which is the production origin this module exists to keep out of a
 * preview. Inlining an empty string guarantees the preview never reaches
 * production, which is the property that matters.
 *
 * It does NOT make every consumer refuse, and this comment must not claim that
 * it does. Verified against the five readers: queueOrigin() returns null and
 * the wake probe reports `unconfigured`, but src/lib/stripe.ts uses `??`, which
 * does not treat "" as nullish, so a RELATIVE success_url is built; and
 * src/lib/email.ts and src/app/api/auth/forgot-password/route.ts use `||`, which
 * falls back to http://localhost:3000, so a password-reset link carrying a live
 * token can be emitted pointing at localhost. A preview in this state is
 * therefore broken rather than safely refused. Making those three readers fail
 * closed is a separate change and needs owner approval.
 */
export function canonicalOriginEnvValue(
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  const origin = resolveCanonicalOrigin(env);
  if (origin) return origin;
  return env.VERCEL_ENV === "preview" ? "" : undefined;
}

const canonicalOrigin = canonicalOriginEnvValue();
if (!canonicalOrigin) {
  console.warn(
    "[next.config] No canonical origin resolved (NEXTAUTH_URL, VERCEL_PROJECT_PRODUCTION_URL, VERCEL_URL). " +
      "NEXTAUTH_URL is left as a runtime read; the application-triggered queue wake will be refused and " +
      "only the scheduled drain workflow will run.",
  );
}

const nextConfig: NextConfig = {
  outputFileTracingIncludes: { "/*": ["./public/fonts/design-v1/**/*"] },
  // Substituted whenever canonicalOriginEnvValue() returns a string, including
  // the empty string a preview gets when its own origin is unresolvable, so a
  // preview can never fall back to a project-scoped runtime read. undefined
  // still means "leave the runtime read alone" for every other build.
  ...(canonicalOrigin !== undefined ? { env: { NEXTAUTH_URL: canonicalOrigin } } : {}),
  async headers() {
    const headers: { key: string; value: string }[] = [
      { key: "X-Content-Type-Options", value: "nosniff" },
      { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
      { key: "X-Frame-Options", value: "DENY" },
      {
        key: "Permissions-Policy",
        value: "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
      },
    ];
    if (process.env.NODE_ENV === "production") {
      headers.push(
        { key: "Content-Security-Policy", value: productionCsp },
        {
          key: "Strict-Transport-Security",
          value: "max-age=15552000; includeSubDomains",
        },
      );
    }
    return [{ source: "/(.*)", headers }];
  },
};

export default nextConfig;
