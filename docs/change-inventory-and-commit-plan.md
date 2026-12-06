# Change Inventory and Commit Plan

## 2026-12-06 owner waiver and production preparation authority

This dated decision supersedes conflicting historical approval statements below.
The owner explicitly **waived and canceled the independent Sonus review gate**,
effective December 6, 2026. It is no longer a prerequisite for commit or release
of this candidate. No Sonus review was completed or substituted; future sessions
must not reintroduce this canceled gate without a new owner requirement.

The coordinated candidate is committed through `3cb33b9` on
`marketplace-readiness-engineering`. The owner authorizes production environment
configuration, the 11 pending Neon migrations, and necessary verification-flow
changes. The owner states all current Neon data is synthetic/test content and
permits destructive changes if needed; routine forward migrations remain the
preferred path. No production-data preservation gate blocks this work.
**The final push to `origin/master` still requires explicit owner confirmation.**
This permission does not manufacture human signing approvals, waive MFA, or
activate marketplace sales capabilities. The earlier dependency-audit waiver
for GHSA-6hxq-p678-4hr2 remains a risk acceptance, not a clean audit result.

Email verification remains enforced before acceptance/payment: no bypass or
verification backfill. All 11 migrations are now finished on Neon (82 applied,
none pending, no datamodel drift). Production-only WebAuthn values were saved to
the actual serving project, `dave-frenchs-projects/titchybooks-app`, and await a
new deployment. Existing protected environment values still require Vercel's
emailed verification step; human bootstrap authority remains unverified.

The release-preparation commit includes only `.env.example` and the six authored
readiness/approval/checklist documents. It excludes every Repowiki path and the
untracked historical `docs/candidate-manifest-20261205.json`. The rejected
`scripts/tmp-rehearsal.ps1` is not recreated or included. Runtime, tests and
migration source remain unchanged from `3cb33b9`.

Deployment progress, test results, provider evidence limits, and exact remaining
configuration checks are recorded in `launch-readiness-report.md` and
`deployment-migration-checklist.md`.

## 2026-12-05 current-candidate correction

This addendum supersedes the historical state and counts below. It does not
change the attached Digital Marketplace Launch Approval Sequence plan, which
remains Executing, and does not authorize staging or another commit/push.

- Branch: `marketplace-readiness-engineering`; HEAD and its last observed remote
  tracking ref: `977227973ef3ec0e14b40c89be118ff1dac34dbb`.
  `master`/`origin/master` remain `c9d4c1b65ecf935ca837dc1120157daf4d1a01d1`.
  The earlier separately authorized commit/push completed; PR #3 was open with
  106 changed files at the reconciliation checkpoint. No new remote action is
  covered by the local repair exception.
- Before repairs: 87 status paths, comprising 67 preserved Repowiki paths and 20
  withheld engineering paths. The old 193/145 inventory is historical, not the
  release candidate. No Repowiki or withheld engineering work was discarded.
- The owner authorized **local CI repairs and Sonus findings 2–8 with regression
  tests before G01**. This produced 22 runtime/CI/test modifications, plus
  `.env.example` and dated addenda in this document, the readiness report and
  preservation specification: 113 total status paths, zero staged. No source
  approval is inferred for M04 or scoped quote-control/pricing/catalog work.
- Local qualification uses detached `test-results/sonus-candidate` at the above
  base, overlaid with only the 22 repair paths listed and hashed in
  `test-results/sonus-candidate-binding.json`. The binding is
  `674ea29d15371340f48e75a9b3d5182ed6dfb427502a554e740c0d79a6878e40`.
  Documentation edits are outside that tested overlay. Dependencies are reused
  through a junction there. Turbopack refused that out-of-root dependency link,
  so `test-results/sonus-build-candidate` uses a copy of installed dependencies
  with the identical 22-file binding; its fresh production build passed. Neither
  is a fresh install, committed SHA, preservation artifact, or passing release
  gate. See the readiness report for full lane results.

### Dependency holds and future staging boundary

- **Batch 5 stays withheld:** password re-entry is not MFA; owner decisions on
  assurance, route scope, window, recovery and legacy coverage remain open. Keep
  step-up code and its dependent admin UI together if later approved. Browser
  qualification now verifies a second release-subset dependency: committed
  `tests/browser/marketplace.spec.ts:94` expects the withheld guard's 403, but
  the committed finance POST reaches body validation and returns 400. Both
  mobile/desktop cases fail (85 others pass). The step-up endpoint is also
  absent from the committed candidate. Do not weaken tests or import batch 5
  under the CI exception; obtain the M04 decision and consistent batch approval.
- **Batches 7/8 stay withheld:** no quote-control invariant narrowing is
  approved. The committed `marketplace-listings.test.ts` expects scoped-only
  catalog pricing, while committed `catalog.ts` still selects legacy pricing.
  Its working-tree repair depends on withheld pricing changes. Keep the mismatch
  visible; neither weaken the assertion nor include those changes merely to make
  CI green. Approval must specify the consistent implementation/test batch.
- Session epoch and notification outbox migrations are already committed; scoped
  quote-control remains untracked. No production migration was queried or
  applied. Activation SQL remains quarantined under `prisma/activation/`.
- Any later approved staging must explicitly select repair paths, exclude
  Repowiki and still-withheld work, disposition independent review, and rerun
  exact-candidate gates. Do not treat previous dirty-tree or other-SHA passes as
  evidence for a newly committed candidate.
- G01's independent destination, eight approvals and verified capture remain
  outstanding. Local test worktrees/logs do not satisfy that gate. Provider,
  platform, authority, deployment and sales changes remain separately gated.

## 2026-12-05 coordinated authentication and pricing candidate

