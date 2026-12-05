# Launch Decision Briefs

Date: December 4, 2026. Status: awaiting owner decisions.

Companion documents:
[Marketplace Production Readiness plan](../.qoder/plans/Marketplace_Production_Readiness_f8d25030.md),
[readiness clarifications and decision register](readiness-clarifications-and-decision-register.md),
[operations runbook](operations-runbook.md).

## How to read this

Every brief below covers work that is **technically prepared but cannot be
completed without authority that belongs to the owner**, not to engineering.
Each one states what is being asked, why it is unavoidable, the options, a
recommendation, what evidence is needed, and exactly what unblocks.

Two rules were applied throughout:

- **No policy was invented.** Where a brief needs content — merchant identity,
  tax wording, retention periods, notification copy, thresholds — it names the
  decision that must supply it and stops. Engineering has not drafted substitute
  text.
- **No approval was assumed.** Nothing here has been applied to a production
  database, no provider was contacted, no credential was used, and no capability
  flag was flipped.

Where a recommendation is given, it is about **sequencing and technical shape**,
which is engineering's judgement to offer. It is never a substitute for a legal,
financial or commercial decision.

## Summary: what is blocked and by whom

| ID      | Decision required                                    | Owner role                        | Blocks                          | Engineering already done                           |
| ------- | ---------------------------------------------------- | --------------------------------- | ------------------------------- | -------------------------------------------------- |
| M01     | G01/G02 + D01–D08                                    | Owner + legal/accounting/security | Everything downstream           | Register written; preservation proposal written    |
| M02r    | Branch protection, Vercel mapping, preview isolation | Platform owner                    | Promotion enforcement           | CI lane added; all local gates green               |
| M03     | Authorized S3 bucket access + D06 retention          | Storage owner + legal             | Retention proof, restore proof  | Class-scoped retention policy + fail-closed guard  |
| M04r    | Verified-contact + admin MFA/step-up policy          | Security owner                    | Unrestricted financial admin    | Session revocation on credential change            |
| M07     | Custody/verification adapter + trust custodians      | Security + independent custodians | All new-sales authority         | Verification library, trust registry, scoped gates |
| M08     | Provider account coverage + signing adapters         | Payments owner                    | Suspension/resumption rehearsal | Incident review, expiry, fence, resumption request |
| M09     | D01/D03 disclosure content                           | Legal/accounting                  | Lawful acceptance               | Evidence retrieval, digest, gap registry           |
| M12     | Test-authority seam approval                         | Security + test owner             | Enabled-journey qualification   | Refusal-path coverage; harnesses exist             |
| M14     | Authorized Stripe/S3 acceptance + limits             | Release owner + finance           | Candidate evidence bundle       | Rehearsal scripts, offline guards                  |
| M15     | Release approvals + activation                       | Release lead + named operator     | Go-live                         | Docs reconciled, addenda written                   |
| PH01–03 | P01–P05 + operator/carrier                           | Fulfillment + finance/legal       | Physical sales                  | Fulfillment, lease, reprint, replacement code      |

---

## M01 — Approve launch decisions and the preservation gate

**Decision required.** Close G01/G02 and D01–D08 in the decision register, and
explicitly authorize the preservation destination, exclusions, credential
handling and capture window.

**Why it is required.** The register states that missing external authority
blocks progression and that engineering must not invent legal or financial
policy. G01 additionally requires preservation to be executed and verified
_before_ subsequent engineering. Every downstream milestone inherits this.

**Options.**

1. Approve all P0 and P1 decisions in one pass, then authorize preservation.
2. Approve G01 preservation first, execute it, then close D01–D08 in a second
   pass while engineering continues on non-dependent work.
3. Approve a reduced digital-only scope: close G01/G02 and D01–D08 for digital
   sales only, leaving P01–P05 (physical) explicitly out of scope.

**Recommendation: option 3, sequenced as option 2.** The register already says
missing physical decisions must not block an otherwise qualified digital-only
launch, and the plan scopes the first release to UK/GBP digital retail.
Splitting preservation from the policy decisions lets the capture window start
immediately — it is the long pole — without waiting for legal drafting.
Approving physical now would expand the approval surface without shortening time
to a first qualified release.

**Evidence/documentation needed.** Signed decisions with no launch-critical
TBDs; a verified preservation manifest; named owners per role; an approved
digital acceptance checklist.

