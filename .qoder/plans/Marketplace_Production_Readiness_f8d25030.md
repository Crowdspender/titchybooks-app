# Marketplace Production Readiness and Launch Plan

## Scope and Baseline

Assessment baseline: repository HEAD `c9d4c1b65ecf935ca837dc1120157daf4d1a01d1`. This is a review and proposed implementation plan, not permission to change production, deploy, migrate, issue payments, or activate sales.

The marketplace is substantially implemented but blocked for public launch. Preserve the separate legacy Studio ordering path, immutable editions, exact purchased artifacts, and financial evidence. Recommended planning scope: account-based UK/GBP digital retail first; physical sales are a separately approved release. Sponsorship, distribution, QR programs, automated carrier integration, and automated bank payouts are not minimum retail prerequisites.

### Verified release blockers

- All four build capabilities are false in `src/lib/marketplace/readiness.ts`.
- `src/lib/marketplace/readiness-deployment.ts` has no configured independent deployment-authority input. Signed-evidence libraries do not by themselves establish runtime authority.
- `prisma/migrations/20261122120000_marketplace_compatibility_foundation/migration.sql` installs `Order_marketplace_not_yet_enabled`, allowing only `LEGACY_PRINT` origins. No removal was found. These are intentional controls, not bugs to bypass.
- Admin pricing activation and catalog pricing use the legacy selection model; checkout requires scoped pricing states/fences. Existing integration tests explicitly confirm that legacy activation does not create scoped authority.
- Password reset changes the password but does not invalidate existing JWT sessions.
- The S3 configuration script proposes bucket-wide expiration of noncurrent versions after 30 days. A referenced edition version that becomes noncurrent could expire; actual production lifecycle configuration was not verified.
- Current HEAD CI failed on the high-severity `ws` advisory GHSA-37g9-w4hg-h9qr. Vercel deployment-success statuses existed despite the failed gate; serving production SHA was not established.
- Enabled marketplace/provider journeys, complete recovery, and independent runtime trust/suspend/resume qualification remain unproven.

### Evidence boundaries

Fresh local passes: 2,998 unit tests across 97 files; 40 standalone pricing checks; TypeScript; strict ESLint. Integration, browser/design, build, restore, and provider acceptance were inspected but not freshly executed during this review. No coverage percentage was measured.

The real-app browser suite mainly covers disabled marketplace and security behavior. Enabled design journeys use mocked APIs. Some committed concurrency tests run only inside invocation-owned restore scratch databases and do not run in ordinary CI. Current CI has PostgreSQL 16, not a PG17 restore qualification lane.

Observed public health returned 200/database up while `/api/shop` returned 503. Health only executes a database connectivity check. A successful backup run validated archive listing, not full database/object restoration. A prior queue run reported AI last-run-error; its persistence after current fixes is unverified.

## Implementation Map

| Subsystem | Implemented foundation | Remaining production gap |
| --- | --- | --- |
| Orders | Immutable quote/order snapshots, buyer ownership, idempotent acceptance, durable attempts, atomic settlement, legacy separation | Enabled route-chain qualification, critical committed races in CI, operational exception handling |
| Pricing | Integer/BigInt arithmetic, deterministic allocations, mixed formats, tax, commissions, profitability limits, scoped primitives | Unify admin/catalog/checkout activation and deactivation; remove irrelevant global-revision invalidation |
| Stripe | Hosted checkout, signatures, account/mode/amount validation, durable reconciliation, exactly-once settlement | Exact-candidate provider qualification, governed operational shutdown/resumption, live configuration approval |
| Shipping | GB validation, postcode coverage/exclusions, weight/packaging bands, shipping tax, manual-quote refusal | Approved P01/P02 configuration and real carrier/operator qualification |
| Moderation/listings | Separate rights and commercial review, immutable editions, public whitelist, filters/pagination, withdrawal/safety controls | Approved rights/takedown/privacy operating model and enabled end-to-end evidence |
| Fulfillment | Principal-bound leases, execution fencing, recovery, cumulative delivery, replacements, physical commission holds | Qualified operator and P01–P05 decisions; real failed/uncertain execution rehearsals |
| Finance | Refund reservations/allocations, disputes/reversals, commission ledger and manual payout reservation | Approved author commitments, stronger admin authentication, real recovery/reconciliation evidence |
| Purchased access | Buyer-only exact-edition grants, integrity checks, holds, authorization rechecks | Retention policy, exact-object restore, approved hosted-access promise |
| Operations/customer communication | Queues, backup workflow, health, extensive fail-closed controls | Deployment enforcement, actionable alerts, commerce outbox, approved receipt/consent behavior |

