// Self-contained credential and network denial regression.
//
// Plan line 208 requires a Linux case/symlink guard and credential/network
// denial; qualification item 6 requires a Linux-specific credential-guard
// regression. The unit lane proves the guards on the host it runs on, which on
// Windows cannot distinguish a case-sensitive filesystem at all: a symlink
// named NOTES.TXT resolves identically to notes.txt there, so a guard that
// normalised a path before resolving it would still look correct.
//
// This script therefore runs the same assertions in a clean child process and
// is executed twice: on the host by tests/unit/credential-guard-regression.test.ts
// and inside a network-disabled Linux container by `test-db.ts credential-guard-linux`.
// It has no dependencies, so the container needs no node_modules.
//
// Every fixture is synthetic and lives in a disposable temporary directory.
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const root = resolve(import.meta.dirname, '..');
const credentialGuard = pathToFileURL(join(root, 'scripts/offline-credential-guard.mjs')).href;
const networkGuard = pathToFileURL(join(root, 'scripts/test-network-guard.mjs')).href;
const requireSymlinks = process.env.REQUIRE_SYMLINKS === '1';

const directory = mkdtempSync(join(tmpdir(), 'titchybook-credential-guard-'));
const write = (relative, contents) => writeFileSync(join(directory, relative), contents);
mkdirSync(join(directory, '.aws'));
mkdirSync(join(directory, '.ssh'));
write('.env', 'SYNTHETIC=never-exposed');
write('.env.local', 'SYNTHETIC=never-exposed');
write('.npmrc', 'SYNTHETIC=never-exposed');
write('.netrc', 'SYNTHETIC=never-exposed');
write('credentials', 'SYNTHETIC=never-exposed');
write('id_rsa', 'SYNTHETIC=never-exposed');
write('id_ed25519', 'SYNTHETIC=never-exposed');
write('.aws/credentials', 'SYNTHETIC=never-exposed');
write('.ssh/id_rsa', 'SYNTHETIC=never-exposed');
write('.ENV', 'SYNTHETIC=never-exposed');
write('.NPMRC', 'SYNTHETIC=never-exposed');
write('CREDENTIALS', 'SYNTHETIC=never-exposed');
write('ID_RSA', 'SYNTHETIC=never-exposed');
write('safe.txt', 'ordinary');

let aliases = false;
let caseAliases = false;
try {
  symlinkSync(join(directory, '.env'), join(directory, 'notes.txt'));
  aliases = true;
  // EEXIST proves the host filesystem is case-insensitive, so the differently
  // cased alias cannot be created; the Linux lane is where it is exercised.
  try { symlinkSync(join(directory, '.env'), join(directory, 'NOTES.TXT')); caseAliases = true; } catch { /* case-insensitive host */ }
} catch (error) {
  if (error.code !== 'EPERM') throw error;
}
if (requireSymlinks && !(aliases && caseAliases)) {
  console.error('This host cannot create both symlink aliases; the Linux lane is required.');
  process.exit(1);
}

const blockedReads = paths => `
  const fs = require('node:fs');
  for (const path of ${JSON.stringify(paths)}) {
    if (fs.existsSync(path)) throw new Error('credential exists: ' + path);
    for (const name of ['readFileSync', 'statSync', 'lstatSync', 'accessSync', 'openSync', 'createReadStream']) {
      try { fs[name](path); throw new Error(name + ' allowed ' + path); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
  }`;

// An unguarded probe. Without it a guarded assertion could pass vacuously by
// observing a file that was never created: the guard reports a protected path
// as absent, which is indistinguishable from a missing fixture.
const present = paths => `const fs = require('node:fs');
  for (const path of ${JSON.stringify(paths)}) {
    if (!fs.existsSync(path)) throw new Error('fixture missing: ' + path);
    if (fs.readFileSync(path, 'utf8') !== 'SYNTHETIC=never-exposed') throw new Error('fixture unreadable: ' + path);
  }`;

