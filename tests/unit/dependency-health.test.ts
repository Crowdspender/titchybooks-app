import { describe, expect, it } from 'vitest';
import { assessDependencies, configurationCheck, type DependencyCheck } from '@/lib/dependency-health';

const up = (name: string): DependencyCheck => ({ name, status: 'up', detail: 'ok' });
const base = () => ({
  checkedAt: '2026-12-04T00:00:00.000Z',
  database: up('database'),
  queues: up('queues'),
  configuration: [],
  conditions: [],
  unavailable: [],
});

describe('dependency reachability verdict', () => {
  it('is ready only when every required dependency is reachable', () => {
    expect(assessDependencies(base())).toMatchObject({ ready: true, status: 'ok' });
  });

  it('reports an unreachable database as an error, not a degraded instance', () => {
    const report = assessDependencies({ ...base(), database: { name: 'database', status: 'down', detail: 'x' } });
    expect(report).toMatchObject({ ready: false, status: 'error' });
  });

  it('never lets an unobservable required dependency read as healthy', () => {
    // The whole point of the probe: an unreadable signal must not be able to
    // manufacture a green response.
    const report = assessDependencies({ ...base(), queues: { name: 'queues', status: 'unavailable', detail: 'x' } });
    expect(report.ready).toBe(false);
    expect(report.status).toBe('degraded');
  });

  it('treats a stalled queue as degraded and not ready', () => {
    const report = assessDependencies({ ...base(), queues: { name: 'queues', status: 'degraded', detail: 'x' } });
    expect(report).toMatchObject({ ready: false, status: 'degraded' });
  });

  it('does not fail readiness on business conditions or configuration gaps', () => {
    // A firing alert, a dead-lettered notification or an unconfigured threshold
    // is an operational condition, not an instance fault. Folding it into the
    // HTTP status would make the probe flap and train operators to ignore it.
    const report = assessDependencies({
      ...base(),
      configuration: [{ name: 'storage-configuration', status: 'unconfigured', detail: 'x' }],
      conditions: [{ name: 'commerce-alerts', status: 'degraded', detail: 'Firing: refund-backlog.' }],
    });
    expect(report).toMatchObject({ ready: true, status: 'ok' });
    expect(report.checks.map(check => check.name)).toEqual(
      ['database', 'queues', 'storage-configuration', 'commerce-alerts'],
    );
  });

  it('carries the unobservable reasons through so the gap is actionable', () => {
    const report = assessDependencies({
      ...base(),
      unavailable: [{ name: 'alert:stale-backup', reason: 'No authorized bucket access.' }],
    });
    expect(report.unavailable).toEqual([{ name: 'alert:stale-backup', reason: 'No authorized bucket access.' }]);
  });
});

describe('presence-only configuration checks', () => {
  it('reports up when every required variable is present', () => {
    expect(configurationCheck('storage', { A: 'x', B: 'y' }, ['A', 'B'], 'missing')).toMatchObject({ status: 'up' });
  });

  it('names the unset variables without ever disclosing a value', () => {
    const check = configurationCheck('storage', { A: 'super-secret-value', B: '' }, ['A', 'B'], 'missing');
    expect(check).toMatchObject({ status: 'degraded', detail: 'Unset: B' });
    expect(JSON.stringify(check)).not.toContain('super-secret-value');
  });

  it('distinguishes wholly absent configuration from partial configuration', () => {
    expect(configurationCheck('storage', {}, ['A', 'B'], 'Object storage is not configured.'))
      .toMatchObject({ status: 'unconfigured', detail: 'Object storage is not configured.' });
  });

  it('treats a whitespace-only value as unset', () => {
    expect(configurationCheck('mail', { A: '   ' }, ['A'], 'missing')).toMatchObject({ status: 'unconfigured' });
  });
});