This section records the working-tree candidate produced by the Coordinated
Authentication and Pricing Candidate plan. It is working-tree only: nothing is
staged, no commit or push is authorized, no production migration was applied, no
provider was activated and no marketplace sales authority was granted.
`READINESS_DEPLOYMENT_INPUT` remains null and all four
`MARKETPLACE_BUILD_CAPABILITIES` remain false.

### New dependencies

| Package                   | Pin     | Note                                                                           |
| ------------------------- | ------- | ------------------------------------------------------------------------------ |
| `@simplewebauthn/server`  | `9.0.3` | Owner answer 4: pin v9 peer-compatible. No `overrides`, no `legacy-peer-deps`. |
| `@simplewebauthn/browser` | `9.0.1` | Same decision.                                                                 |

The plan text names `@simplewebauthn/server@14.1.0` and
`@simplewebauthn/browser@14.0.0`. That is superseded by the owner's explicit
"Pin v9 peer-compatible" answer; the installed pins are the ones above.

### New forward migrations (all additive; no data backfill)

| Migration                                                          | Purpose                                                                                          |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------ |
| `20270103080000_capability_scoped_quote_control_dependencies`      | Capability-scoped quote dependency tables.                                                       |
| `20270104090000_coordinated_auth_recovery_verification_continuity` | Auth principal/grant/elevation/session/recovery/verification/audit tables and `SchemaProtocol`.  |
| `20270104100000_auth_recovery_verification_continuity_enforcement` | Row-level retention, append-only and write-once triggers; recovery status and credential guards. |
| `20270104110000_webauthn_credential_activation_guard`              | Active-credential limit and activation guard.                                                    |
| `20270104120000_history_aware_quote_continuity`                    | History-aware quote dependency continuity.                                                       |
| `20270104130000_pricing_dependency_state_insert_guard`             | Fixes the `pricing_dependency_state_guard` INSERT defect.                                        |
| `20270104140000_auth_principal_account_binding_guard`              | Fixes the unguarded `AuthPrincipalAccount` authority binding.                                    |
| `20270104150000_governed_auth_continuity_truncate_guard`           | Adds the missing `BEFORE TRUNCATE` backstop to 16 governed tables.                               |
| `20270104160000_auth_grant_manifest_provenance_guard`              | Requires bootstrap manifest provenance on an `AuthGrant` INSERT.                                 |

`prisma/schema.prisma` and the migration chain agree on both PostgreSQL majors:
`migrate deploy` reports 82 migrations applied and `migrate diff --exit-code`
reports "No difference detected" on PG16 and PG17.

### Defects found and fixed, each with a regression test

1. **v9 DER short-component signature defect** — `@simplewebauthn/server@9.0.3`
   rejects a valid ES256 signature whose DER `r`/`s` component has a leading
   zero byte stripped. Fixed in `src/lib/auth/es256-signature.ts` with its own
   unit coverage. Residual: roughly 1% of genuine enrolments still fail closed
   with a retryable error rather than accepting a signature the library would
   refuse. That is deliberate and must be stated to the owner.
2. **`pricing_dependency_state_guard` INSERT defect** — the guard read `OLD`
   unconditionally, so the first continuity activation always failed. Fixed by
   `20270104130000`.
3. **Missing `PricingDependencyState.updatedAt`** in `syncDependencyContinuity`
   — the write silently dropped a required column.
4. **Unguarded `AuthPrincipalAccount`** — the single row that decides whether an
   account holds any capability had no database guard at all: an UPDATE could
   rebind an account to another governed identity or rewrite the authorising
   manifest, a DELETE could erase the binding, and an INSERT could bind an
   account with no bootstrap manifest. The application already treated the row
   as insert-only with mandatory manifest provenance, so `20270104140000` states
   at the database boundary what the governed ceremony already did. It creates
   no authority, binds no account and backfills nothing.
5. **No TRUNCATE backstop on the governed authentication/continuity tables** —
   every row-level refusal stayed green while one `TRUNCATE` could empty audit
   events, grant events, recovery approvals, elevations, session identities,
   credential provenance, verification tokens and the pricing dependency chain.
   Closed by `20270104150000`. No application, fixture, restore or migration
   path truncates these tables.
6. **Recovery executed against a revoked candidate passkey** — `executeRecovery`
   never re-validated the approved candidate credential, while self-service
   revocation is available to the subject at any time. A READY factor
   replacement could therefore revoke every live factor, activate nothing,
   consume both approvals and report `REAUTH_REQUIRED`, leaving the subject with
   no factor. Fixed in `src/lib/auth/recovery.ts`: the candidate is re-checked
   before any write, and the activation count is asserted so a future divergence
   rolls the revocations back instead of completing. Verified by reverting the
   guard: without it the ceremony resolves successfully and the new regression
   test fails.
7. **Ungoverned `AuthGrant` INSERT** — the other authority input had the same
   hole defect 4 closed on the binding. Retention, append-only and `TRUNCATE`
   were refused, but an application-role INSERT could mint a capability for any
   principal with no bootstrap manifest behind it, and `activeCapabilities()`
   would honour it. Verified against the qualified database before the fix: an
   `AuthGrant` row with `manifestId` NULL inserted successfully. Closed by
   `20270104160000`. The only application writer (`activateBootstrapManifest` in
   `src/lib/auth/bootstrap.ts`) already supplied the activating manifest, so
   nothing legitimate depended on the gap. The guard requires the manifest to
   exist but not to be already stamped `activatedAt`, because the ceremony
   writes its grants and then stamps the manifest in the same transaction.
