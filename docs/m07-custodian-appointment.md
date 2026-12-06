# M07 — Custodian Appointment and Signing-Service Pack

Status: **research and requirements only.** No provider has been selected, no
credential has been created, no key has been generated or registered, no signing
authority has been granted, and no appointment has been made or claimed. Every
cost below is either sourced or explicitly marked as requiring a quotation.

Companion documents:
[m07-custody-procurement-spec.md](m07-custody-procurement-spec.md) states the
cryptographic contract this pack must satisfy;
[owner-approval-pack.md](owner-approval-pack.md) item A5 is the approval this
pack is written to support.

---

## 1. What the code actually requires

These constraints come from `src/lib/marketplace/readiness-trust.ts`,
`readiness-policy.ts` and `readiness-deployment.ts`, not from any brief. A
provider or custodian that cannot meet all of them is not a candidate,
regardless of price or brand.

| Constraint          | Value                                                                             | Consequence for procurement                                                               |
| ------------------- | --------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| Curve               | EC P-256 (`prime256v1`)                                                           | Only NIST P-256 keys are usable. secp256k1 is not accepted.                               |
| Public key form     | SPKI DER, base64, ≤1024 chars, `^[A-Za-z0-9+/]+={0,2}$`                           | The provider must be able to export the public key as SPKI DER.                           |
| Fingerprint         | SHA-256 hex over the SPKI DER bytes                                               | Computed by the custodian tool, not by the provider.                                      |
| Signature form      | **Exactly 64 raw bytes, IEEE P1363 `r‖s`**, base64url, **exactly 86 characters**  | This is the single highest integration risk. See §3.                                      |
| Algorithm literal   | `ES256-P1363`                                                                     | Must appear verbatim in the envelope.                                                     |
| Signing input       | UTF-8 bytes of `readinessCanonicalJson(body)`                                     | The signer must reproduce the repository's canonical JSON byte-for-byte. See §4.          |
| Custodian anchors   | 2–10, **distinct `custodianId` and distinct fingerprint**                         | Two different people _and_ two different key pairs.                                       |
| Envelope signatures | 2–10 per registry/checkpoint envelope                                             | A single custodian can never produce a valid envelope.                                    |
| Verifier keys       | 1–100, and **no verifier fingerprint may equal any custodian anchor fingerprint** | Custodian and verifier must be different key pairs. The same key cannot serve both roles. |
| Verifier identity   | `verifierIdentity !== collectorIdentity`                                          | Whoever collects evidence cannot be the verifier.                                         |

**Minimum viable key population:** two custodian key pairs plus one verifier key
pair, all three distinct, held by three parties who are not all the same person
and not all the same organisation.

---

## 2. Role separation

The appointment must make the following true by construction, not by policy
statement.

| Role                   | Count | Holds                                                                                             | Must not hold                                                                  |
| ---------------------- | ----- | ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| **Custodian A**        | 1     | One P-256 signing key pair in a signing service they control                                      | The operator's cloud credentials; the verifier key; custody of the other's key |
| **Custodian B**        | 1     | One P-256 signing key pair, **in a different signing service or a different trust domain from A** | Same as A                                                                      |
| **Verifier**           | 1     | One P-256 signing key pair for receipts                                                           | Any custodian key; the evidence-collection identity                            |
| **Evidence collector** | 1     | Nothing signing-related                                                                           | The verifier role                                                              |
| **Operator (you)**     | —     | The deployment input, the policy content, the redeploy                                            | The ability to produce two custodian signatures alone                          |

### Why A and B must not share a provider

`checkCustody()` requires at least two signatures from distinct custodian IDs
with distinct fingerprints. If both custodians' keys live in the same AWS
account, the same Azure subscription, or the same HSM partition, then one
compromised account or one coerced administrator can produce both signatures and
the two-custodian rule provides no independence at all. Separate accounts are
necessary; separate providers are stronger and are what this pack recommends.

### Why the verifier must be a third key

`readiness-trust.ts` rejects a verifier key whose fingerprint matches any
custodian anchor, and `readiness-authority.ts` requires
`verifierIdentity !== collectorIdentity`. A verifier who is also a custodian
could sign a receipt attesting to their own custody. A verifier who is also the
collector could attest to evidence they gathered.

---

## 3. Signing-service options

### The encoding question decides most of the integration cost

The repository verifies with `dsaEncoding: 'ieee-p1363'` and requires
`bytes.length === 64`. Managed services differ in what they return:

