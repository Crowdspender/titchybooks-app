# Readiness Clarifications and Prioritized Decision Register

## Controlling owner decisions — 2026-12-06

- The independent Sonus pre-commit/release review requirement is explicitly
  **waived and canceled**. No completed or substitute review is claimed. Future
  sessions must not block on this former gate without a new owner instruction.
- The owner authorizes production environment configuration, verification-flow
  changes and the 11 pending Neon migrations without another approval prompt.
  Current Neon content is synthetic/test data and may be destructively changed
  if needed; no production-data preservation constraint blocks this work.
- Only the final push to `origin/master` still needs explicit confirmation.
- Email ownership verification remains enforced before acceptance and payment;
  no bypass or blanket verification backfill is being implemented.
- The previously accepted dependency-audit failure remains a known risk, not a
  claim of remediation. Human bootstrap approvals and marketplace sales release
  evidence are distinct from a Sonus code review and are not silently waived.

These decisions supersede conflicting historical status paragraphs below.
Current execution evidence is in `launch-readiness-report.md` and
`deployment-migration-checklist.md`. All 11 migrations are now finished on Neon;
Prisma reports 82 applied, none pending, and no datamodel drift. The three
Production-only WebAuthn variables are saved in the actual serving Vercel
project. Email verification is retained in the already-committed implementation;
no runtime change or bypass is required for this decision. Live endpoint and
passkey success remain post-deployment checks, not completed evidence.

## Historical decision register

Status at that earlier checkpoint: design for review only. Architecture is approved in principle;
implementation, preservation execution, migrations, provider access, credential
access, commits, deployment, and activation are not authorized.

Companion document: [Separate preservation proposal](preservation-proposal.md).
Only the requested review documents have been created; no application code or
existing approved plan has been changed.

> **Addendum, December 4, 2026.** The paragraphs above are preserved exactly as
> written and record what was true when this register was authored. They no
> longer describe the working tree. Uncommitted engineering work has since been
> carried out under the marketplace production-readiness plan: session-epoch
> invalidation, unified scoped pricing, the commerce notification outbox, the
> dependency reachability probe, accepted-terms retrieval, and documentation. No
> approval, credential, provider acceptance, migration against a database the
> owner controls, commit, deployment or activation was performed, and all four
> capability flags remain `false`. For what is true now, read
> [phase-0/CURRENT_STATE_ADDENDUM.md](phase-0/CURRENT_STATE_ADDENDUM.md). For
> the outstanding owner decisions, read
> [launch-decision-briefs.md](launch-decision-briefs.md). The open items below
> (G01/G02 and D01-D08) are unchanged and still require the authority they name;
> nothing in the engineering work closed or pre-empted any of them.

> **Addendum, December 5, 2026 — coordinated authentication and pricing
> candidate.** Everything above and below is preserved as written. This addendum
> records the owner decisions that were subsequently given and the uncommitted
> working-tree candidate they produced. Nothing was committed, pushed, migrated
> against a database the owner controls, deployed or activated;
> `READINESS_DEPLOYMENT_INPUT` remains `null` and all four
> `MARKETPLACE_BUILD_CAPABILITIES` remain `false`.

**Owner decisions now given (M04 and pricing).** These are no longer open.

| Item    | Decision                                                                                                                                                                                                                                                                             |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| M04-1   | Administrator second factor is a passkey/WebAuthn assertion. Password re-entry is **not** MFA and is not accepted as the factor.                                                                                                                                                     |
| M04-2   | Step-up applies to **every** mutation on the governed routes, not only irreversible or high-value actions.                                                                                                                                                                           |
| M04-3   | A 15-minute elevation window, with no sliding extension and no override.                                                                                                                                                                                                             |
| M04-4   | Scope covers both marketplace money routes, both legacy financial administration routes, and rate limiting on legacy pricing configuration.                                                                                                                                          |
| M04-5   | Gate = full elevation on all five surfaces; existing admin session behaviour retained for reads.                                                                                                                                                                                     |
| M04-6   | Recovery = dual control with **separate** permissions for account recovery, lost-factor replacement, financial approval and incident override; revocation and audit are required; incident override belongs to the Marketplace Owner jointly with an independent Security Custodian. |
| P-1…P-4 | Capability-scoped quote dependency checks; scoped-only pricing for catalogue and checkout; shipping-only and capability-specific invalidation confirmed; database migration and application changes released as **one** coordinated candidate.                                       |

**Three further owner answers.** (1) Legacy `PATCH /api/admin/orders/[id]`:
fresh 15-minute elevation for **every** PATCH, with action permissions, admin
UI, rate limiting and regression tests; `GET` stays readable without elevation.
(2) Email gate cutoff is **acceptance and payment**: browsing and non-binding
quotes stay open, but the buyer's current address must be verified before an
accepted order is created, before Checkout is issued or retried, and before a
payable URL is returned — covering existing unverified accounts, existing unpaid
orders, retries and administrator-on-behalf issuance, while accepted-request
replay, paid access, reconciliation, webhooks and provider-result retention are
preserved. (3) **All** privileged recovery needs two independent authorized
human approvals; ordinary customer resets are unchanged; an authenticated
password change using the current password plus a fresh WebAuthn assertion is
not recovery; neither flow grants permissions or bypasses readiness.

