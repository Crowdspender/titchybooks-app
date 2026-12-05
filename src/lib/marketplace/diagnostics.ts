import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';

/**
 * Redacted, correlation-rich diagnostics for marketplace operations.
 *
 * Two rules govern everything here:
 *
 * 1. Nothing emitted may contain a secret or personal data. Redaction is applied
 *    to keys and to value shapes, so a caller cannot leak a token by naming the
 *    field something unexpected.
 * 2. Every line carries a correlation id, so one customer-visible failure can be
 *    followed across attempts, webhooks, reconciliation, refunds, entitlements,
 *    payouts and notifications without exposing the customer.
 *
 * Callers pass identifiers and counts, never request bodies or provider
 * payloads.
 */

export type DiagnosticSeverity = 'info' | 'warn' | 'error';

/**
 * Roles, not individuals. Binding a role to a named person is an operator
 * decision recorded in the runbook, never invented here.
 */
export type ResponderRole =
  | 'commerce-oncall'
  | 'finance-review'
  | 'platform-oncall'
  | 'storage-oncall';

export const CORRELATION_HEADER = 'x-correlation-id';
export const REDACTED = '[redacted]';

const CORRELATION_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;
const MAX_DEPTH = 6;
const MAX_ARRAY = 50;
const MAX_KEYS = 50;
const MAX_STRING = 512;
const MAX_STACK_FRAMES = 3;

/** Matched against the key with all non-alphanumerics removed. */
const SENSITIVE_KEY_PARTS = [
  'authorization', 'cookie', 'password', 'passwd', 'secret', 'token', 'apikey',
  'signature', 'privatekey', 'credential', 'cardnumber', 'cvc', 'cvv', 'iban',
  'sortcode', 'accountnumber', 'email', 'phone', 'telephone', 'mobile', 'postcode',
  'postalcode', 'zipcode', 'address', 'street', 'fullname', 'firstname', 'lastname',
  'recipientname', 'authorname', 'customername', 'buyername', 'dateofbirth', 'dob',
  'ipaddress', 'sessionid',
];

/** Short keys that are only sensitive as an exact match. */
const SENSITIVE_EXACT_KEYS = new Set(['ip', 'pan', 'ssn', 'nino']);

// Order matters: structural redactions run before the looser shapes, so a URL
// credential or a query value cannot be half-matched by the email pattern.
const VALUE_PATTERNS: Array<[RegExp, string]> = [
  [/(https?:\/\/)[^/\s@]*@/g, '$1[redacted]@'],
  [/([?&][^=&\s]+)=([^&\s]+)/g, '$1=[redacted]'],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]'],
  [/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, '[redacted-jwt]'],
  // The tail includes underscores so `sk_live_...` and `whsec_...` match.
  [/\b(?:sk|rk|whsec)_[A-Za-z0-9_]{6,}/g, '[redacted-key]'],
  [/[\w.+-]+@[\w-]+\.[\w.-]+/g, '[redacted-email]'],
  // 15-19 digits is the card-number range. 13 digits is deliberately excluded
  // so epoch-millisecond timestamps stay readable.
  [/\b(?:\d[ -]?){15,19}\b/g, '[redacted-number]'],
];

function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, '');
}

export function isSensitiveKey(key: string): boolean {
  const normalized = normalizeKey(key);
  if (SENSITIVE_EXACT_KEYS.has(normalized)) return true;
  return SENSITIVE_KEY_PARTS.some(part => normalized.includes(part));
}

export function redactString(value: string): string {
  let output = value;
  for (const [pattern, replacement] of VALUE_PATTERNS) output = output.replace(pattern, replacement);
  return output.length > MAX_STRING ? `${output.slice(0, MAX_STRING)}…[truncated]` : output;
}

/** Only genuine `at …` call frames. Some libraries (Zod, for one) put a dump of
 * the rejected input on `stack`, and that dump can contain customer values. */
const STACK_FRAME = /^\s*at\s/;

function redactError(error: Error): Record<string, unknown> {
  const frames = typeof error.stack === 'string'
    ? error.stack.split('\n').filter(line => STACK_FRAME.test(line)).slice(0, MAX_STACK_FRAMES)
      .map(line => redactString(line.trim()))
    : [];
  return {
    errorName: error.name,
    // The free-text message is deliberately omitted. It is unbounded and can
    // embed a storage key, a customer email, a token or a card fragment that no
    // pattern can reliably recognise. The name, the frames and the correlation
    // id identify the failure without reproducing its contents.
    ...(frames.length ? { errorFrames: frames } : {}),
  };
}