8. **Step-up gating broke four pre-existing integration suites** — the candidate
   gated `PATCH /api/admin/orders/[id]` and
   `POST /api/admin/orders/[id]/payment` without updating the suites that
   exercise them, so the full PG16 lane failed 61 of 892 tests.
   `tests/fixtures/governed-operator.ts` now mints a genuinely governed operator
   (real WebAuthn registration, real ES256 assertion, governed two-approval
   bootstrap activation, registry session, immutable fifteen-minute elevation),
   and five new denied-branch route tests assert the refusals and their durable
   `PRIVILEGED_DENIAL` evidence. `cleanupFixtures` was extended for the
   privileged limiter buckets and `retainedUserIds` exported so the retention
   assertion is honest.
9. **Retracted host-capability claim** — an earlier revision recorded the
   rehearsal journal failure as `PRIVATE_ACL_REQUIRED` because this host "cannot
   apply an owner-only ACL". Measured, every ACL call succeeds here. The claim
   is retracted in both this document and the launch readiness report.
10. **Journal per-spawn cap, not the outer test budget** — `journal.mts` capped
    each `powershell.exe` spawn at 5000ms; under the unit lane's own parallel
    load a single spawn exceeded it and refused a correctly protected custody
    file, with the failing call moving between runs. Raising the outer budget
    30s→120s did not fix it. The cap is now `POWERSHELL_TIMEOUT_MS = 20_000`
    with a 300s outer budget above the worst-case sum of the inner caps.
    Fail-closed behaviour is unchanged and no ACL assertion was relaxed.

### Every email writer is audited

The plan requires auditing "all email writers, including registration/seeding
and any future editing service". The address-change route already recorded
`EMAIL_VERIFICATION` evidence; registration and seeding did not.

- `src/app/api/register/route.ts` now records `EMAIL_ADDRESS_SET` /
  `REGISTERED_UNVERIFIED` after the account is created. It is deliberately best
  effort and deliberately outside the creating transaction: a caught failure
  inside a write transaction would abort it, and a signup must never be refused
  because the append-only chain is unavailable or `AUTH_ENVIRONMENT` is
  undeclared. The durable record remains the `User` row and its trigger-advanced
  `emailRevision`; no registration path verifies an address.
- `prisma/seed.ts` records `EMAIL_ADDRESS_SET` / `SEEDED_UNVERIFIED` inside the
  creating transaction, and refuses to run at all when `AUTH_ENVIRONMENT` is
  undeclared — a seed is an operator action no customer is waiting on, so
  failing closed is safe here where it is not for registration.
- Neither writes the address into the evidence, and the audit minimiser would
  drop such a key anyway.

### A seeded password or `ADMIN` role establishes nothing

`prisma/seed.ts` now writes only an ordinary account and then asserts, inside
the same transaction, that the account it just created holds no
`AuthPrincipalAccount` binding, no `WebAuthnCredential`, no `AuthElevation` and
no `AuthSession`. A future change that starts writing governed authority from a
seeded password therefore fails and rolls the account back instead of silently
granting privilege. `tests/integration/seed-governance.test.ts` calls the real
`seedAdmin()` and then checks the produced account against the real database and
the real `requireActionCapability` resolver on all five protected surfaces, and
separately proves the invariant cannot be bypassed by writing the governed rows
directly — both `AuthPrincipalAccount` and `AuthGrant` refuse an INSERT with no
manifest provenance.

### New code and tests

- `src/lib/auth/*` — action digests, audit, base64url, bootstrap, capabilities,
  client key, elevation, email verification, environment, ES256 signature,
  protocol, recovery, security HTTP, session registry, WebAuthn.
- `src/lib/marketplace/step-up-guard.ts`,
  `src/lib/marketplace/pricing/continuity.ts`, `src/app/api/account/security/*`,
  `src/app/api/admin/marketplace/step-up/*`, `src/app/verify-email/`,
  `src/components/account/*`, `src/components/marketplace/AdminStepUpPanel.tsx`.
- New integration matrices: `auth-governance`, `auth-recovery`, `auth-reset`,
  `email-verification`, `admin-step-up-guard`, `pricing-continuity`,
  `schema-trigger-audit`, `seed-governance`.
- Email-writer audit coverage: `src/app/api/register/route.ts` and
  `prisma/seed.ts` now record `EMAIL_VERIFICATION` evidence for the address they
  write; `tests/integration/email-verification.test.ts` covers the registration
  writer and `tests/integration/seed-governance.test.ts` covers the seed writer.
- `prisma/seed.ts` is now importable (`export const prisma`,
  `export async function seedAdmin()`) and refuses to run as a side effect of an
  import, so the seed itself is exercised by an integration test rather than
  only read.
- New unit matrices for every pure `src/lib/auth/*` module, plus
  `tests/unit/credential-guard-regression.test.ts`.
- New fixtures: `tests/fixtures/auth-governance.ts`,
  `tests/fixtures/software-authenticator.ts`,
  `scripts/synthetic-auth-roots.mts`.
- New lane: `scripts/credential-guard-regression.mjs` and
  `scripts/test-db.ts credential-guard-linux`
  (`npm run test:credential-guard:linux`), wired into
  `.github/workflows/ci.yml`.
- Qualification-round repairs (defects 8–10): new
  `tests/fixtures/governed-operator.ts`; `tests/fixtures/database.ts`
  (`retainedUserIds` export and privileged limiter bucket cleanup);
  `tests/integration/order-settlement.test.ts`,
  `tests/integration/payment-alerts.test.ts`,
  `tests/integration/payment-reconciliation.test.ts` and
  `tests/integration/product-journey.test.ts`; plus
  `scripts/stripe-digital-rehearsal/journal.mts` (`POWERSHELL_TIMEOUT_MS`) and
  `tests/unit/stripe-digital-rehearsal.test.ts`.
