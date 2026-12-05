import { marketplaceDiagnostic, type ResponderRole } from './diagnostics';

/**
 * Marketplace alert conditions.
 *
 * Thresholds are operator-owned. Every condition here names the environment
 * variables that carry the approved window and count; when they are unset the
 * evaluation reports `unconfigured` instead of inventing a number, so an
 * unapproved threshold can never silently pass or silently fire.
 *
 * Responders are roles. Binding a role to a named person is an operator
 * decision recorded in the runbook.
 */

export type AlertId =
  | 'stale-payment-attempt'
  | 'unknown-payment-attempt'
  | 'settlement-exception'
  | 'refund-backlog'
  | 'expiry-backlog'
  | 'failed-download'
  | 'uncertain-payout'
  | 'stale-backup'
  | 'queue-heartbeat';

export interface AlertDefinition {
  id: AlertId;
  responder: ResponderRole;
  summary: string;
  /** First recovery step. The runbook holds the full procedure. */
  recovery: string;
  countEnv: string;
  windowEnv: string;
}

export const ALERT_DEFINITIONS: Record<AlertId, AlertDefinition> = {
  'stale-payment-attempt': {
    id: 'stale-payment-attempt',
    responder: 'commerce-oncall',
    summary: 'A payment attempt has stayed unresolved past the approved window.',
    recovery: 'Run canonical reconciliation for the order. Never create a replacement Checkout session to clear a stale attempt.',
    countEnv: 'ALERT_STALE_ATTEMPT_COUNT',
    windowEnv: 'ALERT_STALE_ATTEMPT_WINDOW_MS',
  },
  'unknown-payment-attempt': {
    id: 'unknown-payment-attempt',
    responder: 'commerce-oncall',
    summary: 'A provider reference does not match any canonical attempt.',
    recovery: 'Leave the attempt in REVIEW. An event is a wake-up hint, not a payment balance; confirm provider account and mode before acting.',
    countEnv: 'ALERT_UNKNOWN_ATTEMPT_COUNT',
    windowEnv: 'ALERT_UNKNOWN_ATTEMPT_WINDOW_MS',
  },
  'settlement-exception': {
    id: 'settlement-exception',
    responder: 'commerce-oncall',
    summary: 'Canonical settlement conflicted with a changed order revision.',
    recovery: 'Re-read canonical state and reconcile again. A settlement conflict means facts moved; it is not a retryable write failure.',
    countEnv: 'ALERT_SETTLEMENT_EXCEPTION_COUNT',
    windowEnv: 'ALERT_SETTLEMENT_EXCEPTION_WINDOW_MS',
  },
  'refund-backlog': {
    id: 'refund-backlog',
    responder: 'finance-review',
    summary: 'Refund reconciliation is holding beyond the approved window.',
    recovery: 'Reconcile the external refund. A failed fetch keeps the durable hold by design; do not release it to clear the backlog.',
    countEnv: 'ALERT_REFUND_BACKLOG_COUNT',
    windowEnv: 'ALERT_REFUND_BACKLOG_WINDOW_MS',
  },
  'expiry-backlog': {
    id: 'expiry-backlog',
    responder: 'commerce-oncall',
    summary: 'Expired checkout sessions have not been reclaimed.',
    recovery: 'Run the checkout shutdown expiry lane. Attempts are never deleted to clear a backlog.',
    countEnv: 'ALERT_EXPIRY_BACKLOG_COUNT',
    windowEnv: 'ALERT_EXPIRY_BACKLOG_WINDOW_MS',
  },
  'failed-download': {
    id: 'failed-download',
    responder: 'storage-oncall',
    summary: 'A customer download of a retained object failed.',
    recovery: 'Verify the retained object bytes and version id before concluding anything is wrong with the edition. An AI generation outage does not make an already-qualified stored PDF unsellable: qualification is sealed and its retained bytes do not depend on the AI queue.',
    countEnv: 'ALERT_FAILED_DOWNLOAD_COUNT',
    windowEnv: 'ALERT_FAILED_DOWNLOAD_WINDOW_MS',
  },
  'uncertain-payout': {
    id: 'uncertain-payout',
    responder: 'finance-review',
    summary: 'A payout outcome is unresolved.',
    recovery: 'Inspect the payout resolution and commission release holds. Do not release an unresolved payout to clear the queue.',
    countEnv: 'ALERT_UNCERTAIN_PAYOUT_COUNT',
    windowEnv: 'ALERT_UNCERTAIN_PAYOUT_WINDOW_MS',
  },
  'stale-backup': {
    id: 'stale-backup',
    responder: 'platform-oncall',
    summary: 'The newest database backup is older than the approved window.',
    recovery: 'Re-run the backup workflow, then prove restorability. A readable archive listing is not a restore.',
    countEnv: 'ALERT_STALE_BACKUP_COUNT',
    windowEnv: 'ALERT_STALE_BACKUP_WINDOW_MS',
  },
  'queue-heartbeat': {
    id: 'queue-heartbeat',
    responder: 'platform-oncall',
    summary: 'A background queue drain is stale, backed up, or errored.',
    recovery: 'Read /api/queue/health reasons. The application-triggered wake is primary and the scheduled drain workflow is the backup; a stale heartbeat is not proof the queue cannot drain.',
    countEnv: 'ALERT_QUEUE_HEARTBEAT_COUNT',
    windowEnv: 'ALERT_QUEUE_HEARTBEAT_WINDOW_MS',
  },
};