/**
 * Deeply redacts an arbitrary value into plain JSON-safe data. Unknown shapes
 * are reduced rather than passed through, so a future caller cannot widen the
 * emitted surface by accident.
 */
export function redact(value: unknown, seen = new WeakSet<object>(), depth = 0): unknown {
  if (value === null || value === undefined) return value ?? null;
  if (typeof value === 'string') return redactString(value);
  if (typeof value === 'number') return Number.isFinite(value) ? value : String(value);
  if (typeof value === 'boolean') return value;
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'function' || typeof value === 'symbol') return '[unsupported]';
  if (value instanceof Date) return value.toISOString();
  if (value instanceof Error) return redactError(value);
  if (depth >= MAX_DEPTH) return '[truncated-depth]';
  if (typeof value === 'object') {
    if (seen.has(value)) return '[circular]';
    seen.add(value);
    try {
      if (Array.isArray(value)) {
        const items = value.slice(0, MAX_ARRAY).map(item => redact(item, seen, depth + 1));
        return value.length > MAX_ARRAY ? [...items, `[+${value.length - MAX_ARRAY} more]`] : items;
      }
      const entries = Object.entries(value as Record<string, unknown>);
      const output: Record<string, unknown> = {};
      for (const [key, item] of entries.slice(0, MAX_KEYS)) {
        output[key] = isSensitiveKey(key) ? REDACTED : redact(item, seen, depth + 1);
      }
      if (entries.length > MAX_KEYS) output['[truncatedKeys]'] = entries.length - MAX_KEYS;
      return output;
    } finally {
      seen.delete(value);
    }
  }
  return '[unsupported]';
}

/** A bounded, header-safe correlation id; a caller-supplied value is validated. */
export function normalizeCorrelationId(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return CORRELATION_PATTERN.test(trimmed) ? trimmed : null;
}

export function newCorrelationId(): string {
  return randomUUID();
}

const correlationScope = new AsyncLocalStorage<string>();

/**
 * One correlation id for a whole request or operation, so a single failure can
 * be followed across attempts, webhooks, reconciliation, refunds, entitlements,
 * payouts and notifications without threading a parameter through every call.
 * Anything emitted inside `operation` inherits the id unless it passes its own.
 */
export function runWithCorrelation<T>(correlationId: string | null | undefined, operation: () => T): T {
  return correlationScope.run(normalizeCorrelationId(correlationId) ?? newCorrelationId(), operation);
}

/** The id in scope, or null outside any correlated operation. */
export function currentCorrelationId(): string | null {
  return correlationScope.getStore() ?? null;
}

/**
 * Prefer an inbound correlation id so a failure can be tied to the caller's
 * trace. An unsafe value is replaced rather than trusted into the log stream.
 */
export function correlationIdFromRequest(request: Request | null | undefined): string {
  const inbound = request?.headers.get(CORRELATION_HEADER);
  return normalizeCorrelationId(inbound) ?? newCorrelationId();
}

export interface DiagnosticInput {
  event: string;
  severity?: DiagnosticSeverity;
  correlationId?: string;
  responder?: ResponderRole;
  /** Documented recovery step; the runbook holds the full procedure. */
  recovery?: string;
  context?: Record<string, unknown>;
}

export interface DiagnosticRecord {
  event: string;
  severity: DiagnosticSeverity;
  correlationId: string;
  at: string;
  responder?: ResponderRole;
  recovery?: string;
  context?: Record<string, unknown>;
}

/** Builds the emitted record so tests can assert redaction without capturing stdout. */
export function buildDiagnostic(input: DiagnosticInput, now = new Date()): DiagnosticRecord {
  const record: DiagnosticRecord = {
    event: input.event,
    severity: input.severity ?? 'error',
    correlationId: normalizeCorrelationId(input.correlationId) ?? currentCorrelationId() ?? newCorrelationId(),
    at: now.toISOString(),
  };
  if (input.responder) record.responder = input.responder;
  if (input.recovery) record.recovery = input.recovery;
  if (input.context) record.context = redact(input.context) as Record<string, unknown>;
  return record;
}

/** Observability must never take a request down: emission cannot throw. */
export function marketplaceDiagnostic(input: DiagnosticInput): DiagnosticRecord {
  const record = buildDiagnostic(input);
  try {
    const line = JSON.stringify(record);
    if (record.severity === 'error') console.error(line);
    else if (record.severity === 'warn') console.warn(line);
    else console.info(line);
  } catch {
    // A serialization failure must not replace the original failure.
  }
  return record;
}
