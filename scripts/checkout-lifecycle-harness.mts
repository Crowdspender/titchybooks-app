import './offline-credential-guard.mjs';
import './test-network-guard.mjs';
import childProcess, { type ChildProcess } from 'node:child_process';
import { isAbsolute, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { z } from 'zod';
import { applyTestEnvironment, offlineTestEnvironment } from './test-environment.mts';

const workspace = fileURLToPath(new URL('../', import.meta.url));
export const lifecycleLimits = Object.freeze({ timeoutMs: 120_000, streamBytes: 2 * 1024 * 1024 });
export const lifecycleSuite = Object.freeze([
  'tests/unit/marketplace-settlement.test.ts',
  'tests/unit/checkout-cancellation-provider.test.ts',
  'tests/unit/marketplace-checkout-shutdown.test.ts',
  'tests/unit/marketplace-payment-attempts.test.ts',
  'tests/unit/payment-state.test.ts',
  'tests/unit/payment-provider.test.ts',
]);
const scope = 'OFFLINE_CHECKOUT_LIFECYCLE_HARNESS_V1';
const safety = Object.freeze({ evidence: 'SYNTHETIC_ONLY' as const, providerCalls: 0,
  credentialAccess: false, databaseAccess: false, gatesChanged: false, discoveryVerified: false,
  absenceProven: false, closureProven: false, resumptionAuthorized: false,
  providerAcceptanceVerified: false, durableSettlementVerified: false });
const checks = ['RETAINED_MIXED_BASKET_SETTLEMENT', 'CANONICAL_EXPIRY_REFUSALS',
  'SHUTDOWN_RESERVATIONS_AND_RECOVERY', 'IMMUTABLE_ATTEMPT_IDENTITY', 'PAYMENT_PROJECTION', 'CANONICAL_READS'];
class OfflineInvocationRequired extends Error {
  constructor() { super('SYNTHETIC_ONLY_INVOCATION_REQUIRED'); }
}
class InvalidLifecycleReport extends Error {
  constructor() { super('INVALID_SYNTHETIC_TEST_REPORT'); }
}

export function parseLifecycleArguments(args: readonly string[]) {
  if (!args.length || args.length === 1 && args[0] === '--preflight') return 'PREFLIGHT' as const;
  if (args.length === 1 && args[0] === '--synthetic') return 'SYNTHETIC' as const;
  throw new OfflineInvocationRequired();
}

/** No user-selected executable, suite, working directory, loaders or output paths. */
export function lifecycleInvocation() {
  const preload = ['offline-credential-guard.mjs', 'test-network-guard.mjs']
    .map(name => pathToFileURL(resolve(workspace, 'scripts', name)).href);
  const env: Record<string, string> & { NODE_ENV: 'test' } = { ...offlineTestEnvironment(),
    AWS_SHARED_CREDENTIALS_FILE: resolve(workspace, 'scripts/no-test-credentials'),
    AWS_CONFIG_FILE: resolve(workspace, 'scripts/no-test-config'),
    NO_COLOR: '1',
    NODE_OPTIONS: preload.map(url => `--import="${url}"`).join(' '),
  };
  delete env.FORCE_COLOR;
  return { executable: process.execPath,
    args: [...preload.flatMap(url => ['--import', url]), resolve(workspace, 'node_modules/vitest/vitest.mjs'),
      'run', ...lifecycleSuite.map(file => resolve(workspace, file).replaceAll('\\', '/')),
      '--pool=threads', '--maxWorkers=2', '--reporter=json', '--silent'],
    options: { cwd: workspace, env, shell: false as const, windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'] as ['ignore', 'pipe', 'pipe'] },
  };
}

const count = z.number().int().min(0).max(100_000);
const timestamp = z.number().finite().nonnegative();
const assertionSchema = z.strictObject({ ancestorTitles: z.array(z.string()), fullName: z.string().min(1),
  status: z.literal('passed'), title: z.string().min(1), duration: timestamp.nullable().optional(),
  failureMessages: z.array(z.string()).length(0), meta: z.record(z.string(), z.unknown()).optional(),
  location: z.strictObject({ line: count, column: count }).nullable().optional(), tags: z.array(z.string()),
});
const reportSchema = z.strictObject({ numTotalTestSuites: count.positive(), numPassedTestSuites: count.positive(),
  numFailedTestSuites: z.literal(0), numPendingTestSuites: z.literal(0), numTotalTests: count.positive(),
  numPassedTests: count.positive(), numFailedTests: z.literal(0), numPendingTests: z.literal(0), numTodoTests: z.literal(0),
  startTime: timestamp, success: z.literal(true), snapshot: z.record(z.string(), z.unknown()),
  coverageMap: z.null().optional(), testResults: z.array(z.strictObject({ name: z.string(), status: z.literal('passed'),
    message: z.literal(''), startTime: timestamp, endTime: timestamp,
    assertionResults: z.array(assertionSchema).min(1),
  })).length(lifecycleSuite.length),
});

/** Parse the entire bounded stream, never extract JSON from surrounding logs.
 * Counts and check categories are the only retained report data. */
export function parseLifecycleReport(stdout: string) {
  try {
    if (!stdout.trim() || Buffer.byteLength(stdout) > lifecycleLimits.streamBytes) throw new InvalidLifecycleReport();
    const report = reportSchema.parse(JSON.parse(stdout));
    const allowed = new Set(lifecycleSuite.map(file => resolve(workspace, file)));
    let tests = 0;
    for (const file of report.testResults) {
      if (!isAbsolute(file.name) || !allowed.delete(resolve(file.name)) || file.endTime < file.startTime) {
        throw new InvalidLifecycleReport();
      }
      tests += file.assertionResults.length;
    }
    if (allowed.size || tests !== report.numTotalTests || tests !== report.numPassedTests ||
        report.numTotalTestSuites < lifecycleSuite.length || report.numTotalTestSuites !== report.numPassedTestSuites ||
        report.snapshot.failure !== false) throw new InvalidLifecycleReport();
    return { files: lifecycleSuite.length, tests, passed: tests, failed: 0, skipped: 0, todo: 0 };
  } catch { throw new InvalidLifecycleReport(); }
}

type ChildFailure = 'CHILD_PROCESS_ERROR' | 'CHILD_EXIT_UNCONFIRMED' | 'EXECUTION_TIMEOUT' | 'OUTPUT_LIMIT_EXCEEDED';
/** Terminate only this invocation's handle and wait for close (process exit and
 * pipe closure). No PID scanning, process-tree commands or detached children. */
export function collectLifecycleChild(child: ChildProcess): Promise<{
  stdout: string; stdoutBytes: number; stderrBytes: number; errorCode?: ChildFailure;
}> {
  return new Promise(resolveResult => {
    const buffers: Buffer[] = [];
    let stdoutBytes = 0, stderrBytes = 0, errorCode: ChildFailure | undefined;
    let stopped = false;
    const stop = (reason: ChildFailure) => {
      errorCode ??= reason;
      if (stopped) return;
      stopped = true;
      buffers.length = 0;
      // SIGKILL is invocation-owned; Windows also terminates this child directly.
      try { child.kill('SIGKILL'); } catch { /* Close still determines completion. */ }
    };
    const timer = setTimeout(() => stop('EXECUTION_TIMEOUT'), lifecycleLimits.timeoutMs);
    const capture = (stream: 'stdout' | 'stderr', chunk: Buffer | string) => {
      if (stopped) return;
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      const total = (stream === 'stdout' ? stdoutBytes : stderrBytes) + bytes.length;
      if (stream === 'stdout') stdoutBytes = Math.min(total, lifecycleLimits.streamBytes + 1);
      else stderrBytes = Math.min(total, lifecycleLimits.streamBytes + 1);
      if (total > lifecycleLimits.streamBytes) { stop('OUTPUT_LIMIT_EXCEEDED'); return; }
      if (stream === 'stdout') buffers.push(Buffer.from(bytes));
    };
    child.stdout?.on('data', chunk => capture('stdout', chunk));
    child.stderr?.on('data', chunk => capture('stderr', chunk));
    child.stdout?.on('error', () => stop('CHILD_PROCESS_ERROR'));
    child.stderr?.on('error', () => stop('CHILD_PROCESS_ERROR'));
    child.on('error', () => stop('CHILD_PROCESS_ERROR'));
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      if (code !== 0 || signal) errorCode ??= 'CHILD_EXIT_UNCONFIRMED';
      resolveResult({ stdout: errorCode ? '' : Buffer.concat(buffers).toString('utf8'),
        stdoutBytes, stderrBytes, ...(errorCode ? { errorCode } : {}) });
    });
    if (!child.stdout || !child.stderr) stop('CHILD_PROCESS_ERROR');
  });
}