- Browser-lane round repairs (defects 11–15):
  `tests/browser/order-settlement.spec.ts` (real governed ceremonies in the
  fixture, schema-valid denied-branch bodies and durable `PRIVILEGED_DENIAL`
  assertions), `tests/browser/marketplace.spec.ts` (verified-buyer denial first,
  then a real token issued and confirmed before the retry),
  `tests/browser/security-console.spec.ts` (exact capability locator with an
  explicit count assertion), `tests/browser/auth.spec.ts` (retention-aware
  `afterEach`), `tests/browser/editor.spec.ts` (re-measure and retry around the
  canvas double-click), and the corrected header-guard comment in
  `scripts/test-db.ts`.
- Design-lane repair (defect 16): `scripts/design-browser-server.mts` now owns
  and empties its Vite dependency-optimization cache, so the design lane cannot
  inherit a mixed cache from another Vite consumer and load two React instances.
- Clean-install/audit round repair (defect 17):
  `docs/launch-readiness-report.md` only. The historical gate table claimed
  `npm run audit:dependencies` exited 0 with only dev-only advisories, which
  contradicts the same document's own addendum; the script's first half is
  `npm audit --omit=dev --audit-level=low` and cannot exit 0 while a low
  advisory sits in a production dependency. The row now states the measured
  result. No code, test, dependency, lockfile entry or configuration value
  changed, and the owner-approved `@simplewebauthn` pin is untouched.
  `docs/external-dependency-requirements.md` §3.1 records the limited
  applicability assessment. The application does not use attestation format as
  authority, but this is not proof of non-exploitability or an audit waiver;
  `"none"` is a request rather than enforcement.

### Verification evidence for this candidate

| Check                                           | Result                                                                                   |
| ----------------------------------------------- | ---------------------------------------------------------------------------------------- |
| Clean `npm ci` from the updated lockfile        | 831 packages added, 838 audited                                                          |
| `npm audit`                                     | 10 vulnerabilities (3 low, 7 moderate, 0 high, 0 critical) — see the advisory note below |
| `npx tsc --noEmit`                              | clean                                                                                    |
| `eslint --max-warnings=0` on every changed file | clean                                                                                    |
| PG16 `migrate` + `migrate diff --exit-code`     | 82 applied, no difference                                                                |
| PG17 `migrate` + `migrate diff --exit-code`     | 82 applied, no difference                                                                |
| PG17 `schema-audit`                             | schema valid, up to date, no difference                                                  |
| Eight-file integration matrix on PG16           | 151 passed (151)                                                                         |
| Eight-file integration matrix on PG17           | 151 passed (151)                                                                         |
| `schema-trigger-audit` on both majors           | 8 passed (8)                                                                             |
| Full unit lane                                  | superseded — see the note below                                                          |
| `credential-guard-linux` lane                   | 7 passed (7), case-sensitive alias exercised                                             |
| Host credential/network denial                  | 6 passed, 1 skipped (Windows cannot create the alias)                                    |

The counts in this table are historical and cannot support the current tree. The
2026-12-06 integrity check found 16 paths changed after binding
`d50692d842d7f6b612bf589ddc71602cd8e852ec9d6c1390ed56d3c8eea52fbb`. The prior
wrapper also masked the failed production dependency audit. Preserve those
changes and historical logs; freeze a new candidate before a fresh full run in
an allowlisted workspace. Static public assets used by browser and design lanes
must join the binding. No dependencies, build output, credential files, or old
evidence may be copied into that workspace. Qualification harness hashes and
invocation-owned database identities are recorded separately in the manifest.
Required audit failures remain failures even if other lanes pass.
`docs/candidate-lane-results-20261205.json` is the intended result artifact, not
proof that qualification has happened. It and the manifest are excluded from the
binding to avoid self-reference.

The eight-file matrix is `auth-governance`, `auth-recovery`, `auth-reset`,
`email-verification`, `admin-step-up-guard`, `pricing-continuity`,
`schema-trigger-audit` and `seed-governance`, run through
`npx tsx scripts/test-db.ts integration <files…>` against a fresh
invocation-owned loopback database on each major.

**Dependency advisory requiring an owner decision.** The audit's one advisory in
a package this candidate adds is GHSA-6hxq-p678-4hr2 (**low**) in
`@simplewebauthn/server <=13.3.1`: registration verification does not
sufficiently ensure that attestation certificates chain to a trust anchor.
`npm audit fix` offers only `14.1.0`, which would violate `@auth/core@0.41.3`'s
`peerDependencies` of `@simplewebauthn/server: ^9.0.2` — the peer range that
motivated the owner's "Pin v9 peer-compatible" answer. The conflict is
identified and **not** resolved: the pin is unchanged, no override was added,
and dependency-policy resolution requires the owner. Requesting
`attestationType: "none"` and not using attestation format for authorization
support only a limited applicability assessment, not non-exploitability or an
audit waiver. The production audit remains a failed required gate. Details are
in [external dependency requirements](external-dependency-requirements.md) §3.1.
The other two low entries are the same advisory seen through `@auth/core` and
`next-auth`; the seven moderate entries are `minimatch` and its
`@typescript-eslint` dependents, which are dev-only.

An earlier revision of this document recorded a single pre-existing failure in
`tests/unit/stripe-digital-rehearsal.test.ts` as
`RehearsalRefusal: PRIVATE_ACL_REQUIRED` on the claim that this Windows host
cannot apply an owner-only ACL. **That claim was wrong and is retracted.**
`protectOwnerOnlyAcl` and `assertOwnerOnlyAcl` all succeed on this host; idle, a
single spawn costs about 0.4s and the fourteen-spawn journal journey runs in
6.1s.

