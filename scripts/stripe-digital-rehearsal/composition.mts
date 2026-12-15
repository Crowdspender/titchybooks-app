import { readFile, readdir, lstat, realpath, mkdir, open } from 'node:fs/promises';
import { resolve, relative, dirname, join, extname } from 'node:path';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import ts from 'typescript';
import { offlineTestEnvironment } from '../test-environment.mts';
import { refuse, sha256 } from './journal.mts';
import { redact } from './evidence.mts';

export const patchAreas = ['build-capabilities', 'test-deployment', 'restricted-test-validation', 'stripe-transport', 'fixture-storage'] as const;
const sourceExtensions = new Set(['.ts', '.tsx', '.mts', '.mjs', '.css', '.svg', '.ico']);
const publicExtensions = new Set(['.svg', '.png', '.jpg', '.jpeg', '.webp', '.woff', '.woff2', '.css', '.txt']);
const configs = ['package.json', 'package-lock.json', 'tsconfig.json', 'next.config.ts', 'postcss.config.mjs', 'next-env.d.ts'];
const harnessFiles = ['composition.mts', 'fixtures.mts', 'storage.mts', 'transport.mts', 'gateway.mts', 'journal.mts', 'evidence.mts'];
export function permittedCopy(name: string) {
  if (name.includes('\\') || name.includes(':') || name.startsWith('/') || name.split('/').some(p => !p || p.startsWith('.'))) return false;
  if (configs.includes(name) || name === 'src/lib/editor/design-font-manifest.json') return true;
  if (name.startsWith('src/')) return sourceExtensions.has(extname(name));
  if (name.startsWith('public/')) return publicExtensions.has(extname(name)) && (extname(name) !== '.txt' || name.startsWith('public/fonts/'));
  return harnessFiles.some(f => name === `scripts/stripe-digital-rehearsal/${f}`) || name === 'scripts/test-environment.mts';
}
function replaceOnce(source: string, old: string, next: string) {
  const newline = source.includes('\r\n') ? '\r\n' : '\n';
  const expected = old.replaceAll('\n', newline), replacement = next.replaceAll('\n', newline);
  if (source.split(expected).length !== 2) refuse('STAGED_PATCH_COUNT_MISMATCH');
  return source.replace(expected, replacement);
}
export function patchSource(name: string, source: string) {
  let result = source; const areas: string[] = [];
  if (name === 'src/lib/marketplace/readiness.ts') {
    // The release build already implements checkout, so the staged rehearsal only
    // has to open the catalog capability. The substitution is still exact: it
    // refuses to stage against any other capability vector, and re-applying it to
    // its own output must fail, so patch drift is still detected.
    result = replaceOnce(result, '  catalog: false,\n  listings: false,\n  checkout: true,\n  production: false,', '  catalog: true,\n  listings: false,\n  checkout: true,\n  production: false,');
    areas.push('build-capabilities');
    result = replaceOnce(result, '/^sk_(test|live)_[A-Za-z0-9]+$/', '/^rk_test_[A-Za-z0-9]+$/');
    result = replaceOnce(result, "return key.startsWith(`sk_${mode}_`) ? [] : ['STRIPE_MODE_MISMATCH'];", "return mode === 'test' && key.startsWith('rk_test_') ? [] : ['STRIPE_MODE_MISMATCH'];");
    areas.push('restricted-test-validation');
  } else if (name === 'src/lib/marketplace/readiness-deployment.ts') {
    result = "import { readRehearsalDeployment } from '../rehearsal-runtime';\n" + result;
    result = replaceOnce(result, 'verifyReadinessDeploymentInput(READINESS_DEPLOYMENT_INPUT, now)', 'verifyReadinessDeploymentInput(readRehearsalDeployment(), now)');
    areas.push('test-deployment');
  } else if (name === 'src/lib/stripe.ts') {
    result = "import { createRehearsalStripeClient } from './rehearsal-runtime';\n" + result;
    result = replaceOnce(result, 'new Stripe(key, { typescript: true })', 'new Stripe(key, { typescript: true, maxNetworkRetries: 0, timeout: 5000, telemetry: false, httpClient: createRehearsalStripeClient() })');
    areas.push('stripe-transport');
  } else if (name === 'src/lib/s3.ts') {
    result = "import { createRehearsalStorageHandler } from './rehearsal-runtime';\n" + result;
    result = replaceOnce(result, 'requestHandler: new NodeHttpHandler({ connectionTimeout: 5_000, socketTimeout: 30_000 }),', "requestHandler: createRehearsalStorageHandler(), maxAttempts: 1, endpoint: 'https://fixture-storage.invalid', forcePathStyle: true,");
    areas.push('fixture-storage');
  }
  return { source: result, areas };
}
export const runtimeSource = `// Generated Phase A composition. No environment flag or file can arm it.\nexport { createRehearsalStripeClient } from '../../scripts/stripe-digital-rehearsal/transport.mjs';\nexport { createRehearsalStorageHandler } from '../../scripts/stripe-digital-rehearsal/storage.mjs';\nexport function readRehearsalDeployment(): unknown { return null; }\n`;
export type Manifest = { schema: 1; runId: string; originals: Record<string, string>; staged: Record<string, string>; areas: string[];
  versions: Record<string, string>; generated: Record<string, { inputHash: string; outputHash: string }>;
  sourceHash: string; stagedHash: string; evidence: 'OFFLINE_STAGING_ONLY' };