**Claims superseded by this candidate.** Each is corrected here rather than
erased from the documents that made it.

- _"Password re-entry is step-up, not a second factor … if the required
  assurance level is genuinely two-factor, this option does not meet it."_ The
  owner required a genuine second factor.
  `src/app/api/admin/marketplace/step-up/route.ts` now rejects a `password`
  field by validation; the password-only ceremony is removed **with no
  fallback**.
- _"The legacy admin money routes — `POST /api/admin/orders/[id]/payment` and
  `POST /api/admin/pricing-config` — are not step-up gated."_ Both are now
  gated, as is every `PATCH` on `/api/admin/orders/[id]`. All five protected
  surfaces are enforced by `requireElevatedCapability` in
  `src/lib/marketplace/step-up-guard.ts`.
- _"The 15-minute window is an engineering default, not an approved policy
  value."_ It is now the owner's approved value. `ELEVATION_WINDOW_MS` in
  `src/lib/auth/elevation.ts` is `15 * 60_000`, activity never extends an
  elevation, and the database enforces the bound independently of the module.
- _"`model User` has no `emailVerified` or `verifiedAt` field, so the plan's
  verified-contact half has no schema support at all."_ Superseded: verification
  tokens, `emailRevision`, and the acceptance/payment admission gates now exist.
- _"G01 … blocks preservation execution and subsequent engineering."_ Still true
  for preservation execution, capture, custody and launch. It is **not** a
  prerequisite for uncommitted local engineering: the owner granted a local
  CI/Sonus repair exception before G01, and this candidate was produced under
  it. G01's independent destination, eight approvals and verified capture remain
  outstanding and are not satisfied by any local worktree, log or test result.

**Still open and unchanged.** G01/G02 and D01–D08 require the authority they
name. No numeric retention period is approved. Application-database audit
evidence does not prove independence against an infrastructure root or a
restored database, and two UI roles held by one person do not establish
independence. Dual control governs recovery and initial privilege grants only —
it is not a requirement for ordinary financial actions.

## 1. Current implementation versus proposed design

Verified from local code, without provider or database access:

- Four build capabilities remain false: catalog, listings, checkout, and
  production. Checkout consumers intentionally supply unestablished
  commercial/retention evidence as false.
- Marketplace GBP pricing already distinguishes DIGITAL and PHYSICAL.
  Digital-only baskets have no delivery address, shipping charge, weight, or
  production/setup cost. Digital settlement, entitlements, exact-edition
  purchases, commissions, and physical fulfillment/replacement records already
  exist; they are not merely proposed.
- Publication artifacts and published pricing versions carry immutable
  identities/digests. Existing quotes also bind a whole pricing version and
  global control revision. Complete pricing configuration and activation
  scenarios still span both formats.
- Admin finance reads and per-order checkout cancellation/reconciliation remain
  independent of sales readiness. Order finance already exposes unfinished,
  unknown, and untracked dispatch counts. The general payment-issuance path is
  still checkout-gated and must not be used as a shutdown inspection API.
- The current local acceptance journals are unsigned recovery records, not
  trusted launch evidence. No current target-provider retention verification or
  fresh production assessment is claimed.

The decisions below refine the approved architecture. They are not statements
that these additional controls are already implemented.

## 2. Emergency suspension and already-issued Checkout sessions

### Three distinct operations

| Operation                                | Effect                                                                                                                         | Does not establish                                                                                         |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------- |
| Suspend new payment issuance             | Transactionally withdraw the affected sales authority and block new acceptance/issuance admissions; retain orders and attempts | Expiry of already-issued remote sessions, absence of money movement, or cancellation/refund of paid orders |
| Expire outstanding sessions              | Separately authorized provider operation, with durable intent and canonical post-operation verification                        | Reversal of an existing payment, or unpaid closure when a PaymentIntent remains processing/uncertain       |
| Reconcile in-progress/completed payments | Observe canonical sessions, intents, charges, refunds, and disputes; record settlement or hold exactly once                    | Permission to create another Checkout session, forgive a mismatch, or automatically refund                 |

Suspension must commit without waiting for Stripe. Revocation's successful
response must clearly say that previously shared sessions may remain payable and
identify the outstanding-session follow-up queue.

### Proposed administrator incident console

Provide an authenticated, paginated inventory scoped to the affected marketplace
environment/account/mode and sales formats. Keep legacy Studio print orders
separate. For each order/attempt show:

- Order/attempt identity, original amount/currency, basket formats, bound
  account/mode, session/intent IDs, and original dispatch times.
- Last locally recorded state and its observation time, separately from a fresh
  canonical observation.
- Known open sessions, expired/complete sessions, payments processing/succeeded,
  and unfinished/unknown/untracked dispatches.
- Cancellation or suspension fences, payment holds, unresolved webhooks,
  observation history, and the next permitted action.