## Phasing and Estimation

Effort is experienced-engineer person-days, not elapsed calendar time. Mandatory digital work totals **47–77 days**, approximately **10–16 person-weeks**. Legal/accounting decisions, provider permissions, approval lead times, and observation periods are additional. Estimates assume existing foundations are reused and the documented governed trust/recovery design remains in scope.

Dependencies below are completion gates, not a prohibition on parallel read-only investigation. Assign one named accountable person to each owner role before execution. Retain test evidence by candidate SHA, schema/migration manifest, environment, provider account/mode, and run timestamp without secrets or customer data.

## Phase 1 — Decisions, Release Integrity, and Preservation

### M01 — Approve launch decisions and preservation gate
- Owner: technical lead with business, legal/accounting, and security custodians.
- Effort: 2–3 days. Dependencies: none.
- Close G01/G02 and D01–D08 in `docs/readiness-clarifications-and-decision-register.md`: authority/custody, merchant and tax, rights/moderation, license and consumer consent, economics, author payment commitments, retention/recovery, privacy, and pilot limits/suspension.
- Obtain explicit authorization for the preservation destination, exclusions, credentials handling, and capture window; execute and verify that preservation before subsequent engineering as required by G01.
- Record approved pilot eligibility/limits, named responders, stop conditions, and what existing obligations must continue. Keep physical sales and deferred F items outside digital authority.
- Acceptance: signed decisions with no launch-critical TBDs, verified preservation manifest, named owners, and an approved digital acceptance checklist. Missing external authority blocks progression; engineering must not invent legal/financial policy.

### M02 — Repair CI and enforce production promotion
- Owner: platform/release engineer.
- Effort: 3–5 days. Dependencies: M01.
- Make a targeted compatible `ws` dependency/lockfile fix; retain audit thresholds. Do not blanket-apply dependency fixes.
- Update `.github/workflows/ci.yml` as needed; require its complete checks on the release branch and prohibit failed or unapproved candidate promotion.
- Confirm GitHub/Vercel team, project, domain, preview isolation, and serving-SHA mapping. Resolve local `titchybooks` linking versus intended `titchybooks-app` production mapping explicitly.
- Acceptance: clean install, audit, lint, type-check, unit/pricing, migration/schema, integration, build, browser, and design gates pass. A deliberately failing safe candidate cannot promote to production. Preview environments do not inherit production payment/storage write authority.

### M03 — Protect retained editions and prove recovery
- Owner: storage/database engineer.
- Effort: 3–5 days. Dependencies: M01.
- Inspect authorized actual S3 versioning/lifecycle/IAM settings; correct `scripts/configure-s3.ts` so approved edition/source retention is not undermined by generic noncurrent expiration.
- Apply D06 class-specific retention/legal-hold rules and least-privilege runtime access. Keep independently recoverable object and database backups. Do not indiscriminately lock all personal data forever.
- Reuse `src/lib/marketplace/retained-storage.ts` exact-version/hash guarantees.
- Acceptance: isolated restore reconstructs representative order, edition, entitlement, and exact referenced object bytes; hashes match and customer access works. Overwrite/delete-marker/noncurrent scenarios are covered. Recovery meets the approved RPO/RTO. Archive listing alone is insufficient.

## Phase 2 — Security and Commerce Integration

### M04 — Invalidate compromised sessions and qualify identity
- Owner: authentication/security engineer.
- Effort: 3–5 days. Dependencies: M01.
- Add a user session epoch/authVersion to `prisma/schema.prisma` through an additive migration; bind and validate it in `src/auth.ts`.
- Increment it atomically on successful password reset/security revocation in `src/app/api/auth/reset-password/route.ts` and relevant account-security flows. Reject stale sessions as unauthorized, not merely lower-role sessions.
- Implement the approved verified-contact requirements and administrator MFA/step-up control before unrestricted financial administration.
- Acceptance: a previously valid customer or admin session cannot access protected data or mutate state after reset/revocation; new login works; concurrent reset, deleted user, role changes, and legacy-account transition are tested.

