import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildDiagnostic,
  CORRELATION_HEADER,
  correlationIdFromRequest,
  currentCorrelationId,
  isSensitiveKey,
  marketplaceDiagnostic,
  normalizeCorrelationId,
  redact,
  redactString,
  REDACTED,
  runWithCorrelation,
} from '@/lib/marketplace/diagnostics';
import {
  ALERT_DEFINITIONS,
  ALERT_IDS,
  alertThreshold,
  emitAlert,
  evaluateAlert,
  unavailableAlert,
  type AlertObservation,
} from '@/lib/marketplace/alerts';

afterEach(() => vi.restoreAllMocks());

describe('secret and personal-data redaction by key', () => {
  it.each([
    'authorization', 'Authorization', 'cookie', 'set-cookie', 'password', 'clientSecret',
    'client_secret', 'accessToken', 'refreshToken', 'idToken', 'apiKey', 'api_key',
    'stripeSignature', 'privateKey', 'credentials', 'cardNumber', 'card_number', 'cvc',
    'cvv', 'iban', 'sortCode', 'accountNumber', 'email', 'emailAddress', 'billingEmail',
    'phone', 'phoneNumber', 'postcode', 'postalCode', 'zipCode', 'address', 'streetAddress',
    'fullName', 'firstName', 'lastName', 'recipientName', 'authorName', 'customerName',
    'dateOfBirth', 'dob', 'ipAddress', 'sessionId', 'ip', 'pan', 'ssn',
  ])('redacts %s wherever it appears', key => {
    expect(isSensitiveKey(key), key).toBe(true);
    expect(redact({ [key]: 'sensitive-value' })).toEqual({ [key]: REDACTED });
  });

  it.each([
    'orderId', 'attemptId', 'versionId', 'listingId', 'correlationId', 'status', 'count',
    'oldestAgeMs', 'thresholdCount', 'thresholdWindowMs', 'event', 'severity', 'errorName',
    'storageVersionId', 'sha256', 'currency', 'amountMinor', 'sequence', 'operation',
  ])('keeps the non-sensitive identifier %s so a failure stays correlatable', key => {
    expect(isSensitiveKey(key), key).toBe(false);
    expect(redact({ [key]: 'value' })).toEqual({ [key]: 'value' });
  });

  it('redacts nested and array-held secrets', () => {
    const redacted = redact({ outer: { inner: [{ password: 'hunter2' }, { orderId: 'o1' }] } });
    expect(redacted).toEqual({ outer: { inner: [{ password: REDACTED }, { orderId: 'o1' }] } });
  });
});

describe('secret and personal-data redaction by value shape', () => {
  it.each([
    ['an email address', 'contact buyer@example.invalid now', '[redacted-email]'],
    ['a bearer token', 'sent Bearer abc.def-ghi_jkl', 'Bearer [redacted]'],
    ['a JWT', 'token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2ln', '[redacted-jwt]'],
    ['a Stripe secret key', 'key sk_live_abcdef123456', '[redacted-key]'],
    ['a webhook signing secret', 'whsec_abcdef123456', '[redacted-key]'],
    ['a card number', 'card 4111 1111 1111 1111 charged', '[redacted-number]'],
    ['URL credentials', 'https://user:pass@example.test/path', '[redacted]@'],
  ])('redacts %s inside a free-text string', (_label, input, marker) => {
    const output = redactString(input);
    expect(output).toContain(marker);
    expect(output).not.toMatch(/buyer@example\.invalid|abc\.def-ghi_jkl|sk_live_abcdef123456|whsec_abcdef123456|4111 1111 1111 1111|user:pass/);
  });

  it('redacts query-string values but keeps the parameter names', () => {
    expect(redactString('https://example.test/cb?session=abc123&token=zzz')).toBe('https://example.test/cb?session=[redacted]&token=[redacted]');
  });

  it('keeps a 13-digit epoch-millisecond timestamp readable', () => {
    expect(redactString('observedAt 1733400000000')).toBe('observedAt 1733400000000');
  });

  it('keeps provider correlation identifiers that are not secrets', () => {
    for (const id of ['cs_test_abc123', 'pi_test_abc123', 'evt_test_abc123', 're_test_abc123', 'dp_test_abc123']) {
      expect(redactString(id), id).toBe(id);
    }
  });
});