**What unblocks.** Everything. Specifically: M03's retention values, M04's
verified-contact policy, M07's custody model, M09's disclosure content, M11's
thresholds and responder names, and M15's activation.

---

## M02 (residual) — Enforce production promotion

**Decision required.** Three platform settings that only an owner can set:

1. GitHub branch protection requiring the complete `ci.yml` check set on the
   release branch.
2. Resolve the Vercel project mapping: `.vercel/project.json` names
   `titchybooks`, while the repository is `Crowdspender/titchybooks-app`.
3. Confirm preview environments do not inherit production payment or storage
   write authority.

**Why it is required.** M02's acceptance requires that "a deliberately failing
safe candidate cannot promote to production". A green CI file cannot enforce
that on its own — branch protection is a repository setting, not a code change.
An unmapped or mis-mapped Vercel project means the serving SHA cannot be
established, which the plan lists as a NO-GO condition.

**Options.**

1. Require every job in `ci.yml` (including the new PG16/PG17 restore lane) as
   required checks.
2. Require all jobs except the restore lane, treating restore qualification as a
   release-time gate rather than a per-commit gate.

**Recommendation: option 1**, unless restore-lane duration makes per-commit
gating impractical. The lane is the only thing that executes the committed
concurrency races; making it non-required would let a schema-drift regression
reach a release branch unnoticed.

**Evidence/documentation needed.** A screenshot or API dump of the branch
protection rule; the Vercel project/team/domain mapping and the serving SHA for
the current production deployment; confirmation of preview environment variable
isolation.

**What unblocks.** M14's exact-candidate evidence bundle, which requires a
demonstrably enforced promotion path.

---

## M03 — Protect retained editions and prove recovery

**Decision required.** (a) Authorized, read-and-inspect access to the real
production S3 bucket's versioning, lifecycle and IAM configuration; (b) D06
class-specific retention periods, legal-hold behaviour, deletion rules and
recovery objectives; (c) approval of whether to enable retained-deletion
protection and Object Lock.

**Why it is required.** The plan requires an _isolated restore that reconstructs
a representative order, edition, entitlement and the exact referenced object
bytes, with matching hashes and working customer access_. Archive listing is
explicitly insufficient. That cannot be performed without authorized bucket
access, and the retention periods are a legal/accounting decision.

**Options for retention shape.**

1. Keep the current class-scoped lifecycle (transient prefixes expire, retained
   prefix never expirable) and add Object Lock legal holds on retained versions.
2. Class-scoped lifecycle only, no Object Lock, relying on IAM denial of
   deletion for the retained prefix.
3. Defer all lifecycle change until after the digital pilot.

**Recommendation: option 2 for the pilot, option 1 only if D06 requires
immutability.** Option 3 is unsafe: the pre-existing bucket-wide
`NoncurrentVersionExpiration` rule is exactly the failure mode the plan flags,
where a referenced edition version that becomes noncurrent could expire while an
order still points at it. The engineering guard now _refuses to emit_ a
configuration that could do that, so option 3 would mean leaving a known hazard
in place. Object Lock is a deliberate, hard-to-reverse choice that also affects
privacy deletion obligations, so it should follow D06 rather than precede it.

**Evidence/documentation needed.** Bucket versioning status; the full current
lifecycle configuration; the runtime IAM policy actually attached to the
application role; D06's approved periods per retention class; a restore drill
result showing matching hashes and working customer access.

**What unblocks.** The `storageRetentionVerified` evidence input, which is a
hard blocker on the checkout capability.

---

## M04 (residual) — Verified contact and privileged authentication

**Decision required.** The approved verified-contact requirement for customers,
and the administrator MFA/step-up policy required before unrestricted financial
administration.

**Why it is required.** M04's acceptance requires that a previously valid
session cannot access protected data or mutate state after reset or revocation.
That half is **done and tested**. The remaining half is a policy question: what
identity assurance is required before an administrator can move money, and what
contact verification a customer must pass. Engineering cannot choose an
assurance level.

**Options for admin step-up.**

1. Require a second factor on every financial administration action.
2. Require step-up only for irreversible or high-value actions (payout release,
   refund issuance, dispute resolution), with a session-level re-auth window.
3. Require step-up at admin session establishment, with a fixed re-auth
   interval.

**Recommendation: option 2.** Option 1 imposes friction on read-heavy finance
review and will be worked around; option 3 does not protect a session that is
already elevated when a risky action is attempted. Option 2 matches the risk
profile of the actual money-moving operations.