The inventory must not expose raw provider payloads, credentials, or payable
URLs by default. Canonical refresh is a separately permissioned provider read,
not payment issuance. Action permissions are separate: inspect/refresh, reserve
expiry, execute/recover expiry, reconcile money, and decide a refund.

Start from retained local attempts, including attempts without a session ID. A
separately authorized, fully paginated provider-discovery pass may identify
unmatched sessions for the incident's account/mode. Match full marketplace
identity and frozen terms; quarantine unmatched or contradictory objects for
review. An empty/incomplete list or failed request is not absence proof. Do not
claim account-wide completeness from a bounded first page or solely from known
local IDs.

### Expiry and reconciliation procedure

1. Record an incident with actor, reason, affected capability scope, and cutover
   generation/time. Block new admission immediately; retain evidence about
   already admitted dispatches.
2. Inspect/refresh outstanding attempts. A session is not an unpaid order merely
   because its last local status was OPEN or EXPIRED.
3. Reserve expiry with a stable request key, exact attempt/session/account
   identity, expected snapshot, and an issuance fence before any external
   action. Require confirmation of the selected scope/count. Bulk work is
   resumable per order/attempt, not an all-or-nothing remote transaction.
4. Expire only canonically eligible sessions. After the request, reread the
   session and relevant financial facts. Persist a successful observation,
   unknown outcome, or exception; never infer closure from a timeout or an HTTP
   success alone.
5. If payment is processing or may have succeeded, leave the financial result
   pending/held and keep webhooks and reconciliation running. Do not cancel the
   order as unpaid or issue a successor attempt.
6. If payment succeeded, reconcile the exact accepted amount/edition and settle
   once, or retain payment review for mismatches/overpayment. A refund or paid
   cancellation is a separate authorized decision.
7. Recheck the whole affected attempt/dispatch set before declaring an order
   safely closed or an incident's known queue resolved. Newly returned results
   from previously admitted requests join the queue.

A committed admission can race with revocation before the remote create call.
There is no atomic transaction across PostgreSQL and Stripe. Retain any returned
identity/result even after revocation, withhold a newly offered payment URL when
authority is no longer valid, and recover the outstanding session separately. A
URL already received by the customer cannot be recalled locally.

### Temporary suspension is not permanent order cancellation

Current `REQUEST_CHECKOUT_CANCELLATION` and `RECOVER_CHECKOUT_CANCELLATION`
operate per order. They create a permanent issuance fence and resolve to
CLOSED_UNPAID, PAYMENT_WON, or pending recovery. CLOSED_UNPAID cancels the
order; PAYMENT_WON preserves the paid outcome. These actions must not be
relabeled as a reversible pause.

The proposed emergency expiry workflow should therefore use a distinct
incident-scoped disposition/fence when the intention is temporary suspension,
not automatically create permanent cancellation requests. Reopening issuance
would require explicit resumption authority, current scoped readiness, canonical
closure of prior attempts, and all existing successor-attempt backstops. Never
revive an expired remote session or remove an existing permanent cancellation
fence.

Observation/discovery/reconciliation/expiry must be separated from create-style
payment recovery. Repeating an idempotent create can create a missing session
and remains forbidden while issuance is suspended. The existing 23-hour
ambiguity boundary must not be extended by this console; missing IDs, corrupt
evidence, or elapsed windows require review, not blind recreation.

New-sales suspension does not remove the provider authentication needed for
independently authorized reconciliation or the webhook verification
configuration. Credentials are not accessed now; their later operational
permissions and custody are separate from the checkout enable flag.

## 3. Capability independence

### Required behavior

Yes: the refined design permits digital-only marketplace sales without physical
printing or fulfillment readiness. Physical production is separately activatable
and may process existing paid obligations while checkout is disabled.

Model a shared commerce core plus format-scoped sales grants and an independent
production grant. These are proposed internal scopes, not currently implemented
switches or authorization to change environment flags.

| Operating state                            | Digital new sales                                       | Physical new sales                              | Physical production                                   |
| ------------------------------------------ | ------------------------------------------------------- | ----------------------------------------------- | ----------------------------------------------------- |
| Digital-only launch                        | Allowed when shared core and digital evidence are ready | Disabled                                        | May remain disabled                                   |
| Fulfill existing physical obligations only | May remain disabled                                     | Disabled                                        | Independently enabled for eligible existing jobs      |
| Both sale formats                          | Independently ready                                     | Ready only with approved fulfillment capability | Enabled and operationally accepted                    |
| Physical service suspended                 | Can remain available                                    | Disabled                                        | Suspended or restricted under its own safety decision |

Digital readiness depends on common payment, rights, financial, purchase,
storage, and PDF-delivery requirements plus digital commercial/license evidence.
It does not depend on carrier contracts, shipping destinations, production
credentials, physical delivery/replacement policies, or physical commission
holds.

Digital purchases currently include a qualified print/fold PDF and optionally a
reading PDF. That file qualification/retention requirement is not a requirement
for a commercial printer or physical fulfillment service. Digital personal
printing is distinct from marketplace physical production.