### M05 — Unify scoped pricing administration, catalog, and checkout
- Owner: commerce backend engineer.
- Effort: 4–6 days. Dependencies: M01, M02.
- Integrate scoped generation-aware activation/deactivation into `src/app/api/admin/marketplace/pricing/route.ts` and its admin client.
- Align `src/lib/marketplace/catalog.ts`, `checkout-quotes.ts`, and `pricing/scopes.ts` on applicable scoped selection. Preserve deliberate rejection of unconfigured scope and avoid silently granting authority from legacy activation.
- Acceptance: real admin draft/publish/activate produces the intended catalog display and an acceptable quote; deactivate/replace takes effect consistently. Digital-only, physical-only, mixed, expired, and concurrent-generation cases pass. Legacy Studio behavior remains unchanged.

### M06 — Remove irrelevant cross-capability quote invalidation
- Owner: commerce/readiness engineer.
- Effort: 2–3 days. Dependencies: M05.
- Replace blanket dependence on global marketplace control revision during quote acceptance with the exact applicable readiness/economic dependency checks, while retaining product-digest validation.
- Acceptance: production-only control or shipping-only changes do not invalidate an otherwise unchanged digital quote; digital/shared economic changes, publication withdrawal, relevant authority revocation, and changed purchased files do invalidate it. Mixed baskets respect both scopes.

### M07 — Integrate independently governed runtime readiness authority
- Owner: platform/security engineer with independent custodians.
- Effort: 6–10 days. Dependencies: M01–M06.
- Reuse existing registry/checkpoint/signature and scoped readiness libraries; replace the null deployment input in `src/lib/marketplace/readiness-deployment.ts` through the approved custody/verification adapter.
- Bind evidence to release digest, environment, dependency vector, approved commercial/storage/Stripe context, freshness, revocation, and recovery epoch. Preserve separate DIGITAL_SALES, PHYSICAL_SALES, and PRODUCTION scopes.
- Acceptance: qualified matching evidence can authorize only its approved scope. Tampered, stale, revoked, wrong-release/account/environment/scope evidence is rejected. Environment flags or a normal admin toggle cannot manufacture authority; test fixtures cannot enter production trust.

### M08 — Complete suspend/reconcile/resume operations
- Owner: payments/reliability engineer.
- Effort: 5–8 days. Dependencies: M05–M07.
- Operationalize existing shutdown discovery, expiry, cancellation, incident review, and resumption modules with the approved provider account coverage and signing/verification adapters.
- Distinguish temporary sales suspension from permanent order cancellation. Resolve ambiguous dispatch outcomes using canonical evidence and existing idempotency boundaries; do not blindly recreate unknown attempts.
- Acceptance: a rehearsed suspension blocks new sales, inventories and resolves or explicitly quarantines relevant unpaid attempts, and preserves webhook processing, refunds/accounting, paid fulfillment, and purchased access. Resumption requires fresh authoritative evidence; LOCAL_ONLY/RECORDED_BLOCKED results cannot grant it.

### M09 — Implement approved checkout disclosures and documents
- Owner: commerce engineer; legal/accounting approve content.
- Effort: 3–5 days. Dependencies: M01, M04, M05.
- Update `src/lib/marketplace/checkout-contract.ts`, customer checkout, and immutable order evidence to capture D01/D03 requirements: merchant identity, exact license, hosted-access term, approved consumer supply/cancellation acknowledgments, tax and receipt/invoice behavior.
- Acceptance: customers see approved terms before acceptance, and the exact accepted versions/evidence can be retrieved afterward. Replays cannot change accepted consent. Document amounts reconcile to the accepted tax-inclusive GBP snapshot. No unapproved tax treatment is inferred from Stripe defaults.

### M10 — Add a durable commerce notification outbox
- Owner: backend engineer.
- Effort: 3–5 days. Dependencies: M04, M09.
- Add transactional notification intent to appropriate settlement/refund/fulfillment transitions using an additive schema migration and existing worker patterns. Extend `src/lib/email.ts` beyond account/contact emails.
- Deliver approved order/payment/download/refund and later physical-status notices with retry, deduplication, dead-letter visibility, and safe content/links.
- Acceptance: mail transport failure cannot roll back paid state or lose committed notification intent. Crash/replay tests preserve financial idempotency and prevent duplicate internal delivery claims; provider-supported deduplication is used where available. Failed delivery is visible and recoverable.

