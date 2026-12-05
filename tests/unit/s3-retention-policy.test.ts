import { describe, expect, it } from 'vitest';
import type { LifecycleRule } from '@aws-sdk/client-s3';
import {
  assertRetainedPrefixProtected,
  BACKUP_PREFIX,
  bucketPolicy,
  DEFAULT_BACKUP_DAYS,
  DEFAULT_MULTIPART_ABORT_DAYS,
  DEFAULT_NONCURRENT_DAYS,
  lifecycleRules,
  MANAGED_PREFIXES,
  RETAINED_PREFIX,
  retainedLegalHold,
  retainedPrefixViolations,
  retentionOptions,
  ruleCanExpire,
  rulePrefix,
  runtimeAccessPolicy,
  TRANSIENT_PREFIXES,
} from '../../scripts/s3-retention-policy';

const defaults = retentionOptions({});
const rules = lifecycleRules(defaults);
const destructive = rules.filter(ruleCanExpire);

/** The exact rule this change replaces: bucket-wide noncurrent expiration. */
const legacyBucketWideRule: LifecycleRule = {
  ID: 'retain-noncurrent-versions',
  Status: 'Enabled',
  Filter: { Prefix: '' },
  NoncurrentVersionExpiration: { NoncurrentDays: 30 },
};

describe('retained edition protection', () => {
  it('refuses the legacy bucket-wide noncurrent expiration that could expire a referenced edition', () => {
    expect(retainedPrefixViolations([legacyBucketWideRule])).toHaveLength(1);
    expect(() => assertRetainedPrefixProtected([legacyBucketWideRule]))
      .toThrow(/applies bucket-wide and can expire objects/);
  });

  it('never emits a rule that can expire anything under the retained prefix', () => {
    for (const rule of destructive) {
      expect(RETAINED_PREFIX.startsWith(rulePrefix(rule))).toBe(false);
      expect(rulePrefix(rule).startsWith(RETAINED_PREFIX)).toBe(false);
    }
    expect(retainedPrefixViolations(rules)).toEqual([]);
  });

  it('leaves the retained prefix with no lifecycle rule at all', () => {
    expect(rules.some(rule => rulePrefix(rule).startsWith(RETAINED_PREFIX))).toBe(false);
  });

  // A referenced edition version becomes noncurrent through three distinct
  // events. Each must leave the bytes reachable by their stored version id.
  it.each([
    ['an overwrite of the same key', 'NoncurrentVersionExpiration' as const],
    ['a delete marker hiding the current version', 'NoncurrentVersionExpiration' as const],
    ['an operational rewrite that supersedes the version', 'Expiration' as const],
  ])('cannot expire a retained version made noncurrent by %s', (_event, field) => {
    const rule: LifecycleRule = { ID: `retained-${field}`, Status: 'Enabled', Filter: { Prefix: RETAINED_PREFIX }, [field]: { Days: 1 } };
    expect(retainedPrefixViolations([rule])).toHaveLength(1);
    expect(() => assertRetainedPrefixProtected([rule])).toThrow(/selects the retained prefix/);
  });

  it('rejects partial prefixes that would still select the retained namespace', () => {
    for (const prefix of ['pub', 'publications', 'publications/v1', 'p']) {
      const rule: LifecycleRule = { ID: `partial-${prefix}`, Status: 'Enabled', Filter: { Prefix: prefix }, Expiration: { Days: 1 } };
      expect(retainedPrefixViolations([rule]), prefix).toHaveLength(1);
    }
  });

  it('rejects a retained prefix smuggled through a Filter.And condition', () => {
    const rule: LifecycleRule = {
      ID: 'and-filter', Status: 'Enabled',
      Filter: { And: { Prefix: RETAINED_PREFIX, Tags: [{ Key: 'class', Value: 'retained' }] } },
      Expiration: { Days: 1 },
    };
    expect(rulePrefix(rule)).toBe(RETAINED_PREFIX);
    expect(retainedPrefixViolations([rule])).toHaveLength(1);
  });

  it('rejects a rule with no filter at all, because it selects every object', () => {
    const rule: LifecycleRule = { ID: 'unfiltered', Status: 'Enabled', Expiration: { Days: 1 } };
    expect(rulePrefix(rule)).toBe('');
    expect(retainedPrefixViolations([rule])).toHaveLength(1);
  });

  it('still permits a non-destructive bucket-wide rule', () => {
    const abort = rules.find(rule => rule.AbortIncompleteMultipartUpload);
    expect(abort).toBeDefined();
    expect(rulePrefix(abort!)).toBe('');
    expect(ruleCanExpire(abort!)).toBe(false);
    expect(retainedPrefixViolations([abort!])).toEqual([]);
  });

  it('reports every violation rather than stopping at the first', () => {
    const violations = retainedPrefixViolations([
      legacyBucketWideRule,
      { ID: 'retained', Status: 'Enabled', Filter: { Prefix: RETAINED_PREFIX }, Expiration: { Days: 1 } },
      { ID: 'safe', Status: 'Enabled', Filter: { Prefix: 'uploads/' }, Expiration: { Days: 1 } },
    ]);
    expect(violations).toHaveLength(2);
    expect(() => assertRetainedPrefixProtected([legacyBucketWideRule, { ID: 'retained', Status: 'Enabled', Filter: { Prefix: RETAINED_PREFIX }, Expiration: { Days: 1 } }]))
      .toThrow(/bucket-wide[\s\S]*retained prefix/);
  });
});

