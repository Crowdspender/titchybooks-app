# Two-signature digital launch record procedure

The commercial authority for the digital-only pilot.

Verifier: `src/lib/marketplace/launch-record.ts` (pure)
Runtime loader: `src/lib/marketplace/launch-authority.ts`
Compiled artefact: `src/lib/marketplace/launch-record.compiled.json`
Release identity: `src/lib/release/identity.ts` + `src/lib/release/identity.generated.json`

---

## 1. What this record is, and is not

It is a **compiled artefact**, not a database row. It authorises digital sales for
one exact release, one beneficiary account, one pricing configuration and an
explicit listing allowlist, for at most 30 days.

Because it is compiled into the build:

- no database owner can create, extend or weaken it;
- no environment variable can grant it;
- no request body can supply it.

**Appointment approval and commercial launch approval are separate auditable
decisions.** The appointment manifest is signed by the root holders and grants
capabilities. This record is a distinct artefact that authorises *selling*, and it
binds to the appointment **by digest** (`appointmentManifestDigest`) rather than
restating or re-approving it. A launch approval never grants a capability, and an
appointment never authorises a sale.

## 2. Who signs

- Exactly **two** approvals, by **distinct** root `keyId`s.
- Both roots must be configured for the record's environment.
- **Neither signer may be the beneficiary.** `RECORD_SIGNER_IS_BENEFICIARY` refuses
  a record where a `signerAccountIds` entry equals `beneficiaryAccountId`.

This is deliberately stricter than the appointment ceremony, where the beneficiary
is also not a root holder. The beneficiary is the account whose authority the record
exercises; the signers are the two independent humans approving the commercial step.

## 3. Content

Exactly these fourteen keys, no more and no fewer. An unknown key is refused
(`RECORD_SHAPE`), so a record cannot smuggle a field past review.

| Field | Constraint |
|---|---|
| `schema` | `titchybooks:digital-launch-record:v1` |
| `recordId` | `^[A-Za-z0-9._-]{3,120}$` |
| `scope` | `DIGITAL_SALES` only |
| `environment` | must match the declared `AUTH_ENVIRONMENT` |
| `releaseSha` | 40-hex commit sha; must equal the compiled release identity |
| `appointmentManifestDigest` | 64-hex digest of the appointment manifest |
| `beneficiaryAccountId` | the account whose authority this record exercises |
| `signerAccountIds` | the two signing humans' account ids |
| `issuedAt` / `expiresAt` | ISO-8601; `expiresAt > issuedAt`; window ≤ 30 days |
| `pricingDigest` | 64-hex; must equal the pricing configuration being admitted |
| `approvedListingDigests` | strictly ascending, unique, 1–1000 entries |
| `technicalEvidence` | non-empty, ≤ 64 items |
| `retentionEvidence` | non-empty, ≤ 64 items |

Each evidence item is `{ id, digest, observedAt, retainedRowRef }`.

**Evidence is validated for substance, not presence.** `retainedRowRef` must be
`<Table>:<id>` where `Table` is in the frozen allowlist
(`SecurityAuditEvent`, `AuthBootstrapManifest`, `ReadinessPolicyVersion`,
`AuthGrant`, `WebAuthnCredential`) **and** the id must resolve to a real retained
row at admission time. An empty list, a null field, or an item naming no row is
refused, because a vacuous assertion is indistinguishable from no assertion.

`approvedListingDigests` must be strictly ascending. That makes the allowlist
deterministic and duplicate-free, so two records with the same logical allowlist
cannot differ by ordering.

## 4. Release binding — fail closed

`scripts/build-release-identity.mts` writes `src/lib/release/identity.generated.json`:

```bash
npx tsx scripts/build-release-identity.mts
```

It **refuses to write from a dirty working tree**, because a commit sha taken from a
dirty tree does not describe the compiled bytes. `--allow-dirty` exists only to
exercise the refusal path; it still records `sourceTreeDirty: true`, which the
runtime verifier refuses.

At runtime `verifyReleaseIdentity` refuses on:

`IDENTITY_SCHEMA`, `IDENTITY_SHA_MALFORMED`, `IDENTITY_TREE_DIRTY`,
`IDENTITY_TIMESTAMP`, `IDENTITY_MISMATCH`, `DEPLOYMENT_SHA_MALFORMED`,
`DEPLOYMENT_SHA_MISMATCH`.

`VERCEL_GIT_COMMIT_SHA` is cross-checked when present; its absence is not itself a
failure, but a mismatch is.

## 5. Signing

1. Build the content object with all fourteen keys.
2. `launchRecordDigest(content)` → 64-hex digest.
3. Each root signs `launchRecordApprovalPayload(digest, keyId)`:

   ```
   titchybooks:digital-launch-record-approval:v1\n<digest>\n<keyId>
   ```

   The `keyId` is inside the signed bytes, so a signature cannot be presented under
   a different root.
4. Record each signature as base64url.
5. Assemble the record with `approvals: [ { keyId, signature }, { keyId, signature } ]`.
6. Write it to `src/lib/marketplace/launch-record.compiled.json`.
7. Build and deploy the release that compiles it.

Private keys never appear in a terminal, a file in this repository, or a chat.

## 6. Runtime behaviour

`loadDigitalLaunchAuthority` → `verifyDigitalLaunchRecord` → `verifyRetainedEvidence`
→ `digitalLaunchEvidence`. The admission gate consumes the result.

**Every evidence field defaults to false.** There is no code path that produces
`true` without a verified record, retained evidence rows, and a matching pricing
digest.

Refusals: `RECORD_MISSING`, `RECORD_SHAPE`, `RECORD_SCHEMA`, `RECORD_SCOPE`,
`RECORD_ENVIRONMENT`, `RECORD_ID`, `RECORD_RELEASE_SHA`, `RECORD_APPOINTMENT_BINDING`,
`RECORD_BENEFICIARY`, `RECORD_SIGNERS`, `RECORD_SIGNER_IS_BENEFICIARY`,
`RECORD_WINDOW`, `RECORD_VALIDITY`, `RECORD_EXPIRED`, `RECORD_PRICING_DIGEST`,
`RECORD_LISTING_ALLOWLIST`, `RECORD_TECHNICAL_EVIDENCE`, `RECORD_RETENTION_EVIDENCE`,
`RECORD_APPROVALS_MALFORMED`, `RECORD_ROOTS_NOT_DISTINCT`, `RECORD_ROOT_UNKNOWN`,
`RECORD_APPROVAL_INVALID`, plus the release-identity blockers above.

`digitalLaunchEvidence` returns `commercialConfigurationApproved` **false** when no
quote basis is supplied — there is nothing to compare, so nothing can be approved.

## 7. Expiry and re-issue

The 30-day cap is enforced at verification, not only at signing. An expired record
yields `RECORD_EXPIRED` and sales refuse.

To re-issue: build a new record with a new `recordId`, a fresh `issuedAt`/`expiresAt`,
the then-current `releaseSha`, `pricingDigest` and `approvedListingDigests`, and two
fresh signatures. Re-issuing is a new decision and is audited as one.

## 8. Emergency revocation

The record is compiled, so it cannot be edited in place. To stop sales:

1. **Immediate:** raise the `CheckoutShutdownFence` for the `DIGITAL` format. The
   suspension loop in `readiness-admission.ts` is now **unconditional** — it no
   longer depends on deployment authority being present — so a raised fence reports
   `CHECKOUT_SUSPENDED` and a missing fence row fails closed with `TRUST_UNAVAILABLE`.
2. **Structural:** rebuild and deploy a release whose `launch-record.compiled.json`
   is unpopulated. An unpopulated record yields no authority.
3. **Capability:** revoke the beneficiary's financial grants
   (`docs/roots-only-administrator-appointment-runbook.md` §11).

## 9. Not authorised by this procedure

- No production environment changes.
- No administrator provisioning.
- No database migrations.
- No commits, pushes or deployments.
- No live payments or sales.

The marketplace activation migration remains a separate owner-approval decision.
