# Owner Approval Pack — Digital-Only UK/GBP Launch

## Controlling update — December 6, 2026

The owner waived and canceled the Sonus pre-commit/release review requirement.
Production environment configuration, verification-flow changes, and all 11 Neon
migrations are authorized without further approval gates. Synthetic production
data may be reset if needed; no reset was necessary. The live database now has
82 successfully applied migrations and no datamodel drift. The correct Vercel
project's Production RP/origin/environment variables are saved; protected-value
verification and human bootstrap inputs remain unresolved as detailed in
`launch-readiness-report.md`.

**Final push to `origin/master` still requires explicit owner confirmation.**
This update supersedes historical permission statements below. It does not
create human signing authority, remove MFA, or activate marketplace sales.

## Historical approval pack — December 5, 2026

Companion documents: [launch readiness report](launch-readiness-report.md),
[launch decision briefs](launch-decision-briefs.md) (full briefs, 11
milestones),
[M07 custody procurement specification](m07-custody-procurement-spec.md),
[external dependency requirements](external-dependency-requirements.md),
[deployment and migration safety checklist](deployment-migration-checklist.md).

## How to use this pack

This pack is the **short** version. It contains only the decisions that change
whether a UK/GBP digital-only launch can happen, in the order they must be
closed. The full briefs remain the reference for options and evidence.

Each item states: what you must approve, why it is unavoidable, what I
recommend, what happens if you decide otherwise, and what it unblocks.

Three rules were applied:

- **No policy was invented.** Where content is required — merchant identity, tax
  wording, retention periods, disclosure text, thresholds — the item names the
  decision that must supply it and stops.
- **No approval was assumed.** Nothing has been applied to a database you own,
  no provider was contacted, no credential was used, no capability flag was
  flipped, and nothing has been committed, pushed or deployed.
- **Recommendations are about sequencing and technical shape only.** They are
  never a substitute for a legal, financial or commercial decision.

### Priority key

| Mark           | Meaning                                                                       |
| -------------- | ----------------------------------------------------------------------------- |
| **BLOCKING**   | No digital sale can lawfully or safely occur until this is closed             |
| **PILOT**      | Required before a real customer is served, but not before further engineering |
| **DEFERRABLE** | Does not affect a digital-only launch; explicitly recommended to defer        |

---

## Part A — BLOCKING decisions

These seven items are the critical path. Items A1–A4 are policy content; A5–A7
are authority and access.

### A1. G01/G02 — preservation gate and custody authority — **BLOCKING**

**Approve:** the preservation destination, exclusions, credential handling and
capture window; and confirm the custody/authority model in G02.

**Why:** the decision register states that missing external authority blocks
progression and that engineering must not invent legal or financial policy. G01
additionally requires preservation to be executed and verified _before_
subsequent engineering.

**Recommend:** authorise preservation **immediately and separately** from the
policy decisions below. The capture window is the long pole, and nothing in
A2–A4 needs to be closed for it to start.

**If deferred:** every downstream item stays blocked, including the M07
procurement that is otherwise the longest lead time in the plan.

**Unblocks:** everything.

### A2. D01 + D03 — merchant identity, tax, licence and consumer consent — **BLOCKING**

**Approve:** merchant legal identity; the exact licence granted; hosted-access
term; consumer supply and cancellation acknowledgements; tax treatment; and
receipt/invoice behaviour.

**Why:** six of the eight required checkout disclosures have no approved
content, and `acceptanceDisclosureStatus()` reports `complete: false` today — a
unit test pins that, so the gap cannot silently read as closed. M09 also
requires that the exact accepted versions be retrievable afterwards; the
retrieval half is built and tested, the capture half cannot exist without
content.

**Recommend:** approve content and land the fail-closed acceptance gate **in the
same change**, not before it. The gate's exact insertion point is already
specified in the M09 brief, and no test-authority seam is required — landing the
content flips the disclosure flags, so the gate passes for real orders and for
existing integration tests.

**If the gate is landed before the content:** it modifies the financial
acceptance transaction, which cannot be validated end to end while checkout is
disabled, and it breaks three existing assertions.