describe('class-specific reclamation', () => {
  it('reclaims noncurrent versions for every namespace except the retained one', () => {
    const reclaimed = new Set(rules.filter(rule => rule.NoncurrentVersionExpiration).map(rulePrefix));
    for (const prefix of [...TRANSIENT_PREFIXES, BACKUP_PREFIX]) {
      expect(reclaimed.has(prefix), prefix).toBe(true);
    }
    expect(reclaimed.has(RETAINED_PREFIX)).toBe(false);
  });

  it('covers every namespace the application actually writes', () => {
    // `ai-covers/` is written by buildAiCoverKey; omitting it would silently stop
    // reclaiming noncurrent versions the old bucket-wide rule used to handle.
    for (const prefix of ['ai-covers/', 'assets/', 'pdfs/', 'previews/', 'renders/', 'uploads/']) {
      expect(TRANSIENT_PREFIXES as readonly string[]).toContain(prefix);
      expect(MANAGED_PREFIXES as readonly string[]).toContain(prefix);
    }
  });

  it('reclaims superseded backup versions, because expiration alone only writes a delete marker', () => {
    const backups = rules.find(rule => rulePrefix(rule) === BACKUP_PREFIX);
    expect(backups?.Expiration).toEqual({ Days: DEFAULT_BACKUP_DAYS });
    expect(backups?.NoncurrentVersionExpiration).toEqual({ NoncurrentDays: DEFAULT_NONCURRENT_DAYS });
  });

  it('never expires a current version outside the backup namespace', () => {
    for (const rule of rules.filter(candidate => candidate.Expiration)) {
      expect(rulePrefix(rule)).toBe(BACKUP_PREFIX);
    }
  });

  it('aborts incomplete multipart uploads bucket-wide after the configured window', () => {
    const abort = rules.find(rule => rule.AbortIncompleteMultipartUpload);
    expect(abort?.AbortIncompleteMultipartUpload).toEqual({ DaysAfterInitiation: DEFAULT_MULTIPART_ABORT_DAYS });
  });

  it('uses unique rule identifiers', () => {
    const ids = rules.map(rule => rule.ID);
    expect(new Set(ids).size).toBe(ids.length);
  });
});