const cases = [
  {
    name: 'blocks every protected credential name',
    code: blockedReads(['.env', '.env.local', '.npmrc', '.netrc', 'credentials', 'id_rsa', 'id_ed25519',
      '.aws/credentials', '.ssh/id_rsa']),
  },
  {
    name: 'blocks a differently cased credential name',
    precondition: present(['.ENV', '.NPMRC', 'CREDENTIALS', 'ID_RSA']),
    code: blockedReads(['.ENV', '.NPMRC', 'CREDENTIALS', 'ID_RSA']),
  },
  {
    name: 'blocks an alias whose own name is differently cased',
    skip: !(aliases && caseAliases),
    precondition: present(['notes.txt', 'NOTES.TXT']),
    code: blockedReads(['notes.txt', 'NOTES.TXT']),
  },
  {
    name: 'blocks copy, link, rename and symlink escapes',
    code: `const assert = require('node:assert/strict');
      const fs = require('node:fs');
      const absent = error => error.code === 'ENOENT';
      (async () => {
        for (const name of ['copyFileSync', 'cpSync', 'linkSync', 'symlinkSync', 'renameSync']) {
          try { fs[name]('.env', 'escaped.txt'); throw new Error(name + ' escape allowed'); }
          catch (error) { if (!absent(error)) throw error; }
        }
        for (const name of ['copyFile', 'cp', 'link', 'symlink', 'rename']) {
          await assert.rejects(new Promise((ok, fail) => fs[name]('.env', 'escaped.txt', error => error ? fail(error) : ok())), absent);
          await assert.rejects(fs.promises[name]('.env', 'escaped.txt'), absent);
        }
        // A protected destination is refused as well, so a credential cannot be
        // written into place through an ordinary copy either.
        try { fs.copyFileSync('safe.txt', '.env'); throw new Error('destination escape allowed'); }
        catch (error) { if (!absent(error)) throw error; }
      })().catch(error => { console.error(error); process.exitCode = 1; });`,
  },
  {
    name: 'leaves ordinary files readable',
    code: `const fs = require('node:fs');
      if (fs.readFileSync('safe.txt', 'utf8') !== 'ordinary') throw new Error('ordinary read broken');`,
  },
  {
    name: 'refuses every external network egress path',
    network: true,
    code: `const assert = require('node:assert/strict');
      const net = require('node:net');
      const http = require('node:http');
      const blocked = error => error.code === 'TEST_EGRESS_BLOCKED';
      (async () => {
        assert.throws(() => net.connect(443, 'example.com'), blocked);
        assert.throws(() => net.connect(443, 'EXAMPLE.COM'), blocked);
        assert.throws(() => http.request('http://127.0.0.1:1/', { hostname: 'example.com' }), blocked);
        await assert.rejects(fetch('https://example.com'), blocked);
        // A custom resolver must not be able to smuggle localhost to a public
        // address; the guard validates every resolved candidate.
        await new Promise((ok, fail) => {
          const socket = net.connect({ host: 'localhost', port: 1, lookup: (host, options, callback) => callback(null, '203.0.113.1', 4) });
          socket.on('error', error => blocked(error) ? ok() : fail(new Error('expected guard refusal, got ' + error.code)));
          socket.on('connect', () => fail(new Error('guard allowed a public address')));
        });
      })().catch(error => { console.error(error); process.exitCode = 1; });`,
  },
  {
    name: 'still allows loopback connections',
    network: true,
    code: `const net = require('node:net');
      (async () => {
        await new Promise((ok, fail) => {
          const socket = net.connect(1, '127.0.0.1');
          socket.on('error', error => error.code === 'TEST_EGRESS_BLOCKED' ? fail(error) : ok());
          socket.on('connect', () => { socket.destroy(); ok(); });
        });
      })().catch(error => { console.error(error); process.exitCode = 1; });`,
  },
];

const results = [];
let failed = 0;
for (const testCase of cases) {
  if (testCase.skip) { results.push({ name: testCase.name, status: 'skipped' }); continue; }
  const imports = testCase.network ? [credentialGuard, networkGuard] : [credentialGuard];
  if (testCase.precondition) {
    const probe = spawnSync(process.execPath, ['-e', testCase.precondition], {
      cwd: directory, encoding: 'utf8', timeout: 30000, env: { ...process.env, NODE_OPTIONS: '' },
    });
    if (probe.error || probe.status !== 0) {
      failed += 1;
      results.push({ name: testCase.name, status: 'failed',
        detail: 'fixture precondition failed: ' + (probe.stderr || String(probe.error)).trim() });
      continue;
    }
  }
  const result = spawnSync(process.execPath, [...imports.flatMap(href => ['--import', href]), '-e', testCase.code], {
    cwd: directory, encoding: 'utf8', timeout: 30000, env: { ...process.env, NODE_OPTIONS: '' },
  });
  const ok = !result.error && result.status === 0;
  if (!ok) failed += 1;
  results.push({ name: testCase.name, status: ok ? 'passed' : 'failed', detail: ok ? undefined : (result.stderr || String(result.error)).trim() });
}

// The guarded child cannot remove its own protected fixtures, so cleanup runs in
// a child without the guard preload.
const cleanup = spawnSync(process.execPath,
  ['-e', `require('node:fs').rmSync(${JSON.stringify(directory)}, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })`],
  { encoding: 'utf8', timeout: 30000, env: { ...process.env, NODE_OPTIONS: '' } });
if (cleanup.status !== 0) { console.error(cleanup.stderr); process.exit(1); }

console.log(JSON.stringify({
  platform: process.platform,
  symlinkAliases: aliases,
  caseSensitiveAliases: caseAliases && results.find(entry => entry.name.startsWith('blocks an alias'))?.status === 'passed',
  total: results.length, failed, results,
}, null, 2));
process.exit(failed === 0 ? 0 : 1);