/** Next's webpack loader does not parse .mts. Retain byte-copied originals and
 * record installed TypeScript's deterministic, secret-free JS adapter emissions. */
export function transpileAdapter(source: string, fileName: string) {
  const emitted = ts.transpileModule(source, { fileName, reportDiagnostics: true,
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, sourceMap: false } });
  if (emitted.diagnostics?.some(d => d.category === ts.DiagnosticCategory.Error)) refuse('ADAPTER_TRANSPILATION_FAILED');
  return emitted.outputText.replace(/(['"])(\.[^'"\r\n]*?)\.mts\1/g, '$1$2.mjs$1');
}
async function checkedRead(root: string, name: string) {
  if (!permittedCopy(name)) refuse('COPY_PATH_FORBIDDEN');
  const file = resolve(root, name), canonical = await realpath(file), info = await lstat(file);
  if (canonical.toLowerCase() !== file.toLowerCase() || !info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || info.size > 4 * 1024 * 1024) refuse('UNSAFE_SOURCE_FILE');
  return readFile(file);
}
async function filesBelow(root: string, folder: string): Promise<string[]> {
  const absolute = resolve(root, folder), info = await lstat(absolute);
  if (!info.isDirectory() || info.isSymbolicLink() || (await realpath(absolute)).toLowerCase() !== absolute.toLowerCase()) refuse('UNSAFE_SOURCE_DIRECTORY');
  const files: string[] = [];
  for (const entry of await readdir(absolute, { withFileTypes: true })) {
    const name = `${folder}/${entry.name}`;
    if (entry.name.startsWith('.') || entry.isSymbolicLink()) refuse('UNEXPECTED_SOURCE_ENTRY');
    if (entry.isDirectory()) files.push(...await filesBelow(root, name));
    else if (permittedCopy(name)) files.push(name);
    else refuse(`UNEXPECTED_SOURCE_ENTRY:${name}`);
  }
  return files;
}
async function writeNew(path: string, bytes: string | Buffer) {
  await mkdir(dirname(path), { recursive: true });
  const file = await open(path, 'wx', 0o600);
  try { await file.writeFile(bytes); await file.sync(); } finally { await file.close(); }
}
export async function installedVersions(root: string) {
  const result: Record<string, string> = {};
  for (const name of ['next', 'stripe', 'tsx', 'vitest', 'typescript', 'eslint', 'pdf-lib', 'bcryptjs', '@prisma/client', '@smithy/protocol-http', '@aws-sdk/client-s3']) {
    const metadata = JSON.parse(await readFile(join(root, 'node_modules', name, 'package.json'), 'utf8'));
    if (typeof metadata.version !== 'string' || !/^\d+\.\d+\.\d+/.test(metadata.version)) refuse('INSTALLED_VERSION_UNVERIFIED');
    result[name] = metadata.version;
  }
  return result;
}
export async function stageOffline(root: string, runId: string) {
  z.uuid().parse(runId);
  const workspace = await realpath(resolve(root));
  const output = resolve(workspace, 'test-results', 'stripe-digital', runId, 'app');
  for (const folder of ['test-results', 'test-results/stripe-digital', `test-results/stripe-digital/${runId}`]) {
    const path = resolve(workspace, folder);
    await mkdir(path, { recursive: true });
    if ((await realpath(path)).toLowerCase() !== path.toLowerCase() || (await lstat(path)).isSymbolicLink()) refuse('UNSAFE_STAGE_DIRECTORY');
  }
  await mkdir(output); // Refuse reuse, even if the prior run appears empty.
  const originals: Record<string, string> = {}, staged: Record<string, string> = {}, areas: string[] = [];
  const names = [...configs, ...await filesBelow(workspace, 'src'), ...await filesBelow(workspace, 'public'),
    ...harnessFiles.map(f => `scripts/stripe-digital-rehearsal/${f}`), 'scripts/test-environment.mts'].sort();
  for (const name of names) {
    const bytes = await checkedRead(workspace, name); originals[name] = sha256(bytes);
    const patch = patchSource(name, bytes.toString('utf8')); areas.push(...patch.areas);
    const next = patch.areas.length ? Buffer.from(patch.source) : bytes;
    await writeNew(resolve(output, name), next); staged[name] = sha256(next);
  }
  if (areas.length !== 5 || [...areas].sort().join() !== [...patchAreas].sort().join()) refuse('STAGED_PATCH_AREAS_MISMATCH');
  await writeNew(join(output, 'src/lib/rehearsal-runtime.ts'), runtimeSource); staged['src/lib/rehearsal-runtime.ts'] = sha256(runtimeSource);
  const generated: Manifest['generated'] = {};
  for (const name of [...harnessFiles.map(f => `scripts/stripe-digital-rehearsal/${f}`), 'scripts/test-environment.mts']) {
    const source = await readFile(resolve(output, name)), nextName = name.replace(/\.mts$/, '.mjs');
    const javascript = transpileAdapter(source.toString('utf8'), name);
    await writeNew(resolve(output, nextName), javascript); staged[nextName] = sha256(javascript);
    generated[nextName] = { inputHash: sha256(source), outputHash: staged[nextName] };
  }
  const manifest: Manifest = { schema: 1, runId, evidence: 'OFFLINE_STAGING_ONLY', originals, staged, areas, generated,
    versions: await installedVersions(workspace), sourceHash: sha256(JSON.stringify(originals)), stagedHash: sha256(JSON.stringify(staged)) };
  await assertSourceUnchanged(workspace, manifest);
  await writeNew(join(dirname(output), 'offline-manifest.json'), JSON.stringify(manifest, null, 2));
  return { output, manifest };
}
export async function assertSourceUnchanged(root: string, manifest: Manifest) {
  for (const [name, expected] of Object.entries(manifest.originals)) if (sha256(await checkedRead(root, name)) !== expected) refuse('SOURCE_DRIFT');
}
export function buildEnvironment(root: string): NodeJS.ProcessEnv {
  const env = offlineTestEnvironment();
  // Credentials never enter the build; Prisma's explicit unreachable URL cannot
  // select any developer database. The extra preload denies even loopback TCP.
  return { ...env, NODE_ENV: 'production', AUTH_SECRET: randomBytes(32).toString('base64url'), NEXTAUTH_URL: 'http://127.0.0.1:3107',
    AUTH_URL: 'http://127.0.0.1:3107', NODE_OPTIONS: `--import="${pathToFileURL(resolve(root, 'scripts/offline-credential-guard.mjs')).href}" --import="${pathToFileURL(resolve(root, 'scripts/stripe-digital-rehearsal/offline-network-guard.mjs')).href}"`,
    NEXT_TELEMETRY_DISABLED: '1', NEXT_IGNORE_INCORRECT_LOCKFILE: '1', npm_config_offline: 'true' };
}
export async function buildOffline(root: string, output: string, manifest: Manifest) {
  if (relative(resolve(root, 'test-results/stripe-digital', manifest.runId), output).replaceAll('\\', '/') !== 'app') refuse('UNSAFE_BUILD_DIRECTORY');
  await assertSourceUnchanged(root, manifest);
  for (const [name, hash] of Object.entries(manifest.staged)) if (sha256(await readFile(resolve(output, name))) !== hash) refuse('STAGED_SOURCE_DRIFT');
  const args = [resolve(root, 'node_modules/next/dist/bin/next'), 'build', '--webpack', output];
  const result = await new Promise<{ exitCode: number | null; diagnostics: string; guardDenials: number }>((done, reject) => {
    const child = spawn(process.execPath, args, { cwd: output, env: buildEnvironment(root), shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let bytes = 0, text = '', overflow = false;
    const collect = (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > 2 * 1024 * 1024) { overflow = true; child.kill(); return; }
      text += chunk.toString('utf8');
    };
    child.stdout.on('data', collect); child.stderr.on('data', collect);
    const timeout = setTimeout(() => child.kill(), 180_000);
    child.once('error', error => { clearTimeout(timeout); reject(error); });
    child.once('close', code => { clearTimeout(timeout); done({ exitCode: overflow ? null : code, guardDenials: (text.match(/^OFFLINE_[A-Z_]+$/gm) ?? []).length, diagnostics: redactDiagnostic(text.slice(-16000)) }); });
  });
  await assertSourceUnchanged(root, manifest);
  const buildQualified = result.exitCode === 0 && result.guardDenials === 0;
  const buildHash = buildQualified ? await hashBuildOutput(join(output, '.next')) : null;
  return { ...result, buildHash, providerCalls: 0 as const, databaseAccess: false as const, evidence: 'OFFLINE_BUILD_ONLY' as const,
    buildQualified, sourceUnchanged: true as const };
}
async function hashBuildOutput(folder: string): Promise<string> {
  const records: Record<string, string> = {};
  async function walk(path: string) {
    for (const entry of (await readdir(path, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name === 'cache') continue;
      const file = join(path, entry.name), info = await lstat(file);
      if (info.isSymbolicLink() || info.nlink !== 1 && info.isFile()) refuse('UNSAFE_BUILD_ARTIFACT');
      if (entry.isDirectory()) await walk(file);
      else if (entry.isFile()) records[relative(folder, file).replaceAll('\\', '/')] = sha256(await readFile(file));
      else refuse('UNSAFE_BUILD_ARTIFACT');
    }
  }
  await walk(folder);
  if (!records.BUILD_ID) refuse('BUILD_ID_MISSING');
  return sha256(JSON.stringify(records));
}
export function redactDiagnostic(text: string) {
  return redact(text);
}