## Phase 3 — Operational and End-to-End Qualification

### M11 — Add commerce monitoring and bounded recovery
- Owner: reliability engineer/operations lead.
- Effort: 2–4 days. Dependencies: M08, M10.
- Add redacted correlation-rich diagnostics around `src/lib/marketplace/http.ts`, attempts/webhooks, reconciliation, refunds, entitlements, payouts, and notifications.
- Alert on approved thresholds for stale/unknown attempts, settlement exceptions, refund/expiry backlog, failed downloads, uncertain payouts, stale backups and queue heartbeats.
- Verify `src/lib/queue-trigger.ts` as the primary wake/continuation path and `.github/workflows/drain.yml` as backup. Obtain fresh consumption/health evidence; do not infer current queue failure from an older run.
- Acceptance: injected safe failures trigger named responders and documented recovery; alerts exclude secrets/PII. Canonical reconciliation never becomes a blind create retry. AI generation downtime is not automatically treated as inability to sell already-qualified stored PDFs.

### M12 — Test the enabled real-app commerce journey
- Owner: test engineer with commerce engineer.
- Effort: 4–7 days. Dependencies: M04–M10.
- Extend `tests/integration`, `tests/browser`, and isolated fixtures to exercise real scoped admin pricing, rights/listing review, catalog, quote/acceptance, Stripe test payment/webhook, exact-edition access, refund/dispute accounting, and payout reservation/recovery.
- Include unauthorized buyers/admin revocation, stale quotes, duplicate/out-of-order webhooks, simultaneous acceptance, interrupted redirects, and mobile/customer failure states.
- Acceptance: the actual routes, transactions, and readiness gates are exercised, not only mocked design responses. Exactly one accepted order/settlement/grant is created per applicable business operation. Test authority and database-barrier changes remain confined to invocation-owned isolated environments; production defaults stay closed.

### M13 — Qualify SQL and concurrency on PostgreSQL 16/17
- Owner: database/test engineer.
- Effort: 2–3 days. Dependencies: M02, M03, M05–M08.
- Add portable CI orchestration for owned restore scratch databases; execute the currently scratch-only committed acceptance races in `tests/integration/marketplace-quotes.test.ts`.
- Preserve strict loopback/test naming and ownership-marker safeguards. Do not remove test safety checks merely to run cases in the default shared test DB.
- Acceptance: both PostgreSQL versions migrate and restore; deferred settlement constraints and separate-connection races actually execute. Reports identify skipped versus executed critical cases. Non-owned/non-test targets are refused; schema drift fails the gate.

### M14 — Assemble exact-candidate provider and restore evidence
- Owner: release/test lead.
- Effort: 3–5 days. Dependencies: M01–M13.
- Run the complete gate against one candidate SHA and schema manifest. Execute authorized isolated Stripe/storage acceptance, webhook retry/reorder, ambiguous-payment recovery, entitlement hold/recovery, financial reconciliation, and exact-object/database restore.
- Bind provider evidence to account/mode and candidate scope. Production/live acceptance, if required by D01, needs separately approved limits and credentials; this plan does not authorize charges.
- Acceptance: reviewable timestamped evidence bundle without secrets/customer data; no unresolved critical security/financial/recovery failures. Synthetic, unsigned, or merely UI-level evidence cannot substitute for provider/trust qualification.

## Phase 4 — Current Documentation and Controlled Digital Release

### M15 — Reconcile documentation and execute separately approved activation
- Owner: technical/release lead and named operator.
- Effort: 2–3 days. Dependencies: M14 and explicit release approvals.
- Update existing `docs/operations-runbook.md`, `docs/readiness-clarifications-and-decision-register.md`, `docs/phase-0/IMPLEMENTATION_ROADMAP.md`, relevant architecture docs, and `.env.example` with dated current-state addenda. Preserve historical evidence rather than rewriting it as if it described HEAD.
- Document scoped versus legacy pricing, current evidence inventories, approved authority/custody, primary queue topology, origin-specific manual settlement rules, exact recovery procedures, and on-call ownership.
- Prepare a separately reviewed additive activation migration and compatible deployment sequence only after qualification. Map candidate SHA to serving deployment and database migration manifest. Enable only the explicitly approved scopes and pilot population/limits.
- Acceptance: digital GO checklist signed; actual pilot respects approved limits; operator can suspend new sales without breaking existing orders, purchased access, webhooks, or finance. Rollback never reinstalls a legacy-only order constraint after marketplace rows exist or destroys paid obligations. Any incompatible code rollback requires a separately rehearsed compatible recovery path.