**Current control, measured on 4 December 2026.** Every marketplace admin
mutation, including all money movement, authorizes through a single gate:
`marketplaceActor(true)` in `src/lib/marketplace/http.ts`. It requires a
session, **re-reads the role from the database rather than trusting the JWT**
(so role revocation takes effect on the next request), requires
`role === 'ADMIN'`, and applies a 60-mutations-per-minute per-actor rate limit.
There is no second factor, no re-authentication and no per-action assurance
beyond a client-supplied `confirmed: true` body field, which is a UI affordance
and not an assurance control.

The irreversible or high-value actions option 2 would cover, all in
`POST /api/admin/marketplace/finance`, are `CANCEL_ORDER`,
`REQUEST_CHECKOUT_CANCELLATION`, `RECOVER_CHECKOUT_CANCELLATION`,
`RESERVE_REFUND`, `ISSUE_REFUND`, `RECONCILE_REFUND`, `EXTERNAL_REFUND`,
`MANUAL_REFUND_RESULT`, `DISPUTE_LOSS`, `RECONCILE_ORDER`, `POLICY`,
`RELEASE_DIGITAL`, `RELEASE_PHYSICAL`, `RESERVE_PAYOUT`, `PAYOUT_UNKNOWN` and
`PAYOUT_RESULT`.

This is why the recommendation is option 2 rather than "do nothing": the
existing control is sound _authorization_ — it is correctly enforced, freshly
read and rate-limited — but it is a single factor in front of actions that
cannot be undone. Note also that credential-change session invalidation is
already delivered by `src/lib/session-binding.ts`, so the residual risk is
specifically a live, unrevoked administrator session, not a stale credential.

### Options for the factor — the question the options above do not answer

The three options above decide _when_ step-up applies. They do not decide _what
the step-up is_, and that choice determines the architecture, the dependencies
and the cost. Measured against the tree on 4 December 2026:

|                       | New dependency                             | Schema change                                           | Reuses what exists                                                                                                                                                                                                   |
| --------------------- | ------------------------------------------ | ------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Password re-entry     | none                                       | freshness record only                                   | `bcryptjs` `compare`, already imported in `src/auth.ts`; the two-bucket email+IP brute-force guard already implemented in `authorize()` on top of `consumeRateLimit`/`releaseRateLimit` from `src/lib/rate-limit.ts` |
| TOTP                  | **yes** — no OTP library is installed      | secret + recovery codes + replay guard                  | nothing                                                                                                                                                                                                              |
| Passkey / WebAuthn    | **yes** — no WebAuthn library is installed | credential storage                                      | nothing                                                                                                                                                                                                              |
| Emailed one-time code | none (`resend` present)                    | freshness record, plus the verified-contact field below | M10's durable outbox exists but **must not** be reused — see below                                                                                                                                                   |

**Password re-entry is step-up, not a second factor.** It re-proves knowledge of
the same credential the session was established with. It defends against a
hijacked or unattended live session — which is precisely the residual risk
identified above — but it does not defend against a stolen password, and it must
not be described to customers, auditors or the pilot record as MFA. If the
required assurance level is genuinely two-factor, this option does not meet it.

Its one open engineering question is where the re-authentication time is
recorded. A JWT claim is awkward under the current
`session: { strategy: "jwt" }` setup, because a route handler cannot re-sign an
issued token; a column on `User` or a record in the existing durable rate-limit
store avoids that. That choice is engineering's and does not need the owner's
decision, but it does need to be made deliberately, because a freshness record
that can be replayed is worse than none.

**TOTP** needs an enrolment flow, secret storage, hashed single-use recovery
codes, and a last-used-time-step replay guard. It has no external service
dependency and works offline. Its real cost is account recovery: a lost device
locks an administrator out of money movement, which is why the brief asks for a
named recovery owner.

**Passkey / WebAuthn** is the strongest and most phishing-resistant option, and
the most expensive. It also interacts with an existing constraint: `src/auth.ts`
sets `trustHost` only when `AUTH_TRUST_HOST=true`, because a blanket trust lets
a spoofed `Host` header influence callback URLs. A WebAuthn RP ID must be
derived from a trusted origin, never from a request header, so this option
cannot be built on the current host handling without a deliberate decision about
which origin is canonical — which is the same canonical-origin question as the
`next.config.ts` item in section 8 of the readiness report.