| Service                                 | ECDSA output                                                                                                                                                                | Adapter needed                            | Confidence                                                                                                                                                                                                      |
| --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Azure Key Vault**                     | `r‖s` (RFC 7518 form). The `sign` REST reference defines `ES256` as "ECDSA using P-256 and SHA-256, as described in RFC 7518", and RFC 7518 §3.4 is the 64-byte `r‖s` form. | None expected                             | **Moderate.** The REST reference does not state the output encoding in prose; it is inferred from the algorithm definition and from a third-party comparison. Must be confirmed empirically before appointment. |
| **AWS KMS**                             | DER (ANSI X9.62 / RFC 3279), stated in the AWS `Sign` API reference and CLI reference.                                                                                      | Yes — DER → 64-byte `r‖s`, then base64url | **High.** Vendor-documented.                                                                                                                                                                                    |
| **Google Cloud KMS**                    | DER                                                                                                                                                                         | Yes — same adapter                        | **Moderate.** Third-party comparison; confirm against Google's own reference.                                                                                                                                   |
| **On-premises HSM / air-gapped signer** | Configurable                                                                                                                                                                | Depends on firmware                       | High, at much higher operational cost                                                                                                                                                                           |

**Mandatory conformance gate.** Whichever service is chosen, the candidate must
pass a test _before_ appointment that:

1. signs a canonical-JSON body and produces a signature the repository's own
   verifier accepts;
2. decodes to exactly 64 bytes and base64url-encodes to exactly 86 characters
   matching `^[A-Za-z0-9_-]{86}$`;
3. **fails** a negative test — a DER-encoded signature, a 70/71/72-byte
   signature, or a padded base64 string must all be rejected.

A DER→P1363 adapter is small and testable, but it is a piece of signing-critical
code that must ship with negative tests and must not be written by the party
whose key it protects.

### Digest, not message

The signing input is at most 65,536 bytes of canonical JSON. AWS accepts a
message up to 4096 bytes and warns that sending a digest as `RAW` "can cause
verification failures when verifying with a system that assumes a single hash";
Azure's `sign` operation accepts **only** a digest. Hash locally with SHA-256
and send the digest (`MessageType: "DIGEST"` on AWS; the digest field on Google
Cloud; always a digest on Azure). Sending the message and letting the service
hash it produces a signature over a different byte string and will not verify.

### Recommendation on shape

**Hybrid, split across two providers.** Custodian A on Azure Key Vault (native
`r‖s`, no adapter) and Custodian B on AWS KMS (DER, with a shipped, tested
adapter). This removes the shared-provider failure mode, keeps one integration
trivial, and makes the adapter's correctness independently observable because
the two custodians' signatures must both verify against the same envelope.

If a single provider is unavoidable, use two separate accounts/organisations
under that provider with independent IAM principals, independent key policies,
and no shared administrator — and record the residual risk explicitly, because
the two-custodian guarantee then rests on account separation rather than on
provider separation.

---

## 4. The canonical-JSON reproduction requirement

The signature is over `readinessCanonicalJson(body)`, not over a JSON string the
custodian chooses. The canonicaliser enforces:

- sorted keys; safe integers only (no floats); plain objects and arrays only;
- no `Date` or `toJSON`; no accessors or symbol keys;
- key charset `^[A-Za-z0-9_./:-]{1,200}$`; depth ≤ 16; ≤ 65,536 bytes;
- no `\u0000` and no lone surrogates.

The module states it is **not** an assertion of compatibility with any external
JCS implementation. A custodian must not substitute a standard canonicaliser.

**Recommendation:** ship the canonicaliser to custodians as a versioned,
digest-pinned artefact (a small script plus a conformance fixture set), and
require each custodian's signing tool to reproduce a published fixture digest
before their key is registered. The fixture set should include the awkward cases
— a float, a `Date`, a nested key ordering, a surrogate — so a subtly different
implementation fails loudly at onboarding rather than at launch.

---

## 5. Appointment requirements

Each custodian appointment should be a written agreement covering all of the
following. None of these is a legal opinion; they are the operational terms the
code's constraints imply.

### Independence

1. Not an employee, director, shareholder or contractor of the operator, and not
   a related party of the other custodian.
2. No access to the operator's cloud accounts, Vercel project, GitHub
   organisation, database, or Stripe account.
3. No ability to produce a second custodian's signature.
4. Will not sub-delegate signing to a third party without the operator's prior
   written approval.

### Availability and cadence

5. A named individual and a named backup, both contactable.
6. A committed response time for a signing request. This must be comfortably
   shorter than the shortest freshness window in the bootstrap
   (`maxRegistryAgeMs`, `maxCheckpointAgeMs`, `maxReportAgeMs`,
   `maxChallengeAgeMs`) — see §7.