**Also confirm:** that no unapproved tax treatment is inferred from Stripe
defaults.

**Unblocks:** lawful acceptance, and M10's notification templates (which are
deliberately empty and park every intent as `AWAITING_APPROVAL`).

### A3. D06 — retention periods, legal hold and recovery objectives — **BLOCKING**

**Approve:** retention periods per class; legal-hold behaviour; deletion rules;
recovery objectives; and whether to enable Object Lock.

**Why:** this is not only an M03 storage question. The readiness receipt
requires, for **each** of the five `DIGITAL_SALES` retention classes —
`MASTERS`, `DELIVERED_DIGITAL_COPIES`, `EDITIONS`, `PURCHASE_FINANCE`,
`RIGHTS_CONSENT` — a manifest digest, an observation digest, `retrieval: PASS`
and `restore: PASS`, with `exceptions` capped at **zero**. Four separate
retention policies (`RETENTION_MASTERS`, `RETENTION_EDITIONS`,
`RETENTION_PURCHASE_FINANCE`, `RETENTION_RIGHTS_CONSENT`) are also among the
twelve policies `DIGITAL_SALES` requires. **Retention is therefore on the M07
critical path, not just the storage path.**

**Recommend:** approve the class-scoped lifecycle now (option 2 in the M03
brief) and add Object Lock only if D06 requires immutability. Object Lock is
deliberately hard to reverse and interacts with privacy deletion obligations, so
it should follow D06 rather than precede it.

**Note:** `S3_NONCURRENT_VERSION_DAYS`, `S3_BACKUP_RETENTION_DAYS` and
`S3_MULTIPART_ABORT_DAYS` currently have **code defaults**. Those are
engineering placeholders, not approved policy, and must be replaced by your
values.

**Unblocks:** M03's `storageRetentionVerified` evidence, four of the twelve M07
policies, and the `STORAGE_PROTECTION` technical check.

### A4. D02, D04, D05, D07 — rights, economics, author payment, privacy — **BLOCKING**

**Approve:** content for `CONTENT_RIGHTS`, `PRIVACY`, `SHARED_ECONOMICS`,
`DIGITAL_ECONOMICS`, `DIGITAL_FINANCE` and `DIGITAL_TERMS`.

**Why:** these are the remaining six of the twelve policies `DIGITAL_SALES`
requires. `policyDependencyManifest()` throws unless the supplied references
match `requiredPolicies(scope)` **exactly** — same count, no duplicates, no
extras — so a partial set cannot be signed. `dependencyDigest` is computed over
policy _content_, so the content must be final before any custodian signature
can be produced.

**Recommend:** treat these six plus the four retention policies in A3 as **one
content batch** with stable `policyId`s. Splitting them across several approvals
multiplies the signing rounds, because every content change invalidates
`dependencyDigest` and therefore requires fresh custodian signatures and a new
deployment input.

**Unblocks:** the M07 signature chain.

### A5. M07 — appoint custodians, verifier/collector identities and operators — **BLOCKING**

**Approve:** at least two genuinely independent custodians; the verifier and
collector workload identities; and the named operators authorised for
`COMMERCIAL_APPROVAL`, `LAUNCH_APPROVAL` and `REVOCATION`.

**Why:** `READINESS_DEPLOYMENT_INPUT` is `null`, so every sales scope reports
`TRUST_UNAVAILABLE`. The register is explicit that environment flags, an admin
toggle, a local journal or a database restore must not be able to manufacture
authority. This is the single control that makes every other marketplace control
meaningful.

**Recommend:** managed signing with non-exportable keys and two-custodian
registry changes, as the register recommends. A weaker single-custodian model
fails the register's own acceptance test ("a marketplace administrator alone
cannot change trust configuration") and would make the readiness model
decorative. **If the cost is prohibitive, the correct response is to keep sales
disabled — not to adopt a weaker trust model.**

**Procurement detail:** see the
[M07 custody procurement specification](m07-custody-procurement-spec.md). It
records the exact cryptographic contract the signing service must satisfy, three
findings that are not in any brief, indicative costs and operational
responsibilities. **No provider has been selected and no appointment made.**

**Unblocks:** every sales scope.