**Emailed one-time code** is the cheapest to build but depends on the _other_
half of this milestone, and is the weakest. It proves control of a mailbox only
if that mailbox was verified, and nothing verifies one today. It is also the
same channel as password reset, so it adds little against an attacker who
already controls the mailbox. It must **not** reuse the commerce notification
outbox: that outbox is deliberately scoped so it "never settles, refunds,
releases a hold or touches paid state", and auth codes must not share a queue,
retry policy or dead-letter view with commerce intents.

### The verified-contact half has no schema support at all

The plan also requires "the approved verified-contact requirements" for
customers. `model User` in `prisma/schema.prisma` has `email`, `passwordHash`,
`passwordResetToken` and `passwordResetExpires` — and **no** `emailVerified`,
`verifiedAt` or equivalent field. Whichever policy is approved, this half needs
an additive migration plus a verification flow (token issue, expiry, single use,
and a re-verification path when the address changes). The existing
`passwordResetToken` / `passwordResetExpires` pair is the precedent for a
single-use expiring token and should be mirrored rather than reinvented.

This is a real sequencing consequence: an emailed-code step-up factor would
depend on this half being approved and built first, so it is not the "cheap
option" it appears to be.

**Engineering recommendation on shape only.** The assurance level is the
security owner's decision, not engineering's. On technical shape: if the
requirement is _re-authentication_, password re-entry is the smallest correct
change and reuses the existing brute-force guard verbatim. If the requirement is
a genuine _second factor_, TOTP is the cheapest option with no external service
dependency, and passkey is the strongest. Engineering can begin the additive
verified-contact migration and a freshness record as soon as the policy names
which of these is required, because both are common to every option except
passkey.

**Evidence/documentation needed.** The approved assurance level per action
class; the chosen factor **and whether it is intended as step-up or as a second
factor**; the factor's recovery path; the re-auth window; the approved
verified-contact requirement for customers; a named owner for admin account
recovery.

**What unblocks.** Unrestricted financial administration, and M12's
admin-revocation journey coverage.

---

## M07 — Independently governed runtime readiness authority

**Decision required.** Approve the custody and verification adapter that will
replace the null deployment input in
`src/lib/marketplace/readiness-deployment.ts`, and appoint the independent trust
custodians and verifier workload identity.

**Why it is required.** This is the single control that makes every other
marketplace control meaningful. Today `READINESS_DEPLOYMENT_INPUT` is `null`, so
`loadReadinessDeploymentAuthority` returns `null` and every sales scope reports
`TRUST_UNAVAILABLE`. The register is explicit that environment flags, an admin
toggle, a local journal or a database restore must not be able to manufacture
authority, and that a person controlling infrastructure roots, verifier
deployment and custodians could defeat the separation.

**Options.**

1. Managed signing service with non-exportable keys, public-key verification in
   the application, and two-custodian trust-registry changes — as the register
   recommends.
2. A simpler single-custodian signing model.

