// Preload for explicitly offline qualification tools. Credential files appear
// absent before any filesystem operation; environment sanitization and the
// network guard are separate, mandatory controls at the spawning boundary.
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

// Capture the untouched realpath before any wrapper is installed so a child
// cannot swap in a compliant implementation to hide a credential target.
const realPathSync = fs.realpathSync;
function normalize(value) {
  return resolve(value).replaceAll('\\', '/').toLowerCase();
}
function nameProtected(normalized) {
  const name = normalized.split('/').at(-1);
  return name === '.env' || name?.startsWith('.env.') ||
    ['.npmrc', '.netrc', 'credentials', 'id_rsa', 'id_ed25519'].includes(name) ||
    /(^|\/)\.(aws|ssh)\//.test(normalized);
}
function protectedPath(value) {
  if (typeof value === 'number' || value === undefined || value === null) return false;
  const raw = value instanceof URL ? fileURLToPath(value) : String(value);
  const normalized = normalize(raw);
  if (nameProtected(normalized)) return true;
  // A pre-existing symlink or junction must not hide a protected target
  // behind an innocent final name; resolve it before the same-name check.
  // Hard links are indistinguishable from their siblings by design.
  try {
    return nameProtected(normalize(realPathSync(normalized)));
  } catch { return false; }
}
function absent() {
  const error = new Error('Credential files are unavailable during offline qualification.');
  error.code = 'ENOENT';
  return error;
}
const installed = Symbol.for('titchybook.offlineCredentialGuard');
if (!globalThis[installed]) {
  globalThis[installed] = true;
  const exists = fs.existsSync;
  fs.existsSync = function (path) { return protectedPath(path) ? false : exists.call(this, path); };
  for (const name of ['readFileSync', 'statSync', 'lstatSync', 'accessSync', 'openSync', 'createReadStream']) {
    const original = fs[name];
    fs[name] = function (path, ...args) {
      if (protectedPath(path)) throw absent();
      return original.call(this, path, ...args);
    };
  }
  for (const name of ['readFile', 'stat', 'lstat', 'access', 'open']) {
    const original = fs[name];
    fs[name] = function (path, ...args) {
      if (protectedPath(path)) {
        const callback = args.at(-1);
        if (typeof callback !== 'function') throw absent();
        queueMicrotask(() => callback(absent()));
        return;
      }
      return original.call(this, path, ...args);
    };
    const promiseOriginal = fs.promises[name];
    fs.promises[name] = async function (path, ...args) {
      if (protectedPath(path)) throw absent();
      return promiseOriginal.call(this, path, ...args);
    };
  }
  for (const name of ['copyFileSync', 'cpSync', 'linkSync', 'symlinkSync', 'renameSync']) {
    const original = fs[name];
    fs[name] = function (source, destination, ...args) {
      if (protectedPath(source) || protectedPath(destination)) throw absent();
      return original.call(this, source, destination, ...args);
    };
  }
  for (const name of ['copyFile', 'cp', 'link', 'symlink', 'rename']) {
    const original = fs[name];
    fs[name] = function (source, destination, ...args) {
      if (protectedPath(source) || protectedPath(destination)) {
        const callback = args.at(-1);
        if (typeof callback !== 'function') throw absent();
        queueMicrotask(() => callback(absent()));
        return;
      }
      return original.call(this, source, destination, ...args);
    };
    const promiseOriginal = fs.promises[name];
    fs.promises[name] = async function (source, destination, ...args) {
      if (protectedPath(source) || protectedPath(destination)) throw absent();
      return promiseOriginal.call(this, source, destination, ...args);
    };
  }
  syncBuiltinESMExports();
}