### A6. M07 — the six bootstrap parameters with no defaults — **BLOCKING**

**Approve:** `environmentId`, `recoveryEpoch`, `minimumRegistryRevision`,
`minimumCheckpointSequence`, `maxRegistryAgeMs`, `maxCheckpointAgeMs`,
`maxReportAgeMs` and `maxChallengeAgeMs`.

**Why:** this is a decision the briefs do not yet contain.
`readinessBootstrapSchema` declares all eight with **no defaults**, and the code
comments state plainly: _"No default identities, freshness intervals, checkpoint
floors, or epochs."_ A bootstrap missing any of them is rejected, so authority
cannot be established without your values.

**The consequence of `maxRegistryAgeMs` is operational, not cosmetic.** The
verifier enforces `expiry - issuedAt <= maxRegistryAgeMs` and `now < expiry` on
every admission. **The readiness authority therefore has a finite lifetime, and
when it lapses every sales scope returns to `TRUST_UNAVAILABLE` and sales stop —
silently and fail-closed.** Because `READINESS_DEPLOYMENT_INPUT` is a build-time
constant with no file or network reads, renewing it requires fresh custodian
signatures **and a redeploy**.

**Recommend:** choose a window long enough that renewal is a scheduled routine
rather than an incident, and pair it with an alert that fires well before
expiry. Treat "authority expiry" as a first-class operational risk with a named
owner. A short window is safer; a long window reduces re-signing burden. That
trade-off is yours.

**Unblocks:** the ability to construct a valid bootstrap at all.

### A7. M03 — authorised S3 inspection access — **BLOCKING**

**Approve:** read-and-inspect access to the real production bucket's versioning,
lifecycle and IAM configuration.

**Why:** the plan requires an _isolated restore that reconstructs a
representative order, edition, entitlement and the exact referenced object
bytes, with matching hashes and working customer access_. Archive listing is
explicitly insufficient, and the receipt requires `restore: PASS` per retention
class. That cannot be performed without authorised access.

**Precise requirements:** see
[external dependency requirements](external-dependency-requirements.md).

**Unblocks:** the `STORAGE_PROTECTION` check, `storageRetentionVerified`, and
five retention-class receipt entries.

---

## Part B — PILOT decisions

Required before a real customer is served.

### B1. M04 — confirm the implemented step-up shape and approve the window — **PILOT**

**Approve:** (a) whether the implemented gate is the shape you want; (b) the
re-authentication window; (c) whether password re-entry satisfies your required
assurance level, or whether a genuine second factor is required.

**This item contains a correction you need to know about.** Both
`launch-readiness-report.md` and `launch-decision-briefs.md` state that
administrator step-up is **not built**. **It is built and enforced.**
`requireFreshStepUp()` is called on every `POST` to
`/api/admin/marketplace/finance` and `/api/admin/marketplace/pricing`.

**Two things need your decision because the implementation is broader than the
approved shape:**

1. The approved M04 option 2 was _"step-up only for irreversible or high-value
   actions"_. The implementation gates **every** `POST` mutation on both routes
   — including pricing `DRAFT` and `SCENARIO` saves, which the code gates
   deliberately because a staged draft is the input a later publish consumes.
   `GET` is deliberately not gated so incident triage stays readable. This is
   stricter than option 2, not weaker, but it is a divergence from what was
   approved.
2. `ADMIN_STEP_UP_WINDOW_MS` is **15 minutes**, and the code says so: _"This is
   an engineering default, not an approved policy value."_

**Recommend:** accept the broader gate (it closes the "prepare then publish"
path) and approve a window explicitly. On assurance level: password re-entry is
**step-up, not a second factor** — it re-proves knowledge of the same credential
the session was established with. It defends against a hijacked or unattended
live session, which is the actual residual risk, but it does **not** defend
against a stolen password and **must not be recorded as MFA**. If your required
assurance level is genuinely two-factor, this does not meet it and TOTP is the
cheapest option with no external service dependency.

**Unblocks:** unrestricted financial administration.