## Separate Physical-Sales Branch

Engineering/policy preparation may run in parallel where dependencies permit; activation remains separately approved. Recommended rollout begins physical sales after the digital pilot is qualified, not because physical engineering technically requires digital revenue.

| ID | Task and owner | Effort | Dependencies | Acceptance |
| --- | --- | --- | --- | --- |
| PH01 | Approve P01–P05 and qualify shipping/product/operator configuration. Fulfillment lead plus finance/legal. | 3–5 days | Shared M01 decisions; M05–M07 foundations | Real approved destinations/exclusions, weights, packaging, rates/tax, quantities, capacity, delivery promise, returns/replacements, and manual-quote escalation are captured and tested. Manual/external fulfillment is acceptable. |
| PH02 | Rehearse production and delivery failures using existing lease/reprint/recovery workflows. Fulfillment/reliability engineer. | 4–7 days | PH01, M07, M08 | Contention/expiry never reallocates unsafe original-principal authority; uncertain started jobs recover without duplicate printing authority; partial delivery and replacements cannot prematurely release commission. |
| PH03 | Qualify mixed/physical real journeys and activate separately. Release/test lead. | 3–6 days | PH02, M14, approved shared release baseline and operator signoff | Actual authorized operator performs complete delivery and approved replacement evidence workflow. PHYSICAL_SALES/PRODUCTION authority is independently approved. A physical incident can stop new physical sales while unaffected digital operations continue. |

Additional physical engineering: **10–18 person-days**; operator/carrier approvals and real delivery time are extra.

## Phase 5 — Optional Polish and Optimization

These do not block the minimum qualified retail launch unless selected explicitly in M01.

| ID | Task | Effort | Dependencies | Acceptance |
| --- | --- | --- | --- | --- |
| UX01 | Approved catalog/discovery and author presentation improvements | 2–4 days | M15 and selected product scope | Tested search/filter/navigation and accessible empty/error states; no exposure of withdrawn/private editions or internal fields. |
| UX02 | Finance/operations usability and approved exports | 2–4 days | M15 and selected operational scope | Authorized, auditable, redacted output; CSV formula-injection protection where applicable; no change to ledger invariants. |
| UX03 | Measured responsive/accessibility/performance improvements | 2–5 days | Pilot observations after M15 | Fix measured bottlenecks against agreed budgets; keyboard/mobile checks pass; no caching that leaks private records or weakens revocation. |

Optional engineering: **6–13 person-days**. Do not undertake speculative architecture changes before profiling.

## Go/No-Go Checklist

Digital GO requires all of the following:
- Closed and signed business/governance decisions and verified preservation.
- Correct protected deployment mapping, green exact-candidate gate, compatible schema manifest.
- Session invalidation, approved privileged authentication, and coherent scoped pricing.
- Independently qualified runtime authority and rehearsed suspension/resumption.
- Approved checkout documents/consent and recoverable customer notifications.
- Successful exact-object plus database restoration within approved objectives.
- Enabled real-app/provider evidence and current response ownership/runbooks.
- Explicit activation approval and a compatible obligations-preserving rollback/suspension path.

NO-GO applies to missing authority, failed security/payment/recovery gates, unproven deployment mapping, failed restoration, or unsafe ambiguous provider state. Unit-test totals, mocked screenshots, health 200, and environment flags cannot override these conditions.

## Source and Operations References

Core evidence: `src/lib/marketplace/{readiness,readiness-deployment,checkout-quotes,catalog,control,settlement,retained-storage,checkout-shutdown-incident-review}.ts`; `src/lib/marketplace/pricing/{engine,scopes}.ts`; `src/app/api/admin/marketplace/pricing/route.ts`; `src/auth.ts`; password-reset route; `scripts/configure-s3.ts`; marketplace/order migrations and tests.

CI inspected: https://github.com/Crowdspender/titchybooks-app/actions/runs/47301491792

Prior backup inspected: https://github.com/Crowdspender/titchybooks-app/actions/runs/47258661516

Prior queue failure inspected, not proof of current failure: https://github.com/Crowdspender/titchybooks-app/actions/runs/47187984255
