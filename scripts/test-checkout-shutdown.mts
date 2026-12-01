import './offline-credential-guard.mjs';
import './test-network-guard.mjs';
import assert from 'node:assert/strict';
import { randomBytes, createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { PrismaClient } from '@prisma/client';
import { applyTestEnvironment, offlineTestEnvironment } from './test-environment.mts';
import { snapshot } from './test-restore.mts';

const label = 'titchybook.shutdown-qualification';
const ownerPattern = /^[a-f0-9]{24}$/;
function assertOwnedShutdownIdentity(value: unknown, token: string, networkId: string) {
  assert.match(token, ownerPattern);
  const row = value as { Id: string; Name: string; State: { Running: boolean }; Config: { Labels: Record<string, string> };
    HostConfig: { Tmpfs: Record<string, string> }; NetworkSettings: { Networks: Record<string, { NetworkID: string }>;
      Ports: Record<string, Array<{ HostIp: string; HostPort: string }>> } };
  assert.equal(row.Name, `/titchybook-shutdown-test-${token}`);
  assert.equal(row.Config.Labels[label], token);
  assert.ok(row.HostConfig.Tmpfs['/var/lib/postgresql/data']);
  assert.deepEqual(Object.values(row.NetworkSettings.Networks).map(n => n.NetworkID), [networkId]);
  assert.match(row.Id, /^[a-f0-9]{64}$/);
  return row;
}
export function assertOwnedShutdownContainer(value: unknown, token: string, networkId: string) {
  const row = assertOwnedShutdownIdentity(value, token, networkId);
  assert.equal(row.State.Running, true);
  const bindings = row.NetworkSettings.Ports['5432/tcp'];
  assert.equal(bindings.length, 1);
  assert.equal(bindings[0].HostIp, '127.0.0.1');
  assert.match(bindings[0].HostPort, /^[1-9][0-9]{0,4}$/);
  assert.ok(Number(bindings[0].HostPort) <= 65535);
  assert.match(row.Id, /^[a-f0-9]{64}$/);
  return { id: row.Id, port: bindings[0].HostPort };
}

/** Creates its own local container; accepts no database URL, provider grant, or
 * existing container name. Never imports dotenv. No runtime gate is modified. */
export async function rehearseShutdown(major: 16 | 17) {
  assert.ok(major === 16 || major === 17);
  const env = offlineTestEnvironment();
  applyTestEnvironment(env);
  const { seedShutdownHistory, qualifyShutdown, verifyRestoredShutdown } = await import('../tests/fixtures/checkout-shutdown');
  const token = randomBytes(12).toString('hex');
  const password = randomBytes(24).toString('hex');
  const name = `titchybook-shutdown-test-${token}`;
  const networkName = `titchybook-shutdown-test-${token}`;
  const output = resolve('test-results', `checkout-shutdown-pg${major}`);
  mkdirSync(output, { recursive: true });
  const startedAt = new Date().toISOString();
  const evidence = (data: unknown) => writeFileSync(resolve(output, 'evidence.json'), JSON.stringify(data, null, 2) + '\n');
  evidence({ status: 'INCOMPLETE', startedAt, postgresMajor: major, ownedContainer: name });
  // Pin the local Windows daemon, regardless of the developer's current context.
  const docker = (args: string[], input?: Buffer, allowFailure = false) => {
    const result = spawnSync('docker', ['--host', 'npipe:////./pipe/docker_engine', ...args], {
      env: { ...env, POSTGRES_PASSWORD: password }, input, timeout: 180_000, maxBuffer: 64 * 1024 * 1024,
    });
    assert.equal(result.error, undefined, 'Local Docker command unavailable or timed out');
    if (!allowFailure) assert.equal(result.status, 0, `Local Docker operation failed: ${result.stderr?.toString().slice(0, 1000)}`);
    return result;
  };
  let networkId: string | undefined, containerId: string | undefined;
  let source: PrismaClient | undefined, restored: PrismaClient | undefined;
  let report: Record<string, unknown> | undefined;
  try {
    const image = JSON.parse(docker(['image', 'inspect', `postgres:${major}`]).stdout.toString())[0];
    assert.match(image.Id, /^sha256:[a-f0-9]{64}$/);
    networkId = docker(['network', 'create', '--opt', 'com.docker.network.bridge.enable_ip_masquerade=false',
          '--label', `${label}=${token}`, networkName]).stdout.toString().trim();
    assert.match(networkId, /^[a-f0-9]{64}$/);
    const network = JSON.parse(docker(['network', 'inspect', networkId]).stdout.toString())[0];
    // Docker internal networks suppress published ports. A dedicated no-NAT
    // bridge supports host-loopback access; Node's guard independently denies
    // remote transports. Only PostgreSQL runs here, with no provider adapter.
    assert.equal(network.Options['com.docker.network.bridge.enable_ip_masquerade'], 'false');
    assert.equal(network.Labels[label], token);
    containerId = docker(['run', '-d', '--pull=never', '--name', name, '--label', `${label}=${token}`,
      '--network', networkId, '--tmpfs', '/var/lib/postgresql/data:rw', '-p', '127.0.0.1::5432',
      '-e', 'POSTGRES_USER=shutdown_test', '-e', 'POSTGRES_DB=shutdown_source_test', '-e', 'POSTGRES_PASSWORD', image.Id]).stdout.toString().trim();
    assert.match(containerId, /^[a-f0-9]{64}$/);
    const owned = assertOwnedShutdownContainer(JSON.parse(docker(['inspect', containerId]).stdout.toString())[0], token, networkId);
    assert.equal(owned.id, containerId);
    let ready = false;
    for (let attempt = 0; attempt < 60; attempt++) {
      if (docker(['exec', containerId, 'pg_isready', '-U', 'shutdown_test', '-d', 'shutdown_source_test'], undefined, true).status === 0) {
        ready = true; break;
      }
      await new Promise(resolve => setTimeout(resolve, 500));
    }
    assert.ok(ready, 'Owned PostgreSQL did not become ready');
    const sourceUrl = `postgresql://shutdown_test:${password}@127.0.0.1:${owned.port}/shutdown_source_test?schema=public`;
    const restoredUrl = sourceUrl.replace('/shutdown_source_test?', '/shutdown_restored_test?');
    const dbEnv = { ...env, DATABASE_URL: sourceUrl, TEST_DATABASE_URL: sourceUrl };
    const prisma = (args: string[], log: string) => {
      const result = spawnSync(process.execPath, ['node_modules/prisma/build/index.js', ...args], {
        env: dbEnv, encoding: 'utf8', timeout: 180_000, maxBuffer: 16 * 1024 * 1024,
      });
      const redact = (text: string) => text.replaceAll(sourceUrl, '[owned local database]').replaceAll(password, '[synthetic credential]');
      writeFileSync(resolve(output, log), redact(`${result.stdout ?? ''}\n${result.stderr ?? ''}`));
      assert.equal(result.error, undefined, 'Owned Prisma operation unavailable or timed out');
      assert.equal(result.status, 0, `Owned Prisma operation failed; inspect ${log}`);
    };
    prisma(['migrate', 'deploy'], 'migration.log');
    prisma(['migrate', 'diff', '--from-url', sourceUrl, '--to-schema-datamodel', 'prisma/schema.prisma', '--exit-code'], 'schema-diff.log');
    source = new PrismaClient({ datasources: { db: { url: sourceUrl } } });
    restored = new PrismaClient({ datasources: { db: { url: restoredUrl } } });
    const [{ version }] = await source.$queryRaw<Array<{ version: string }>>`SELECT current_setting('server_version_num') AS version`;
    assert.equal(Math.floor(Number(version) / 10000), major);
    console.log(`PG${major}: migrations applied in owned isolated container; qualifying synthetic shutdown history.`);
    await seedShutdownHistory(source);
    const qualification = await qualifyShutdown(source, sourceUrl);
    const expected = await snapshot(source);
    const dump = docker(['exec', containerId, 'pg_dump', '-U', 'shutdown_test', '-d', 'shutdown_source_test',
      '-Fc', '--no-owner', '--no-privileges']).stdout;
    assert.ok(dump.length > 0);
    writeFileSync(resolve(output, 'synthetic.dump'), dump);
    docker(['exec', containerId, 'createdb', '-U', 'shutdown_test', '-T', 'template0', 'shutdown_restored_test']);
    docker(['exec', '-i', containerId, 'pg_restore', '-U', 'shutdown_test', '-d', 'shutdown_restored_test',
      '--no-owner', '--no-privileges', '--exit-on-error', '--single-transaction'], dump);
    assert.deepEqual(await snapshot(restored), expected, 'Restored catalogs or complete row hashes differ');
    await verifyRestoredShutdown(restored, qualification);
    assert.deepEqual(await snapshot(restored), expected, 'Restored guard probes altered retained history');
    assert.deepEqual(await snapshot(source), expected, 'Source changed during restore');
    report = { status: 'PASSED', startedAt, postgresMajor: major, serverVersion: version, imageId: image.Id,
      scope: 'Owned local synthetic shutdown migrations, PostgreSQL guards and logical restore only',
      externalProviderCalls: 0, gatesChanged: false, resumptionAuthorized: false,
      historicalFixtureOnly: true, qualification, preserved: expected,
      catalogNormalization: 'Exact previously observed CHECK grouping only, including complete shutdown formats OR and readiness environment/epoch AND guards',
      dumpBytes: dump.length, dumpSha256: createHash('sha256').update(dump).digest('hex'),
      limitations: ['Synthetic historical fixture is not commercial acceptance or canonical provider proof',
        'No provider-wide discovery, remote database, provider roles/ACLs, PITR or activation qualification'] };
  } catch (error) {
    evidence({ status: 'FAILED', startedAt, postgresMajor: major, ownedContainer: name,
      failure: error instanceof Error ? error.message.replaceAll(password, '[synthetic credential]').replace(/postgres(?:ql)?:\/\/[^\s]+/g, '[redacted URL]') : 'Unknown failure' });
    throw error;
  } finally {
    const disconnected = await Promise.allSettled([source?.$disconnect(), restored?.$disconnect()]);
    const failures: unknown[] = disconnected.filter(row => row.status === 'rejected').map(row => row.reason);
    try {
      if (containerId && networkId) {
        const owned = assertOwnedShutdownIdentity(JSON.parse(docker(['inspect', containerId]).stdout.toString())[0], token, networkId);
        assert.equal(owned.Id, containerId);
        docker(['stop', '--timeout', '5', containerId]);
        docker(['rm', containerId]);
      }
    } catch (error) { failures.push(error); }
    try {
      if (networkId) {
        const network = JSON.parse(docker(['network', 'inspect', networkId]).stdout.toString())[0];
        assert.equal(network.Name, networkName);
        assert.equal(network.Labels[label], token);
        assert.equal(network.Options['com.docker.network.bridge.enable_ip_masquerade'], 'false');
        assert.deepEqual(network.Containers, {});
        docker(['network', 'rm', networkId]);
      }
    } catch (error) { failures.push(error); }
    if (failures.length) throw new AggregateError(failures, 'Owned cleanup failed; no passing evidence');
  }
  assert.ok(report, 'No passing qualification report');
  evidence({ ...report, finishedAt: new Date().toISOString(), ownedContainerAndNetworkRemoved: true });
  console.log(`PG${major}: shutdown guards, concurrency and synthetic logical restore passed; owned resources removed.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const major = process.argv[2];
  if (!['16', '17'].includes(major) || process.argv.length !== 3) throw new Error('Specify only PostgreSQL major 16 or 17');
  rehearseShutdown(Number(major) as 16 | 17).catch(error => {
    console.error('Isolated shutdown qualification failed:', error instanceof Error ? error.message.replace(/postgres(?:ql)?:\/\/[^\s]+/g, '[redacted URL]') : 'Unknown failure');
    process.exitCode = 1;
  });
}
