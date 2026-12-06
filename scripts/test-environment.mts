import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { syntheticApprovalRootsEnv } from './synthetic-auth-roots.mts';

// Keep OS/process-launch necessities, not developer/provider credentials.
const inheritedNames = [
  'PATH', 'Path', 'PATHEXT', 'SystemRoot', 'SYSTEMROOT', 'WINDIR', 'COMSPEC',
  'TEMP', 'TMP', 'TMPDIR', 'HOME', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA',
  'PROGRAMFILES', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramData',
  'CI', 'TERM', 'COLORTERM', 'FORCE_COLOR', 'NO_COLOR', 'NODE_ENV',
  // Playwright must find browsers installed outside the default cache (CI).
  'PLAYWRIGHT_BROWSERS_PATH',
  // Explicit disposable restore-target designation, never a credential. The
  // restore orchestrator refuses to infer a target from a shared default port.
  'RESTORE_CONTAINER', 'RESTORE_MAJOR',
];
// Runners execute from the workspace root, including Playwright's CJS loader.
const networkGuard = pathToFileURL(resolve('scripts/test-network-guard.mjs'));
const credentialGuard = pathToFileURL(resolve('scripts/offline-credential-guard.mjs'));

export function offlineTestEnvironment(): Record<string, string> & { NODE_ENV: 'test' } {
  const env: Record<string, string> = {};
  for (const name of inheritedNames) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  return {
    ...env,
    NODE_ENV: 'test',
    // Never use a developer database in database-free suites.
    DATABASE_URL: 'postgresql://127.0.0.1:1/isolated_unit_test',
    TEST_DATABASE_URL: '',
    // Also prevents dotenv/Next from filling these from .env files.
    DIRECT_URL: '', SHADOW_DATABASE_URL: '',
    NEXTAUTH_SECRET: '', AUTH_SECRET_1: '', AUTH_SECRET_2: '', AUTH_SECRET_3: '',
    AUTH_SECRET: 'isolated-test-auth-secret-not-for-production',
    AUTH_TRUST_HOST: 'true',
    AUTH_URL: 'http://localhost:3100',
    NEXTAUTH_URL: 'http://localhost:3100',
    CRON_SECRET: 'isolated-test-cron-secret-not-for-production',
    VECTOR_RENDER: 'false',
    AWS_REGION: 'us-east-1', AWS_DEFAULT_REGION: 'us-east-1',
    AWS_ACCESS_KEY_ID: 'test-only', AWS_SECRET_ACCESS_KEY: 'test-only',
    AWS_SESSION_TOKEN: '', AWS_PROFILE: '',
    AWS_SHARED_CREDENTIALS_FILE: resolve('scripts/no-test-credentials'),
    AWS_CONFIG_FILE: resolve('scripts/no-test-config'),
    AWS_EC2_METADATA_DISABLED: 'true',
    S3_BUCKET_NAME: 'test-only',
    OPENAI_API_KEY: 'test-only', OPENAI_MODEL: 'test-model',
    RESEND_API_KEY: '', STRIPE_SECRET_KEY: '', STRIPE_WEBHOOK_SECRET: '',
    ORDER_SHIPPING_POLICY_JSON: '',
    MARKETPLACE_CATALOG_ENABLED: 'false', MARKETPLACE_LISTINGS_ENABLED: 'false',
    MARKETPLACE_CHECKOUT_ENABLED: 'false', MARKETPLACE_PRODUCTION_ENABLED: 'false',
    MARKETPLACE_STRIPE_ACCOUNT_ID: '', MARKETPLACE_STRIPE_MODE: '', MARKETPLACE_PRODUCTION_SECRET: '',
    EMAIL_FROM: 'fixture@example.invalid', CONTACT_INBOX_EMAIL: 'fixture@example.invalid',
    ADMIN_EMAIL: '', ADMIN_PASSWORD: '', TEST_EMAIL: '',
    HTTP_PROXY: '', HTTPS_PROXY: '', ALL_PROXY: '', NO_PROXY: '*',
    NEXT_TELEMETRY_DISABLED: '1', PRISMA_HIDE_UPDATE_MESSAGE: '1',
    PRISMA_ENGINES_CHECKSUM_IGNORE_MISSING: '0',
    // Replaces inherited loaders; inherited children/workers get the guard too.
    NODE_OPTIONS: `--import="${networkGuard.href}" --import="${credentialGuard.href}"`,
  };
}

export function applyTestEnvironment(env: Record<string, string | undefined>) {
  for (const name of Object.keys(process.env)) delete process.env[name];
  Object.assign(process.env, env);
}

// All database test entry points must call this before importing application code.
export function testEnvironment(): ReturnType<typeof offlineTestEnvironment> {
  const raw = process.env.TEST_DATABASE_URL;
  if (!raw) throw new Error("Set TEST_DATABASE_URL explicitly; application DATABASE_URL is never used for tests.");
  const url = new URL(raw);
  if (!['postgresql:', 'postgres:'].includes(url.protocol) ||
      !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
      !/^\/[a-z0-9_]*test[a-z0-9_]*$/i.test(url.pathname) ||
      [...url.searchParams.keys()].some(name =>
        !['schema', 'sslmode', 'connection_limit', 'pool_timeout', 'connect_timeout', 'pgbouncer'].includes(name))) {
    throw new Error("Tests require a local PostgreSQL database with 'test' in its name.");
  }
  return {
    ...offlineTestEnvironment(),
    DATABASE_URL: raw,
    TEST_DATABASE_URL: raw,
    // Isolated authentication configuration for every database lane.
    //
    // scripts/test-db.ts rebuilds the child environment from this function and
    // spawns with it alone, so anything a lane adds to a Playwright/Vitest config
    // is dropped before `next start` sees it. Declaring the WebAuthn configuration
    // here is therefore the only way the built server and the lane process agree,
    // and it is what lets the lanes run a real registration and assertion ceremony
    // instead of stubbing one.
    //
    // This is LOCAL-only and lane-only: the unit lane deliberately leaves
    // AUTH_ENVIRONMENT undeclared so the fail-closed path stays testable, and
    // PRODUCTION/PREVIEW values are never set here, so no deployment can inherit
    // this configuration. The approval roots are synthetic and derived from a
    // fixed context string, so no key material is committed or reused anywhere.
    AUTH_ENVIRONMENT: 'LOCAL',
    WEBAUTHN_RP_ID_LOCAL: 'localhost',
    WEBAUTHN_ORIGINS_LOCAL: 'http://localhost:3100',
    AUTH_BOOTSTRAP_ROOTS_LOCAL: syntheticApprovalRootsEnv(),
  };
}