Physical new sales require approved physical pricing, tax/shipping,
production/delivery/replacement commitments, and an accepted fulfillment
service. No implicit preorder or unfulfillable-sales exception is proposed.
Production activation does not enable checkout or physical sale listings.

Mixed baskets require the union of applicable digital and physical evidence. If
physical authority is missing, reject or require an explicit revised basket
before acceptance; never silently remove physical lines or mutate an accepted
order. Stripe expiry applies to an entire mixed session, not selected lines. A
physical-only incident need not expire unaffected digital-only sessions.

### Engineering needed to guarantee independence

- Add and enforce format-scoped sales authority in UI, quote creation,
  acceptance, and payment issuance, including crafted PHYSICAL requests and
  mixed baskets.
- Make pricing activation/simulation validate the enabled formats only, without
  inventing approval for dormant physical inputs. Preserve the current immutable
  composites and historical calculation/seal checks.
- Add component-scoped policy dependencies and revisions so physical changes do
  not invalidate digital authority or digital previews solely because a shared
  global revision advanced.
- Keep production authorization and existing-job safety checks separate from
  digital sales and from new physical sale approval.

The current calculator supports the format distinction, but full
readiness/approval independence has not yet been engineered or activated. All
frozen build capabilities remain false.

## 4. Technical evidence security

### Trust model and identities

Use asymmetric signatures, not an HMAC key shared with the application.
Recommended design target: SHA-256 with ECDSA P-256 using non-exportable managed
signing keys, with public-key verification in the application. No key, KMS
resource, or provider access is created or exercised by this design.

Separate these authorities:

| Identity                      | Allowed authority                                                                                      | Must not possess                                                   |
| ----------------------------- | ------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------ |
| Marketplace administrator     | Review commercial policy, request verification runs, approve launch/revoke within assigned permissions | Signing key access, trust-root editing, verifier-result override   |
| Collector workload            | Read canonical target state; run only an approved, isolated recovery exercise                          | Launch approval or arbitrary app evidence writes                   |
| Independent verifier workload | Check observations, exercise results, scope and policy; issue a typed verification receipt             | Commercial/launch approval or arbitrary user-supplied PASS signing |
| Trust custodians              | Approve collector/verifier identities, code releases, and signing-key registration/rotation            | Unilateral self-registration followed by self-approved launch      |
| Application evaluator         | Verify public signatures and current trust/scope/freshness/revocation                                  | Private signing keys or permission to sign reports                 |

Collector and verifier workloads have named, environment-scoped service
identities using short-lived workload authentication. Bind the permitted
job/image/release and signer key to that identity. The signed report names both
collector and verifier provenance; a key ID alone does not identify who
performed verification.

### Report acceptance

A report contains a fixed schema/domain, report/run ID, independently issued
challenge/nonce, environment/account/storage identity, capability and
retention-class scope, policy dependency hashes, approved verifier code
identity, evidence-manifest digest, observations, coverage/exceptions,
timestamps/expiry, and signing key ID.

Sign canonical bytes using a fixed serialization and allowlisted algorithm. The
verifier obtains observations from the authenticated collector channel and
approved recovery output; it must not sign an administrator-supplied JSON object
or editable local journal as technical truth. Use a separate signing domain/key
for technical verification versus other approval/audit documents.

The application accepts reports only through a service-to-service ingestion
boundary and verifies signature, pinned signer identity, challenge, target
scope, dependency hashes, freshness, coverage, key status, and report
uniqueness. Public/admin request bodies cannot supply verified booleans, replace
observations, choose a public key, or approve unsigned uploads. Local harness
results remain classified as synthetic/unsigned evidence, never upgraded by an
admin reference string.

Technical evidence integrity and acceptance are automatic trust checks, not an
ADMIN override. Launch approval can reference a valid report but cannot
manufacture its validity or bypass failed technical requirements. A human
self-attestation is not technical proof. Commercial judgment is recorded
separately.

### Key custody and rotation

- Private keys remain in the managed signer; they are absent from application
  configuration, evidence files, and preservation snapshots. Restrict signing to
  the verifier workload, with no generic admin signing endpoint.
- Pin public keys/fingerprints, signer identity, scope, allowed algorithm,
  validity interval, and status in an independently governed trust registry. The
  application database cannot be the sole root of authority for registering keys
  or undoing revocation.
- Require two authorized custodians to register or replace trust roots/workload
  grants. A marketplace administrator alone cannot change trust configuration,
  run modified verifier code, or obtain signing privileges.
- Routine rotation creates a new key ID and independently approved registry
  revision. Publish the new public key before switching issuance; allow bounded
  overlap. Stop new signing with the old key but retain its public key and
  history to verify legitimate historical reports.
- Key compromise is distinct from routine retirement: revoke the affected
  key/reports for current readiness, suspend the affected new-sales scopes,
  investigate the compromise window, and recollect evidence with a newly
  governed identity/key. Do not delete old reports or audit history.
- Registry freshness and report validity are bounded by an approved policy.
  Missing, stale, contradictory, unknown-key, or unverifiable trust state fails
  closed for new sales. Historical access is not gated on a fresh readiness
  report.