Two further corrections apply. First, the 1.4–2.0s per call / ~24s journey
figure previously recorded here was measured on a saturated host and overstated
the idle cost. Second, and more importantly, the outer test budget was never the
real defect: `journal.mts` capped each `powershell.exe` spawn at 5000ms, and
under the unit lane's own parallel load — 121 files across workers — a single
spawn exceeded that cap and refused a correctly protected custody file, with the
failing call moving between runs. Raising the outer budget from 30s to 120s
therefore did not fix it and the lane stayed red. The per-spawn cap is now the
named `POWERSHELL_TIMEOUT_MS = 20_000` and the outer budget is 300s, above the
worst-case sum of the inner caps. Fail-closed behaviour is unchanged — a
genuinely hung PowerShell still refuses with `PRIVATE_ACL_REQUIRED` /
`JOURNAL_RENAME_UNCONFIRMED` — and no ACL assertion was relaxed. See defects 9
and 10 in [the launch readiness report](launch-readiness-report.md).

A third correction applies to the browser lane. An earlier note recorded that no
spec under `tests/browser/` reads `Content-Security-Policy` or
`Strict-Transport-Security`, so the lane could not catch a header regression.
That is false: `tests/browser/auth.spec.ts:60` asserts both headers, plus
`X-Content-Type-Options`, on a real navigation and a real API response from the
production artifact the lane builds, and it passes. The stale claim lived in the
comment in `scripts/test-db.ts`, which now states that the lane is a header
regression guard. Defects 11–15 found by that same round are recorded in
[the launch readiness report](launch-readiness-report.md).

`scripts/test-db.ts schema-audit` proves only that the Prisma datamodel and the
migration ledger agree. It does not inspect triggers or functions, which is why
defects 4 and 5 were invisible to it;
`tests/integration/schema-trigger-audit.test.ts` is the audit that closes that
gap.

### Plan-versus-reality notes the owner must see

- The plan names `src/lib/marketplace/payment-attempts.ts`. The real module is
  `src/lib/orders/payment-attempts.ts`.
- `PricingDependencyState` starts empty by design. Existing quotes without
  dependency evidence fail closed and require a fresh quote; there is no
  authority backfill.
- `prisma/seed.ts` has been updated, so a seeded password or `ADMIN` role cannot
  establish governed privileges. A bare `ADMIN` role is not a governed identity
  and holds no capability; see "A seeded password or `ADMIN` role establishes
  nothing" above.
- `test-unit-run.txt` in the repository root was an untracked run artifact. It
  is now ignored by `.gitignore`; no tracked file was touched.

### Proposed commit order (not authorized)

1. Schema and migrations, with `prisma/schema.prisma`, as one batch.
2. `src/lib/auth/*` and the marketplace step-up/continuity modules.
3. Routes, pages and components that consume them.
4. Tests, fixtures, scripts, lanes and CI.
5. Documentation.

The database migration and the application changes must be released as one
coordinated candidate, so batches 1–3 may not be staged separately. Repowiki
paths are preserved and must not be committed or discarded.

### Still outstanding

- **Independent Sonus review — waived by the owner on 2026-12-06.** This is
  no longer an outstanding commit or deployment gate. No completed review or
  substitute review is claimed; see the controlling addendum above.
- **Production-only inputs and decisions:** real humans and eligible alternates,
  authentication trust roots/bootstrap/checkpoints, exact RP/origin
  configuration, audit retention/access/export/custody and recovery procedures,
  independent readiness evidence, and explicit coordinated rollout
  authorization.

Lane outcomes for the final frozen binding are deliberately not asserted in this
document, because it is itself part of the frozen candidate: writing a result
here would change the candidate after the run it describes. They must be
recorded in `docs/candidate-lane-results-20261205.json`, excluded from the
binding for that reason. `summarizeCriticalCases` in `scripts/test-restore.mts`
refuses a designated critical case that did not execute; the report must still
be inspected. `scripts/test-environment.mts` restricts URLs to loopback test
databases, but that alone does not prove ownership. The qualification harness
must additionally verify exact container IDs, invocation labels, actual loopback
port bindings, server majors, and absence of shared storage before any database
lane.

## Historical inventory and proposed batches (retained)

Status: **plan only. No commit, push, branch, stash, reset or clean has been
performed or authorised.** Nothing here stages or unstages anything.

This document answers two separate questions:

1. What is actually in the 193 changed paths, and what is engineering work
   versus IDE noise?
2. In what order could that work be committed safely, if you approve committing?

**Read §1.1a before using any path count in this document.** `git status`
reports 193 paths, but only 145 of them carry any content change. The other 48
are a line-ending artefact and cannot be committed.

---

## 1. Inventory

### 1.1 Totals

| Category                                                  | Paths   |
| --------------------------------------------------------- | ------- |
| Modified, tracked                                         | 139     |
| Untracked                                                 | 54      |
| **Total changed paths**                                   | **193** |
| Of the 139 modified: **no content change at all** (§1.1a) | 48      |
| Of the 139 modified: real content change                  | 91      |
| **Paths that carry any content change**                   | **145** |
| IDE-regenerated Repowiki (`.qoder/repowiki/**`)           | 67      |
| **Engineering changed paths**                             | **126** |

Staged changes: 0. Tracked deletions: 0. Unmerged entries: 0. HEAD `c9d4c1b`
equals `origin/master`.

### 1.1a 48 of the 139 "modified" paths contain no change

Measured on 5 December. For every one of the 139 modified paths, the HEAD blob
hash was compared with `git hash-object --path=<file> <file>`, which applies the
same clean filter `git add` would apply.