describe('bounded, non-throwing redaction', () => {
  it('omits an error message and keeps its name and frames', () => {
    const error = new TypeError('private-master-key buyer@example.invalid');
    const redacted = redact({ failure: error }) as { failure: Record<string, unknown> };
    expect(redacted.failure.errorName).toBe('TypeError');
    expect(redacted.failure.errorMessage).toBeUndefined();
    expect(JSON.stringify(redacted)).not.toContain('private-master-key');
    expect(JSON.stringify(redacted)).not.toContain('buyer@example.invalid');
    expect(Array.isArray(redacted.failure.errorFrames)).toBe(true);
  });

  it('keeps only real call frames when a library puts rejected input on the stack', () => {
    // Zod serializes its issues onto `stack`; that dump can echo customer values.
    const zodLike = new Error('Invalid input');
    zodLike.name = 'ZodError';
    zodLike.stack = [
      'ZodError: [',
      '  {',
      '    "code": "invalid_string",',
      '    "received": "buyer@example.invalid",',
      '    "path": ["email"]',
      '  }',
      ']',
      '    at parse (C:/app/src/lib/marketplace/basket.ts:25:13)',
    ].join('\n');
    const serialized = JSON.stringify(redact({ failure: zodLike }));
    expect(serialized).not.toContain('buyer@example.invalid');
    expect(serialized).not.toContain('invalid_string');
    expect(serialized).toContain('at parse');
  });

  it('replaces a circular reference instead of throwing', () => {
    const value: Record<string, unknown> = { orderId: 'o1' };
    value.self = value;
    expect(redact(value)).toEqual({ orderId: 'o1', self: '[circular]' });
  });

  it('bounds depth, arrays, keys and strings', () => {
    let deep: unknown = 'leaf';
    for (let index = 0; index < 12; index++) deep = { next: deep };
    expect(JSON.stringify(redact(deep))).toContain('[truncated-depth]');

    expect(redact(Array.from({ length: 80 }, (_, index) => index))).toHaveLength(51);
    expect((redact(Array.from({ length: 80 }, (_, index) => index)) as unknown[]).at(-1)).toBe('[+30 more]');

    const wide = Object.fromEntries(Array.from({ length: 80 }, (_, index) => [`k${index}`, index]));
    expect(Object.keys(redact(wide) as object)).toHaveLength(51);

    const long = redactString('x'.repeat(900));
    expect(long.length).toBeLessThan(600);
    expect(long.endsWith('…[truncated]')).toBe(true);
  });

  it('reduces unsupported values rather than passing them through', () => {
    expect(redact({ fn: () => undefined, sym: Symbol('s') })).toEqual({ fn: '[unsupported]', sym: '[unsupported]' });
    expect(redact({ big: BigInt(10), when: new Date(0), nan: Number.NaN })).toEqual({
      big: '10', when: '1970-01-01T00:00:00.000Z', nan: 'NaN',
    });
  });
});

describe('correlation', () => {
  it('honours a safe inbound correlation id', () => {
    const request = new Request('http://localhost/x', { headers: { [CORRELATION_HEADER]: 'trace-abc.123:x' } });
    expect(correlationIdFromRequest(request)).toBe('trace-abc.123:x');
  });

  it.each(['', '  ', 'has space', 'a'.repeat(129), '<script>', 'semi;colon', 'slash/'])
    ('replaces the unsafe inbound id %j rather than trusting it into the log stream', value => {
      expect(normalizeCorrelationId(value)).toBeNull();
      const request = new Request('http://localhost/x', { headers: { [CORRELATION_HEADER]: value } });
      expect(correlationIdFromRequest(request)).toMatch(/^[A-Za-z0-9._:-]{1,128}$/);
    });

  it('rejects a control-character id before it can reach a header or a log line', () => {
    expect(normalizeCorrelationId('new\nline')).toBeNull();
    expect(normalizeCorrelationId('tab\tseparated')).toBeNull();
  });

  it('mints an id when there is no request at all', () => {
    expect(correlationIdFromRequest(undefined)).toMatch(/^[A-Za-z0-9._:-]{1,128}$/);
    expect(correlationIdFromRequest(null)).toMatch(/^[A-Za-z0-9._:-]{1,128}$/);
  });

  it('gives two independent failures distinct ids', () => {
    expect(correlationIdFromRequest(undefined)).not.toBe(correlationIdFromRequest(undefined));
  });
});

