// Load .env before testEnvironment() reads TEST_DATABASE_URL: this script runs
// under tsx, which (unlike Next.js and the Prisma CLI) does not read .env on its
// own, so the documented `npm run test:*` commands would otherwise fail with
// "Set TEST_DATABASE_URL explicitly" even when .env defines it. dotenv never
// overrides a variable that is already set, so CI's real environment still wins.
//
// Loaded here rather than in test-environment.mts on purpose: that module is
// also imported directly by the unit suite, and pulling a developer's real
// credentials into unit tests would make them depend on local secrets.
import 'dotenv/config';
import { spawnSync } from 'node:child_process';
import { offlineTestEnvironment, testEnvironment } from './test-environment.mts';
import { SYNTHETIC_SHIPPING_POLICY } from '../tests/fixtures/pricing';

const action = process.argv[2];
const baseEnv = ['unit', 'pricing', 'design', 'design-server', 'generate'].includes(action)
  ? offlineTestEnvironment() : testEnvironment();
const env: Record<string, string> & { NODE_ENV: 'production' | 'test' } = {
  ...baseEnv, NODE_ENV: ['build', 'server', 'server-quotes'].includes(action) ? 'production' : 'test',
};
if (action === 'server-quotes') {
  // Explicit synthetic policy only after local test-database validation above.
  // Never read inherited/developer policy values or enable real carrier coverage.
  env.ORDER_SHIPPING_POLICY_JSON = JSON.stringify(SYNTHETIC_SHIPPING_POLICY);
}
function run(script: string, args: string[], overrides: Record<string, string> = {}) {
  const result = spawnSync(process.execPath, [script, ...args], { env: { ...env, ...overrides }, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}
if (action === 'unit') {
  run('node_modules/vitest/vitest.mjs', ['run', ...process.argv.slice(3)]);
} else if (action === 'pricing') {
  run('node_modules/tsx/dist/cli.mjs', ['src/lib/pricing/__tests__/engine.test.ts']);
} else if (action === 'design') {
  run('node_modules/@playwright/test/cli.js', ['test', '--config', 'playwright.design.config.ts', ...process.argv.slice(3)]);
} else if (action === 'design-server') {
  run('node_modules/tsx/dist/cli.mjs', ['scripts/design-browser-server.mts']);
} else if (action === 'migrate') {
  run('node_modules/prisma/build/index.js', ['migrate', 'deploy']);
  run('node_modules/prisma/build/index.js', ['migrate', 'diff', '--from-url', env.DATABASE_URL,
    '--to-schema-datamodel', 'prisma/schema.prisma', '--exit-code']);
} else if (action === 'schema-audit') {
  run('node_modules/prisma/build/index.js', ['validate']);
  run('node_modules/prisma/build/index.js', ['migrate', 'status']);
  run('node_modules/prisma/build/index.js', ['migrate', 'diff', '--from-url', env.DATABASE_URL,
    '--to-schema-datamodel', 'prisma/schema.prisma', '--exit-code']);
} else if (action === 'integration') {
  run('node_modules/vitest/vitest.mjs', ['run', '--config', 'vitest.integration.config.mts', ...process.argv.slice(3)]);
} else if (action === 'browser') {
  // The browser lane asserts durable queued state, which requires the
  // application-triggered wake to be off. next.config.ts substitutes the
  // canonical origin at build time, so a server-action override alone can no
  // longer reach a substituted bundle: the artifact itself must be built with
  // the withheld origin.
  //
  // Building here makes the lane independent of whichever build command
  // produced the artifact on disk. Without it, running `npm run build` first
  // would substitute .env's NEXTAUTH_URL and the wake would only fail by
  // accident, on a port mismatch, leaving the specs silently dependent on local
  // configuration.
  env.NEXTAUTH_URL = 'http://browser-lane.invalid';
  run('node_modules/prisma/build/index.js', ['generate']);
  // next.config.ts emits Content-Security-Policy and Strict-Transport-Security
  // only when NODE_ENV is production, and `next build` preserves an inherited
  // NODE_ENV rather than forcing production (node_modules/next/dist/bin/next:
  // `process.env.NODE_ENV = process.env.NODE_ENV || defaultEnv`, with 'test' a
  // standard value). The lane's own NODE_ENV is 'test' so the browser
  // assertions run in test mode, so without this override the artifact under
  // test carried no security headers at all.
  //
  // This restores the headers to the artifact. It does NOT by itself make the
  // lane a header regression guard: no spec under tests/browser/ currently reads
  // Content-Security-Policy or Strict-Transport-Security, so a header regression
  // would still pass this lane. Adding that assertion is a separate change.
  // Playwright itself still runs with the lane's NODE_ENV.
  run('node_modules/next/dist/bin/next', ['build'], { NODE_ENV: 'production' });
  run('node_modules/@playwright/test/cli.js', ['test', ...process.argv.slice(3)]);
} else if (action === 'restore') {
  run('node_modules/tsx/dist/cli.mjs', ['scripts/test-restore.mts']);
} else if (action === 'payment-evidence') {
  run('node_modules/tsx/dist/cli.mjs', ['tests/fixtures/payment-browser-evidence.mts', ...process.argv.slice(3)]);
} else if (action === 'generate') {
  run('node_modules/prisma/build/index.js', ['generate']);
} else if (!['build', 'server', 'server-quotes'].includes(action)) {
  // build/server/server-quotes are handled by the browser-lane block below, so
  // they deliberately fall through this chain. Every other unknown action must
  // still fail loudly rather than silently doing nothing.
  throw new Error('Expected unit, pricing, design, design-server, migrate, schema-audit, integration, browser, restore, payment-evidence, generate, build, server, or server-quotes');
}

// The browser lane serves a production build, so the application-triggered wake
// must be off in BOTH the build and the server actions. next.config.ts now
// substitutes the canonical origin at build time, which means a runtime
// override in `server`/`server-quotes` alone would no longer take effect:
// testEnvironment() supplies NEXTAUTH_URL=http://localhost:3100, a loopback
// origin that queueOrigin() accepts, so the substituted artifact would wake the
// very drain the suite is about to assert on.
//
// `http://browser-lane.invalid` is deliberately unusable in both directions.
// resolveCanonicalOrigin() rejects it (not https, not a loopback host) and so
// declines to substitute, leaving the runtime read intact; queueOrigin() then
// refuses it at runtime. Either way the scheduled workflow remains the only
// drain path and durable queued state stays observable. Nothing in src/ reads
// NEXTAUTH_URL except queueOrigin(), the Stripe return URLs, the email login
// and reset links, and the wake-origin probe; AUTH_URL still points at the real
// test origin, and src/proxy.ts derives origins from the request.
if (['build', 'server', 'server-quotes'].includes(action)) {
  env.NEXTAUTH_URL = 'http://browser-lane.invalid';
  if (action === 'build') {
    run('node_modules/prisma/build/index.js', ['generate']);
    run('node_modules/next/dist/bin/next', ['build']);
  } else {
    run('node_modules/next/dist/bin/next', ['start', '-p', '3100']);
  }
}