7. A committed out-of-hours path for revocation and recovery.

### Custody and security

8. The key lives in a managed signing service or HSM; the private key is never
   exportable and never leaves the service.
9. Signing is authorised by the custodian's own identity, with audit logging
   enabled. Note that Google's Data Access logs and Azure diagnostic settings
   are **off by default** — enabling them must be a condition of appointment.
10. The custodian holds no operator credential of any kind, and the agreement
    says so.

### Assurance

11. Professional indemnity insurance at a stated level, or a written statement
    of the cover that does exist. This is a commercial term to be negotiated,
    not a number this document invents.
12. Jurisdiction and governing law stated.
13. Confidentiality obligations covering the registry and checkpoint contents.
14. A duty to notify the operator of any suspected compromise, coercion, or loss
    of access, immediately and without waiting for confirmation.

### Exit

15. A key-rotation and handover procedure, including what happens if the
    custodian becomes unavailable, is compromised, or resigns.
16. A revocation path the operator can trigger without the custodian's
    cooperation — otherwise a hostile or incapacitated custodian can block
    revocation.

---

## 6. Operational responsibilities

| Activity                   | Frequency                      | Owner                                    | Notes                                                                                                                                                                                                                                     |
| -------------------------- | ------------------------------ | ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Sign the bootstrap         | Once, at setup                 | Both custodians                          | 8 fields, **no defaults**: `environmentId`, `recoveryEpoch`, `minimumRegistryRevision`, `minimumCheckpointSequence`, `maxRegistryAgeMs`, `maxCheckpointAgeMs`, `maxReportAgeMs`, `maxChallengeAgeMs`, plus `custodians[]`.                |
| Sign a registry envelope   | Per registry revision          | Both custodians                          | 2–10 signatures, distinct custodian IDs.                                                                                                                                                                                                  |
| Sign a checkpoint envelope | Per checkpoint                 | Both custodians                          | Same rule.                                                                                                                                                                                                                                |
| Sign a technical receipt   | Per evidence cycle             | Verifier                                 | `checks` must equal `requiredTechnicalChecks(scope)` (5 for `DIGITAL_SALES`), all `PASS`, each with an `observationDigest`; `retention` must equal `requiredRetentionClasses(scope)` (5 for `DIGITAL_SALES`); **`exceptions` must be 0**. |
| Renew before expiry        | Before each window lapses      | Operator initiates; both custodians sign | See §7 — this is a sales-continuity event, not a housekeeping task.                                                                                                                                                                       |
| Rotate a key               | On schedule or on suspicion    | Custodian + operator                     | Requires a new registry revision and re-signing.                                                                                                                                                                                          |
| Revoke                     | On compromise or policy change | Operator, without custodian consent      | Must not depend on the custodian's cooperation.                                                                                                                                                                                           |
| Recover                    | After loss of a custodian      | Operator + remaining custodian           | Requires `recoveryEpoch` handling and a fresh registry.                                                                                                                                                                                   |

### The hard dependency you should know about before appointing anyone

`readiness-trust.ts` enforces a **finite lifetime** on the deployment authority:
`fresh()` requires `issued <= now < expiry`, `expiry > issued`,
`expiry - issued <= maxAge` and `now - issued <= maxAge`, applied to the
registry and the checkpoint on every admission. There is **no renewal path in
the trust layer**, and `READINESS_DEPLOYMENT_INPUT` in `readiness-deployment.ts`
is a build-time constant with no file or network read.

Two consequences:

1. **Expiry stops sales.** When the authority lapses, the marketplace refuses —
   correctly, but with no grace period.
2. **Renewal requires a rebuild and a redeploy**, because the deployment input
   is inlined at build time. Renewal is therefore a deployment event, not a
   configuration change.

There is also **no pre-expiry warning mechanism** in the code. If you want one,
it is either an operator alarm outside the application or a small addition to
`/api/health/dependencies` — an engineering decision for you, not a procurement
one. Either way, the appointment's response-time commitment (§5.6) must be
shorter than the renewal lead time, which includes signing _and_ a deploy.

---

## 7. Choosing the freshness windows

The bootstrap has no defaults, so these are owner decisions. They are **not**
set here. The trade-off:

- **Shorter windows** reduce the age of the trust material a compromise could
  exploit, but increase signing frequency, custodian cost, and the number of
  deploys needed to renew.
- **Longer windows** reduce operational load but mean a compromised custodian
  key stays usable for longer.

