import childProcess, { type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { resolve, isAbsolute } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { collectLifecycleChild, lifecycleInvocation, lifecycleLimits, lifecycleSuite,
  parseLifecycleArguments, parseLifecycleReport, runLifecycleCli } from '../../scripts/checkout-lifecycle-harness.mts';
import { offlineTestEnvironment } from '../../scripts/test-environment.mts';

const workspace = fileURLToPath(new URL('../../', import.meta.url));
const noAuthority = { evidence: 'SYNTHETIC_ONLY', providerCalls: 0, credentialAccess: false,
  databaseAccess: false, gatesChanged: false, discoveryVerified: false, absenceProven: false,
  closureProven: false, resumptionAuthorized: false, providerAcceptanceVerified: false, durableSettlementVerified: false };
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });
function report() {
  return { numTotalTestSuites: 8, numPassedTestSuites: 8, numFailedTestSuites: 0, numPendingTestSuites: 0,
    numTotalTests: 6, numPassedTests: 6, numFailedTests: 0, numPendingTests: 0, numTodoTests: 0,
    startTime: 1, success: true, snapshot: { failure: false }, testResults: lifecycleSuite.map(file => ({
      name: resolve(workspace, file), status: 'passed', message: '', startTime: 1, endTime: 2,
      assertionResults: [{ ancestorTitles: [], fullName: 'synthetic-private-sentinel', title: 'synthetic-private-sentinel',
        status: 'passed', failureMessages: [] as string[], tags: [], meta: {} }],
    })) };
}
function ownedChild() {
  const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kill: vi.fn(() => true) });
  return { child, handle: child as unknown as ChildProcess };
}

