// Deliberately NO `dotenv/config` import. This script used to load the workspace
// .env so a developer could run `npm run test:*` without exporting anything, but
// that let an application .env supply TEST_DATABASE_URL to testEnvironment() and
// therefore select the database the lanes run against. Qualification must be
// explicit: export TEST_DATABASE_URL for a loopback database this invocation
// owns, or the database lanes refuse to start (see testEnvironment()). The
// database-free lanes (unit, pricing, design, generate) need no variable at all.
//
// The spawned children still inherit NODE_OPTIONS with the offline credential
// guard, so Next.js and the Prisma CLI cannot read .env either; every value they
// need arrives through the allowlisted environment built below.
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { offlineTestEnvironment, testEnvironment } from './test-environment.mts';
import { SYNTHETIC_SHIPPING_POLICY } from '../tests/fixtures/pricing';

const action = process.argv[2];
const baseEnv = ['unit', 'pricing', 'design', 'design-server', 'generate', 'credential-guard-linux'].includes(action)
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
  // This restores the headers to the artifact, and the lane is a real header
  // regression guard because of it: tests/browser/auth.spec.ts asserts
  // Content-Security-Policy, Strict-Transport-Security and X-Content-Type-Options
  // on live responses from the artifact this build produces. Playwright itself
  // still runs with the lane's NODE_ENV.
  run('node_modules/next/dist/bin/next', ['build'], { NODE_ENV: 'production' });
  run('node_modules/@playwright/test/cli.js', ['test', ...process.argv.slice(3)]);
} else if (action === 'restore') {
  run('node_modules/tsx/dist/cli.mjs', ['scripts/test-restore.mts']);
} else if (action === 'payment-evidence') {
  run('node_modules/tsx/dist/cli.mjs', ['tests/fixtures/payment-browser-evidence.mts', ...process.argv.slice(3)]);
} else if (action === 'credential-guard-linux') {
  // Plan line 208 requires a Linux case/symlink guard and credential/network
  // denial, and the qualification list requires a Linux-specific credential-guard
  // regression. The unit lane proves the guards on whatever host it runs on, and
  // on a case-insensitive filesystem that cannot distinguish a guard which
  // normalises a path before resolving it from one which resolves first: a
  // symlink named NOTES.TXT resolves identically to notes.txt there.
  //
  // So the same script runs again inside a network-disabled Linux container,
  // where the case-sensitive fixtures are genuinely distinct files and the alias
  // case is genuinely exercised. REQUIRE_SYMLINKS=1 makes the lane fail rather
  // than skip when the container cannot create both aliases, and --network none
  // proves the refusals come from the guard rather than from an unreachable
  // host. The repository is mounted read-only, so the lane cannot mutate the
  // working tree; the fixtures live in the container's own /tmp.
  const result = spawnSync('docker', [
    'run', '--rm', '--network', 'none',
    '-v', `${resolve('.')}:/repo:ro`, '-w', '/repo',
    '-e', 'REQUIRE_SYMLINKS=1',
    'node:22-slim', 'node', 'scripts/credential-guard-regression.mjs',
  ], { env, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
} else if (action === 'generate') {
  run('node_modules/prisma/build/index.js', ['generate']);
} else if (!['build', 'server', 'server-quotes'].includes(action)) {
  // build/server/server-quotes are handled by the browser-lane block below, so
  // they deliberately fall through this chain. Every other unknown action must
  // still fail loudly rather than silently doing nothing.
  throw new Error('Expected unit, pricing, design, design-server, migrate, schema-audit, integration, browser, restore, payment-evidence, credential-guard-linux, generate, build, server, or server-quotes');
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