export async function runLifecycleCli(args: readonly string[]) {
  const rejected = (errorCode: string) => ({ scope, status: 'NOT_REHEARSED' as const, ...safety, errorCode });
  let mode: ReturnType<typeof parseLifecycleArguments>;
  try { mode = parseLifecycleArguments(args); }
  catch { return rejected('SYNTHETIC_ONLY_INVOCATION_REQUIRED'); }
  if (mode === 'PREFLIGHT') return { scope, status: 'OFFLINE_PREFLIGHT_ONLY' as const, ...safety,
    limits: lifecycleLimits, fixedSuiteFiles: lifecycleSuite.length, checks,
    limitations: 'Synthetic behavior only; separate provider execution, database durability and release authorization are required.' };
  try {
    const invocation = lifecycleInvocation();
    const captured = await collectLifecycleChild(childProcess.spawn(invocation.executable, invocation.args, invocation.options));
    if (captured.errorCode) return rejected(captured.errorCode);
    const counts = parseLifecycleReport(captured.stdout);
    return { scope, status: 'SYNTHETIC_REHEARSAL_ONLY' as const, ...safety, counts, checks,
      outputBytes: { stdout: captured.stdoutBytes, stderr: captured.stderrBytes }, limits: lifecycleLimits };
  } catch (cause) {
    return rejected(cause instanceof InvalidLifecycleReport ? 'INVALID_SYNTHETIC_TEST_REPORT' : 'OFFLINE_REHEARSAL_UNCONFIRMED');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  const invocation = lifecycleInvocation();
  applyTestEnvironment(invocation.options.env);
  runLifecycleCli(args).then(result => {
    const failed = result.status === 'NOT_REHEARSED';
    (failed ? console.error : console.log)(JSON.stringify(result));
    if (failed) process.exitCode = 1;
  }).catch(() => {
    console.error(JSON.stringify({ scope, status: 'NOT_REHEARSED', ...safety, errorCode: 'OFFLINE_REHEARSAL_UNCONFIRMED' }));
    process.exitCode = 1;
  });
}