> **Superseded, 5 December 2026.** All three sub-questions in B1 have since been
> answered by the owner, and the answers are implemented in the uncommitted
> coordinated authentication and pricing candidate. The text above is preserved
> as the record of what was asked.
>
> - **(a) Shape.** Approved as the _broader_ gate: step-up on **every** mutation
>   of the governed routes, not only irreversible or high-value actions. The
>   divergence noted above is now the approved shape, so it is no longer a
>   divergence. The gate covers five surfaces — `marketplace/finance`,
>   `marketplace/pricing`, **every** `PATCH` on `orders/[id]`,
>   `orders/[id]/payment` and `pricing-config` — and `GET` stays readable
>   without elevation so incident triage is not blocked.
> - **(b) Window.** **15 minutes, approved.** `ELEVATION_WINDOW_MS` in
>   `src/lib/auth/elevation.ts` is `15 * 60_000`; activity never extends an
>   elevation and nothing overrides it. The code comment calling it "an
>   engineering default, not an approved policy value" is now stale.
> - **(c) Assurance level.** A **genuine second factor was required**, and
>   password re-entry is not accepted as one. The factor is a passkey/WebAuthn
>   assertion. The password-only ceremony has been removed with **no fallback**:
>   `POST /api/admin/marketplace/step-up` rejects a `password` field by
>   validation rather than quietly downgrading it.
>
> Two further decisions were given and are implemented: **verified email
> ownership before marketplace acceptance and payment** (browsing and
> non-binding quotes stay open; accepted-order creation, Checkout issuance or
> retry, and returning a payable URL all require the buyer's current address to
> be verified), and **dual control for all privileged recovery** with separate
> permissions for account recovery, lost-factor replacement, financial approval
> and incident override.
>
> **What this does not unblock.** Nothing here grants launch authority,
> readiness evidence, provider activation, production migration, deployment or
> marketplace sales. `READINESS_DEPLOYMENT_INPUT` remains `null` and all four
> `MARKETPLACE_BUILD_CAPABILITIES` remain `false`. B1 is closed as a decision;
> the independent Sonus review requirement was subsequently **waived by the
> owner effective 2026-12-06**. It no longer blocks a commit or release; no
> review is claimed.
>
> **One residual the owner must accept explicitly.**
> `@simplewebauthn/server@9.0.3` rejects a valid ES256 signature whose DER
> component has a leading zero byte stripped. The candidate normalises the
> signature, but roughly 1% of genuine enrolments still fail **closed** with a
> retryable error rather than accepting a signature the library would refuse.
> That is a deliberate trade and must not be recorded as a zero-defect factor.

### B2. M02r — branch protection, Vercel mapping, preview isolation — **PILOT**

**Approve:** (a) branch protection requiring the complete `ci.yml` check set;
(b) resolution of the Vercel project mapping; (c) preview environment isolation.

**Why (b) has real operational teeth:** `.vercel/project.json` names a project
that is **not** production. Per verified environment records, production is
served at `https://app.titchybooks.com` by a different project under a different
team, and **a single push to master deploys to both**. The repo-linked project
has no environment variables, so its instrumentation hook refuses to boot and
every route returns a bare 500. A 500 on that alias is expected noise, not an
outage — but it also means Vercel CLI commands run from this repo target the
wrong project.

**Recommend:** require every `ci.yml` job including the restore lane, unless
restore-lane duration makes per-commit gating impractical. The restore lane is
the only thing that executes the committed concurrency races.

**Unblocks:** M14's exact-candidate evidence bundle, which requires a
demonstrably enforced promotion path.

### B3. M08 — provider account coverage for suspend/reconcile/resume — **PILOT**

**Approve:** which Stripe account and mode the operational tooling may act on,
and the permission boundary between inspect, reserve expiry, execute/recover
expiry, reconcile money, and decide a refund.

**Recommend:** rehearse entirely against a **dedicated Stripe test account**
with no live routing, and treat live coverage as a separate later approval. A
dedicated account proves the machinery without putting production payment
configuration in the rehearsal path.

**Note:** the acceptance tooling requires an approval _reference_ string (10–500
characters). **That reference must be issued by you; it must not be invented.**

**Unblocks:** M11's incident alerting end to end, M14's ambiguous-payment
recovery evidence, and M15's "operator can suspend new sales without breaking
existing orders".

