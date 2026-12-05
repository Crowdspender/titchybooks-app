import type { LifecycleRule } from '@aws-sdk/client-s3';

/**
 * Class-specific S3 retention. The bucket previously carried one bucket-wide
 * `NoncurrentVersionExpiration` rule, so a referenced edition version that ever
 * became noncurrent — an overwrite, a delete marker, an operational rewrite —
 * would be expired while an immutable edition, order or entitlement still
 * pointed at it. Retention is therefore expressed per object class, and no rule
 * may ever be able to expire the retained class.
 */

/** Immutable retained edition/source artifacts. Nothing may expire them. */
export const RETAINED_PREFIX = 'publications/';
/**
 * Regenerated or attempt-scoped artifacts. Every key here is either minted per
 * attempt (`renders/{jobId}/{attempt}-{token}`, `uploads/...-{objectId}`) or
 * content-addressed (`assets/.../{sha256}`), and no database column records an
 * S3 version id outside `publications/`, so a noncurrent version is by
 * definition unreferenced and safe to reclaim.
 */
export const TRANSIENT_PREFIXES = ['ai-covers/', 'assets/', 'pdfs/', 'previews/', 'renders/', 'uploads/'] as const;
/** Database backup copies written by the backup workflow, not by the app. */
export const BACKUP_PREFIX = 'backups/';
/** Every namespace this application writes. */
export const MANAGED_PREFIXES = [RETAINED_PREFIX, BACKUP_PREFIX, ...TRANSIENT_PREFIXES] as const;

export const DEFAULT_NONCURRENT_DAYS = 30;
export const DEFAULT_BACKUP_DAYS = 35;
export const DEFAULT_MULTIPART_ABORT_DAYS = 7;

export interface RetentionOptions {
  noncurrentDays: number;
  backupDays: number;
  multipartAbortDays: number;
}

export interface PolicyOptions {
  protectRetainedDeletions: boolean;
}

function readDays(env: Record<string, string | undefined>, name: string, fallback: number): number {
  const raw = env[name]?.trim();
  if (raw === undefined || raw === '') return fallback;
  if (!/^\d{1,5}$/.test(raw) || Number(raw) < 1) {
    throw new Error(`${name} must be a positive whole number of days`);
  }
  return Number(raw);
}

/**
 * Retention windows stay operator-owned: the defaults only preserve the
 * behaviour this bucket already had, and D06 can set exact values per class
 * without editing code. An invalid value fails before any AWS call.
 */
export function retentionOptions(env: Record<string, string | undefined> = process.env): RetentionOptions {
  return {
    noncurrentDays: readDays(env, 'S3_NONCURRENT_VERSION_DAYS', DEFAULT_NONCURRENT_DAYS),
    backupDays: readDays(env, 'S3_BACKUP_RETENTION_DAYS', DEFAULT_BACKUP_DAYS),
    multipartAbortDays: readDays(env, 'S3_MULTIPART_ABORT_DAYS', DEFAULT_MULTIPART_ABORT_DAYS),
  };
}

/** The prefix a rule selects, including rules expressed through `Filter.And`. */
export function rulePrefix(rule: LifecycleRule): string {
  const filter = rule.Filter;
  if (!filter) return '';
  if (typeof filter.Prefix === 'string') return filter.Prefix;
  const and = filter.And?.Prefix;
  return typeof and === 'string' ? and : '';
}

/** True when the rule can destroy an object or an object version. */
export function ruleCanExpire(rule: LifecycleRule): boolean {
  return Boolean(rule.Expiration) || Boolean(rule.NoncurrentVersionExpiration);
}

/**
 * Every way a rule could destroy a referenced retained edition version. Empty
 * means the rule set is safe.
 */
export function retainedPrefixViolations(rules: readonly LifecycleRule[]): string[] {
  const violations: string[] = [];
  for (const rule of rules) {
    const prefix = rulePrefix(rule);
    if (!ruleCanExpire(rule)) continue;
    if (prefix === '') {
      violations.push(
        `Lifecycle rule "${rule.ID}" applies bucket-wide and can expire objects; retained editions under ${RETAINED_PREFIX} must never be expirable.`,
      );
    } else if (RETAINED_PREFIX.startsWith(prefix) || prefix.startsWith(RETAINED_PREFIX)) {
      violations.push(
        `Lifecycle rule "${rule.ID}" selects the retained prefix ${RETAINED_PREFIX} and can expire a referenced edition version.`,
      );
    }
  }
  return violations;
}

/**
 * Fail closed: a destructive rule must never select the retained class, and a
 * bucket-wide rule must never be destructive. `PutBucketLifecycleConfiguration`
 * replaces the whole configuration, so this runs on every generated rule set.
 */