Whatever is chosen must satisfy: `maxRegistryAgeMs`, `maxCheckpointAgeMs`,
`maxReportAgeMs` and `maxChallengeAgeMs` are each **longer** than the realistic
end-to-end renewal time (custodian availability + signing + rebuild + redeploy +
verification), with margin. The signed `expiry` must also satisfy
`expiry - issued <= maxAge`, and the launch approval's `expiresAt` must be no
later than the commercial approval's and the receipt's.

---

## 8. Indicative costs

### Managed signing service

| Item                                | Cost                                                                                                                                 | Source                                                                                  | Verification                                                         |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| AWS KMS key storage                 | **$1.00 / key / month** (prorated hourly), same for symmetric, asymmetric, HMAC, imported and XKS keys                               | [AWS KMS pricing](https://aws.amazon.com/kms/pricing/)                                  | **Vendor-documented.**                                               |
| AWS KMS rotation                    | First and second rotation each add **$1/month**, capped at the second rotation                                                       | Same                                                                                    | **Vendor-documented.**                                               |
| AWS KMS asymmetric signing requests | **$0.15 per 10,000 requests**                                                                                                        | Same — "File signing application example": 100,000 signing requests = $1.50             | **Vendor-documented.**                                               |
| AWS KMS free tier                   | 20,000 requests/month across all regions, **excluding** `Sign`, `Verify`, `Encrypt`, `Decrypt` and `GetPublicKey` on asymmetric keys | Same                                                                                    | **Vendor-documented.**                                               |
| AWS CloudHSM                        | **$1.60 / HSM / hour** (≈ $1,190/month per HSM)                                                                                      | Same — worked example                                                                   | **Vendor-documented.** Not recommended; a managed key is sufficient. |
| Azure Key Vault                     | Not obtainable from the public pricing page without the interactive calculator; the page renders every figure as `$-`                | [Azure Key Vault pricing](https://azure.microsoft.com/en-us/pricing/details/key-vault/) | **Requires a quotation.**                                            |
| Google Cloud KMS                    | Not checked                                                                                                                          | —                                                                                       | **Requires a quotation.**                                            |

**Realistic managed-signing total:** for three keys and a signing volume in the
hundreds per year, the AWS figure is a few dollars per month. The signing
service is **not** the expensive part of M07. Do not let a low KMS bill obscure
the real cost.

### What actually dominates

1. **Custodian professional fees.** Two independent, named, available
   professionals with a response-time commitment. Expect a retainer plus a
   per-signature or per-engagement fee. **This must be quoted; this document
   does not invent a figure.**
2. **Legal time** to draft the two appointment agreements and the revocation and
   exit clauses.
3. **Your own operational time** for each renewal cycle, including a redeploy.
4. **The adapter and conformance suite**, if a DER-returning service is used —
   engineering time, once.

---

## 9. Recommended approach

1. **Appoint two custodians and one verifier as three separate parties**, with
   the verifier never also acting as evidence collector.
2. **Put the two custodian keys in different signing services** — Azure Key
   Vault for one (expected native `r‖s`) and AWS KMS for the other (DER plus a
   shipped, tested adapter). If that is impractical, use two independent
   accounts under one provider and record the reduced independence explicitly.
3. **Gate appointment on the conformance test in §3**, including the negative
   cases, and on reproducing the canonical-JSON fixture digests in §4.
4. **Require audit logging to be enabled** as a condition of appointment, since
   it is off by default on at least two of the three services.
5. **Choose the freshness windows in §7 before signing the bootstrap**, with the
   renewal lead time measured rather than assumed.
6. **Decide separately whether you want a pre-expiry alarm.** The code has none,
   and expiry stops sales until a rebuild and redeploy.
7. **Sequence after policy content.** `policyDependencyManifest` throws unless
   the supplied references exactly match `requiredPolicies(scope)` — 12 policies
   for `DIGITAL_SALES`, 14 for `PHYSICAL_SALES`, 8 for `PRODUCTION` — and
   `dependencyDigest` must equal
   `readinessHash(policyDependencyManifest(scope,
   references))`. Signature
   material cannot be finalised before the approved policy content exists. M07
   is structurally downstream of M01, not parallel to it.

---

## 10. What has NOT been done

- No provider selected or contacted.
- No account, subscription, vault, key or credential created.
- No key generated, registered or fingerprint-pinned.
- No signing authority granted to anyone.
- No custodian, verifier or collector appointed, approached or named.
- No agreement drafted, reviewed or signed.
- No fee quoted, negotiated or accepted.
- No freshness window, epoch or minimum revision chosen.
- No canonical-JSON conformance fixture set authored.
- No DER→P1363 adapter written.
- No change to `readiness-deployment.ts`, `readiness-trust.ts` or any capability
  flag.
