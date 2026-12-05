import { afterEach, describe, expect, it, vi } from 'vitest';
import { assertScratch, canonicalCheck, cleanupOwnedScratch, restoreTarget, scratchNames, summarizeCriticalCases } from '../../scripts/test-restore.mts';
import { assertOwnedShutdownContainer } from '../../scripts/test-checkout-shutdown.mts';

afterEach(() => vi.unstubAllEnvs());
const raw = 'postgresql://test:local_only@127.0.0.1:55433/app_test';
const token = '0123456789abcdef01234567';
describe('owned checkout shutdown container safety', () => {
  const networkId = 'b'.repeat(64);
  const container = () => ({ Id: 'c'.repeat(64), Name: `/titchybook-shutdown-test-${token}`, State: { Running: true },
    Config: { Labels: { 'titchybook.shutdown-qualification': token } },
    HostConfig: { Tmpfs: { '/var/lib/postgresql/data': 'rw' } },
    NetworkSettings: { Networks: { isolated: { NetworkID: networkId } }, Ports: { '5432/tcp': [{ HostIp: '127.0.0.1', HostPort: '55499' }] } } });
  it('requires exact ownership, volatile data, one isolated network and one loopback port', () => {
    expect(assertOwnedShutdownContainer(container(), token, networkId)).toEqual({ id: 'c'.repeat(64), port: '55499' });
  });
  it.each(['name', 'label', 'running', 'data', 'network', 'extra-network', 'address', 'extra-port', 'port', 'id'])
  ('rejects changed %s before database or cleanup operations', change => {
    const row = container();
    if (change === 'name') row.Name = '/existing-database';
    if (change === 'label') row.Config.Labels['titchybook.shutdown-qualification'] = 'other';
    if (change === 'running') row.State.Running = false;
    if (change === 'data') row.HostConfig.Tmpfs = {} as typeof row.HostConfig.Tmpfs;
    if (change === 'network') row.NetworkSettings.Networks.isolated.NetworkID = 'd'.repeat(64);
    if (change === 'extra-network') Object.assign(row.NetworkSettings.Networks, { other: { NetworkID: 'd'.repeat(64) } });
    if (change === 'address') row.NetworkSettings.Ports['5432/tcp'][0].HostIp = '0.0.0.0';
    if (change === 'extra-port') row.NetworkSettings.Ports['5432/tcp'].push({ HostIp: '127.0.0.1', HostPort: '55500' });
    if (change === 'port') row.NetworkSettings.Ports['5432/tcp'][0].HostPort = '65536';
    if (change === 'id') row.Id = 'untrusted';
    expect(() => assertOwnedShutdownContainer(row, token, networkId)).toThrow();
  });
});
describe('disposable restore target safety', () => {
  it('permits only generated, owned scratch names and never the base database', () => {
    const names = scratchNames(token); const owned = new Set(Object.values(names));
    expect(names.source).not.toBe(names.restored);
    expect(() => assertScratch(names.source, 'app_test', owned)).not.toThrow();
    expect(() => assertScratch(names.restored, 'app_test', owned)).not.toThrow();
    expect(() => assertScratch(names.source, names.source, owned)).toThrow();
    expect(() => assertScratch('app_test', 'app_test', owned)).toThrow();
    expect(() => assertScratch(names.source, 'app_test', new Set())).toThrow();
    expect(() => assertScratch(`batch7_restore_test_${token}_other`, 'app_test', owned)).toThrow();
    expect(() => scratchNames('arbitrary;sql')).toThrow();
  });
  it('attempts every acknowledged owned database when one cleanup fails and retains only failures', () => {
    const names = scratchNames(token); const created = new Set(Object.values(names));
    const drop = vi.fn((name: string) => { if (name === names.source) throw new Error('Occupied scratch'); });
    expect(() => cleanupOwnedScratch('app_test', created, drop)).toThrow(/Owned scratch cleanup failed/);
    expect(drop.mock.calls.map(([name]) => name)).toEqual([names.source, names.restored]);
    expect([...created]).toEqual([names.source]);
    cleanupOwnedScratch('app_test', created, () => undefined);
    expect(created.size).toBe(0);
  });
  it('validates the entire cleanup set before any drop, even when an invalid name comes last', () => {
    const names = scratchNames(token);
    for (const invalid of ['app_test', 'unrelated', names.source]) {
      const created = new Set([names.restored, invalid]); const drop = vi.fn();
      const base = invalid === names.source ? names.source : 'app_test';
      expect(() => cleanupOwnedScratch(base, created, drop)).toThrow(/non-owned scratch/);
      expect(drop).not.toHaveBeenCalled();
    }
  });
  it.each([['55432', 16], ['55433', 17]] as const)('accepts an explicitly designated local PG target on %s', (port, major) => {
    const url = raw.replace('55433', port); vi.stubEnv('TEST_DATABASE_URL', url);
    vi.stubEnv('RESTORE_CONTAINER', `titchybook-restore-pg${major}`); vi.stubEnv('RESTORE_MAJOR', String(major));
    expect(restoreTarget(url)).toMatchObject({ container: `titchybook-restore-pg${major}`, major, base: 'app_test' });
  });
  // A target is never inferred. Every refusal must happen before any Docker call.
  for (const [container, major] of [['', '16'], ['Titchybook Restore', '16'], ['titchybook-restore-pg16', '15'],
    ['titchybook-restore-pg16', ''], ['titchybook-restore-pg16', '16.4'], ['-leading-dash', '16'], ['titchybook-restore-pg16', '18']] as const) {
    it(`refuses an undeclared or unsafe designation (${container || 'none'}, ${major || 'none'})`, () => {
      vi.stubEnv('TEST_DATABASE_URL', raw);
      vi.stubEnv('RESTORE_CONTAINER', container); vi.stubEnv('RESTORE_MAJOR', major);
      expect(() => restoreTarget(raw)).toThrow();
    });
  }
  it.each([
    raw.replace('127.0.0.1', 'remote.example.invalid'),
    raw.replace('app_test', 'application'),
    raw.replace('55433', '5432'),
    raw.replace('test:local_only@', ''),
    raw + '?host=remote.example.invalid',
    raw + '?schema=neon_auth',
    raw + '?sslmode=disable',
    raw + '?options=unsafe',
  ])('fails closed before any Docker operation for %s', url => {
    vi.stubEnv('TEST_DATABASE_URL', url);
    vi.stubEnv('RESTORE_CONTAINER', 'titchybook-restore-pg17'); vi.stubEnv('RESTORE_MAJOR', '17');
    expect(() => restoreTarget(url)).toThrow();
  });
  it('cannot silently substitute another supplied URL', () => {
    vi.stubEnv('TEST_DATABASE_URL', raw);
    vi.stubEnv('RESTORE_CONTAINER', 'titchybook-restore-pg17'); vi.stubEnv('RESTORE_MAJOR', '17');
    expect(() => restoreTarget(raw.replace('app_test', 'other_test'))).toThrow();
  });
  it('normalizes only observed associative AND grouping, not changed financial rules', () => {
    const range = '(("expectedMinorAmount" >= 1) AND ("expectedMinorAmount" <= 99999999)) AND';
    const flat = '("expectedMinorAmount" >= 1) AND ("expectedMinorAmount" <= 99999999) AND';
    expect(canonicalCheck('Order.Order_charge_range', range)).toBe(flat);
    expect(canonicalCheck('PaymentAttempt.PaymentAttempt_charge_valid', range)).toBe(flat);
    expect(canonicalCheck('Other.constraint', range)).toBe(range);
    for (const changed of [range.replace(' AND', ' OR'), range.replace('>= 1', '>= 0'), range.replace('99999999', '99999998')]) {
      expect(canonicalCheck('Order.Order_charge_range', changed)).toBe(changed);
    }
  });
  it.each([
    ['PricingProfile.PricingProfile_valid', 'name'],
    ['PricingSimulationScenario.PricingSimulationScenario_valid', 'name'],
    ['RightsPolicy.RightsPolicy_valid', 'version'],
  ])('normalizes only the observed leading text range for %s', (name, column) => {
    const range = `((length(btrim(${column})) >= 1) AND (length(btrim(${column})) <= 100)) AND`;
    const flat = `(length(btrim(${column})) >= 1) AND (length(btrim(${column})) <= 100) AND`;
    expect(canonicalCheck(name, range)).toBe(flat);
    expect(canonicalCheck('Other.constraint', range)).toBe(range);
    for (const changed of [range.replace(' AND', ' OR'), range.replace('>= 1', '>= 0'), range.replace('<= 100', '<= 101'), range.replaceAll(column, 'other')]) {
      expect(canonicalCheck(name, changed)).toBe(changed);
    }
    const extra = " (jsonb_typeof(draft) = 'object'::text)";
    expect(canonicalCheck(name, range + extra)).toBe(flat + extra);
  });
  it('normalizes only the exact observed sold-item quantity grouping and retains digital restrictions', () => {
    const range = '((quantity >= 1) AND (quantity <= 10000)) AND';
    const flat = '(quantity >= 1) AND (quantity <= 10000) AND';
    const digital = ' ((format <> DIGITAL) OR (quantity = 1))';
    expect(canonicalCheck('OrderItem.OrderItem_quantity', range + digital)).toBe(flat + digital);
    expect(canonicalCheck('Other.constraint', range + digital)).toBe(range + digital);
    for (const changed of [range.replace(' AND', ' OR'), range.replace('>= 1', '>= 0'), range.replace('10000', '10001')]) {
      expect(canonicalCheck('OrderItem.OrderItem_quantity', changed + digital)).toBe(changed + digital);
    }
    expect(canonicalCheck('OrderItem.OrderItem_quantity', range + digital.replace(' OR', ' AND'))).toBe(flat + digital.replace(' OR', ' AND'));
  });
  it.each(['RefundAllocation.RefundAllocation_check', 'DisputeLossAllocation.DisputeLossAllocation_check'])
  ('normalizes only the exact observed adjustment quantity grouping for %s without hiding monetary or cancellation changes', name => {
    const range = '(("canceledQuantity" >= 0) AND ("canceledQuantity" <= 10000)) AND';
    const flat = '("canceledQuantity" >= 0) AND ("canceledQuantity" <= 10000) AND';
    const monetary = ' ("netPence" = ("grossPence" - "taxPence"))';
    expect(canonicalCheck(name, range + monetary)).toBe(flat + monetary);
    expect(canonicalCheck('Other.constraint', range + monetary)).toBe(range + monetary);
    for (const changed of [range.replace(' AND', ' OR'), range.replace('>= 0', '>= 1'), range.replace('10000', '10001'), range.replaceAll('canceledQuantity', 'quantity')]) {
      expect(canonicalCheck(name, changed + monetary)).toBe(changed + monetary);
    }
    const changedMoney = monetary.replace(' - ', ' + ');
    expect(canonicalCheck(name, range + changedMoney)).toBe(flat + changedMoney);
  });
  it('normalizes only the complete observed shutdown format OR group', () => {
    const name = 'CheckoutShutdownIncident.CheckoutShutdownIncident_formats_check';
    const nested = `CHECK ((((formats = ARRAY['DIGITAL'::"OrderItemFormat"]) OR (formats = ARRAY['PHYSICAL'::"OrderItemFormat"])) OR (formats = ARRAY['DIGITAL'::"OrderItemFormat", 'PHYSICAL'::"OrderItemFormat"])))`;
    const flat = `CHECK (((formats = ARRAY['DIGITAL'::"OrderItemFormat"]) OR (formats = ARRAY['PHYSICAL'::"OrderItemFormat"]) OR (formats = ARRAY['DIGITAL'::"OrderItemFormat", 'PHYSICAL'::"OrderItemFormat"])))`;
    expect(canonicalCheck(name, nested)).toBe(flat);
    expect(canonicalCheck('Other.constraint', nested)).toBe(nested);
    for (const changed of [nested.replace(' OR ', ' AND '), nested.replace('DIGITAL', 'OTHER'), nested.replace('formats', 'other'), nested.replace(' = ', ' <> ')]) {
      expect(canonicalCheck(name, changed)).toBe(changed);
    }
  });
  it('normalizes only the complete observed readiness environment and recovery-epoch ranges', () => {
    const name = 'ReadinessPolicyManifest.ReadinessPolicyManifest_check';
    const nested = 'CHECK ((((length("environmentId") >= 1) AND (length("environmentId") <= 200)) AND ((length("recoveryEpoch") >= 1) AND (length("recoveryEpoch") <= 200))))';
    const flat = 'CHECK (((length("environmentId") >= 1) AND (length("environmentId") <= 200) AND ((length("recoveryEpoch") >= 1) AND (length("recoveryEpoch") <= 200))))';
    expect(canonicalCheck(name, nested)).toBe(flat);
    expect(canonicalCheck('Other.constraint', nested)).toBe(nested);
    for (const changed of [nested.replace(' AND ', ' OR '), nested.replace('200', '201'), nested.replace('>= 1', '>= 0'), nested.replace('recoveryEpoch', 'other')]) {
      expect(canonicalCheck(name, changed)).toBe(changed);
    }
  });
  it('allows only the public schema override', () => {
    vi.stubEnv('TEST_DATABASE_URL', raw + '?schema=public');
    vi.stubEnv('RESTORE_CONTAINER', 'titchybook-restore-pg17'); vi.stubEnv('RESTORE_MAJOR', '17');
    expect(restoreTarget(raw + '?schema=public').base).toBe('app_test');
  });
});
describe('critical restore case reporting', () => {
  const races = 'scratch-only committed acceptance races and retained sold editions';
  const production = 'scratch-only committed acceptance production recovery replacement and physical release';
  const restored = 'scratch-only restored production recovery replacement and physical release guards';
  function vitestReport(entries: Array<[string, string]>) {
    const assertionResults = entries.map(([title, status]) => ({ ancestorTitles: [], fullName: title, title, status, failureMessages: [] }));
    return { numTotalTests: assertionResults.length, numPassedTests: assertionResults.filter(a => a.status === 'passed').length,
      numFailedTests: assertionResults.filter(a => a.status === 'failed').length,
      numPendingTests: assertionResults.filter(a => a.status !== 'passed' && a.status !== 'failed').length,
      testResults: [{ assertionResults }] };
  }
  it('identifies executed versus skipped critical cases instead of trusting a zero exit code', () => {
    const summary = summarizeCriticalCases(vitestReport([[races, 'passed'], [production, 'passed'],
      [restored, 'skipped'], ['ordinary committed acceptance', 'passed']]), [races, production]);
    expect(summary.counts).toEqual({ total: 3, executed: 2, skipped: 1, failed: 0 });
    expect(summary.executed).toEqual([races, production]);
    expect(summary.skipped).toEqual([restored]);
    expect(summary.run).toEqual({ total: 4, passed: 3, failed: 0, pending: 1 });
  });
  it('fails closed when a required critical case was skipped rather than executed', () => {
    expect(() => summarizeCriticalCases(vitestReport([[races, 'passed'], [production, 'skipped']]), [races, production]))
      .toThrow(/did not execute/);
  });
  it('fails closed when a critical case failed', () => {
    expect(() => summarizeCriticalCases(vitestReport([[races, 'failed']]), [races])).toThrow(/failed/);
  });
  it('fails closed when a renamed critical case no longer matches the lane filter', () => {
    expect(() => summarizeCriticalCases(vitestReport([['committed acceptance races and retained sold editions', 'passed']]), [races]))
      .toThrow(/did not execute/);
  });
  const malformed: Array<[string, unknown]> = [
    ['a non-object report', 'not json'],
    ['a null report', null],
    ['a missing testResults', { numTotalTests: 1, numPassedTests: 1, numFailedTests: 0, numPendingTests: 0 }],
    ['missing run counts', { testResults: [{ assertionResults: [] }] }],
    ['a malformed assertion', { numTotalTests: 1, numPassedTests: 1, numFailedTests: 0, numPendingTests: 0,
      testResults: [{ assertionResults: [{ fullName: 1, status: 'passed' }] }] }],
    ['an unrecognized critical status', vitestReport([[races, 'unknown']])],
  ];
  for (const [label, report] of malformed) {
    it(`refuses ${label} rather than assuming a critical case ran`, () => {
      expect(() => summarizeCriticalCases(report, [races])).toThrow();
    });
  }
});