describe('diagnostic records', () => {
  it('carries event, severity, correlation, responder, recovery and redacted context', () => {
    const record = buildDiagnostic({
      event: 'marketplace-request-failed',
      severity: 'warn',
      correlationId: 'trace-1',
      responder: 'commerce-oncall',
      recovery: 'Reconcile.',
      context: { orderId: 'o1', authorization: 'Bearer secret', failure: new Error('boom') },
    }, new Date(0));
    expect(record).toMatchObject({
      event: 'marketplace-request-failed', severity: 'warn', correlationId: 'trace-1',
      responder: 'commerce-oncall', recovery: 'Reconcile.', at: '1970-01-01T00:00:00.000Z',
    });
    expect(record.context).toMatchObject({ orderId: 'o1', authorization: REDACTED });
  });

  it('defaults to error severity and a fresh correlation id', () => {
    const record = buildDiagnostic({ event: 'x' });
    expect(record.severity).toBe('error');
    expect(record.correlationId).toMatch(/^[A-Za-z0-9._:-]{1,128}$/);
    expect(record.context).toBeUndefined();
  });

  it('emits on the channel matching its severity and never throws', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    marketplaceDiagnostic({ event: 'e', severity: 'error' });
    marketplaceDiagnostic({ event: 'w', severity: 'warn' });
    marketplaceDiagnostic({ event: 'i', severity: 'info' });
    expect(error).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(info).toHaveBeenCalledTimes(1);
    expect(() => marketplaceDiagnostic({ event: 'x', context: { bad: BigInt(1) } })).not.toThrow();
  });
});

describe('alert thresholds stay operator-owned', () => {
  it('reports unconfigured rather than inventing a threshold', () => {
    for (const id of ALERT_IDS) {
      const threshold = alertThreshold(id, {});
      expect(threshold, id).toBeNull();
      const evaluation = evaluateAlert(id, { count: 9999, oldestAgeMs: 10 ** 12 }, threshold);
      expect(evaluation.status, id).toBe('unconfigured');
      // An unapproved threshold must never be reported as healthy.
      expect(evaluation.status).not.toBe('ok');
    }
  });

  it('is unconfigured when only one half of the threshold is approved', () => {
    const definition = ALERT_DEFINITIONS['stale-payment-attempt'];
    expect(alertThreshold('stale-payment-attempt', { [definition.countEnv]: '3' })).toBeNull();
    expect(alertThreshold('stale-payment-attempt', { [definition.windowEnv]: '60000' })).toBeNull();
  });

  it('reads an approved threshold from the environment', () => {
    const definition = ALERT_DEFINITIONS['refund-backlog'];
    expect(alertThreshold('refund-backlog', { [definition.countEnv]: '5', [definition.windowEnv]: '3600000' }))
      .toEqual({ count: 5, windowMs: 3600000 });
  });

  it.each(['0', '-1', '1.5', 'many', '1e3', '9'.repeat(13)])
    ('fails fast on the malformed threshold %j instead of disabling the alert silently', value => {
      const definition = ALERT_DEFINITIONS['uncertain-payout'];
      expect(() => alertThreshold('uncertain-payout', { [definition.countEnv]: value, [definition.windowEnv]: '1000' }))
        .toThrow(/positive whole number/);
    });
});

