# External Dependency Requirements — M03 Storage and M08 Payments

Date: 5 December 2026. Status: **awaiting owner access and provider
information.**

Companion documents: [owner approval pack](owner-approval-pack.md),
[launch decision briefs](launch-decision-briefs.md),
[deployment and migration safety checklist](deployment-migration-checklist.md).

## Why this document exists

M03 and M08 are blocked on access and provider facts, not on code. This document
states **exactly** what access is needed, **exactly** what provider information
is needed, and **exactly** what evidence must be produced — derived from the
schemas the code actually enforces, not from a general description.

Two things make this more precise than the briefs:

1. The evidence obligations are **machine-enforced**. `readinessReceiptSchema`
   in `src/lib/marketplace/readiness-trust.ts` rejects a receipt whose
   `retention` array does not contain exactly the required classes, whose
   `checks` array does not contain exactly the required checks, or whose
   `exceptions` array is non-empty. **A single gap fails the whole receipt.**
2. The scope is narrower than it looks. A UK/GBP **digital-only** launch needs
   five retention classes and five technical checks — not all six classes and
   six checks.

Nothing here has been requested, contacted or credentialed. No bucket was
listed, no Stripe account was queried, and no credential was used.

---

# Part 1 — M03: retained editions and recovery proof

## 1.1 What the code requires, measured

`requiredRetentionClasses('DIGITAL_SALES')` returns exactly five classes:

| Retention class            | Required for digital-only    |
| -------------------------- | ---------------------------- |
| `MASTERS`                  | yes                          |
| `DELIVERED_DIGITAL_COPIES` | yes                          |
| `EDITIONS`                 | yes                          |
| `PURCHASE_FINANCE`         | yes                          |
| `RIGHTS_CONSENT`           | yes                          |
| `PHYSICAL_FULFILLMENT`     | **no** — physical scope only |

`requiredTechnicalChecks('DIGITAL_SALES')` returns exactly five checks:

`PAYMENT_LIFECYCLE`, `EDITION_DELIVERY`, `FINANCIAL_RECOVERY`, `RIGHTS_CONSENT`,
`STORAGE_PROTECTION`.

`FULFILLMENT_RECOVERY` is **not** required for digital-only.

## 1.2 Access required

**A read-only inspection principal, separate from the application's runtime
credentials.** Using the application's own role to inspect itself would not
produce independent evidence, and the alert module already records that the
application has no authorised bucket access for backup-age observation.

Minimum permissions for inspection:

| Permission                                                         | Purpose                                                                     |
| ------------------------------------------------------------------ | --------------------------------------------------------------------------- |
| `s3:GetBucketVersioning`                                           | Confirm versioning is enabled — a precondition for exact-version retention  |
| `s3:GetBucketLocation`                                             | Confirm region                                                              |
| `s3:GetBucketLifecycleConfiguration`                               | Read the **full current** lifecycle configuration                           |
| `s3:GetBucketObjectLockConfiguration`                              | Determine whether Object Lock is enabled, and in which mode                 |
| `s3:ListBucket`                                                    | Enumerate prefixes and count populations per retention class                |
| `s3:ListBucketVersions`                                            | Inspect noncurrent versions, which is where the hazard lives                |
| `s3:GetObject`, `s3:GetObjectVersion`                              | Read exact bytes to verify hashes for `retrieval: PASS` and `restore: PASS` |
| `s3:GetBucketPolicy`                                               | See whether any policy grants deletion on retained prefixes                 |
| `iam:GetRole`, `iam:ListAttachedRolePolicies`, `iam:GetRolePolicy` | Read the policy **actually attached** to the application runtime role       |

Only if you approve a change (not needed for inspection):

| Permission                                       | Purpose                                                                                                                    |
| ------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------- |
| `s3:PutBucketLifecycleConfiguration`             | Apply the class-scoped lifecycle. **Replaces the entire configuration** — a partial apply is not recoverable by re-running |
| `s3:PutObjectRetention`, `s3:PutObjectLegalHold` | Only if Object Lock is approved                                                                                            |

