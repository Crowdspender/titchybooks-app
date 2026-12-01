// Phase A preload only: all outbound sockets/DNS and Prisma engines are denied.
// This is a trusted-code test guard, not an OS sandbox or future runtime firewall.
import '../offline-credential-guard.mjs';
import net from 'node:net';
import tls from 'node:tls';
import http from 'node:http';
import https from 'node:https';
import dns from 'node:dns';
import childProcess from 'node:child_process';
import { basename, resolve } from 'node:path';
import { syncBuiltinESMExports } from 'node:module';

const installed = Symbol.for('titchybook.digitalOfflineGuard');
const counts = { sockets: 0, dns: 0, nativeDatabase: 0, subprocess: 0 };
const originalFetch = globalThis.fetch;
export function offlineGuardObservations() { return { ...counts }; }
function blocked(kind, code) {
  counts[kind]++;
  process.stderr.write(`${code}\n`);
  const error = new Error(code); error.code = code; throw error;
}
export function permittedNativeAddon(path) {
  const name = basename(String(path)).toLowerCase();
  return /^(next-swc\.|swc\.|tailwindcss-oxide\.)[a-z0-9_.-]+\.node$/.test(name);
}
export function assertOfflineChild(command, options = {}) {
  if (resolve(String(command)).toLowerCase() !== resolve(process.execPath).toLowerCase() || options.shell) blocked('subprocess', 'OFFLINE_CHILD_FORBIDDEN');
  const env = options.env ?? process.env;
  if (!env.NODE_OPTIONS?.includes('stripe-digital-rehearsal/offline-network-guard.mjs') ||
      env.DATABASE_URL !== 'postgresql://127.0.0.1:1/isolated_unit_test') blocked('subprocess', 'OFFLINE_CHILD_GUARD_REQUIRED');
}
if (!globalThis[installed]) {
  globalThis[installed] = true;
  net.Socket.prototype.connect = function () { return blocked('sockets', 'OFFLINE_SOCKET_FORBIDDEN'); };
  tls.connect = function () { return blocked('sockets', 'OFFLINE_SOCKET_FORBIDDEN'); };
  for (const transport of [http, https]) {
    transport.request = transport.get = function () { return blocked('sockets', 'OFFLINE_SOCKET_FORBIDDEN'); };
  }
  globalThis.fetch = async function (input) {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
    if (!['data:', 'blob:'].includes(url.protocol)) blocked('sockets', 'OFFLINE_SOCKET_FORBIDDEN');
    return originalFetch(input);
  };
  for (const name of Object.keys(dns)) {
    if (/^(lookup|resolve|reverse)/.test(name) && typeof dns[name] === 'function') dns[name] = () => blocked('dns', 'OFFLINE_DNS_FORBIDDEN');
  }
  for (const name of Object.keys(dns.promises)) {
    if (/^(lookup|resolve|reverse)/.test(name)) dns.promises[name] = async () => blocked('dns', 'OFFLINE_DNS_FORBIDDEN');
  }
  for (const resolver of [dns.Resolver?.prototype, dns.promises.Resolver?.prototype]) {
    for (const name of Object.getOwnPropertyNames(resolver ?? {})) {
      if (/^(resolve|reverse)/.test(name)) resolver[name] = () => blocked('dns', 'OFFLINE_DNS_FORBIDDEN');
    }
  }
  const dlopen = process.dlopen;
  process.dlopen = function (module, filename, ...args) {
    if (!permittedNativeAddon(filename)) blocked('nativeDatabase', 'OFFLINE_NATIVE_ENGINE_FORBIDDEN');
    return dlopen.call(this, module, filename, ...args);
  };
  for (const name of ['spawn', 'spawnSync']) {
    const original = childProcess[name];
    childProcess[name] = function (command, args, options) {
      assertOfflineChild(command, Array.isArray(args) ? options : args);
      return original.apply(this, arguments);
    };
  }
  const fork = childProcess.fork;
  childProcess.fork = function (modulePath, args, options) {
    const settings = Array.isArray(args) ? options : args;
    assertOfflineChild(settings?.execPath ?? process.execPath, settings);
    return fork.apply(this, arguments);
  };
  for (const name of ['exec', 'execSync', 'execFile', 'execFileSync']) childProcess[name] = () => blocked('subprocess', 'OFFLINE_CHILD_FORBIDDEN');
  syncBuiltinESMExports();
}