**Recommendation: option 1, without compromise.** Option 2 fails the register's
own acceptance test ("a marketplace administrator alone cannot change trust
configuration") and would make the whole readiness model decorative. If the cost
of option 1 is prohibitive, the correct response is to keep sales disabled — not
to adopt a weaker trust model.

### Engineering shape, measured on 4 December 2026

This matters for sequencing, because the plan estimates M07 at 6–10 days and
calls it the longest engineering item. That estimate is dominated by the custody
and operational arrangement, not by verification code — **the verification half
already exists, is dependency-free, and is proven by tests against real
signatures.**

`src/lib/marketplace/readiness-trust.ts` (19 KB) already implements P-256 SPKI
public-key parsing with SHA-256 fingerprint pinning, canonical-JSON signing
input, and signature verification through `node:crypto`'s `verify('sha256', …)`
with `dsaEncoding: 'ieee-p1363'`. It models trust anchors, per-custodian
`publicSpki` and fingerprints, and signed envelopes. **No new dependency is
required.**

`verifyReadinessDeploymentInput` in `readiness-deployment.ts` is a complete,
pure, fail-closed verifier. It parses a strict schema (`bootstrap`, `registry`,
`checkpoint`, and 1–3 `expected` scopes), rejects duplicate scopes, calls
`verifyReadinessGovernance`, and then cross-checks each scope's `environmentId`,
`recoveryEpoch` and `releaseDigest` against the governed checkpoint while
recomputing `dependencyDigest` from the policy manifest. Every rejection path
returns `null` rather than throwing, so a malformed or hostile input cannot
become an authority.

It is exercised against genuinely signed fixtures in
`tests/unit/marketplace-readiness-admission.test.ts` and
`tests/integration/stripe-digital-rehearsal.test.ts`, including the negative
cases that matter: an altered input, an input past its lifetime, and duplicate
scopes all return `null`, and `loadReadinessDeploymentAuthority` returns `null`
in this build.

**`src/` holds no signing key material.** There is no `createSign`,
`createPrivateKey`, `generateKeyPair` or private-key literal anywhere in
`src/**`; private keys exist only in test fixtures. That is the correct property
— the application must verify and never sign — and it should be preserved by
whatever custody adapter is approved.

So the engineering delta for M07 is close to one constant: replacing
`READINESS_DEPLOYMENT_INPUT = null` with a real custodian-signed value in the
shape the existing verifier already accepts. What is genuinely missing is the
operational side — a signing service with non-exportable keys, two genuinely
independent custodians, a verifier workload identity, key registration and
rotation, and recovery-epoch custody. **The lead time is custodian appointment
and operational qualification, not code**, which is worth knowing before
sequencing M07 behind M05/M06.

**Evidence/documentation needed.** Named custodians (at least two, genuinely
independent); the verifier workload identity and its permitted image/release;
the signing key registration and rotation procedure; the recovery-epoch and
checkpoint custody arrangement; confirmation that test fixtures cannot enter
production trust.

**What unblocks.** Every sales scope. Until then, no marketplace sale can be
authorized by any means, which is the intended state.

---

## M08 — Suspend, reconcile and resume

**Decision required.** Approved provider account coverage (which Stripe account
and mode the operational tooling may act on) and the signing/verification
adapters for canonical provider reads and expiry.

**Why it is required.** The local half is built: incident review, expiry runs,
shutdown fences, canonical cancellation, and a resumption request that records
`RECORDED_BLOCKED` and can never authorize resumption. The remaining half
performs _provider_ operations — reading canonical sessions, expiring them,
reconciling money. Those need authorized account coverage.

**Options.**

1. Rehearse entirely against a dedicated Stripe test account with no live
   routing, and treat live coverage as a separate later approval.
2. Rehearse against the production account in test mode only.

**Recommendation: option 1.** The register requires that new-sales suspension
does not remove the provider authentication needed for authorized
reconciliation, and that credentials' operational permissions and custody are
separate from the checkout enable flag. A dedicated test account proves the
machinery without putting production payment configuration in the rehearsal
path.

**Evidence/documentation needed.** The account/mode scope the tooling may act
on; the permission boundary between inspect/refresh, reserve expiry,
execute/recover expiry, reconcile money, and decide a refund; a rehearsed
suspension result showing new sales blocked while webhooks, refunds, paid
fulfillment and purchased access continue.

**What unblocks.** M11's incident alerting end-to-end, M14's ambiguous-payment
recovery evidence, and M15's "operator can suspend new sales without breaking
existing orders".

---

## M09 — Approved checkout disclosures and documents

**Decision required.** D01 and D03 content: merchant identity, exact license,
hosted-access term, consumer supply and cancellation acknowledgements, and tax
and receipt/invoice behaviour.

**Why it is required.** M09's acceptance requires that customers see approved
terms before acceptance and that the exact accepted versions can be retrieved
afterwards. The retrieval half is now **built and tested**
(`src/lib/marketplace/accepted-terms.ts` and `GET /api/orders/[id]/terms`). The
capture half cannot be built without the content: the acceptance path currently
records only the personal-use license and the included files.

**What engineering has prepared.** A machine-checkable registry of the eight
disclosures the register requires, with the six that are still missing named
explicitly. `acceptanceDisclosureStatus()` reports `complete: false` today, and
a unit test asserts that, so the gap cannot silently read as closed. The
evidence projection produces a stable SHA-256 digest over the accepted
tax-inclusive GBP snapshot, with no buyer identity in it, so it can be quoted in
a dispute.

**Options for where the gate attaches.**

1. Add a fail-closed disclosure gate inside `acceptMarketplaceQuote`, so
   acceptance structurally refuses while any required disclosure lacks approved
   content.
2. Leave acceptance ungated and rely on the M07 custody adapter never being
   wired without D01/D03.

**Recommendation: option 1, but implemented together with the approved content —
not before it.** Option 2 is a real hole: acceptance is currently blocked only
because the custody adapter is absent, so wiring M07 without D01/D03 would let
sales proceed with incomplete disclosures. However, `acceptMarketplaceQuote` is
the financial acceptance transaction, and its integration tests create real
orders through a test-only authority seam. Changing it ahead of the content
would mean modifying a money path that cannot be validated end to end while
checkout is disabled. The honest sequence is: approve content, then add the gate
in the same change.

**Implementation specification (activation-ready).** Verified against
`src/lib/marketplace/accepted-order.ts` as it stands on 4 December 2026, so the
change can be made immediately after approval without further investigation.

- **File and function.** `acceptMarketplaceQuote(buyerId, raw, client = prisma)`
  in `src/lib/marketplace/accepted-order.ts`.
- **Import to add.** `acceptanceDisclosureStatus` from `./accepted-terms`.
- **Exact position.** Inside the existing `client.$transaction`, immediately
  **after** the replay short-circuit
  (`return { order: previous, created: false }`) and **before**
  `const saved = await validateCheckoutQuoteForAcceptance(...)`. Both halves of
  that placement are load-bearing: a replay of an already-accepted quote must
  keep returning its original order, because M09's acceptance requires that
  replays cannot change accepted consent; and no quote validation, charge
  assertion or order creation may run before the gate.
- **The gate.** Call `acceptanceDisclosureStatus()` and, when `complete` is
  false, throw `SubmissionError(409, ...)`. Do **not** use
  `CheckoutQuoteReviewRequired`: that error tells the customer to request a
  fresh quote, which is wrong when the missing item is approved content rather
  than a changed quote.
- **Operator visibility.** Record the missing disclosure ids through
  `marketplaceDiagnostic` with responder `commerce-oncall`, rather than
  returning them to the customer, so the refusal stays diagnosable without
  becoming a customer-facing enumeration of internal policy state.
- **No test-authority seam is required, which removes the M12 dependency from
  this change.** `acceptanceDisclosureStatus()` derives `complete` from the
  `captured` flag on each of the eight `ACCEPTANCE_DISCLOSURES` entries. Landing
  the approved content flips those flags, so `complete` becomes `true` and the
  gate passes for real orders _and_ for the existing integration tests that
  create orders through `enableForTest()`. A bypass would only be needed if the
  gate were landed **before** the content — the sequencing this brief already
  recommends against.
- **Tests to update in the same change.** Three existing assertions encode the
  gap and must change together with the content: in
  `tests/unit/marketplace-accepted-terms.test.ts`, "reports the register-derived
  set as incomplete today" (which pins `complete === false`, the two captured
  ids and the six missing ids) and "carries the disclosure gap into every
  evidence projection"; and in
  `tests/unit/marketplace-accepted-terms-route.test.ts`, the assertion that the
  retrieval response reports `disclosure.complete === false`.