### B4. M14 — acceptance scope and restore target — **PILOT**

**Approve:** the named account and mode for provider acceptance, the approved
limits if any live acceptance is required, and an isolated disposable restore
target.

**Recommend:** test-mode-only acceptance. It satisfies M14's acceptance
("reviewable timestamped evidence bundle without secrets or customer data")
without introducing real charges, and the plan's own scope is a UK/GBP digital
pilot. If D01 requires live proof, that needs a separate explicit financial
authorisation with named limits — not an engineering decision.

### B5. M15 — release approvals, named operator, pilot limits — **PILOT**

**Approve:** the signed digital GO checklist; the named operator; the approved
pilot population and limits; the stop conditions; and explicit activation
approval.

**Also approve:** binding the four responder roles — `commerce-oncall`,
`finance-review`, `platform-oncall`, `storage-oncall` — to **named individuals
and contact routes**. The runbook maps all nine alerts to roles and states that
no individual names are held in this repository. An alert with no named
responder is not an alert.

---

## Part C — DEFERRABLE

### C1. M04 — verified-contact requirement — **DEFERRABLE for a digital pilot**

**Approve (eventually):** which contact must be verified, verified how, which
actions it gates, and **how existing accounts are treated**.

**Recommend: defer, with explicit acceptance.** Nothing in the current
marketplace path requires a verified contact, and building enforcement now would
mean choosing your assurance policy for you. The part that cannot be guessed is
the treatment of existing accounts: backfilling them as verified would fabricate
verification evidence.

**When you do approve it:** `model User` has no `emailVerified` or `verifiedAt`
field, so it needs an additive migration plus a verification flow (token issue,
expiry, single use, re-verification on address change). The existing
`passwordResetToken` / `passwordResetExpires` pair is the precedent to mirror.
Note this also makes an emailed-code step-up factor _not_ the cheap option it
appears to be, because it depends on this half existing first.

> **Superseded, 5 December 2026.** C1 is answered and is **not** deferred. The
> owner required verified email ownership before marketplace **acceptance and
> payment**: browsing and non-binding quotes stay open, but an accepted order
> may not be created, Checkout may not be issued or retried, and a payable URL
> may not be returned until the buyer's **current** address is verified. This
> covers existing unverified accounts, existing unpaid orders, retries and
> administrator-on-behalf issuance. Accepted-request replay, paid access,
> reconciliation, webhooks and provider-result retention are preserved.
>
> **Existing accounts are not backfilled.** The owner's instruction is explicit:
> there is no authority backfill, so no account is marked verified without
> proving ownership. The recommendation above against fabricating verification
> evidence is honoured. Re-verification is required when an address changes, and
> no registration or seeding path verifies an address.
>
> The schema claim above is also stale: `emailRevision`, verification tokens and
> the acceptance/payment admission gates now exist as additive forward
> migrations. See
> [deployment and migration safety checklist](deployment-migration-checklist.md)
> and [operations runbook](operations-runbook.md).

### C2. M12 — test-authority seam — **DEFERRABLE until M07 exists**

**Recommend:** a seam confined to the test harness process, never present in a
built artifact, with an **executable** isolation proof rather than a convention.
Current isolation evidence is favourable: `enableForTest` appears zero times in
`src/`. But note it does not satisfy M12 — `vi.spyOn` _replaces_ the readiness
gates instead of exercising them, which is exactly what M12's acceptance
forbids.

### C3. PH01–PH03 — physical sales — **OUT OF SCOPE**

Physical sales are a separately approved release. P01–P05 remain open. The
register already states that missing physical decisions must not block an
otherwise qualified digital-only launch, and this pack does not ask for them.

---

## Part D — Corrections to previously published claims

These are stated plainly because two documents now misdescribe the tree. They
are **not** new work; they are accuracy fixes.

