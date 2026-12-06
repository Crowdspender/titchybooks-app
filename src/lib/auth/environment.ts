// Environment-scoped WebAuthn configuration.
//
// The RP ID and allowed origins are explicit, environment-bound configuration.
// They are never inferred from the Host header or from a forwarded header: a
// spoofed Host must not be able to move a ceremony into an environment whose
// credentials it could then use. Production values are deliberately unset in
// this repository, so privileged enrollment and elevation fail closed until an
// operator supplies them.

export type AuthEnvironmentName = "LOCAL" | "PREVIEW" | "PRODUCTION";

export interface WebAuthnEnvironmentConfig {
  environment: AuthEnvironmentName;
  rpId: string;
  /** Exact origins, each including scheme and port. */
  origins: string[];
}

const ENVIRONMENTS: readonly AuthEnvironmentName[] = ["LOCAL", "PREVIEW", "PRODUCTION"];

/**
 * The environment this process is configured for, or null when it is not
 * explicitly declared. Null is not a guessable default: it disables every
 * privileged ceremony.
 */
export function resolveAuthEnvironment(
  env: Record<string, string | undefined> = process.env,
): AuthEnvironmentName | null {
  const raw = env.AUTH_ENVIRONMENT?.trim().toUpperCase();
  if (!raw) return null;
  return (ENVIRONMENTS as readonly string[]).includes(raw) ? (raw as AuthEnvironmentName) : null;
}

function parseRpId(raw: string | undefined): string | null {
  const value = raw?.trim();
  if (!value) return null;
  // An RP ID is a hostname: no scheme, no port, no path, no userinfo.
  if (/[/\\@:?#]/.test(value)) return null;
  if (!/^[a-z0-9.-]+$/i.test(value)) return null;
  if (value.startsWith(".") || value.endsWith(".") || value.includes("..")) return null;
  return value;
}

function parseOrigins(raw: string | undefined, environment: AuthEnvironmentName): string[] | null {
  if (!raw) return null;
  const origins = raw
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  if (origins.length === 0) return null;

  for (const origin of origins) {
    let url: URL;
    try {
      url = new URL(origin);
    } catch {
      return null;
    }
    // Exactness matters: a trailing slash or a path would silently widen or
    // narrow the allowlist compared with what the browser reports.
    if (url.origin !== origin) return null;
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    // Production must be HTTPS. A plaintext production origin would let a
    // network attacker observe ceremony traffic.
    if (environment === "PRODUCTION" && url.protocol !== "https:") return null;
  }

  return origins;
}

/**
 * Resolves the configuration for one environment, or null when it is absent or
 * inconsistent. Callers must treat null as "ceremony disabled", never as
 * "use the other environment's values".
 */
export function resolveWebAuthnConfig(
  environment: AuthEnvironmentName,
  env: Record<string, string | undefined> = process.env,
): WebAuthnEnvironmentConfig | null {
  const rpId = parseRpId(env[`WEBAUTHN_RP_ID_${environment}`]);
  const origins = parseOrigins(env[`WEBAUTHN_ORIGINS_${environment}`], environment);
  if (!rpId || !origins) return null;
  return { environment, rpId, origins };
}

/**
 * Resolves the configuration for the declared environment, or null. Returns
 * null both when the environment is undeclared and when its configuration is
 * missing, so an undeclared environment can never borrow another's values.
 */
export function resolveConfiguredWebAuthn(
  env: Record<string, string | undefined> = process.env,
): WebAuthnEnvironmentConfig | null {
  const environment = resolveAuthEnvironment(env);
  if (!environment) return null;
  return resolveWebAuthnConfig(environment, env);
}

export class WebAuthnNotConfiguredError extends Error {
  readonly code = "WEBAUTHN_NOT_CONFIGURED";

  constructor() {
    super("WebAuthn is not configured for this environment.");
    this.name = "WebAuthnNotConfiguredError";
  }
}

/**
 * Same as resolveConfiguredWebAuthn but throws instead of returning null, for
 * call sites that must never proceed unconfigured.
 */
export function requireConfiguredWebAuthn(
  env: Record<string, string | undefined> = process.env,
): WebAuthnEnvironmentConfig {
  const config = resolveConfiguredWebAuthn(env);
  if (!config) throw new WebAuthnNotConfiguredError();
  return config;
}