| Result                                                                  | Count |
| ----------------------------------------------------------------------- | ----- |
| Filtered working-tree hash **equals** the HEAD blob — no content change | 48    |
| Filtered working-tree hash **differs** — real content change            | 91    |

All 48 are inside `.qoder/repowiki/**`. **None are engineering paths**, so the
126 engineering figure is not inflated by this artefact.

**Cause, verified rather than assumed.** The repository has `core.autocrlf=true`
and **no `.gitattributes`**. Git therefore expects CRLF in the working tree, but
these 48 files contain LF only. For
`Administrative Features/Administrative Features.md`:

- `git status --porcelain=v2` reports `1 .M N... 100644 100644 100644`, with the
  HEAD hash and the index hash both `2feb24a4…` — so there is no staged change
  and no mode change.
- Working-tree size is 51816 bytes; `git cat-file -s` on the HEAD blob is also
  51816 bytes.
- The file contains 832 lone LF and **0** CRLF.

Git flags the path because a checkout would write CRLF, while `git diff` reports
nothing because the filtered content is identical. This is the same condition
behind the warning `git` emits for these files: _"LF will be replaced by CRLF
the next time Git touches it."_

**Consequence.** Staging any of the 48 would store the blob already in HEAD and
produce no tree change, so they cannot be committed and they do not need to be
reverted. They inflate every raw `git status` path count, including the 193
above. Any future count taken from `git status` alone will overstate the real
change set by 48.

**Not fixed here.** Adding a `.gitattributes` file would settle the line-ending
policy, but it changes how every file in the repository is stored and is a
repository-wide decision that is not authorised by the current instruction. It
is recorded as a recommendation only.

### 1.2 Repowiki — preserve, do not commit, do not discard

The 67 Repowiki paths are all **modified tracked** files, regenerated by the
IDE. They are excluded from every batch below, for three reasons:

1. They are generated output, not authored work.
2. The repository's CodeRabbit review has a 150-file cap; Repowiki alone would
   consume 67 of it and crowd out the engineering review.
3. **Repowiki regeneration silently clobbers committed manual edits.** A commit
   that includes regenerated Repowiki can therefore _delete_ content that was
   previously pushed.

**Inspection performed on 5 December.** The question was: **does any Repowiki
change contain content that exists nowhere else in the repository?** The answer
is **no**, on five independent pieces of evidence.

| # | Check                                                             | Result                                                                                                                                                                                                                                                                                                                                                                                                                              |
| - | ----------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1 | Are any Repowiki paths untracked or deleted?                      | **No.** All 67 are modified tracked files, so the pre-change content of every one is recoverable from HEAD. Nothing Repowiki-only is at risk of loss.                                                                                                                                                                                                                                                                               |
| 2 | How many carry a content change at all?                           | **19 of 67.** The other 48 are byte-identical to HEAD (§1.1a).                                                                                                                                                                                                                                                                                                                                                                      |
| 3 | What produced the change?                                         | A **regeneration against HEAD**, not authored content. `en/meta/repowiki-metadata.json` records `"recovery_checkpoint":"wiki_generation_completed"`, `"last_commit_id":"c9d4c1b65ecf935ca837dc1120157daf4d1a01d1"` — exactly HEAD — and `"gmt_modified":"2026-12-04T09:59:22"`.                                                                                                                                                     |
| 4 | Is the new prose derived from code that exists in the repository? | **Yes.** The 19 diffs add 1768 non-empty lines containing 74 distinct backticked identifiers. All **74 exist in HEAD** under `src/`, `docs/`, `tests/`, `prisma/`, `scripts/` or `.github/`. **Zero** exist only in the working tree, and **zero** were found nowhere.                                                                                                                                                              |
| 5 | Does Repowiki contain real credentials?                           | **No.** A scan for `sk_live_`, `sk_test_`, `pk_live_`, `pk_test_`, `whsec_`, `re_<token>`, `AKIA<16>`, credentialed `postgres://`, PEM private keys and `NEXTAUTH_SECRET=<value>` returned only placeholders — `NEXTAUTH_SECRET=your-jwt-secret`, `STRIPE_SECRET_KEY=sk_test_your-stripe-key`, `whsec_your-webhook-secret`, `AKIAXXXXXXXXXXXXXXXX` — plus one false positive (`re_` inside `require_marketplace_finance_complete`). |

**Scope limit, stated rather than glossed.** Evidence 4 covers the 74 backticked
identifiers, not every one of the 1768 added lines. It is strong evidence that
the prose describes existing code, not proof that no sentence anywhere is
unique. The conclusion that no Repowiki content needs extracting into `docs/`
rests on evidence 1 and 3: this is a regeneration against HEAD, and the
pre-change text of all 67 files is preserved in HEAD. If you want exhaustive
certainty, the remaining step is a line-by-line read of the 19 diffs, which is a
judgement call rather than a measurement.

**Decision this supports.** The 67 Repowiki paths stay excluded from every batch
below. No Repowiki content needs extracting into `docs/` before regeneration,
and nothing needs discarding. The exclusion remains a staging rule, and reason 3
below — that regeneration silently clobbers committed manual edits — still
stands on its own.

### 1.3 Engineering inventory by area