- **Test to add.** A unit test asserting that acceptance refuses with 409 while
  `complete` is false, and that a replay of an already-accepted quote still
  returns its original order rather than being retroactively refused.

**Evidence/documentation needed.** Approved text and version for each of the six
missing disclosures; confirmation of which are captured as a stored policy
document versus a recorded acknowledgement; the tax treatment and invoice
behaviour; confirmation that no unapproved tax treatment is inferred from Stripe
defaults.

**What unblocks.** Lawful acceptance, the notification templates in M10 (which
are deliberately empty and park every intent as `AWAITING_APPROVAL`), and M12's
consent-replay coverage.

---

## M12 — Enabled real-app commerce journey

**Decision required.** Approval of a **test-only authority seam** that can grant
scoped readiness inside invocation-owned isolated environments.

**Why it is required.** M12's acceptance requires that "the actual routes,
transactions, and readiness gates are exercised, not only mocked design
responses", while also requiring that "test authority and database-barrier
changes remain confined to invocation-owned isolated environments; production
defaults stay closed". Those two requirements are in tension and resolving them
is a security decision, not a test-writing decision: a seam that can grant
authority is exactly the thing the register says must never reach production
trust.

**Options.**

1. Approve a seam that exists only inside the test harness process, never in a
   built artifact, and prove by test that it cannot be reached from a request,
   an admin action, an environment flag or a database restore.
2. Build a separate non-production deployment with its own trust root and run
   enabled journeys there.
3. Defer M12 until M07's production adapter exists and rehearse against it.