export const ALERT_IDS = Object.keys(ALERT_DEFINITIONS) as AlertId[];

export interface AlertThreshold {
  /** Matching rows at or above this count fire the alert. */
  count: number;
  /** A single matching row older than this fires the alert. */
  windowMs: number;
}

export interface AlertObservation {
  count: number;
  oldestAgeMs: number | null;
}

export type AlertStatus = 'ok' | 'firing' | 'unconfigured' | 'unavailable';

export interface AlertEvaluation {
  id: AlertId;
  status: AlertStatus;
  responder: ResponderRole;
  summary: string;
  recovery: string;
  threshold: AlertThreshold | null;
  observed: AlertObservation;
  /** Present only when the condition could not be observed from real evidence. */
  unavailableReason?: string;
}

function readPositiveInt(env: Record<string, string | undefined>, name: string): number | null {
  const raw = env[name]?.trim();
  if (raw === undefined || raw === '') return null;
  // A present but malformed value is a configuration error, not an absent one:
  // failing fast prevents a silently disabled or silently firing alert.
  if (!/^\d{1,12}$/.test(raw) || Number(raw) < 1) {
    throw new Error(`${name} must be a positive whole number`);
  }
  return Number(raw);
}

/** Null means the operator has not approved a threshold for this condition. */
export function alertThreshold(
  id: AlertId,
  env: Record<string, string | undefined> = process.env,
): AlertThreshold | null {
  const definition = ALERT_DEFINITIONS[id];
  const count = readPositiveInt(env, definition.countEnv);
  const windowMs = readPositiveInt(env, definition.windowEnv);
  if (count === null || windowMs === null) return null;
  return { count, windowMs };
}

/** Pure policy: no database or provider access, so alerting is unit-testable. */
export function evaluateAlert(
  id: AlertId,
  observed: AlertObservation,
  threshold: AlertThreshold | null,
): AlertEvaluation {
  const definition = ALERT_DEFINITIONS[id];
  const base = {
    id,
    responder: definition.responder,
    summary: definition.summary,
    recovery: definition.recovery,
    threshold,
    observed,
  };
  if (!threshold) return { ...base, status: 'unconfigured' };
  const overCount = observed.count >= threshold.count;
  const overAge = observed.oldestAgeMs !== null && observed.oldestAgeMs > threshold.windowMs;
  return { ...base, status: overCount || overAge ? 'firing' : 'ok' };
}

/**
 * A condition that cannot be observed from the evidence actually available.
 * Reporting this is deliberate: an unobservable condition must never read as
 * `ok`, and inventing a proxy observation would be a fabricated signal.
 */
export function unavailableAlert(
  id: AlertId,
  reason: string,
  env: Record<string, string | undefined> = process.env,
): AlertEvaluation {
  const definition = ALERT_DEFINITIONS[id];
  return {
    id,
    status: 'unavailable',
    responder: definition.responder,
    summary: definition.summary,
    recovery: definition.recovery,
    threshold: alertThreshold(id, env),
    observed: { count: 0, oldestAgeMs: null },
    unavailableReason: reason,
  };
}

/** Emits the evaluation as a redacted diagnostic. Never throws. */
export function emitAlert(evaluation: AlertEvaluation, correlationId?: string): void {
  marketplaceDiagnostic({
    event: `marketplace-alert-${evaluation.id}`,
    severity: evaluation.status === 'ok' ? 'info' : 'warn',
    correlationId,
    responder: evaluation.responder,
    recovery: evaluation.recovery,
    context: {
      status: evaluation.status,
      summary: evaluation.summary,
      observedCount: evaluation.observed.count,
      observedOldestAgeMs: evaluation.observed.oldestAgeMs,
      ...(evaluation.threshold
        ? { thresholdCount: evaluation.threshold.count, thresholdWindowMs: evaluation.threshold.windowMs }
        : { threshold: 'not-approved' }),
    },
  });
}