describe('alert evaluation', () => {
  const threshold = { count: 3, windowMs: 60_000 };

  it.each<[string, AlertObservation, string]>([
    ['nothing observed', { count: 0, oldestAgeMs: null }, 'ok'],
    ['below both limits', { count: 2, oldestAgeMs: 59_999 }, 'ok'],
    ['at the count limit', { count: 3, oldestAgeMs: null }, 'firing'],
    ['past the age limit', { count: 1, oldestAgeMs: 60_001 }, 'firing'],
  ])('reports %s as %s', (_label, observed, status) => {
    expect(evaluateAlert('settlement-exception', observed, threshold).status).toBe(status);
  });

  it('treats a count of zero as never firing, whatever the age field says', () => {
    expect(evaluateAlert('failed-download', { count: 0, oldestAgeMs: null }, threshold).status).toBe('ok');
  });

  it('names a responder and a recovery step for every alert', () => {
    for (const id of ALERT_IDS) {
      const evaluation = evaluateAlert(id, { count: 1, oldestAgeMs: null }, threshold);
      expect(evaluation.responder, id).toBe(ALERT_DEFINITIONS[id].responder);
      expect(evaluation.recovery.length, id).toBeGreaterThan(20);
      expect(evaluation.summary.length, id).toBeGreaterThan(10);
    }
  });

  it('covers every condition the plan requires', () => {
    for (const id of [
      'stale-payment-attempt', 'unknown-payment-attempt', 'settlement-exception', 'refund-backlog',
      'expiry-backlog', 'failed-download', 'uncertain-payout', 'stale-backup', 'queue-heartbeat',
    ] as const) {
      expect(ALERT_IDS, id).toContain(id);
    }
  });

  it('does not treat an AI generation outage as making a qualified stored PDF unsellable', () => {
    expect(ALERT_DEFINITIONS['failed-download'].recovery).toMatch(/AI generation outage does not make an already-qualified stored PDF unsellable/);
  });

  it('never turns canonical reconciliation into a blind create retry', () => {
    expect(ALERT_DEFINITIONS['stale-payment-attempt'].recovery).toMatch(/Never create a replacement Checkout session/);
    expect(ALERT_DEFINITIONS['settlement-exception'].recovery).toMatch(/not a retryable write failure/);
  });

  it('emits a redacted record carrying the responder and recovery', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const evaluation = evaluateAlert('uncertain-payout', { count: 9, oldestAgeMs: 120_000 }, threshold);
    emitAlert(evaluation, 'trace-9');
    const record = JSON.parse(String(warn.mock.calls[0][0]));
    expect(record).toMatchObject({
      event: 'marketplace-alert-uncertain-payout', severity: 'warn', correlationId: 'trace-9',
      responder: 'finance-review',
    });
    expect(record.context).toMatchObject({ status: 'firing', observedCount: 9, thresholdCount: 3, thresholdWindowMs: 60_000 });
    expect(record.recovery).toBe(ALERT_DEFINITIONS['uncertain-payout'].recovery);
  });

  it('marks an unapproved threshold in the emitted record rather than reporting health', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    emitAlert(evaluateAlert('stale-backup', { count: 0, oldestAgeMs: null }, null));
    const record = JSON.parse(String(warn.mock.calls[0][0]));
    expect(record.context).toMatchObject({ status: 'unconfigured', threshold: 'not-approved' });
  });
});

describe('correlation scope', () => {
  it('is null outside any correlated operation', () => {
    expect(currentCorrelationId()).toBeNull();
  });

  it('is inherited by every diagnostic emitted inside the operation', () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    runWithCorrelation('scope-1', () => {
      expect(currentCorrelationId()).toBe('scope-1');
      marketplaceDiagnostic({ event: 'inner', severity: 'info' });
    });
    expect(JSON.parse(String(info.mock.calls[0][0])).correlationId).toBe('scope-1');
  });

  it('lets an explicitly supplied id win over the scope', () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    runWithCorrelation('scope-1', () => marketplaceDiagnostic({ event: 'inner', severity: 'info', correlationId: 'explicit-1' }));
    expect(JSON.parse(String(info.mock.calls[0][0])).correlationId).toBe('explicit-1');
  });

  it('replaces an unsafe inbound id rather than trusting it into the log stream', () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    runWithCorrelation('bad id with spaces', () => marketplaceDiagnostic({ event: 'inner', severity: 'info' }));
    const record = JSON.parse(String(info.mock.calls[0][0]));
    expect(record.correlationId).not.toContain(' ');
    expect(normalizeCorrelationId(record.correlationId)).toBe(record.correlationId);
  });

  it('restores the outer scope after a nested operation', () => {
    runWithCorrelation('outer', () => {
      runWithCorrelation('inner', () => expect(currentCorrelationId()).toBe('inner'));
      expect(currentCorrelationId()).toBe('outer');
    });
    expect(currentCorrelationId()).toBeNull();
  });

  it('survives an awaited asynchronous operation', async () => {
    await runWithCorrelation('async-1', async () => {
      await Promise.resolve();
      expect(currentCorrelationId()).toBe('async-1');
    });
  });
});

describe('unobservable conditions', () => {
  it('never reports an unobservable condition as healthy', () => {
    for (const id of ALERT_IDS) {
      const evaluation = unavailableAlert(id, 'no evidence');
      expect(evaluation.status, id).toBe('unavailable');
      expect(evaluation.status, id).not.toBe('ok');
      expect(evaluation.unavailableReason, id).toBe('no evidence');
      expect(evaluation.responder, id).toBe(ALERT_DEFINITIONS[id].responder);
      expect(evaluation.recovery, id).toBe(ALERT_DEFINITIONS[id].recovery);
    }
  });

  it('still reports the approved threshold so the gap stays visible', () => {
    const definition = ALERT_DEFINITIONS['stale-backup'];
    const evaluation = unavailableAlert('stale-backup', 'no bucket access', {
      [definition.countEnv]: '2', [definition.windowEnv]: '60000',
    });
    expect(evaluation.threshold).toEqual({ count: 2, windowMs: 60_000 });
  });
});
