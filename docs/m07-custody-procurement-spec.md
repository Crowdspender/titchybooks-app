# M07 Custody and Signing — Operational Procurement Specification

Date: 5 December 2026. Status: **specification only. No provider selected, no
credential created, no custodian appointed, no account opened.**

Companion documents: [owner approval pack](owner-approval-pack.md),
[launch decision briefs](launch-decision-briefs.md) (M07 brief),
[launch readiness report](launch-readiness-report.md) (§3 item 13).

## 1. Purpose and scope

M07 is the single control that makes every other marketplace control meaningful.
Today `READINESS_DEPLOYMENT_INPUT` in
`src/lib/marketplace/readiness-deployment.ts` is `null`, so
`loadReadinessDeploymentAuthority` returns `null` and every sales scope reports
`TRUST_UNAVAILABLE`.

This document specifies what must be **procured and operated** — custodians, a
signing service, key registration, rotation, revocation and recovery — so that
procurement can start in parallel with the policy decisions, which is the
largest available shortening of the critical path.

**The engineering delta is small; the operational delta is not.** The
verification half already exists, is dependency-free and is proven by tests
against genuinely signed fixtures. `src/**` contains no signing key material at
all — no `createSign`, `createPrivateKey`, `generateKeyPair` or private-key
literal — and that property must be preserved by whatever adapter is approved.

---

## 2. The cryptographic contract the signing service must satisfy

This is not negotiable and is derived directly from
`src/lib/marketplace/readiness-trust.ts`. A service that cannot meet all of it
cannot be used without a code change, and a code change to the verifier is a
security review in its own right.

| Requirement           | Exact constraint                                                              | Enforced at                                                             |
| --------------------- | ----------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| Key type              | EC, named curve `prime256v1` (P-256)                                          | `asymmetricKeyType === 'ec'`, `namedCurve === 'prime256v1'`             |
| Public key format     | SPKI **DER**, base64 (standard alphabet, padding permitted), ≤1024 chars      | `publicSpki` regex + `createPublicKey({ format: 'der', type: 'spki' })` |
| Fingerprint           | SHA-256 **hex** (64 lowercase hex) over the SPKI DER bytes                    | `p256PublicKey()` recomputes and compares                               |
| Signature encoding    | **Exactly 64 bytes**, raw `r‖s` (IEEE P1363), base64**url**, exactly 86 chars | `base64Signature` regex; `bytes.length === 64`                          |
| Declared algorithm    | Literal `ES256-P1363`                                                         | `verifierKeySchema.algorithm`                                           |
| Signing input         | UTF-8 bytes of `readinessCanonicalJson(body)`                                 | `signed()`                                                              |
| Key non-exportability | Private key must never leave the service                                      | Register requirement, not code                                          |

### 2.1 Finding 1 — signature encoding is the highest integration risk

**Most managed signing services return DER-encoded ASN.1 ECDSA signatures. The
verifier requires raw 64-byte IEEE P1363 and rejects anything else** — the
length check is exact and there is no DER acceptance path.

Therefore either:

- the signing service must natively emit P1363 (uncommon), **or**
- a signing adapter must convert DER → P1363, and that conversion must be
  **exact, unit-tested against the verifier, and covered by a negative test** (a
  DER signature must be rejected, not silently mis-parsed).

This must be an explicit acceptance criterion in any procurement, not something
discovered during integration.

### 2.2 Finding 2 — the signer must reproduce the repository's canonical JSON

`readinessCanonicalJson()` is a **local** serialisation, not an external JCS
implementation, and the module says so. It requires: sorted keys; safe integers
only (no floats); plain objects and arrays only; no `Date`/`toJSON` conversion;
no accessors; no symbol keys; key charset `^[A-Za-z0-9_./:-]{1,200}$`; nesting
≤16; total size ≤65536 bytes; strings free of `\u0000` and lone surrogates.

The signing service must sign **exactly those bytes**. The safest approach is
for the adapter to produce the canonical bytes itself and pass them to the
service, rather than asking the service to canonicalise.

### 2.3 Finding 3 — custodian keys and verifier keys must be disjoint

`verifyReadinessGovernance` enforces
`!bootstrap.custodians.some(anchor => anchor.fingerprint === key.fingerprint)`
for every registry key. **A verifier key must never share a fingerprint with a
custodian anchor.** Custodian keys and verifier keys are therefore two separate
key populations and must not be the same key pair.

Additionally, `key.verifierIdentity !== key.collectorIdentity` is enforced — the
verifier and collector are distinct identities with distinct code digests.