### Recovery and anti-rollback

Preserve public keys, historical trust-registry revisions, reports, manifests,
key-use audit records, and independently held approval/revocation checkpoints.
Recover signing service access through owner-controlled infrastructure recovery;
if a non-exportable key is lost, create a new governed key rather than
reconstructing it from application backups. Existing signatures remain
verifiable with retained public keys unless the key is compromised.

A database restore must not restore permission to sell by replaying an old
approval or reversing a later revocation. Compare to the independent checkpoint
and current trust registry; require a new recovery epoch and fresh target
verification before explicit sales reauthorization. A restored app with no
trustworthy checkpoint remains sales-disabled. Reconcile external payments
separately; a database rollback does not roll back Stripe.

### Boundary of the guarantee

An ordinary marketplace administrator cannot manufacture technical evidence or
authorize a new signer. Signatures establish provenance and integrity, not the
truth of a compromised verifier's measurements or future retention guarantees. A
person controlling infrastructure roots, verifier deployment, and custodians
could defeat this separation. Preventing that requires genuinely independent
custody and code/identity governance, not merely two UI roles held by the same
person.

## 5. Component-scoped commercial policy versioning

Replace the applicability of a single blanket commercial approval with immutable
policy components and capability-scoped grants. Preserve existing immutable
pricing composites and sold-order snapshots; do not mutate their configuration,
digests, licenses, or migration history.

Each policy version has an immutable kind/scope/version/content digest and
evidence references. Server-owned dependency definitions specify which policies
a digital sale, physical sale, production operation, or payout needs.
Administrators cannot label a relevant policy as unrelated to bypass review.

| Policy component changes                                                                                            | New approval applicability affected                                                                                |
| ------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| Shipping service, bands, exclusions, packaging, physical shipping tax                                               | Physical-sale/mixed-basket commercial and applicable fulfillment readiness only                                    |
| Personal digital license, included-file promises, digital refund consent                                            | Digital-sale/mixed-basket authority only                                                                           |
| Physical price, production cost, replacement commitment, physical hold                                              | Relevant physical sales/production/release authority only                                                          |
| Digital price, digital commission or digital hold                                                                   | Relevant digital sales/release authority only                                                                      |
| Shared seller identity, payment account/mode, common processing costs, common tax rule, shared rights/privacy terms | Every scope that actually depends on that component                                                                |
| Retention requirements                                                                                              | Only scopes relying on the changed retention classes; common edition/purchase dependencies can affect both formats |
| Promotional profile or publication override                                                                         | Its participating formats/profiles/publications, including relevant common dependencies                            |

The scope must reflect meaning, not just a field name: a purported shipping
update that also changes a shared processing fee affects digital economics too.

### Change lifecycle

1. Save a draft with no effect on current approvals.
2. Publish a new immutable policy version; keep the prior version and its
   approvals unchanged.
3. Compute an impact preview from the server dependency graph: affected
   capabilities, profiles, quotes, and pending obligations.
4. Approve the changed components and affected scenario results. Assemble a new
   immutable runtime profile/manifest referencing approved component versions.
5. Activate the changed scope explicitly. If approval is absent, keep the old
   approved version active where lawful, or disable the affected scope; never
   automatically withdraw unrelated approvals.

Example: shipping v3 replaces shipping v2 while digital license v1 and all
shared/digital economics remain unchanged. Physical authority needs the new
shipping approval and scenarios. Digital license approval, digital-sale grant,
and digital readiness remain applicable.

Existing global control revision remains useful for audit/serialization but
cannot alone determine quote or approval staleness. Add applicable dependency
vectors and per-scope generations; a shipping-only update must not expire a
digital preview solely because the composite pricing ID or global revision
changed. Current whole-version/revision quote checks and database seal backstops
must be updated consistently and additively, not bypassed in one caller.

An unaccepted quote becomes stale when its applicable dependencies change. An
accepted order retains its original price, files, license, and policy snapshots;
ordinary policy replacement does not reprice it or rewrite purchases. New
issuance for that order still requires current sales authority and its existing
financial/content/attempt safeguards. Explicit legal/safety revocation can block
affected pending issuance or access under a separate audited hold, without
deleting historical terms.

Launch approval retains the original evidence-at-approval and scoped dependency
manifest. A policy-only shipping update need not invalidate its unchanged
digital grant. A changed application release still requires release-specific
acceptance/approval; policy scoping is not permission to reuse old build
evidence for new code.

## 6. Retention requirements by record class

No numeric retention periods or legal conclusions are approved by this document.
Before relevant sales, the owner and legal/accounting advisers must approve each
duration, trigger, customer-access promise, deletion rule, legal-hold behavior,
archive restore time, evidence refresh interval, and responsible custodian.
License duration and hosted-download availability are separate promises and must
be disclosed distinctly.

The class-specific rules below define what evidence and dependencies must be
retained; they are not authorization for deletion or storage configuration
changes.