describe('bounded offline lifecycle runner', () => {
  it('preflights with no spawn and refuses all other argument forms without reflecting values', async () => {
    const spawn = vi.spyOn(childProcess, 'spawn');
    expect(parseLifecycleArguments([])).toBe('PREFLIGHT');
    expect(parseLifecycleArguments(['--preflight'])).toBe('PREFLIGHT');
    expect(parseLifecycleArguments(['--synthetic'])).toBe('SYNTHETIC');
    expect(await runLifecycleCli([])).toMatchObject({ ...noAuthority, status: 'OFFLINE_PREFLIGHT_ONLY', fixedSuiteFiles: 6 });
    expect(await runLifecycleCli(['--preflight'])).toEqual(await runLifecycleCli([]));
    expect(spawn).not.toHaveBeenCalled();
  });
  it.each([['--execute'], ['--live'], ['--help'], ['--synthetic', '--account', 'private-sentinel'],
    ['--synthetic', '--secret-key', 'private-sentinel'], ['--synthetic', '--database-url', 'private-sentinel'],
    ['--input', '.env'], ['--output', '../escape'], ['--preflight', '--synthetic'], ['--synthetic', '--synthetic'],
    ['--synthetic=private-sentinel'], ['--confirm-isolated-test-writes']])('refuses argument case %#', async (...args) => {
    const spawn = vi.spyOn(childProcess, 'spawn');
    expect(() => parseLifecycleArguments(args)).toThrow('SYNTHETIC_ONLY_INVOCATION_REQUIRED');
    const result = await runLifecycleCli(args);
    expect(result).toMatchObject({ ...noAuthority, status: 'NOT_REHEARSED', errorCode: 'SYNTHETIC_ONLY_INVOCATION_REQUIRED' });
    expect(JSON.stringify(result)).not.toMatch(/private-sentinel|\.env|escape/);
    expect(spawn).not.toHaveBeenCalled();
  });
  it('anchors all launch paths and replaces inherited credentials, gates, proxies and loaders', () => {
    for (const name of ['STRIPE_SECRET_KEY', 'STRIPE_ACCEPTANCE_SECRET_KEY', 'DATABASE_URL', 'TEST_DATABASE_URL',
      'AWS_SESSION_TOKEN', 'MARKETPLACE_CHECKOUT_ENABLED', 'HTTPS_PROXY', 'NODE_OPTIONS']) vi.stubEnv(name, 'private-sentinel');
    const launch = lifecycleInvocation();
    expect(launch.executable).toBe(process.execPath);
    expect(launch.options).toMatchObject({ cwd: workspace, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    expect(launch.args).toEqual([
      '--import', new URL('../../scripts/offline-credential-guard.mjs', import.meta.url).href,
      '--import', new URL('../../scripts/test-network-guard.mjs', import.meta.url).href,
      resolve(workspace, 'node_modules/vitest/vitest.mjs'), 'run',
      ...lifecycleSuite.map(file => resolve(workspace, file).replaceAll('\\', '/')),
      '--pool=threads', '--maxWorkers=2', '--reporter=json', '--silent',
    ]);
    expect(lifecycleSuite).toEqual(['tests/unit/marketplace-settlement.test.ts', 'tests/unit/checkout-cancellation-provider.test.ts',
      'tests/unit/marketplace-checkout-shutdown.test.ts', 'tests/unit/marketplace-payment-attempts.test.ts',
      'tests/unit/payment-state.test.ts', 'tests/unit/payment-provider.test.ts']);
    expect(launch.args.slice(6, 12).every(isAbsolute)).toBe(true);
    expect(launch.args.join(' ')).not.toMatch(/checkout-lifecycle-harness\.test|output|execute/);
    expect(JSON.stringify(launch.options.env)).not.toContain('private-sentinel');
    expect(launch.options.env).toMatchObject({ STRIPE_SECRET_KEY: '', TEST_DATABASE_URL: '', HTTPS_PROXY: '',
      MARKETPLACE_CHECKOUT_ENABLED: 'false', DATABASE_URL: 'postgresql://127.0.0.1:1/isolated_unit_test' });
    expect(launch.options.env.NODE_OPTIONS).toContain('offline-credential-guard.mjs');
    expect(launch.options.env.NODE_OPTIONS).toContain('test-network-guard.mjs');
    expect(lifecycleLimits).toEqual({ timeoutMs: 120000, streamBytes: 2097152 });
  });
  it('retains only counts, never report names, messages or stacks', () => {
    expect(parseLifecycleReport(JSON.stringify(report()))).toEqual({ files: 6, tests: 6, passed: 6, failed: 0, skipped: 0, todo: 0 });
  });
  it.each(['empty', 'malformed', 'logs', 'trailing', 'extra-file', 'missing-file', 'duplicate-file', 'unexpected-file',
    'relative-file', 'no-tests', 'skipped', 'todo', 'failed', 'failure-message', 'file-message', 'false-success',
    'count-mismatch', 'suite-mismatch', 'pending-suite', 'snapshot-failure', 'bad-time', 'extra-field', 'oversized'])
  ('fails closed for report fault %s', fault => {
    const value = report(), first = value.testResults[0];
    if (fault === 'extra-file') value.testResults.push(first);
    if (fault === 'missing-file') value.testResults.pop();
    if (fault === 'duplicate-file') value.testResults[1] = first;
    if (fault === 'unexpected-file') first.name = resolve(workspace, 'tests/unit/checkout-lifecycle-harness.test.ts');
    if (fault === 'relative-file') first.name = lifecycleSuite[0];
    if (fault === 'no-tests') { value.numTotalTests = 0; first.assertionResults = []; }
    if (['skipped', 'todo', 'failed'].includes(fault)) first.assertionResults[0].status = fault;
    if (fault === 'failure-message') first.assertionResults[0].failureMessages = ['private-sentinel stack'];
    if (fault === 'file-message') first.message = 'private-sentinel';
    if (fault === 'false-success') value.success = false;
    if (fault === 'count-mismatch') value.numPassedTests++;
    if (fault === 'suite-mismatch') value.numPassedTestSuites++;
    if (fault === 'pending-suite') value.numPendingTestSuites++;
    if (fault === 'snapshot-failure') value.snapshot.failure = true;
    if (fault === 'bad-time') first.endTime = 0;
    if (fault === 'extra-field') Object.assign(value, { raw: 'private-sentinel' });
    let text = JSON.stringify(value);
    if (fault === 'empty') text = '';
    if (fault === 'malformed') text = '{private-sentinel';
    if (fault === 'logs') text = 'private-sentinel\n' + text;
    if (fault === 'trailing') text += '\n{}';
    if (fault === 'oversized') text = ' '.repeat(lifecycleLimits.streamBytes + 1);
    expect(() => parseLifecycleReport(text)).toThrow('INVALID_SYNTHETIC_TEST_REPORT');
  });
  it('bounds streams independently and reconstructs split UTF-8 stdout without retaining stderr', async () => {
    const { child, handle } = ownedChild(), pending = collectLifecycleChild(handle);
    const bytes = Buffer.from('synthetic-é');
    child.stdout.emit('data', bytes.subarray(0, bytes.length - 1));
    child.stdout.emit('data', bytes.subarray(bytes.length - 1));
    child.stderr.emit('data', Buffer.alloc(lifecycleLimits.streamBytes, 'x'));
    child.emit('close', 0, null);
    expect(await pending).toEqual({ stdout: 'synthetic-é', stdoutBytes: bytes.length, stderrBytes: lifecycleLimits.streamBytes });
    expect(child.kill).not.toHaveBeenCalled();
  });
  it.each(['stdout', 'stderr', 'timeout', 'error', 'pipe-error'])('terminates only its owned child and awaits exit for %s', async fault => {
    vi.useFakeTimers();
    const { child, handle } = ownedChild(), unrelated = ownedChild(), pending = collectLifecycleChild(handle);
    let finished = false; void pending.then(() => { finished = true; });
    if (fault === 'timeout') await vi.advanceTimersByTimeAsync(lifecycleLimits.timeoutMs);
    else if (fault === 'error') child.emit('error', new Error('private-sentinel'));
    else if (fault === 'pipe-error') child.stdout.emit('error', new Error('private-sentinel'));
    else child[fault as 'stdout' | 'stderr'].emit('data', Buffer.alloc(lifecycleLimits.streamBytes + 1));
    await Promise.resolve();
    expect(child.kill).toHaveBeenCalledExactlyOnceWith('SIGKILL');
    expect(unrelated.child.kill).not.toHaveBeenCalled(); expect(finished).toBe(false);
    child.stdout.emit('data', 'private-sentinel after termination');
    child.emit('close', null, 'SIGKILL');
    expect(await pending).toMatchObject({ stdout: '', errorCode: fault === 'timeout' ? 'EXECUTION_TIMEOUT'
      : fault.includes('error') ? 'CHILD_PROCESS_ERROR' : 'OUTPUT_LIMIT_EXCEEDED' });
    expect(vi.getTimerCount()).toBe(0);
  });
  it.each([0, 1, null])('accepts only a zero child exit, case %s', async code => {
    const { child, handle } = ownedChild(), pending = collectLifecycleChild(handle);
    child.stdout.emit('data', 'private-sentinel'); child.emit('close', code, null);
    expect(await pending).toMatchObject(code === 0 ? { stdout: 'private-sentinel' } : { stdout: '', errorCode: 'CHILD_EXIT_UNCONFIRMED' });
  });
  it.each(['passed', 'malformed', 'nonzero', 'spawn-throw'])('redacts subprocess results for %s', async kind => {
    const { child, handle } = ownedChild();
    vi.spyOn(childProcess, 'spawn').mockImplementation(() => {
      if (kind === 'spawn-throw') throw new Error('private-sentinel');
      queueMicrotask(() => {
        child.stdout.emit('data', kind === 'malformed' ? 'private-sentinel' : JSON.stringify(report()));
        child.stderr.emit('data', 'private-sentinel stack'); child.emit('close', kind === 'nonzero' ? 1 : 0, null);
      });
      return handle;
    });
    const result = await runLifecycleCli(['--synthetic']);
    expect(result).toMatchObject({ ...noAuthority, status: kind === 'passed' ? 'SYNTHETIC_REHEARSAL_ONLY' : 'NOT_REHEARSED' });
    expect(JSON.stringify(result)).not.toMatch(/private-sentinel|assertionResults|failureMessages/);
  });
});

function standalone(args: string[]) {
  return childProcess.spawnSync(process.execPath, ['--import', pathToFileURL(resolve(workspace, 'node_modules/tsx/dist/loader.mjs')).href, ...args], {
    cwd: workspace, env: { ...offlineTestEnvironment(), NODE_OPTIONS: '', STRIPE_SECRET_KEY: 'sk_live_never_used',
      STRIPE_ACCEPTANCE_SECRET_KEY: 'sk_test_never_used', DATABASE_URL: 'postgresql://remote.invalid/production',
      MARKETPLACE_CHECKOUT_ENABLED: 'true', HTTPS_PROXY: 'https://private-sentinel.invalid', NEXTAUTH_URL: 'https://production.invalid' },
    encoding: 'utf8', timeout: 150000, maxBuffer: 2 * 1024 * 1024,
  });
}
describe('standalone lifecycle CLI without inherited preloads', () => {
  it('blocks credential access before filesystem reads and remote transports before socket creation', () => {
    const child = standalone(['--input-type=module', '-e', `
      const fs = (await import('node:fs')).default;
      const net = (await import('node:net')).default;
      let reads = 0, sockets = 0;
      const read = fs.readFileSync;
      fs.readFileSync = function(path, ...args) {
        if (String(path).endsWith('.env')) { reads++; throw new Error('Unexpected credential read'); }
        return read.call(this, path, ...args);
      };
      net.Socket.prototype.connect = function() { sockets++; throw new Error('Unexpected socket creation'); };
      await import('./scripts/checkout-lifecycle-harness.mts');
      const tls = await import('node:tls'), https = await import('node:https');
      const codes = [];
      for (const probe of [() => fs.readFileSync('.env'), () => net.connect({ host: 'remote.invalid', port: 443 }),
        () => tls.connect({ host: 'remote.invalid', port: 443 }), () => https.get('https://remote.invalid'),
        () => fetch('https://remote.invalid')]) {
        try { await probe(); process.exitCode = 1; } catch (error) { codes.push(error.code); }
      }
      console.log(JSON.stringify({ reads, sockets, codes }));
    `]);
    expect(child.error).toBeUndefined(); expect(child.status).toBe(0);
    expect(JSON.parse(child.stdout)).toEqual({ reads: 0, sockets: 0,
      codes: ['ENOENT', 'TEST_EGRESS_BLOCKED', 'TEST_EGRESS_BLOCKED', 'TEST_EGRESS_BLOCKED', 'TEST_EGRESS_BLOCKED'] });
  }, 20000);
  it.each([[], ['--preflight'], ['--synthetic']])('runs fixed offline mode %# despite inherited configuration', (...args) => {
    const child = standalone([resolve(workspace, 'scripts/checkout-lifecycle-harness.mts'), ...args]);
    expect(child.error).toBeUndefined();
    expect(child.status, child.stderr.includes('NOT_REHEARSED') ? JSON.parse(child.stderr).errorCode : 'CLI_FAILURE').toBe(0);
    const result = JSON.parse(child.stdout);
    expect(result).toMatchObject({ ...noAuthority, status: args[0] === '--synthetic' ? 'SYNTHETIC_REHEARSAL_ONLY' : 'OFFLINE_PREFLIGHT_ONLY' });
    if (args[0] === '--synthetic') expect(result.counts).toMatchObject({ files: 6, failed: 0, skipped: 0, todo: 0 });
    expect(child.stdout + child.stderr).not.toMatch(/sk_live|sk_test|postgresql|production\.invalid|private-sentinel/);
  }, 180000);
  it('refuses execution before test launch and never echoes supplied values', () => {
    const child = standalone([resolve(workspace, 'scripts/checkout-lifecycle-harness.mts'), '--execute', '--secret-key', 'private-sentinel', '--input', '.env']);
    expect(child.error).toBeUndefined(); expect(child.status).toBe(1); expect(child.stdout).toBe('');
    expect(JSON.parse(child.stderr)).toMatchObject({ ...noAuthority, status: 'NOT_REHEARSED', errorCode: 'SYNTHETIC_ONLY_INVOCATION_REQUIRED' });
    expect(child.stderr).not.toMatch(/private-sentinel|\.env|sk_live|sk_test|production/);
  }, 20000);
});