---

## 3. Roles to be appointed

Four distinct role types. None has been appointed.

| Role          | Count                | Signs                                     | Notes                                                                                                                                                                                   |
| ------------- | -------------------- | ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Custodian** | 2–10 (minimum 2)     | Registry envelope and checkpoint envelope | Must be genuinely independent. Distinct `custodianId` **and** distinct fingerprint are both enforced                                                                                    |
| **Verifier**  | 1+ workload identity | Technical receipts                        | Must not share a fingerprint with any custodian. `requireReadinessIngestionIdentity` requires the identity to come from **verified workload middleware**, never a header or body string |
| **Collector** | 1+ workload identity | Nothing directly                          | Supplies `collectorIdentity` and `collectorCodeDigest`; must differ from the verifier identity                                                                                          |
| **Operator**  | up to 100            | Approvals, not signatures                 | `actorId` + scopes + actions from `COMMERCIAL_APPROVAL`, `LAUNCH_APPROVAL`, `REVOCATION`                                                                                                |

**Independence is a real constraint, not a formality.** The register states that
a person controlling infrastructure roots, verifier deployment and custodians
could defeat the separation. Two custodians who share an employer, a signing
service, an administrator or a recovery path are not independent in the sense
the register requires.

---

## 4. Artefacts that must be produced

Four artefacts, in this order.

### 4.1 Bootstrap — deployment/custody configuration, no defaults

`readinessBootstrapSchema` declares eight fields with **no defaults**, and the
code comments state: _"No default identities, freshness intervals, checkpoint
floors, or epochs."_ A bootstrap missing any field is rejected.

`environmentId`, `recoveryEpoch`, `minimumRegistryRevision`,
`minimumCheckpointSequence`, `maxRegistryAgeMs`, `maxCheckpointAgeMs`,
`maxReportAgeMs`, `maxChallengeAgeMs`, plus `custodians[]` (2–10).

**This is an owner decision (approval pack item A6), not an engineering one.**

### 4.2 Registry envelope

`{ body, signatures }` with `signatures` length **2–10**, each a distinct
`custodianId` matching a bootstrap anchor.

Body: domain `titchybooks:readiness-trust-registry:v1`, `schema: 1`,
`environmentId`, `recoveryEpoch`, `revision`, `issuedAt`, `expiresAt`, `keys[]`
(1–100), `operators[]` (≤100).

Each key entry requires: `keyId`, `publicSpki`, `fingerprint`, `algorithm`,
`status` (`ACTIVE` | `RETIRED` | `COMPROMISED`), `introducedRevision`,
`signingStoppedAt` (**null iff `ACTIVE`**), `verifierIdentity`,
`verifierCodeDigest`, `collectorIdentity`, `collectorCodeDigest`,
`targetDigests` (1–20), `scopes` (1–3), `notBefore`, `notAfter`.

### 4.3 Checkpoint envelope

`{ body, signatures }`, again 2–10 custodian signatures.