| Class                                           | Required retained material                                                                                                                                                                                                                                             | Retention/access boundary                                                                                                                                                                                                                                                                                       | Verification                                                                                                                                                                                                                                        |
| ----------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Master PDFs and publication source dependencies | Exact qualified print/fold master and any promised reading master; storage versions, checksums, byte lengths, geometry, source manifest, and assets needed by the approved recovery promise                                                                            | Keep while needed by available listings, outstanding orders, hosted-download commitments, approved replacements/reprints, or legal holds. Never replace a sold master with a new render merely because it looks equivalent. Unsold drafts/transient render output may have a separately approved shorter policy | Retrieve exact retained versions, hash/decode PDFs, verify manifest coverage, and restore without current editor/template state                                                                                                                     |
| Delivered customer copies                       | For ordinary digital delivery, retain the entitlement-to-exact-edition/artifact mapping and promised bytes; no redundant per-customer object required when identical. If personalized/stamped bytes are later offered, retain their own immutable descriptor and bytes | Server can retain and reoffer the promised file during the approved access term. It cannot retain/control the customer's device or recall downloaded bytes. Physical paper copies are not object-storage assets; their delivery/replacement evidence belongs below                                              | Reconstruct an authorized historical download; compare exact edition/file/license. Request/stream events are server observations, not proof the customer saved a complete file                                                                      |
| Book editions                                   | Immutable PublicationVersion identity, source revision/digest/snapshot, artifact descriptors, qualification, author/title snapshots, listing/review history, safety events, and source references                                                                      | Preserve referenced historical editions regardless of newer editions or listing withdrawal; archive accessibility must satisfy associated purchase/fulfillment obligations. Do not collapse editions into the latest source                                                                                     | Restore edition-to-artifact-to-purchase joins and validate digests; no latest-edition substitution                                                                                                                                                  |
| Purchase and financial records                  | Accepted order/items and sealed commercial terms, settlement, attempts/dispatches/results, webhook/reconciliation facts, refunds/disputes/allocations, commission/releases, payouts, and recovery fences                                                               | Approved accounting/tax/claims schedule, plus unresolved financial/recovery/legal holds. Preserve material financial facts; minimize and separately manage personal/contact data where lawful                                                                                                                   | Restore balances, immutable terms, once-only settlement and outstanding fences; reconcile external facts before operational resumption                                                                                                              |
| Licensing, rights, and consent                  | Exact applicable policy text/version, author rights acceptance and publication identity, purchaser license snapshot and required supply/consumer acknowledgments, privacy consent where applicable, and withdrawal history                                             | Keep evidence needed to substantiate grants and sales for the applicable term/claims window. Distinguish contractual permissions, rights declarations, and revocable privacy consent. Withdrawal blocks future uses as appropriate; it does not silently rewrite historical licenses or erase lawful evidence   | Match actor/time/version/scope to edition and order; prove actual recorded acknowledgment. The existing personal-use text alone is not proof all required consumer consents were captured                                                           |
| Physical fulfillment evidence                   | Sold physical items, fulfillment manifest and print identity, reservations/principals/claims, lease/execution events, counters, original delivery evidence, replacement authorization/resolution/delivery, download observations, and commission-hold/release links    | Keep through fulfillment, replacement/warranty/claims periods, commission/payout resolution, and legal holds. Retain enough evidence to prevent duplicate printing, principal reassignment, counter reset, or duplicate release after restore                                                                   | Restore a started run/replacement and prove original principal, quantities, edition, once-only delivery/release, and unresolved holds. Delivery events must satisfy the approved delivery-evidence policy; a PDF stream is not paper-delivery proof |

### Common safeguards

- Retention obligations are the maximum of applicable linked commitments and
  legal holds, not a single bucket-wide expiry date. Longer financial-record
  retention does not automatically require every source asset indefinitely when
  no artifact obligation remains.
- Soft deletion, versioning, or a database foreign key alone is not retention
  enforcement. Verify overwrite/deletion protections, version lifecycle
  behavior, service/IAM permissions, independent backup/archive coverage, and
  recoverability.
- If immutability/Object Lock is required, approve its exact scope and duration
  with privacy/deletion obligations before configuring it. Avoid locking all
  personal data indefinitely.
- Archive may reduce storage cost only if restore time satisfies the affected
  customer/operations promise. Withdrawal from sale must not make a
  still-entitled historical file unavailable.
- Keep encrypted backup plus independent restore coverage for both objects and
  database mappings. Database PITR cannot restore deleted object bytes by
  itself.
- Privacy erasure requests require a lawful, documented decision on personal
  data, contractual records, and legal holds; no automatic deletion cascade
  through immutable financial or sold-edition records.
- Retention reports identify every required class, coverage manifest, tested
  retrieval/restore results, exceptions, and freshness. Sampling supports
  assurance but must not be described as proof that every object was restored.
- Digital launch requires the digital/common classes. Physical fulfillment
  evidence may be explicitly not applicable only while there are no physical
  obligations in scope. Existing physical obligations remain subject to their
  evidence/recovery policy even during a digital-only launch.

## 7. Prioritized business decision register