export function assertRetainedPrefixProtected(rules: readonly LifecycleRule[]): void {
  const violations = retainedPrefixViolations(rules);
  if (violations.length) throw new Error(violations.join('\n'));
}

export function lifecycleRules(options: RetentionOptions): LifecycleRule[] {
  const rules: LifecycleRule[] = [
    {
      ID: 'abort-incomplete-multipart-uploads',
      Status: 'Enabled',
      Filter: { Prefix: '' },
      AbortIncompleteMultipartUpload: { DaysAfterInitiation: options.multipartAbortDays },
    },
    {
      ID: 'expire-database-backup-copies',
      Status: 'Enabled',
      Filter: { Prefix: BACKUP_PREFIX },
      Expiration: { Days: options.backupDays },
      // Versioning is on, so `Expiration` alone only writes a delete marker and
      // leaves the bytes behind forever. The bucket-wide rule this replaces used
      // to reclaim them; scoping it to backups/ preserves that without ever
      // reaching the retained class.
      NoncurrentVersionExpiration: { NoncurrentDays: options.noncurrentDays },
    },
    ...TRANSIENT_PREFIXES.map((prefix): LifecycleRule => ({
      ID: `expire-noncurrent-${prefix.replace(/\/$/, '')}`,
      Status: 'Enabled',
      Filter: { Prefix: prefix },
      NoncurrentVersionExpiration: { NoncurrentDays: options.noncurrentDays },
    })),
  ];
  assertRetainedPrefixProtected(rules);
  return rules;
}

/**
 * TLS-only always. Retained-deletion protection is opt-in because it denies
 * deletion to every principal, including the account root: an operator must
 * choose that guardrail deliberately rather than inherit it silently.
 */
export function bucketPolicy(bucket: string, options: PolicyOptions) {
  const statements: Array<Record<string, unknown>> = [
    {
      Sid: 'DenyInsecureTransport',
      Effect: 'Deny',
      Principal: '*',
      Action: 's3:*',
      Resource: [`arn:aws:s3:::${bucket}`, `arn:aws:s3:::${bucket}/*`],
      Condition: { Bool: { 'aws:SecureTransport': 'false' } },
    },
  ];
  if (options.protectRetainedDeletions) {
    statements.push({
      Sid: 'DenyRetainedPublicationDeletion',
      Effect: 'Deny',
      Principal: '*',
      Action: ['s3:DeleteObject', 's3:DeleteObjectVersion'],
      Resource: `arn:aws:s3:::${bucket}/${RETAINED_PREFIX}*`,
    });
  }
  return { Version: '2012-10-17', Statement: statements };
}

const objectArn = (bucket: string, prefix: string) => `arn:aws:s3:::${bucket}/${prefix}*`;

/**
 * Least-privilege runtime access for the application role. The app never writes
 * database backups and never deletes a retained edition, so neither is granted.
 * This document is emitted for review; the role itself is managed outside this
 * script.
 */
export function runtimeAccessPolicy(bucket: string) {
  return {
    Version: '2012-10-17',
    Statement: [
      {
        Sid: 'ListManagedPrefixes',
        Effect: 'Allow',
        Action: ['s3:ListBucket', 's3:ListBucketVersions'],
        Resource: `arn:aws:s3:::${bucket}`,
        Condition: { StringLike: { 's3:prefix': [...MANAGED_PREFIXES] } },
      },
      {
        Sid: 'ReadManagedObjects',
        Effect: 'Allow',
        Action: ['s3:GetObject', 's3:GetObjectVersion'],
        Resource: MANAGED_PREFIXES.map(prefix => objectArn(bucket, prefix)),
      },
      {
        Sid: 'WriteRetainedAndTransientObjects',
        Effect: 'Allow',
        Action: ['s3:PutObject', 's3:AbortMultipartUpload', 's3:ListMultipartUploadParts'],
        Resource: [RETAINED_PREFIX, ...TRANSIENT_PREFIXES].map(prefix => objectArn(bucket, prefix)),
      },
      {
        Sid: 'DeleteOnlyTransientObjects',
        Effect: 'Allow',
        Action: ['s3:DeleteObject', 's3:DeleteObjectVersion'],
        Resource: TRANSIENT_PREFIXES.map(prefix => objectArn(bucket, prefix)),
      },
    ],
  };
}

/**
 * Object Lock legal hold for every retained edition version. This is the
 * `LegalHold` request field of `PutObjectLegalHold`; a bucket without Object
 * Lock cannot accept it, so the caller must verify lock support first.
 */
export function retainedLegalHold() {
  return { Status: 'ON' as const };
}