Body: domain `titchybooks:readiness-checkpoint:v1`, `registryRevision` (**must
equal** the registry's `revision`), `sequence` (≥ `minimumCheckpointSequence`),
validity window, and `scopes` of **exactly three entries** — all three scopes,
each with `scope`, `generation` and `launchApprovalId` (nullable).

### 4.4 Deployment input

`{ bootstrap, registry, checkpoint, expected }` — strict, `expected` length 1–3,
no duplicate scopes.

Each `expected` entry requires `environmentId`, `recoveryEpoch`, `scope`,
`targetDigest`, `releaseDigest`, `dependencyDigest` and `references`.

Two cross-checks are enforced:

- **All `expected` entries must share one `releaseDigest`.**
- `dependencyDigest` must equal
  `readinessHash(policyDependencyManifest(scope, references))`, and `references`
  must match `requiredPolicies(scope)` **exactly** — same count, no duplicates,
  no extras.

For `DIGITAL_SALES` that is **12 policies**: `COMMERCE_CORE`, `CONTENT_RIGHTS`,
`PRIVACY`, `SHARED_ECONOMICS`, `DIGITAL_TERMS`, `DIGITAL_ECONOMICS`,
`DIGITAL_FINANCE`, `RETENTION_MASTERS`, `RETENTION_EDITIONS`,
`RETENTION_PURCHASE_FINANCE`, `RETENTION_RIGHTS_CONSENT`,
`RETENTION_DIGITAL_COPIES`.

Each reference is `{ kind, policyId, contentDigest }`, and `contentDigest` is
computed over **policy content** bound to `environmentId`. **Policy content must
therefore exist and be final before any custodian signature can be produced.**
Signing is genuinely the last step.

### 4.5 The approval chain that follows

Beyond the deployment input, each scope needs a full chain: manifest → challenge
→ technical receipt (signed by a **verifier** key) → commercial approval →
launch approval, with `checkpoint.launchApprovalId` equal to `launch.id`, and
operator authority checked for both `COMMERCIAL_APPROVAL` and `LAUNCH_APPROVAL`.

---

## 5. Finding 4 — the authority expires, and renewal requires a redeploy

**This is the most operationally significant finding and it appears in no
brief.**

`fresh()` enforces, on **every** admission:

- `issuedAt <= now < expiresAt`
- `expiresAt - issuedAt <= maxAge`
- `now - issuedAt <= maxAge`

It is applied to both the registry and the checkpoint by `trustData()`, which is
called by `governedScopeCheckpoint`, `requireReadinessOperatorAuthority`,
`checkReceipt` and `requireReadinessIngestionIdentity`.

**Consequences:**

1. **The readiness authority has a finite lifetime.** When it lapses, every
   sales scope returns `TRUST_UNAVAILABLE` and **sales stop**.
2. **There is no renewal path in the trust layer.** The module states: _"Nothing
   in this module signs, fetches a provider, accesses credentials, promotes a
   local journal, or grants an admin override."_
3. **`READINESS_DEPLOYMENT_INPUT` is a build-time constant with no file reads
   and no network calls.** Renewing authority therefore requires fresh custodian
   signatures **and a redeploy**.
4. **No pre-expiry warning was found** in the modules that own the check. The
   stop is diagnosable after the fact (`TRUST_UNAVAILABLE` is a named blocker)
   but there is no countdown.

**Therefore `maxRegistryAgeMs` is not just a freshness parameter — it sets the
re-sign and redeploy cadence.** Procurement must include a recurring operational
routine and an expiry-horizon alert. A short window is safer; a long window
reduces re-signing burden. That trade-off belongs to the owner.

---

## 6. Implementation approaches

**No provider is selected and none is recommended by name.** These are shapes,
with the trade-offs that matter.

### Approach A — Managed KMS/HSM signing + adapter

Non-exportable P-256 keys in a managed key service; a small signing adapter
canonicalises the body and converts DER → P1363.

- **Pros:** lowest operational burden; non-exportability is a service property;
  audit logging included; key deletion and rotation are API operations.
- **Cons:** requires the adapter and its tests (§2.1, §2.2); custody separation
  depends on the service's IAM and on who holds the administrative role; a
  single cloud account can still be a single point of control unless
  deliberately split.

### Approach B — Dedicated HSM operated by the custodian

PKCS#11 HSM, operated by each custodian's own organisation.

- **Pros:** strongest custody separation — the key never leaves the custodian's
  own infrastructure; supports a genuine two-custodian model.
- **Cons:** highest cost and operational burden; requires PKCS#11 tooling,
  ceremony procedures and HSM availability management; the verifier key cannot
  practically live here if receipts are signed at runtime.

### Approach C — Managed signing service with dual-control approval

A service whose signing operation itself requires two approvals.

- **Pros:** maps naturally onto the two-custodian requirement; approval trail is
  intrinsic.
- **Cons:** must be verified for P1363 support, non-exportability, and whether
  "dual control" is genuinely enforced or merely a workflow convention.

### Approach D — Hybrid (most likely correct shape)

Custodians sign **rarely** (registry and checkpoint are low-frequency), so a
ceremony or dual-control managed service fits them. The **verifier signs per
receipt at runtime**, so its key must be online, non-exportable, rate-limited
and bound to a workload identity.

**Recommendation on shape:** Approach D, using A or C for the verifier key and
A, B or C for custodian keys. This is a shape recommendation only; the choice of
provider and of custodians is yours.

### Workload identity is a separate requirement

`requireReadinessIngestionIdentity` requires `authenticatedIdentity` to be
supplied by **verified workload middleware**, explicitly _"not a header/body
string"_. Procurement therefore includes a workload identity mechanism — mTLS or
cloud workload identity — not just a signing key.

---

## 7. Indicative costs

**These are indicative only, must be re-verified at procurement, and vary by
region and currency. No provider is selected.**

| Item                          | Indicative cost                                                                                                                                     | Verification status                                      |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| Managed KMS key               | ~US$1 per key per month, prorated hourly; the same for symmetric, asymmetric and HMAC keys                                                          | Verified 5 Dec 2026 from the AWS KMS pricing page        |
| Managed KMS requests          | ~US$0.03 per 10,000 requests, with a 20,000/month free tier; **asymmetric operations are excluded** from the free tier                              | Verified 5 Dec 2026 from the AWS KMS pricing page        |
| This workload's KMS footprint | A handful of keys and a very low signature volume, so the cost is dominated by per-key monthly charges — plausibly low tens of US dollars per month | **Derived estimate, not a quote**                        |
| Dedicated HSM                 | Materially higher — typically an order of magnitude above managed KMS, plus cross-AZ charges                                                        | **Not verified in this session.** Obtain from the vendor |
| Custodian time and ceremony   | Not a service cost; recurring                                                                                                                       | Owner-side                                               |
| Re-sign cadence               | Recurring operational cost tied to `maxRegistryAgeMs` (§5)                                                                                          | Owner-side                                               |

**The dominant cost is not compute.** It is custodian appointment, ceremony and
operational qualification, and the recurring re-sign routine. The plan already
counts this as "approval lead time" outside its person-day estimates.

---

## 8. Key lifecycle procedures

### 8.1 Registration

1. Generate the key inside the service; confirm non-exportability.
2. Export the public key as SPKI DER; base64-encode; compute the SHA-256 hex
   fingerprint.
3. Record `custodianId` (must match `^[A-Za-z0-9][A-Za-z0-9:_./-]{0,199}$`).
4. Add to `bootstrap.custodians` — ids and fingerprints must both be distinct.
5. Re-sign the registry and checkpoint with the new bootstrap; deploy.

### 8.2 Rotation

1. Add a new key entry with `status: ACTIVE`, `introducedRevision` ≤ the
   registry `revision`, and a `notBefore`/`notAfter` window.
2. Mark the outgoing key `RETIRED` and set `signingStoppedAt` — **it must be
   non-null whenever status is not `ACTIVE`**.
3. Increment the registry `revision`; re-sign; redeploy.

**Retirement is deliberately non-destructive:** the code permits an unexpired
receipt signed inside the governed validity interval to remain verifiable, so
rotation does not invalidate historical evidence.

### 8.3 Revocation (compromise)

1. Set the affected key's `status` to `COMPROMISED`.
2. Receipts signed by a `COMPROMISED` key are rejected — `checkReceipt` requires
   `key.status !== 'COMPROMISED'`.
3. Increment `revision`, re-sign with ≥2 custodians, redeploy.
4. Raise `minimumRegistryRevision` so an older registry cannot be replayed.

### 8.4 Recovery

Recovery is expressed as a **new `recoveryEpoch`** in the bootstrap, and both
the registry and checkpoint bodies must match it.

Because the bootstrap is deployment input, **a recovery-epoch change requires a
new signed input and a redeploy.** Recovery must not be achievable by a database
restore, an environment flag or an admin toggle — the register is explicit on
this, and `readiness-deployment.ts` states that no request, admin table,
environment flag, local journal or database restore can replace the source.

Raise `minimumRegistryRevision` and `minimumCheckpointSequence` during recovery;
they are the anti-rollback floors.

---

## 9. What I need from the owner

| # | Item                                                                            | Why                                    |
| - | ------------------------------------------------------------------------------- | -------------------------------------- |
| 1 | Named custodians (≥2, genuinely independent)                                    | Required by `readinessBootstrapSchema` |
| 2 | Verifier and collector workload identities, and the workload identity mechanism | `requireReadinessIngestionIdentity`    |
| 3 | Named operators for `COMMERCIAL_APPROVAL`, `LAUNCH_APPROVAL`, `REVOCATION`      | `registry.operators`                   |
| 4 | The eight bootstrap values (approval pack A6)                                   | No defaults exist                      |
| 5 | `maxRegistryAgeMs` and the re-sign cadence                                      | Sets the sales-stop horizon (§5)       |
| 6 | Whether P1363 must be native or an adapter is acceptable                        | §2.1                                   |
| 7 | Approval to approach providers and open accounts                                | Not yet done                           |
| 8 | Confirmation that test fixtures cannot enter production trust                   | Register requirement                   |

---

## 10. What has NOT been done

- No provider was selected, contacted or evaluated commercially.
- No account was opened and no credential was created or requested.
- No custodian, verifier, collector or operator was appointed.
- No key was generated, registered, rotated or revoked.
- `READINESS_DEPLOYMENT_INPUT` remains `null`.
- All four `MARKETPLACE_BUILD_CAPABILITIES` values remain `false`.
- Nothing was committed, pushed or deployed.
