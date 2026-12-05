/**
 * Dependency readiness for operators and external monitors.
 *
 * Why this exists: the public probe at /api/health answers only "can this
 * instance reach its database". That is a liveness signal, and it is not
 * enough to conclude the application is serving correctly — an instance can
 * answer 200 while the marketplace surface is unavailable, a queue drain has
 * stalled, or the notification outbox is dead-lettering. A 200 that hides a
 * degraded application is worse than no probe, because it manufactures
 * confidence.
 *
 * This module therefore separates two questions that must never be conflated:
 *
 *   reachability - can the instance reach the dependencies it needs right now?
 *   authority    - is the marketplace allowed to sell?
 *
 * It answers only the first. Nothing here is a trust input: it reads no
 * readiness evidence, evaluates no signature, and cannot grant, revoke or
 * substitute for launch authority. `MARKETPLACE_BUILD_CAPABILITIES` and the
 * custody adapter remain the only sources of sales authority.
 *
 * The assessment is pure so the verdict is unit-testable without a database,
 * a provider, or an environment.
 */

export type DependencyStatus = 'up' | 'degraded' | 'down' | 'unconfigured' | 'unavailable';

export interface DependencyCheck {
  name: string;
  status: DependencyStatus;
  /** Operator-facing, never a secret, never a connection string, never PII. */
  detail: string;
}

export interface DependencyReport {
  /** True only when every dependency the instance needs is reachable. */
  ready: boolean;
  status: 'ok' | 'degraded' | 'error';
  checkedAt: string;
  checks: DependencyCheck[];
  /** Conditions that were not observable from this instance, with the reason. */
  unavailable: Array<{ name: string; reason: string }>;
}

/**
 * Reachability verdict. A dependency that cannot be observed is reported
 * `unavailable` rather than `up`: an unreadable signal must never be able to
 * make the instance look healthy.
 *
 * `ready` deliberately does not depend on business conditions. A firing
 * commerce alert, a dead-lettered notification or an unconfigured threshold is
 * an operational condition an operator must act on; it is not an instance
 * fault, and folding it into the HTTP status would make the probe flap and
 * train operators to ignore it.
 */
export function assessDependencies(input: {
  checkedAt: string;
  database: DependencyCheck;
  queues: DependencyCheck;
  /** Informational: shape-only configuration, never provider verification. */
  configuration: DependencyCheck[];
  /** Informational: business conditions, never a reachability failure. */
  conditions: DependencyCheck[];
  unavailable: Array<{ name: string; reason: string }>;
}): DependencyReport {
  const required = [input.database, input.queues];
  const down = required.filter(check => check.status === 'down');
  const unreachable = required.filter(check => check.status === 'unavailable');
  const degraded = required.filter(check => check.status === 'degraded');
  const checks = [...required, ...input.configuration, ...input.conditions];

  let status: DependencyReport['status'] = 'ok';
  if (down.length) status = 'error';
  else if (degraded.length || unreachable.length) status = 'degraded';

  return {
    // `unavailable` on a required dependency blocks readiness: the instance
    // cannot prove it is serving, so it must not claim that it is.
    ready: down.length === 0 && unreachable.length === 0 && degraded.length === 0,
    status,
    checkedAt: input.checkedAt,
    checks,
    unavailable: input.unavailable,
  };
}

/**
 * Presence-only configuration check. Reports which variable names are set,
 * never their values: a monitor must not become a secret-disclosure channel.
 */
export function configurationCheck(
  name: string,
  env: Record<string, string | undefined>,
  required: readonly string[],
  missingDetail: string,
): DependencyCheck {
  const missing = required.filter(key => !env[key]?.trim());
  if (missing.length === required.length) {
    return { name, status: 'unconfigured', detail: missingDetail };
  }
  if (missing.length) {
    return { name, status: 'degraded', detail: `Unset: ${missing.join(', ')}` };
  }
  return { name, status: 'up', detail: 'All required variables are present.' };
}
