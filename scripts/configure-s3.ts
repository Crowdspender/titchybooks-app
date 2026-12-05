import "dotenv/config";
import { createHash } from "node:crypto";
import {
  GetBucketLifecycleConfigurationCommand,
  GetBucketVersioningCommand,
  GetObjectLockConfigurationCommand,
  ListObjectVersionsCommand,
  PutBucketCorsCommand,
  PutBucketEncryptionCommand,
  PutBucketLifecycleConfigurationCommand,
  PutBucketOwnershipControlsCommand,
  PutBucketPolicyCommand,
  PutBucketVersioningCommand,
  PutObjectLegalHoldCommand,
  PutPublicAccessBlockCommand,
  S3Client,
  type LifecycleRule,
} from "@aws-sdk/client-s3";
import {
  assertRetainedPrefixProtected,
  bucketPolicy,
  lifecycleRules,
  retainedLegalHold,
  retainedPrefixViolations,
  retentionOptions,
  RETAINED_PREFIX,
  runtimeAccessPolicy,
} from "./s3-retention-policy";

/**
 * Applies the production S3 configuration the app depends on:
 *
 * - private bucket (all public-access blocks on, ACLs disabled)
 * - SSE-S3 default encryption and versioning
 * - CORS for direct browser uploads via presigned PUT
 * - class-scoped lifecycle rules that can never expire a retained edition
 * - TLS-only bucket policy, optionally denying deletion of retained editions
 *
 * Dry-run by default: prints the exact configuration without calling AWS.
 * Apply with `npm run s3:configure -- --apply` from a trusted operator
 * environment that already holds credentials for the bucket.
 *
 * Optional guardrails, both off by default because both are irreversible
 * without a deliberate operator action:
 *
 *   --protect-retained-deletions  deny DeleteObject/DeleteObjectVersion on
 *                                 `publications/*` for every principal,
 *                                 including the account root.
 *   --legal-hold-publications     put a legal hold on every existing retained
 *                                 edition version. Requires a bucket created
 *                                 with Object Lock; the script refuses to apply
 *                                 anything when Object Lock is unavailable.
 */

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function allowedOrigins(requireExplicit: boolean): string[] {
  const configured =
    process.env.CORS_ALLOWED_ORIGINS?.trim() ||
    process.env.NEXTAUTH_URL?.trim();
  // The localhost fallback is a dry-run convenience only: applying it to a
  // real bucket would replace production CORS rules with a localhost origin.
  if (!configured && requireExplicit) {
    throw new Error(
      "CORS_ALLOWED_ORIGINS or NEXTAUTH_URL must be set before applying bucket CORS rules (refusing to apply the localhost dry-run default).",
    );
  }
  const raw = configured || "http://localhost:3000";
  const origins = raw.split(",").map((value) => {
    const url = new URL(value.trim());
    if (url.protocol !== "https:" && url.protocol !== "http:") {
      throw new Error(`CORS origin must be http(s): ${value}`);
    }
    return url.origin;
  });
  return [...new Set(origins)];
}

/** The exact body the SDK serializes, so Content-MD5 matches what S3 receives. */
const LEGAL_HOLD_BODY = JSON.stringify(retainedLegalHold());
const LEGAL_HOLD_MD5 = createHash("md5").update(LEGAL_HOLD_BODY).digest("base64");

async function existingLifecycleRules(client: S3Client, bucket: string): Promise<LifecycleRule[]> {
  try {
    const current = await client.send(new GetBucketLifecycleConfigurationCommand({ Bucket: bucket }));
    return current.Rules ?? [];
  } catch (error) {
    // A bucket with no lifecycle configuration is a normal starting state.
    if ((error as { name?: string })?.name === "NoSuchLifecycleConfiguration") return [];
    throw error;
  }
}

async function objectLockEnabled(client: S3Client, bucket: string): Promise<boolean> {
  try {
    const lock = await client.send(new GetObjectLockConfigurationCommand({ Bucket: bucket }));
    return lock.ObjectLockConfiguration?.ObjectLockEnabled === "Enabled";
  } catch (error) {
    const name = (error as { name?: string })?.name;
    if (name === "ObjectLockConfigurationNotFoundError") return false;
    throw error;
  }
}

/**
 * Reads the bucket before touching it, so an unusable request fails before any
 * mutation rather than half-way through. `PutBucketLifecycleConfiguration`
 * replaces the whole configuration, so a partial apply is not recoverable by
 * simply re-running.
 */
async function preflight(
  client: S3Client,
  bucket: string,
  options: { legalHold: boolean }
): Promise<Record<string, unknown>> {
  const versioning = await client.send(new GetBucketVersioningCommand({ Bucket: bucket }));
  const existing = await existingLifecycleRules(client, bucket);
  const lockEnabled = await objectLockEnabled(client, bucket);

  if (options.legalHold && !lockEnabled) {
    throw new Error(
      "--legal-hold-publications requires a bucket with Object Lock enabled. " +
        "Object Lock cannot be turned on by this script; create or migrate to a lock-enabled bucket first. " +
        "Nothing was applied.",
    );
  }

  return {
    versioning: versioning.Status ?? "Never",
    objectLock: lockEnabled ? "Enabled" : "Disabled",
    existingLifecycleRuleIds: existing.map((rule) => rule.ID ?? "(unnamed)"),
    // Reported, not fatal: these are precisely the rules this run corrects.
    existingRetainedViolations: retainedPrefixViolations(existing),
  };
}