| Area                                    | Modified | New           | Notes                                                                                                            |
| --------------------------------------- | -------- | ------------- | ---------------------------------------------------------------------------------------------------------------- |
| Migrations                              | 0        | 4 directories | 3 in the `migrate deploy` scan path, 1 quarantined under `prisma/activation/`                                    |
| `src/lib/marketplace/**`                | 11       | 9             | Pricing, quotes, settlement, refunds, notifications, step-up, alerts, diagnostics, accepted terms, downloads     |
| `src/lib/**` (other)                    | 6        | 3             | session-binding, dependency-health, deployment-environment, constants, email, queue-trigger, orders, editor, pdf |
| `src/app/api/**`                        | 14       | 8 directories | Admin, marketplace, health, notifications, account, orders, ai, render, submissions, templates, stripe, auth     |
| `src/app/**` pages                      | 1        | 1 directory   | Admin pricing page, dashboard security                                                                           |
| `src/components/**`                     | 3        | 3             | Marketplace finance/pricing/step-up, account                                                                     |
| `src/auth.ts`, `src/instrumentation.ts` | 2        | 0             | Session epoch binding; preview write-authority hook                                                              |
| `scripts/**`                            | 4        | 1             | test-db, test-environment, test-restore, configure-s3, s3-retention-policy                                       |
| `tests/unit/**`                         | 11       | 15            | Includes the new regression tests for this session's four corrections                                            |
| `tests/integration/**`                  | 7        | 1             |                                                                                                                  |
| `tests/browser/**`                      | 1        | 0             |                                                                                                                  |
| Workflows                               | 2        | 0             | `ci.yml`, `drain.yml`                                                                                            |
| Dependency manifests                    | 2        | 0             | `package.json`, `package-lock.json`                                                                              |
| Documentation                           | 3        | 8             | Includes this session's four new documents                                                                       |
| Config                                  | 1        | 0             | `next.config.ts`                                                                                                 |

---

## 2. Commit plan

### 2.1 Rules this plan follows

1. **Nothing is committed without your explicit approval.** This is a plan.
2. **Repowiki is excluded from every batch.**
3. **Batches are dependency-closed where possible** so each is reviewable on its
   own and the CodeRabbit 150-file cap is never approached.
4. **Pause for review after each push** before staging the next batch.
5. **Migrations that a batch's code depends on are committed in the same batch**
   as that code, so a reviewer sees the ordering hazard in one place.
6. **A batch that cannot be verified green in isolation must be merged with the
   batch it depends on**, not committed with a known-red gate.

### 2.2 The ordering hazards that constrain this plan

These are the reasons the batches below are not arbitrary.

| Hazard                                                                                                                           | Consequence                                                                                                                                 | Where it is handled                                                      |
| -------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `prisma/activation/` must stay outside the `migrate deploy` scan path                                                            | Moving it back makes every future `migrate deploy` — test, CI or production — silently drop the `Order_marketplace_not_yet_enabled` barrier | Batch 1, committed first and alone                                       |
| `20261204130000_user_session_epoch` adds a column `src/auth.ts` reads                                                            | Code deploying before the migration breaks session validation for every user                                                                | Batch 2; documented in the deployment checklist                          |
| `20270103090000_commerce_notification_outbox` creates a table written **inside** the settlement and refund transactions          | Code deploying before the migration rolls back real money transitions                                                                       | Batch 4                                                                  |
| `20270103080000_capability_scoped_quote_control_dependencies` narrows a previously DB-enforced invariant via `CREATE OR REPLACE` | A database-enforced guarantee becomes weaker                                                                                                | Batch 7 — **blocked on an owner decision**                               |
| `prisma migrate deploy` does **not** validate checksums of already-applied migrations                                            | Editing an applied migration diverges the repo from production silently                                                                     | No batch edits an applied migration; every change is a forward migration |
| Production and local development share one Neon database                                                                         | A local `migrate deploy` can migrate production                                                                                             | No batch runs `migrate deploy` against a user-owned database             |

### 2.3 Batches