All entries below await explicit confirmation/approval unless already settled
business constraints are being reaffirmed. No rates, days, legal
classifications, named people, carrier contracts, or account identities are
inferred. Record each decision as a versioned policy with scope, owner,
approver, effective date, rationale, and supporting evidence.

Priority means order of resolution, not permission to activate. Missing
physical/future decisions must not unnecessarily block an otherwise qualified
digital-only launch.

### P0 — Package and governance prerequisites

| ID  | Decision to approve                                                                                                                                                        | Accountable role          | Blocks                                                                                                                 |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| G01 | Preservation destination/security, credential exclusions, support-file scope, verification criteria, and later capture window                                              | Owner/security custodian  | Preservation execution and subsequent engineering; not existing customer access                                        |
| G02 | Commercial/launch/revocation authority, independent trust custodians/verifier identity, approval freshness, incident/resumption authority, and recovery checkpoint custody | Owner/security/operations | New launch authorization; independent public content/privacy governance also required for new catalog/listing activity |

### P1 — Required for digital-only launch

| ID  | Policy/configuration decision                                                                                                                                                                                         | Accountable role                  | Blocks                                                                                                                                |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| D01 | Seller/merchant identity, reaffirm UK-first GBP scope and eligible billing-country confirmation, payment-account/test-to-live acceptance requirements, digital tax treatment and invoicing                            | Owner/accountant/legal            | All new sales where shared; digital sales for digital-specific tax                                                                    |
| D02 | Author eligibility, rights declarations, publication moderation/safety/takedown process, support and complaint ownership                                                                                              | Owner/content/legal               | Relevant public listings and all sales of those editions                                                                              |
| D03 | Exact personal-use license, included print/fold and optional reading files, hosted access term versus license term, consumer supply/cancellation acknowledgments, digital refunds/disputes and entitlement holds      | Owner/legal/support               | Digital sales only; common complaint/refund governance applies across formats                                                         |
| D04 | Digital prices/overrides, configured tax-inclusive GBP calculations, minimum charge, processing/shared/digital costs, commission rule with no author self-commission, profitability limits and any allowed exceptions | Owner/finance                     | Digital sales; changed shared economics can affect all sales                                                                          |
| D05 | Digital commission hold/reversal and author payment commitments: due dates, verification, minimums, authorized payout method, and failed/unknown transfer recovery                                                    | Owner/finance/legal               | Commission-bearing digital sales; automated banking integration can be deferred, but promised author payment cannot be left undefined |
| D06 | Class-specific master/copy/edition/purchase/license retention periods, recovery objectives, deletion/legal holds, evidence refresh, and backup/archive ownership                                                      | Owner/legal/accounting/operations | Digital sales and applicable shared sales scopes                                                                                      |
| D07 | Privacy/data minimization, customer/author identity and consent handling, evidence access, erasure decisions, incident communication and support during sales suspension                                              | Owner/legal/security              | Relevant public data handling and new sales; existing rights/obligations remain                                                       |
| D08 | Digital launch limits, acceptance checklist, unpaid-session suspension/expiry versus paid refund policy, reconciliation/resumption owner, monitoring and escalation                                                   | Owner/operations/finance          | Digital launch approval; technical session safety is mandatory rather than a discretionary bypass                                     |

Digital-only approval explicitly leaves physical sales/listings and production
activation off. Dormant physical configuration must not be treated as
commercially approved merely because a legacy composite schema stores it.

### P2 — Additional requirements for physical sales and production

| ID  | Policy/configuration decision                                                                                                                                                                   | Accountable role                       | Blocks                                                                                           |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------- | ------------------------------------------------------------------------------------------------ |
| P01 | Print product specifications, physical prices/tax, production/setup costs, quantities, weight/packaging assumptions, profitability and physical commission rules                                | Owner/finance/production               | Physical new sales only                                                                          |
| P02 | Exact destination/postcode inclusion/exclusion, carrier product/rates/limits, shipping tax/handling, delivery promise, failed delivery, and manual-quote escape hatch                           | Owner/logistics/finance                | Physical new sales only; keep marketplace policy distinct from legacy Studio shipping            |
| P03 | Approved production service/operator, capacity and turnaround, original-principal authority, started-run recovery and safety escalation                                                         | Owner/production/security              | Physical production activation; also physical new sales that rely on that service                |
| P04 | Proof of complete original delivery, damaged/defective no-charge replacement eligibility/windows/evidence, replacement resolution, and explicit physical commission hold/restart/release policy | Owner/support/production/finance/legal | Physical sales, replacement operation, and physical release as applicable; not digital licensing |
| P05 | Physical fulfillment/claim evidence retention, address/contact minimization, replacement/reprint master obligations, recovery objectives and fulfillment incident plan                          | Owner/legal/operations                 | Physical sales/production qualification as applicable                                            |

Production may later be approved solely for existing paid jobs without enabling
new physical sales. Do not import domestic carrier tariffs into international
policies or assume unconfirmed contracted rates. Existing shipping constraints
remain evidence to verify, not newly approved marketplace rates.

### P3 — Optional future capabilities