| Claim                                                                                                                    | Where                           | Actual state                                                                                                                                                                                                                                      |
| ------------------------------------------------------------------------------------------------------------------------ | ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| "Administrator step-up … not built"                                                                                      | report §4; briefs M04           | **Built and enforced**, and now on five surfaces rather than two: `marketplace/finance`, `marketplace/pricing`, **every** `PATCH` on `orders/[id]`, `orders/[id]/payment` and `pricing-config`. `GET` stays readable. See the B1 superseding note |
| "There is no second factor, no re-authentication and no per-action assurance beyond a client-supplied `confirmed: true`" | briefs M04                      | **Superseded twice.** The password-hash/HMAC-cookie step-up it replaced has itself been removed with **no fallback**; the factor is now a verified WebAuthn assertion                                                                             |
| "The activation migration … is deliberately **not** authored"                                                            | briefs M15                      | **Authored and quarantined** at `prisma/activation/20261204120000_marketplace_order_activation/migration.sql`, deliberately **not applied**                                                                                                       |
| "No migration removing `Order_marketplace_not_yet_enabled` has been created or applied"                                  | briefs closing list; report §10 | **Created** (quarantined outside `prisma/migrations/`), not applied                                                                                                                                                                               |
| `npm test` = "108 files / 3267 tests"; schema-audit = "73 migrations"                                                    | report §7                       | **Stale.** 82 migration directories now exist on disk, and the candidate adds eight integration matrices. Report §7 also contradicts itself, stating "109 files / 3278 tests" in a later paragraph                                                |
| "M04 … MFA outstanding"                                                                                                  | report §2                       | **Superseded.** The genuine second factor now exists: a passkey/WebAuthn assertion, with no password-only fallback. B1 is answered                                                                                                                |
| "G01 … blocks preservation execution and subsequent engineering"                                                         | register §P0; briefs M01        | Still true for preservation execution, capture, custody and launch. **Not** a prerequisite for uncommitted local engineering: the owner granted a local CI/Sonus repair exception before G01                                                      |

The activation migration was moved out of `prisma/migrations/` because that
location made "deliberately not applied" false: `prisma migrate deploy` applies
every directory it finds there, so it was being applied automatically by the
test lane, by CI, and — on any deploy that runs migrations — by production. This
was demonstrated, not theorised: running the ordinary migrate lane dropped the
barrier and broke 19 integration assertions.

---

## Part E — What is explicitly NOT being asked for

- No retention period, alert threshold, tax rate, commission rate, price,
  carrier rate or delivery promise has been chosen.
- No customer-facing notification copy has been drafted. `APPROVED_TEMPLATES` is
  deliberately empty, so every commerce notification intent parks as
  `AWAITING_APPROVAL` — durable, visible and recoverable, but never sent.
- No capability flag has been changed. All four `MARKETPLACE_BUILD_CAPABILITIES`
  values remain `false`.
- No provider has been selected, contacted or credentialed.
- The activation migration has not been applied.
- Nothing has been committed, pushed or deployed.

## Approval block

| Item                          | Decision | Approved by | Date |
| ----------------------------- | -------- | ----------- | ---- |
| A1 G01/G02 preservation       |          |             |      |
| A2 D01 + D03 content          |          |             |      |
| A3 D06 retention              |          |             |      |
| A4 D02/D04/D05/D07 content    |          |             |      |
| A5 M07 appointments           |          |             |      |
| A6 M07 bootstrap parameters   |          |             |      |
| A7 M03 S3 access              |          |             |      |
| B1 M04 step-up shape + window |          |             |      |
| B2 M02r platform settings     |          |             |      |
| B3 M08 provider coverage      |          |             |      |
| B4 M14 acceptance scope       |          |             |      |
| B5 M15 release + operator     |          |             |      |
| C1 Verified contact (defer?)  |          |             |      |
| C2 M12 seam (defer?)          |          |             |      |

**B1 and C1 are answered and no longer need a signature here.** B1's shape,
window and assurance level were decided (see the superseding note in Part B),
and C1's verified-contact requirement was decided as a gate on **acceptance and
payment** rather than a deferral. The owner reaffirmed secure production
preparation on 2026-12-06: environment configuration and all 11 pending Neon
migrations are authorized; current database content is synthetic/test data and
may be reset if useful. Final `origin/master` push still needs explicit
confirmation. The Sonus review is **waived and canceled**, not an unsigned gate.
Other human signer/authority inputs are not fabricated by this permission.