## 1.3 Provider and bucket information required

1. **The real production bucket name and region.** The repository does not hold
   the production bucket name; `S3_BUCKET_NAME` and `AWS_REGION` are operator
   variables. The production bucket is identifiable from the
   `Content-Security-Policy` header on production responses.
2. **Versioning status**, and whether Object Lock is enabled and in which mode
   (governance vs compliance). This is a hard-to-reverse fact.
3. **The full current lifecycle configuration, as JSON.** This is the single
   most important artefact. The known hazard is a pre-existing **bucket-wide
   `NoncurrentVersionExpiration`** rule: a referenced edition version that
   becomes noncurrent could expire while an order still points at it. The
   engineering guard now _refuses to emit_ such a configuration, but it cannot
   inspect a bucket it cannot read.
4. **The IAM policy actually attached to the application runtime role** — not
   the intended policy. `runtimeAccessPolicy` in
   `scripts/s3-retention-policy.ts` grants delete **only** on transient prefixes
   and never on `publications/`; whether the deployed role matches that is
   unverifiable without access.
5. **The retention-class-to-prefix mapping** for all six classes, so populations
   can be counted per class.
6. **Whether a `backups/` prefix exists and what it contains.** The alert module
   states plainly that backup age is only knowable by listing that prefix, and
   that no authorised access is available — so the `stale-backup` alert is
   currently unobservable rather than healthy.

## 1.4 Evidence required

For **each** of the five digital retention classes, the receipt requires:

| Field               | Constraint                                                                 |
| ------------------- | -------------------------------------------------------------------------- |
| `class`             | One of the five required classes; the array length must equal 5 exactly    |
| `populationCount`   | Positive integer                                                           |
| `testedCount`       | Positive integer, `testedCount <= populationCount`                         |
| `coverage`          | `FULL` or `SAMPLED`. **`FULL` requires `testedCount === populationCount`** |
| `manifestDigest`    | 64-character lowercase hex SHA-256                                         |
| `observationDigest` | 64-character lowercase hex SHA-256                                         |
| `retrieval`         | Must be the literal `PASS`                                                 |
| `restore`           | Must be the literal `PASS`                                                 |

Receipt-level constraint: `exceptions` is capped at **zero entries**. There is
no mechanism to record a known gap and proceed.

And the restore drill itself must reconstruct **a representative order, edition,
entitlement and the exact referenced object bytes, with matching hashes and
working customer access**. Archive listing is explicitly insufficient.

## 1.5 Decisions required

| Decision                                                                     | Why it cannot be inferred                                                                                                                                                        |
| ---------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Retention period per class                                                   | `S3_NONCURRENT_VERSION_DAYS`, `S3_BACKUP_RETENTION_DAYS` and `S3_MULTIPART_ABORT_DAYS` currently hold **code defaults**. Those are engineering placeholders, not approved policy |
| Object Lock: yes or no, and mode                                             | Hard to reverse; interacts with privacy deletion obligations. Recommend following D06, not preceding it                                                                          |
| `FULL` or `SAMPLED` coverage per class                                       | `FULL` means testing **every** object in the class. This is a direct cost/coverage trade-off that belongs to you                                                                 |
| Restore target: separate AWS account, or separate bucket in the same account | Affects blast radius and cost                                                                                                                                                    |
| Whether to apply the class-scoped lifecycle now                              | Deferring leaves a known hazard in place: the pre-existing bucket-wide rule is exactly the failure mode the plan flags                                                           |

## 1.6 Recommendation

Apply the class-scoped lifecycle now (option 2 in the M03 brief) and add Object
Lock only if D06 requires immutability. Deferring all lifecycle change until
after the pilot is **unsafe**, not merely cautious: it leaves a known
data-loss-shaped hazard in place, and the engineering guard now refuses to emit
the configuration that would cause it.

---

# Part 2 — M08: suspend, reconcile and resume

## 2.1 What the code requires, measured