**Recommendation: option 1, with the isolation proof treated as a deliverable.**
Option 2 doubles the infrastructure and still needs a trust root. Option 3
delays qualification until after M07, which is the longest external dependency
in the plan. Whichever is chosen, the proof that test fixtures cannot enter
production trust must be an executable test, not a convention.

**Current isolation evidence, measured on 4 December 2026.** This is what the
security owner needs in order to judge option 1, and it is favourable.

- **No production seam exists today.** `enableForTest` appears **zero** times in
  `src/`. It is a helper local to
  `tests/integration/marketplace-quotes.test.ts`, and it works by `vi.spyOn` on
  the `readiness` and `admission` module exports
  (`requireMarketplaceCapability`, `requireMarketplaceSalesAdmission`,
  `requireMarketplaceQuoteAdmission`, `requireMarketplaceProductionAdmission`).
  Vitest module mocking is confined to the test process: it cannot be reached
  from a request, an admin action, an environment variable or a database
  restore, and it is absent from every built artifact.
- **Orders are staged inside a rollback.** The same file wraps its work in
  `rehearsal(async tx => ...)` and `stageOrdersOnlyInsideRollback(tx)`, so
  quote, scope-event and order rows never outlive the invocation.
- **No environment flag can manufacture authority.** The only `NODE_ENV` reads
  in `src/` are fail-closed: `src/lib/env-validation.ts` throws on invalid
  production configuration, and `src/instrumentation.ts` refuses to boot when
  the effective session secret is a placeholder or shorter than 16 characters.
  The only `process.env` reads under `src/lib/marketplace/` are constraints
  rather than grants: `refund-dispatch.ts` rejects a refund whose Stripe account
  or mode differs from `MARKETPLACE_STRIPE_ACCOUNT_ID` /
  `MARKETPLACE_STRIPE_MODE`, and `production-leases.ts` compares
  `MARKETPLACE_PRODUCTION_SECRET` with `timingSafeEqual` after requiring a
  32-512 character credential.
- **What this does and does not prove.** It proves the _current_ tree has no
  production-reachable test authority, so approving option 1 does not ratify an
  existing hole. It does **not** satisfy M12: `vi.spyOn` replaces the readiness
  gates rather than exercising them, which is exactly the mocked behaviour M12's
  acceptance forbids. A real seam still has to be built, and the isolation proof
  must be an executable test that fails if the seam ever becomes reachable.

**Evidence/documentation needed.** The seam's exact scope and lifetime; a test
demonstrating it is unreachable in a production build; confirmation that the
seam cannot be enabled by an environment variable.

**What unblocks.** Enabled end-to-end journey evidence, which M14 and the
Go/No-Go checklist both require.

---

## M14 — Exact-candidate provider and restore evidence

**Decision required.** Authorization to run provider acceptance against a named
account and mode, the approved limits if any live acceptance is required by D01,
and authorization for an isolated restore against representative data.

**Why it is required.** The plan states plainly that "production/live
acceptance, if required by D01, needs separately approved limits and
credentials; this plan does not authorize charges". No engineering action can
substitute for that.

**Options.**

1. Test-mode-only acceptance, with live acceptance deferred until after the
   digital pilot.
2. Live acceptance with approved per-transaction and aggregate limits.

**Recommendation: option 1.** It satisfies M14's acceptance ("reviewable
timestamped evidence bundle without secrets or customer data") without
introducing real charges, and the plan's own scope is a UK/GBP digital pilot. If
D01 requires live proof, option 2 needs a separate, explicit financial
authorization with named limits — not an engineering decision.

**Evidence/documentation needed.** Named account and mode; the candidate SHA and
schema manifest; approved limits if live; a restore target that is isolated and
disposable; confirmation that no customer data leaves the evidence bundle.

**What unblocks.** M15 and the Go/No-Go checklist.

---

## M15 — Reconcile documentation and execute activation

**Decision required.** Release approvals, the named operator, the approved pilot
population and limits, and explicit activation approval.

**Why it is required.** The plan requires a signed digital GO checklist and
states that rollback must never reinstall a legacy-only order constraint after
marketplace rows exist. The activation migration that removes
`Order_marketplace_not_yet_enabled` is deliberately **not** authored: creating
it before qualification would create a migration whose only purpose is to remove
a safety control.

