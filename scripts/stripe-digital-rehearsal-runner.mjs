// Installed-tool-only bootstrap. No package scripts, installs, DB/provider setup,
// listener, inherited loaders, or credentials are passed to qualification tools.
import { spawn } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const [mode, ...extra] = process.argv.slice(2);
if (extra.length || !['unit', 'typecheck', 'lint', 'prepare', 'qualify', 'status'].includes(mode)) {
  console.error('OFFLINE_RUNNER_ARGUMENT_REFUSED'); process.exitCode = 1;
} else {
  const env = {};
  for (const name of ['PATH', 'Path', 'PATHEXT', 'SystemRoot', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'TEMP', 'TMP', 'TMPDIR', 'HOME', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA']) {
    if (process.env[name] !== undefined) env[name] = process.env[name];
  }
  Object.assign(env, { NODE_ENV: 'test', DATABASE_URL: 'postgresql://127.0.0.1:1/isolated_unit_test', TEST_DATABASE_URL: '',
    STRIPE_SECRET_KEY: '', STRIPE_WEBHOOK_SECRET: '', DIRECT_URL: '', SHADOW_DATABASE_URL: '',
    HTTP_PROXY: '', HTTPS_PROXY: '', ALL_PROXY: '', NO_PROXY: '*', AWS_EC2_METADATA_DISABLED: 'true',
    NEXT_TELEMETRY_DISABLED: '1', npm_config_offline: 'true',
    NODE_OPTIONS: `--import="${pathToFileURL(resolve(root, 'scripts/offline-credential-guard.mjs')).href}" --import="${pathToFileURL(resolve(root, 'scripts/test-network-guard.mjs')).href}"` });
  const commands = {
    unit: [resolve(root, 'node_modules/vitest/vitest.mjs'), 'run', '--config', 'vitest.config.mts', 'tests/unit/stripe-digital-rehearsal.test.ts', '--maxWorkers=1'],
    typecheck: [resolve(root, 'node_modules/typescript/bin/tsc'), '--project', 'scripts/stripe-digital-rehearsal/tsconfig.offline.json', '--noEmit', '--incremental', 'false'],
    lint: [resolve(root, 'node_modules/eslint/bin/eslint.js'), 'scripts/stripe-digital-rehearsal', 'scripts/stripe-digital-rehearsal.mts', 'scripts/stripe-digital-rehearsal-runner.mjs', 'tests/unit/stripe-digital-rehearsal.test.ts'],
  };
  const args = commands[mode] ?? ['--import', 'tsx', resolve(root, 'scripts/stripe-digital-rehearsal.mts'), mode];
  const child = spawn(process.execPath, args, { cwd: root, env, shell: false, windowsHide: true, stdio: 'inherit' });
  child.once('error', () => { console.error('INSTALLED_TOOL_UNAVAILABLE'); process.exitCode = 1; });
  child.once('close', code => { process.exitCode = code ?? 1; });
}