| #  | Batch                                                           | Contents                                                                                                                                                                                                                                                                                                                                                                                                                  | Blocked on                                                                                         |
| -- | --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| 1  | **Activation quarantine**                                       | `prisma/activation/20261204120000_marketplace_order_activation/`                                                                                                                                                                                                                                                                                                                                                          | Nothing. Commit first and alone so no later batch can re-add it to the scan path.                  |
| 2  | **Session epoch and revocation (M04)**                          | `prisma/migrations/20261204130000_user_session_epoch/`, `src/lib/session-binding.ts`, `src/auth.ts`, `src/app/api/auth/reset-password/route.ts`, `src/app/api/account/**`, `src/app/(protected)/dashboard/security/**`, `src/components/account/**`, `tests/unit/session-binding.test.ts`, `tests/unit/session-revoke-route.test.ts`, `tests/unit/auth-role.test.ts`, `tests/integration/auth-reset.test.ts`              | Nothing                                                                                            |
| 3  | **Deployment environment, preview isolation, security headers** | `src/lib/deployment-environment.ts`, `src/instrumentation.ts`, `next.config.ts`, `scripts/test-db.ts`, `.env.example`, `tests/unit/deployment-environment.test.ts`, `tests/unit/canonical-origin.test.ts`, `tests/unit/security-headers.test.ts`                                                                                                                                                                          | Nothing. This batch contains this session's D1/D2/D3 corrections.                                  |
| 4  | **Commerce notification outbox (M10)**                          | `prisma/migrations/20270103090000_commerce_notification_outbox/`, `src/lib/marketplace/notifications.ts`, `settlement.ts`, `refunds.ts`, `src/app/api/admin/marketplace/notifications/**`, `src/app/api/notifications/**`, `tests/integration/commerce-notification-outbox.test.ts`, `tests/unit/commerce-notifications.test.ts`, `commerce-notification-drain.test.ts`, `commerce-notification-migration.test.ts`        | Nothing. Contains this session's D4 correction.                                                    |
| 5  | **Step-up authentication**                                      | `src/lib/marketplace/step-up.ts`, `step-up-guard.ts`, `src/app/api/admin/marketplace/step-up/**`, `src/components/marketplace/AdminStepUpPanel.tsx`, `src/app/api/admin/marketplace/finance/route.ts`, `src/app/api/admin/marketplace/pricing/route.ts`, `tests/unit/marketplace-step-up.test.ts`, `tests/unit/marketplace-finance-routes.test.ts`                                                                        | Owner decision on the 15-minute window and on whether legacy admin money routes must also be gated |
| 6  | **Dependency health, diagnostics, alerts**                      | `src/lib/dependency-health.ts`, `src/lib/marketplace/diagnostics.ts`, `alerts.ts`, `alert-observations.ts`, `src/app/api/health/dependencies/**`, `src/app/api/admin/marketplace/alerts/**`, `src/app/api/admin/queue/route.ts`, `src/app/api/queue/health/route.ts`, `src/lib/marketplace/http.ts`, `tests/unit/dependency-health*.test.ts`, `marketplace-alert-observations.test.ts`, `marketplace-diagnostics.test.ts` | Nothing                                                                                            |
| 7  | **Scoped quote control dependencies**                           | `prisma/migrations/20270103080000_capability_scoped_quote_control_dependencies/` plus the pricing/quote code it supports                                                                                                                                                                                                                                                                                                  | **Owner decision**: confirm the narrowing of `guard_marketplace_order_header` is intended          |
| 8  | **Marketplace pricing, quotes, catalog, commissions**           | `src/lib/marketplace/pricing/scopes.ts`, `checkout-quotes.ts`, `catalog.ts`, `commissions.ts`, `src/app/(admin)/admin/marketplace/pricing/page.tsx`, `src/components/marketplace/MarketplacePricingWorkbench.tsx`, `AdminFinanceDesk.tsx`, `FinanceAction.tsx`, related unit and integration tests                                                                                                                        | Batch 7                                                                                            |
| 9  | **Accepted terms**                                              | `src/lib/marketplace/accepted-terms.ts`, `src/app/api/orders/[id]/terms/**`, tests                                                                                                                                                                                                                                                                                                                                        | Nothing                                                                                            |
| 10 | **Storage retention policy**                                    | `scripts/s3-retention-policy.ts`, `scripts/configure-s3.ts`, `tests/unit/s3-retention-policy.test.ts`, `tests/unit/storage-test-acceptance.test.ts`                                                                                                                                                                                                                                                                       | Nothing                                                                                            |
| 11 | **Production and purchased downloads**                          | `src/lib/marketplace/production-downloads.ts`, `purchased-downloads.ts`, `tests/unit/purchased-downloads.test.ts`, `tests/unit/marketplace-media.test.ts`                                                                                                                                                                                                                                                                 | Nothing                                                                                            |
| 12 | **Payment reconciliation and alerts**                           | `src/lib/orders/payment-alerts.ts`, `payment-reconciliation.ts`, `src/lib/marketplace/refund-dispatch.ts`, `src/app/api/stripe/webhook/route.ts`, `tests/unit/stripe-test-acceptance.test.ts`                                                                                                                                                                                                                             | Nothing                                                                                            |
| 13 | **AI pipeline, editor, PDF, queue**                             | `src/app/api/ai/**`, `src/app/api/ai/drain/route.ts`, `src/app/api/render/drain/route.ts`, `src/app/api/submissions/**`, `src/app/api/templates/**`, `src/lib/editor/design-text-layout.ts`, `src/lib/pdf/text-layout.ts`, `src/lib/constants.ts`, `src/lib/email.ts`, `src/lib/queue-trigger.ts`, `tests/integration/ai-book-*.test.ts`, `editor-queue.test.ts`, `product-journey.test.ts`                               | Nothing                                                                                            |
| 14 | **Test infrastructure and workflows**                           | `scripts/test-environment.mts`, `scripts/test-restore.mts`, `tests/unit/restore-safety.test.ts`, `tests/browser/marketplace.spec.ts`, `.github/workflows/ci.yml`, `.github/workflows/drain.yml`                                                                                                                                                                                                                           | Nothing                                                                                            |
| 15 | **Dependency manifests**                                        | `package.json`, `package-lock.json`                                                                                                                                                                                                                                                                                                                                                                                       | Nothing. Small and dependency-closed; can be moved earlier if a build depends on it.               |
| 16 | **Documentation**                                               | All `docs/**` changes                                                                                                                                                                                                                                                                                                                                                                                                     | Nothing. Commit last so the documents describe the tree as committed.                              |

### 2.4 Verification between batches

Each batch must be verified **against the cumulative tree**, not in isolation,
because isolating a batch would require a temporary worktree or a stash — and
neither is authorised here.

Required before each push:

1. `npm run typecheck`
2. `npm test` — the full unit lane, not a filtered subset
3. Any lane the batch touches (integration, browser, design) — and only a lane
   that has actually passed may be described as passing
4. A CodeRabbit review of the pushed batch, with the next batch **not staged**
   until that review is dispositioned

**Known constraint:** batch isolation is not guaranteed. If a batch cannot be
made green on the cumulative tree, it must be merged with the batch it depends
on. Do not commit a batch with a knowingly red gate and rely on the next batch
to fix it.

### 2.5 What this plan does not do

- It does not commit, stage, push, tag, branch, stash, reset or clean.
- It does not run `prisma migrate deploy` against any database you own.
- It does not deploy.
- It does not change any capability flag or sales authority.
- It does not decide what happens to the 67 Repowiki paths beyond excluding them
  from commits. §1.2 records the completed inspection; the exclusion stands.
- It does not add a `.gitattributes` file or change `core.autocrlf`, which is
  what produces the 48 phantom paths in §1.1a.