**What engineering has prepared.** Documentation reconciliation is complete for
everything that does not depend on approvals: the runbook's browser-gate section
was corrected, a current-tree gate-status table was added, and a dated
current-state addendum was added to the phase-0 documents without rewriting
historical evidence. The runbook also carries sections for plan items that
previously had no operator procedure: `### Origin-specific manual settlement`,
`## Scoped versus legacy pricing`, `### Dependency reachability probe` and
`### Accepted-terms retrieval`. The private-response cache-header change is
documented together with its operational consequence — a higher origin request
rate after deploy is the intended correction, not a regression.

**Environment-variable documentation is complete and verified.** All 52
`process.env.*` names read across `src/`, `scripts/`, `prisma/` and `tests/` are
accounted for in `.env.example`: 37 declared, 11 declared as deliberately
commented-out entries, and 1 (`AUTH_SECRET`) documented in prose and
intentionally not declared, because the file instructs the operator to set
exactly one of `AUTH_SECRET` / `NEXTAUTH_SECRET`. The 3 remaining names
(`NODE_ENV`, `NEXT_PHASE`, `NEXT_RUNTIME`) are supplied by Next.js and Node
rather than by the operator. The last genuine gap was closed on 4 December 2026:
`RESTORE_CONTAINER` and `RESTORE_MAJOR` are asserted by `restoreTarget()` in
`scripts/test-restore.mts` but appeared in no document, so the documented local
restore drill could not be followed as written. Both are now documented in
`.env.example` and in the runbook's restore section, with the refusal messages
explained so an operator does not read an intended fail-closed assertion as a
defect.

**On-call ownership is documented as a mechanism, not as people.** The runbook
maps each of the nine alerts to a responder role and states that
`commerce-oncall`, `finance-review`, `platform-oncall` and `storage-oncall` must
be bound to named individuals and contact routes before any alert is relied on,
recording that no individual names are held in this repository. Binding those
roles to people is an owner action, is listed as outstanding in the runbook, and
is the reason the evidence list below still asks for named on-call owners.

**Recommendation.** Author the activation migration only after M14, as a
separately reviewed additive change with a rehearsed compatible rollback. Do not
author it earlier; a prepared-but-unapplied migration that removes a safety
constraint is a hazard, not a head start.

**Evidence/documentation needed.** Signed GO checklist; named operator and
on-call owners; approved pilot limits and stop conditions; the rehearsed
rollback path; the candidate-SHA-to-serving-deployment mapping.

**What unblocks.** Go-live.

---

## PH01–PH03 — Physical sales branch

**Decision required.** P01–P05: print product specifications and physical
pricing; destinations, carrier products and rates; the approved production
service and operator; delivery proof and replacement policy; physical evidence
retention. Plus a qualified operator and, if used, a carrier.

**Why it is required.** Physical new sales require approved physical pricing,
tax, shipping, production and delivery commitments, and an accepted fulfillment
service. The register forbids importing domestic carrier tariffs into
international policies or assuming unconfirmed contracted rates.

**Options.**

1. Manual/external fulfillment with a named operator and no carrier integration.
2. Carrier integration with contracted rates.

**Recommendation: option 1 for the first physical release.** The plan already
states manual/external fulfillment is acceptable, and the register lists
automated carrier integration as explicitly outside the minimum retail
prerequisites. Option 1 removes the longest external dependency (carrier
contracts) from the critical path.

**What is already prepared.** Fulfillment leases with principal binding and
execution fencing, started-run recovery, cumulative delivery counters,
replacement and reprint workflows, and physical commission holds all exist.
PH02's rehearsal — contention, expiry, uncertain started jobs, partial delivery
— can begin as soon as P03/P04 are approved.

**What unblocks.** Physical sales and production activation, independently of
digital sales.

---

## Decisions that are NOT being asked for

To keep the approval surface honest, these are explicitly **not** requested and
engineering has not assumed them:

- No retention period, alert threshold, tax rate, commission rate, price,
  carrier rate or delivery promise has been chosen.
- No customer-facing notification copy has been drafted. `APPROVED_TEMPLATES` is
  deliberately empty, so every commerce notification intent parks as
  `AWAITING_APPROVAL` — durable, visible and recoverable, but never sent.
- No capability flag has been changed. All four `MARKETPLACE_BUILD_CAPABILITIES`
  values remain `false`.
- No migration removing `Order_marketplace_not_yet_enabled` has been created or
  applied.
- No provider, live or test, has been contacted.
- Nothing has been committed or pushed.