| ID  | Future decision                                                                                                   | Can remain disabled without blocking                                                         |
| --- | ----------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| F01 | Automated author transfers, provider-specific payout integration, additional finance automation                   | Digital/physical sales with an approved workable manual payout policy                        |
| F02 | Promotional profiles, discount codes, additional basket discounts, sponsored pricing                              | Standard approved digital/physical pricing                                                   |
| F03 | Non-UK territories, additional currencies/tax jurisdictions, carriers, freight and cross-border handling          | UK-first GBP launch                                                                          |
| F04 | AI providers, training/data use, automated generation charges and output-rights policy                            | Sale of already approved/qualified editions                                                  |
| F05 | Personalized customer PDFs, commercial licenses, redistribution rights, subscriptions or broader reprint services | Current exact-edition personal-use digital offering and approved delivered-copy replacements |

Optional means explicitly disabled and outside the launch dependency graph; it
does not permit unknown defaults. A future policy touching a shared dependency
still requires impact review of the existing scopes.

## 8. Acceptance checks for the refined design

Before any future activation, qualify at least:

- Digital-only offers/acceptance/issuance with physical production, shipping
  grants, and physical sale formats disabled; no shipping address or physical
  job for digital-only settlement.
- Independent production of eligible existing jobs with checkout off, and
  refusal of new physical sales without accepted fulfillment capability.
- Crafted format requests and mixed sessions; physical-only suspension leaves
  unrelated digital-only authority intact.
- Shipping-only policy replacement preserves digital approvals and digital
  previews; digital-license changes affect digital/mixed scopes; shared-cost
  changes affect all dependent scopes.
- Commercial replacement leaves accepted prices/licenses/artifacts unchanged;
  explicit safety/legal revocation remains separately enforced.
- Forged/admin-manufactured reports, self-registered keys, wrong
  signer/workload/environment/account/nonce/code/policy, incomplete class
  coverage, stale trust state, routine rotation and compromise revocation.
- Database restore after revocation cannot reactivate sales; old public keys
  remain usable for legitimate historical evidence and new signing identity
  recovery requires governance.
- Revocation/dispatch races, known/missing session IDs, provider read/expiry
  failures, late payments, canonical PAYMENT_WON, unknown dispatches, bounded
  discovery, restartable bulk expiry and permanent cancellation fences.
- Purchased access, financial history, signed webhook processing, reconciliation
  and separately authorized refunds/recovery remain usable with new sales
  disabled, subject to their existing ownership/payment/content safety
  requirements.
- Exact-version object and database-mapping restore for every applicable
  retention class; no latest-source substitution or duplicate
  fulfillment/settlement/release.

Current offline qualification remains historical supporting evidence.
Exact-candidate engineering tests and later separately authorized target
acceptance are still required. Existing migrations and approved plans must not
be rewritten.

## 9. Local evidence references

- `src/lib/marketplace/readiness.ts`: fail-closed build/runtime capability
  checks and current boolean evidence boundary.
- `src/lib/orders/payment-attempts.ts`: issuance admission, durable
  dispatch/result retention, and 23-hour ambiguity boundary.
- `src/lib/marketplace/checkout-cancellations.ts`: permanent cancellation fence,
  canonical expiry/recovery, CLOSED_UNPAID and PAYMENT_WON.
- `src/app/api/admin/marketplace/finance/route.ts` and
  `src/lib/marketplace/finance-readers.ts`: sales-independent admin
  recovery/accounting and dispatch visibility.
- `src/lib/marketplace/pricing/engine.ts` and `pricing/schema.ts`: format-aware
  marketplace GBP calculations and currently composite configuration.
- `src/lib/marketplace/pricing/profiles.ts` and `checkout-quotes.ts`: immutable
  pricing/digests, shared activation scenarios, whole-version/control-revision
  preview binding.
- `src/lib/marketplace/license.ts`, `purchases.ts`, and `production.ts`:
  exact-edition personal license, purchase access restrictions, and independent
  physical production gate.
- `prisma/schema.prisma`: immutable edition/artifact/source references,
  entitlements/download observations, purchase/financial and physical
  fulfillment/replacement relationships.
- `scripts/stripe-test-acceptance.mts` and
  `scripts/storage-test-acceptance.mts`: unsigned local journals and dedicated
  acceptance/recovery boundaries.

## 10. Premium AI cover images

Premium cover generation is a per-job opt-in gated by the
administrator-controlled `User.aiCoverPremium` flag. It is intentionally not
tied to print quantity tiers or marketplace download entitlements: AI jobs have
no pre-payment step, while those models price downstream print or
purchased-edition transactions. A future paid upgrade can grant the same flag
without changing the pipeline. Cover descriptions are persisted on `AiBookJob`,
included in request idempotency digests, generated in COMPOSE, and stored as
ordinary owned assets. Permanent generation failures fall back to the default
cover; transient failures use the existing job retry budget.

## Review and authorization sequence

Review this clarification package and the separate preservation proposal
together. Resolve the scoped policies and custody choices; then authorize
preservation explicitly. Verify preservation before authorizing engineering.
Provider acceptance, migrations, commits, deployment, and activation each remain
outside the current authorization.
