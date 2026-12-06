import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import nextConfig from '../../next.config';

/**
 * next.config.ts emits Content-Security-Policy and Strict-Transport-Security
 * only when NODE_ENV is production. That is correct for `next dev`, and it is
 * also the reason the browser lane used to assert against an artifact with no
 * security headers at all: `next build` preserves an inherited NODE_ENV rather
 * than forcing production (node_modules/next/dist/bin/next applies
 * `process.env.NODE_ENV = process.env.NODE_ENV || defaultEnv`, and 'test' is a
 * standard value), and scripts/test-db.ts ran the browser lane's own build with
 * NODE_ENV=test.
 *
 * The first block pins the config contract. The second pins the lane: it is a
 * static guard on the runner source, because observing the built artifact would
 * make the unit lane depend on a build having just run.
 */

type Header = { key: string; value: string };
type HeaderEntry = { source: string; headers: Header[] };

// @types/node declares NODE_ENV readonly, but it is an ordinary property at
// runtime and next.config.ts reads it inside headers(). The delete branch is
// required for correctness, not style: assigning undefined to a process.env key
// stores the string "undefined" rather than removing the key.
const mutableEnv = process.env as Record<string, string | undefined>;

async function withNodeEnv<T>(nodeEnv: string, run: () => Promise<T>): Promise<T> {
  const previous = mutableEnv.NODE_ENV;
  mutableEnv.NODE_ENV = nodeEnv;
  try {
    return await run();
  } finally {
    if (previous === undefined) delete mutableEnv.NODE_ENV;
    else mutableEnv.NODE_ENV = previous;
  }
}

async function headersFor(nodeEnv: string): Promise<Header[]> {
  return withNodeEnv(nodeEnv, async () => {
    const entries = await (nextConfig.headers as () => Promise<HeaderEntry[]>)();
    return entries.flatMap(entry => entry.headers);
  });
}

const valueOf = (headers: Header[], key: string) =>
  headers.find(header => header.key.toLowerCase() === key.toLowerCase())?.value;

describe('security response headers', () => {
  it('always sends the headers that do not depend on the build mode', async () => {
    for (const nodeEnv of ['production', 'test']) {
      const headers = await headersFor(nodeEnv);
      expect(valueOf(headers, 'X-Content-Type-Options'), nodeEnv).toBe('nosniff');
      expect(valueOf(headers, 'X-Frame-Options'), nodeEnv).toBe('DENY');
      expect(valueOf(headers, 'Referrer-Policy'), nodeEnv).toBe('strict-origin-when-cross-origin');
      expect(valueOf(headers, 'Permissions-Policy'), nodeEnv).toContain('payment=()');
    }
  });

  it('sends CSP and HSTS on a production build', async () => {
    const headers = await headersFor('production');
    const csp = valueOf(headers, 'Content-Security-Policy');
    expect(csp).toBeTruthy();
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("base-uri 'self'");
    expect(csp).toContain('upgrade-insecure-requests');
    expect(valueOf(headers, 'Strict-Transport-Security')).toBe('max-age=15552000; includeSubDomains');
  });

  it('omits CSP and HSTS outside a production build', async () => {
    // next dev needs eval and HMR websockets, so a strict policy there would
    // break development rather than protect anything.
    const headers = await headersFor('test');
    expect(valueOf(headers, 'Content-Security-Policy')).toBeUndefined();
    expect(valueOf(headers, 'Strict-Transport-Security')).toBeUndefined();
  });

  it('applies the headers to every path', async () => {
    const entries = await withNodeEnv('production', () =>
      (nextConfig.headers as () => Promise<HeaderEntry[]>)());
    expect(entries).toHaveLength(1);
    expect(entries[0].source).toBe('/(.*)');
  });
});

describe('browser lane artifact', () => {
  const source = readFileSync(join(process.cwd(), 'scripts', 'test-db.ts'), 'utf8');
  const browserBlock = source.slice(
    source.indexOf("action === 'browser'"),
    source.indexOf("action === 'restore'"),
  );

  it('builds the artifact under test with NODE_ENV=production', () => {
    // Without this the lane asserts against a build that carries no CSP or HSTS,
    // so a header regression could never be caught by the browser lane.
    expect(browserBlock, 'the browser action block was not found').not.toBe('');
    const buildCall = browserBlock
      .split('\n')
      .find(line => line.includes("next/dist/bin/next") && line.includes("['build']"));
    expect(buildCall, 'the browser lane no longer builds its own artifact').toBeDefined();
    expect(buildCall).toContain("NODE_ENV: 'production'");
  });

  it('keeps one fresh production build in CI and installs Chromium in both jobs', () => {
    const workflow = readFileSync(join(process.cwd(), '.github', 'workflows', 'ci.yml'), 'utf8');
    const [main, restore] = workflow.split('\n  restore:');
    expect(main.match(/run: npm run test:browser/g)).toHaveLength(1);
    expect(main).not.toMatch(/scripts\/test-db\.ts build|run: npm run build/);
    expect(main).toContain('npx playwright install --with-deps chromium');
    expect(restore).toContain('npx playwright install --with-deps chromium');
    expect(restore.indexOf('playwright install')).toBeLessThan(restore.indexOf('scripts/test-db.ts restore'));
  });

  it('leaves the lane NODE_ENV itself unchanged, so Playwright still runs in test mode', () => {
    // The override is scoped to the build invocation only.
    expect(browserBlock).toContain("run('node_modules/@playwright/test/cli.js', ['test'");
    expect(browserBlock).not.toMatch(/run\('node_modules\/@playwright\/test\/cli\.js'[^\n]*NODE_ENV/);
  });
});