The operational tooling is provider-shaped. `checkout-shutdown-expiry-runs.ts`
declares the provider contract:

- `readCanonicalClosure(attempt)` — canonical provider reads.
- `expire(sessionId, idempotencyKey)` — session expiry, **idempotency-keyed**.
- A `ProviderScope` carrying `accountId` and `livemode` on every operation.

`refund-dispatch.ts` refuses a refund whose Stripe account or mode differs from
`MARKETPLACE_STRIPE_ACCOUNT_ID` / `MARKETPLACE_STRIPE_MODE`. So account and mode
are enforced constraints, not configuration conveniences.

## 2.2 Provider information required

1. **Which Stripe account and mode the operational tooling may act on** — the
   `acct_…` identifier and whether it is test or live.
2. **Whether a dedicated test account exists or can be created**, with no live
   routing. This is the recommended rehearsal target.
3. **The permission boundary**, stated as five distinct capabilities:
   inspect/refresh; reserve expiry; execute/recover expiry; reconcile money;
   decide a refund. The register requires that credentials' operational
   permissions and custody are **separate** from the checkout enable flag.
4. **Restricted key scopes** for each capability, so a reconciliation key cannot
   create a charge.
5. **Webhook endpoint and signing-secret rotation procedure** for the rehearsal
   account.
6. **Whether the rehearsal account supports Checkout session expiry and
   refunds**, and its rate limits.

## 2.3 Acceptance tooling: exact required environment

`scripts/stripe-test-acceptance.mts` enforces these precisely. They are stated
here so nothing is discovered late:

| Variable                               | Enforced constraint                                                                                   |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `STRIPE_ACCEPTANCE_SECRET_KEY`         | Must match `^sk_test_[A-Za-z0-9]{16,}$`. A live key is **refused** with `DEDICATED_TEST_KEY_REQUIRED` |
| `STRIPE_ACCEPTANCE_ACCOUNT_ID`         | Must match `^acct_[A-Za-z0-9]{8,}$`                                                                   |
| `STRIPE_ACCEPTANCE_APPROVAL_REFERENCE` | 10–500 characters, already trimmed                                                                    |

**The approval reference must be issued by you.** The script requires it and the
repository must not invent one. Its digest — not its text — is what gets
recorded.

Execution shape: `--execute --confirm-isolated-test-writes --run-id <UUID>`.
Recovery shape: `--recover --confirm-read-only-recovery --run-id <UUID>`. The
acceptance amount is 1039 pence GBP with a 23-hour recovery window.

Note also that Stripe mode is derived from the **secret-key prefix** in
`src/lib/stripe.ts`, so a test key cannot silently operate in a live path.

## 2.4 Evidence required

| Evidence                      | Requirement                                                                                       |
| ----------------------------- | ------------------------------------------------------------------------------------------------- |
| Rehearsed suspension          | New sales blocked, **while** webhooks, refunds, paid fulfilment and purchased access all continue |
| Ambiguous-payment recovery    | M14 evidence for an uncertain provider outcome                                                    |
| Canonical read reconciliation | Provider reads reconciled against local state                                                     |
| `PAYMENT_LIFECYCLE` check     | `PASS` with an observation digest                                                                 |
| `FINANCIAL_RECOVERY` check    | `PASS` with an observation digest                                                                 |

The receipt also requires `exceptions: []`, so a partial rehearsal cannot be
recorded as a pass.

## 2.5 Recommendation

Rehearse entirely against a **dedicated Stripe test account with no live
routing**, and treat live coverage as a separate later approval. This proves the
machinery without putting production payment configuration in the rehearsal
path, and it satisfies the register's requirement that new-sales suspension does
not remove the provider authentication needed for authorised reconciliation.

---

## What has NOT been done

- No bucket was listed, inspected or modified.
- No AWS or Stripe credential was used, created or requested.
- No provider was contacted and no account was opened.
- No approval reference was invented.
- No retention period, threshold or coverage level was chosen.
- Nothing was committed, pushed or deployed.