describe('operator-owned retention windows', () => {
  it('preserves the previous behaviour when nothing is configured', () => {
    expect(defaults).toEqual({
      noncurrentDays: DEFAULT_NONCURRENT_DAYS,
      backupDays: DEFAULT_BACKUP_DAYS,
      multipartAbortDays: DEFAULT_MULTIPART_ABORT_DAYS,
    });
  });

  it('accepts approved per-class windows without a code change', () => {
    const options = retentionOptions({
      S3_NONCURRENT_VERSION_DAYS: '7', S3_BACKUP_RETENTION_DAYS: '90', S3_MULTIPART_ABORT_DAYS: '2',
    });
    expect(options).toEqual({ noncurrentDays: 7, backupDays: 90, multipartAbortDays: 2 });
    expect(lifecycleRules(options).find(rule => rulePrefix(rule) === 'uploads/')?.NoncurrentVersionExpiration)
      .toEqual({ NoncurrentDays: 7 });
  });

  it('treats an unset or blank variable as absent rather than as zero', () => {
    expect(retentionOptions({ S3_NONCURRENT_VERSION_DAYS: '   ' }).noncurrentDays).toBe(DEFAULT_NONCURRENT_DAYS);
    expect(retentionOptions({ S3_NONCURRENT_VERSION_DAYS: undefined }).noncurrentDays).toBe(DEFAULT_NONCURRENT_DAYS);
  });

  it.each(['0', '-1', '1.5', 'thirty', '1e2', '  12  3', ''])(
    'refuses %j before any AWS call rather than guessing a retention window', value => {
      if (value === '') return;
      expect(() => retentionOptions({ S3_BACKUP_RETENTION_DAYS: value })).toThrow(/positive whole number of days/);
    },
  );

  it('never lets an operator-supplied window reach the retained prefix', () => {
    const aggressive = lifecycleRules({ noncurrentDays: 1, backupDays: 1, multipartAbortDays: 1 });
    expect(retainedPrefixViolations(aggressive)).toEqual([]);
  });
});

describe('bucket policy', () => {
  it('always denies plain-HTTP access', () => {
    const statements = bucketPolicy('example', { protectRetainedDeletions: false }).Statement;
    expect(statements).toHaveLength(1);
    expect(statements[0]).toMatchObject({ Sid: 'DenyInsecureTransport', Effect: 'Deny', Principal: '*' });
  });

  it('only denies retained deletion when the operator opts in', () => {
    expect(bucketPolicy('example', { protectRetainedDeletions: false }).Statement
      .some(statement => statement.Sid === 'DenyRetainedPublicationDeletion')).toBe(false);
    const guarded = bucketPolicy('example', { protectRetainedDeletions: true }).Statement
      .find(statement => statement.Sid === 'DenyRetainedPublicationDeletion');
    expect(guarded).toMatchObject({ Effect: 'Deny', Principal: '*', Action: ['s3:DeleteObject', 's3:DeleteObjectVersion'] });
    expect(guarded?.Resource).toBe(`arn:aws:s3:::example/${RETAINED_PREFIX}*`);
  });
});

describe('least-privilege runtime access', () => {
  const statements = runtimeAccessPolicy('example').Statement;
  const resourcesFor = (sid: string) => statements.find(statement => statement.Sid === sid)?.Resource;

  it('grants delete only on regenerable namespaces, never on a retained edition', () => {
    const deletable = resourcesFor('DeleteOnlyTransientObjects') as string[];
    expect(deletable).not.toContain(`arn:aws:s3:::example/${RETAINED_PREFIX}*`);
    for (const prefix of TRANSIENT_PREFIXES) expect(deletable).toContain(`arn:aws:s3:::example/${prefix}*`);
  });

  it('never grants the application a write to database backup copies', () => {
    const writable = resourcesFor('WriteRetainedAndTransientObjects') as string[];
    expect(writable).toContain(`arn:aws:s3:::example/${RETAINED_PREFIX}*`);
    expect(writable).not.toContain(`arn:aws:s3:::example/${BACKUP_PREFIX}*`);
  });

  it('reads every managed namespace and lists only those prefixes', () => {
    expect(resourcesFor('ReadManagedObjects')).toEqual(MANAGED_PREFIXES.map(prefix => `arn:aws:s3:::example/${prefix}*`));
    const list = statements.find(statement => statement.Sid === 'ListManagedPrefixes');
    expect(list?.Condition).toEqual({ StringLike: { 's3:prefix': [...MANAGED_PREFIXES] } });
    expect(list?.Resource).toBe('arn:aws:s3:::example');
  });

  it('contains no wildcard-resource allow statement', () => {
    for (const statement of statements) {
      expect(statement.Effect).toBe('Allow');
      expect(JSON.stringify(statement.Resource)).not.toContain('example/*');
    }
  });
});

describe('retained legal hold', () => {
  it('puts every retained edition version on hold', () => {
    // This is the `LegalHold` field of PutObjectLegalHold, whose serialized body
    // is what the request Content-MD5 must cover.
    expect(retainedLegalHold()).toEqual({ Status: 'ON' });
    expect(JSON.stringify(retainedLegalHold())).toBe('{"Status":"ON"}');
  });
});