async function legalHoldRetainedVersions(client: S3Client, bucket: string): Promise<number> {
  let held = 0;
  let keyMarker: string | undefined;
  let versionIdMarker: string | undefined;
  do {
    const page = await client.send(
      new ListObjectVersionsCommand({
        Bucket: bucket,
        Prefix: RETAINED_PREFIX,
        MaxKeys: 1000,
        ...(keyMarker ? { KeyMarker: keyMarker } : {}),
        ...(versionIdMarker ? { VersionIdMarker: versionIdMarker } : {}),
      })
    );
    // Delete markers carry no bytes, and S3 rejects a legal hold on them.
    for (const version of page.Versions ?? []) {
      if (!version.Key || !version.VersionId) continue;
      await client.send(
        new PutObjectLegalHoldCommand({
          Bucket: bucket,
          Key: version.Key,
          VersionId: version.VersionId,
          LegalHold: retainedLegalHold(),
          ContentMD5: LEGAL_HOLD_MD5,
        })
      );
      held += 1;
    }
    keyMarker = page.IsTruncated ? page.NextKeyMarker : undefined;
    versionIdMarker = page.IsTruncated ? page.NextVersionIdMarker : undefined;
  } while (keyMarker || versionIdMarker);
  return held;
}

async function main() {
  const bucket = required("S3_BUCKET_NAME");
  const region = required("AWS_REGION");
  const apply = process.argv.includes("--apply");
  const protectRetainedDeletions = process.argv.includes("--protect-retained-deletions");
  const legalHold = process.argv.includes("--legal-hold-publications");
  const origins = allowedOrigins(apply);

  const retention = retentionOptions();
  const policy = bucketPolicy(bucket, { protectRetainedDeletions });
  const publicAccessBlock = {
    BlockPublicAcls: true,
    IgnorePublicAcls: true,
    BlockPublicPolicy: true,
    RestrictPublicBuckets: true,
  };
  const cors = {
    CORSRules: [
      {
        AllowedOrigins: origins,
        AllowedMethods: ["GET", "PUT", "HEAD"],
        AllowedHeaders: ["*"],
        ExposeHeaders: ["ETag"],
        MaxAgeSeconds: 3600,
      },
    ],
  };
  const lifecycle = lifecycleRules(retention);
  // Throws before any AWS call if a future edit reintroduces a rule that could
  // expire a referenced retained edition version.
  assertRetainedPrefixProtected(lifecycle);

  console.log(
    JSON.stringify(
      {
        mode: apply ? "apply" : "dry-run",
        bucket,
        region,
        retention,
        publicAccessBlock,
        ownershipControls: { ObjectOwnership: "BucketOwnerEnforced" },
        encryption: { SSEAlgorithm: "AES256" },
        versioning: "Enabled",
        cors,
        lifecycle,
        policy,
        // Emitted for review only: the runtime role is managed outside this
        // script, and granting it is a separate, deliberate operator action.
        runtimeAccessPolicy: runtimeAccessPolicy(bucket),
      },
      null,
      2
    )
  );

  if (!apply) {
    console.log(
      "\nDry run only. Re-run with --apply to update the bucket (requires AWS credentials)."
    );
    return;
  }

  const client = new S3Client({ region });
  const observed = await preflight(client, bucket, { legalHold });
  console.log(`observed: ${JSON.stringify(observed, null, 2)}`);

  const steps: Array<[string, () => Promise<unknown>]> = [
    [
      "public access block",
      () =>
        client.send(
          new PutPublicAccessBlockCommand({
            Bucket: bucket,
            PublicAccessBlockConfiguration: publicAccessBlock,
          })
        ),
    ],
    [
      "ownership controls",
      () =>
        client.send(
          new PutBucketOwnershipControlsCommand({
            Bucket: bucket,
            OwnershipControls: {
              Rules: [{ ObjectOwnership: "BucketOwnerEnforced" }],
            },
          })
        ),
    ],
    [
      "default encryption",
      () =>
        client.send(
          new PutBucketEncryptionCommand({
            Bucket: bucket,
            ServerSideEncryptionConfiguration: {
              Rules: [
                {
                  ApplyServerSideEncryptionByDefault: { SSEAlgorithm: "AES256" },
                },
              ],
            },
          })
        ),
    ],
    [
      "versioning",
      () =>
        client.send(
          new PutBucketVersioningCommand({
            Bucket: bucket,
            VersioningConfiguration: { Status: "Enabled" },
          })
        ),
    ],
    [
      "CORS",
      () =>
        client.send(
          new PutBucketCorsCommand({
            Bucket: bucket,
            CORSConfiguration: cors,
          })
        ),
    ],
    [
      // PutBucketLifecycleConfiguration REPLACES the bucket's entire lifecycle
      // configuration: any existing rule not present in `lifecycle` is removed.
      "lifecycle",
      () =>
        client.send(
          new PutBucketLifecycleConfigurationCommand({
            Bucket: bucket,
            LifecycleConfiguration: { Rules: lifecycle },
          })
        ),
    ],
    [
      "bucket policy",
      () =>
        client.send(
          new PutBucketPolicyCommand({
            Bucket: bucket,
            Policy: JSON.stringify(policy),
          })
        ),
    ],
  ];

  for (const [name, run] of steps) {
    await run();
    console.log(`applied: ${name}`);
  }

  if (legalHold) {
    const held = await legalHoldRetainedVersions(client, bucket);
    console.log(`applied: legal hold on ${held} retained edition version(s)`);
  }
}

void main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
