> # Titchybooks Marketplace — Launch Readiness Report

## 2026-12-06 owner-authorized production preparation

This section supersedes historical permissions and Sonus-gate statements below.
The owner has **canceled and waived the independent Sonus review requirement**
for this candidate. No independent review is claimed. The low-severity
GHSA-6hxq-p678-4hr2 audit gate was separately waived; neither waiver means the
underlying security advisory is fixed.

The owner authorizes environment configuration and all 11 pending Neon
migrations, identifies current production data as synthetic/test content, and
permits destructive changes if useful. No reset is needed for the forward
migration path. **Final `origin/master` promotion still awaits explicit owner
confirmation.** Marketplace sales flags and dual-control authentication policy
are not bypassed by these permissions.

### Customer verification decision: enforced, not deferred

Keep current-address verification before quote acceptance and payment admission,
including the legacy payment route. Browsing/non-binding quotes remain available.
Existing test accounts must confirm a freshly issued email link; no bulk
verification, password-reset shortcut, or migration backfill is permitted by
this implementation decision. A missing mail transport is a release blocker,
not a reason to silently remove the gate.

`POST /api/account/security/email` accepts authenticated `SEND` and token-based
`CONFIRM`. Successful sending returns `sent: true`; mail failure returns 503;
confirmation returns `verified: true`. `GET` returns 405 with `Allow: POST`.
The sender must be `noreply@app.titchybooks.com`, with an authorized Resend key
and verified sending domain. On December 6, the available local key successfully
queried Resend: `app.titchybooks.com` is **verified**. A transport probe from that
exact sender to Resend's `delivered@resend.dev` simulator was accepted and its
subsequent provider event was **delivered**. This proves the available key/sender
work, not delivery to a real customer inbox or equality with Vercel's stored key.
Vercel has a Production `RESEND_API_KEY`; its value was not revealed or changed.
A live SEND/CONFIRM journey remains a post-deployment check.

### Required Production-only Vercel configuration

| Variable | Value |
| --- | --- |
| `AUTH_ENVIRONMENT` | `PRODUCTION` |
| `WEBAUTHN_RP_ID_PRODUCTION` | `app.titchybooks.com` |
| `WEBAUTHN_ORIGINS_PRODUCTION` | `https://app.titchybooks.com` (no trailing slash) |
| `NEXTAUTH_URL` | `https://app.titchybooks.com` |
| `EMAIL_FROM` | `noreply@app.titchybooks.com` |
| `RESEND_API_KEY` | Valid sending key for this domain; secret, never recorded here |
| `AUTH_BOOTSTRAP_ROOTS_PRODUCTION` | Independently held human approval roots; never synthetic fixtures |

The authenticated IDE browser confirmed the actual project:
`dave-frenchs-projects/titchybooks-app`. Its production branch is **master**;
`app.titchybooks.com` and `titchybooks-app.vercel.app` both map to Production.
`AUTH_ENVIRONMENT`, `WEBAUTHN_RP_ID_PRODUCTION`, and
`WEBAUTHN_ORIGINS_PRODUCTION` were saved with the exact values above, scoped to
**Production only**. No preview or development origins were added.

`NEXTAUTH_URL` and `EMAIL_FROM` were not changed: accessing the existing protected
values requires Vercel's emailed verification code. The owner must complete that
verification directly in Vercel before their stored values can be confirmed.
`EMAIL_FROM` currently also has Preview scope; Production-only configuration is
recommended for the live sender. `AUTH_BOOTSTRAP_ROOTS_PRODUCTION` was not observed
in the displayed list; its presence and human-approved contents remain unverified.
No synthetic roots, grants, or MFA bypass were introduced.

The CLI-accessible `david-frenchs-projects/titchybooks` is a different project and
was not changed. Vercel's environment-variable API can configure these values
with an account/token authorized for the actual project and team; the current
CLI identity does not provide that verified access. The successful writes above
used the authenticated dashboard, not the CLI/API.

Saved environment changes take effect on the **next deployment**, not the
currently serving build. Canonical-origin configuration must be present at build
time. RP/origin configuration does not replace human bootstrap approvals and
passkey enrollment. No deployment or master push has occurred in this preparation.

### Qualification and migration status

At source commit `3cb33b9`, both isolated PG16 and PG17 rehearsals applied all 82
migrations with no datamodel drift; each integration run passed 894 tests in 39
files with 3 skips. These are not browser, design, restore, or Vercel evidence.
The earlier 71-applied/11-pending Neon status is superseded. The live ledger now
records all 11 requested migrations finished on December 6 at
13:51:43–13:51:47 UTC, with no rollback entries. Fresh `prisma migrate status`
reports **82 migrations, up to date**; `prisma migrate deploy` reports **no pending
migrations**; `migrate diff --exit-code` reports **no difference detected**.
`SchemaProtocol` is `commerce=2`; the `Order_marketplace_not_yet_enabled` constraint
is still present. No reset, authority backfill, or activation SQL was needed.
The ledger has 83 historical rows: 82 successful applications plus one rolled-back
attempt of `20260921090000_repair_business_and_render_jobs` from September 21.
That old attempt is resolved history, not an unresolved failure in this rollout.

The three pricing-dependency tables were created by that set, not populated
pre-existing tables; the earlier claim of violating existing rows was retracted.
Only `User` and `CheckoutQuote` received `ALTER TABLE` changes as pre-existing
tables; trigger/function checks remain distinct from Prisma datamodel drift.

Fresh checks against unchanged runtime/test source at `3cb33b9`:

| Check | Result |
| --- | --- |
| `npm run typecheck` | Passed |
| Full guarded unit lane | 121 files / 3,525 tests passed |
| PG16 focused integration: email-verification, auth-governance, schema-trigger-audit, admin-step-up-guard | 4 files / 89 tests passed |
| Fresh guarded production build | Passed |
| Browser: auth, security-console, marketplace | 31 tests passed, including real passkey operations, verification enforcement, and CSP/HSTS |

The reused PG16/PG17 fixture containers were checked against their recorded IDs,
invocation labels, loopback port bindings, database majors, and temporary-only
storage before the database/browser checks. These are working-tree checks using
installed dependencies, not a new clean-install qualification, a full browser/
design/restore rerun, the older manifest's frozen binding, or live Vercel evidence.
The browser lane deliberately has no Resend transport and uses LOCAL synthetic
authority; it does not prove customer inbox delivery or production human grants.

The currently serving pre-promotion build returns HTTP 200 from `/api/health`
with `checks.database=up`, and Auth.js advertises the correct production-domain
sign-in/callback URLs. `/api/account/security/email` still returns **404** because
that route is not in the deployed revision. After owner-confirmed master
promotion, verify GET=405/Allow=POST, authenticated SEND, single-use CONFIRM,
replay denial, and an actual browser passkey ceremony; no live success is claimed
ahead of that deployment.

## 2026-12-05 coordinated authentication and pricing candidate — still NO-GO

This addendum is the newest and supersedes the M04, verified-contact,
quote-control and catalog statements in the addendum below and in the historical
report. It authorizes nothing: nothing is committed, pushed, deployed or
migrated against a database the owner controls, no provider was activated, and
no marketplace sales authority was granted. `READINESS_DEPLOYMENT_INPUT` remains
**null** and all four `MARKETPLACE_BUILD_CAPABILITIES` remain **false**.

### Owner decisions that closed M04 and the pricing questions

The owner answered the previously open M04 and pricing items, and the answers
are implemented in the uncommitted working tree:

- The administrator's second factor is a **passkey/WebAuthn assertion**.
  Password re-entry is not MFA and is not accepted as the factor.
- Step-up applies to **every** mutation on the governed routes, not only
  irreversible or high-value actions.
- A **15-minute** elevation window, with no sliding extension and no override.
- Scope covers both marketplace money routes, **both legacy financial
  administration routes**, and rate limiting on legacy pricing configuration.
  Legacy `PATCH /api/admin/orders/[id]` requires fresh elevation on **every**
  PATCH; `GET` stays readable.
- Recovery requires **two independent authorized human approvals**, with
  separate permissions for account recovery, lost-factor replacement, financial
  approval and incident override. Incident override belongs to the Marketplace
  Owner jointly with an independent Security Custodian.
- Pricing: capability-scoped quote dependency checks; scoped-only pricing for
  catalogue and checkout; shipping-only and capability-specific invalidation
  confirmed; the database migration and the application changes released as
  **one** coordinated candidate; existing quotes without dependency evidence
  fail closed and require a fresh quote, with **no authority backfill**.

### What is implemented

Governed authentication (`src/lib/auth/*`): WebAuthn enrolment and assertion, a
session registry with individual revocation, immutable fifteen-minute
elevations, capability resolution that treats `ADMIN` as necessary but never
sufficient, a bootstrap-manifest ceremony with Ed25519 two-person approval
roots, dual-control recovery, email verification, an append-only audit chain
with a head row advanced under `FOR UPDATE`, and a schema protocol version.
Protected routes are enforced by `requireElevatedCapability` in
`src/lib/marketplace/step-up-guard.ts`, with `reassertElevatedAuthorization`
repeating the check inside the mutating transaction. The password-only step-up
ceremony is removed **with no fallback**. Nine additive forward migrations carry
the schema, the row-level retention/append-only/write-once triggers, the
`BEFORE TRUNCATE` backstops and the two provenance guards.

Verified email ownership gates **acceptance and payment**, not browsing:
non-binding quotes stay open, but an accepted order may not be created, Checkout
may not be issued or retried, and a payable URL may not be returned until the
buyer's current address is verified. Existing accounts are not backfilled.

### Seven real defects found and fixed, each with a regression test

1. `@simplewebauthn/server@9.0.3` rejected a valid ES256 signature whose DER
   component had a leading zero byte stripped. Fixed in
   `src/lib/auth/es256-signature.ts`. **Residual:** roughly 1% of genuine
   enrolments still fail closed with a retryable error rather than accepting a
   signature the library would refuse. This is deliberate and must be stated to
   the owner.
2. `pricing_dependency_state_guard` read `OLD` unconditionally, so the first
   continuity activation always failed.
3. `syncDependencyContinuity` silently dropped the required
   `PricingDependencyState.updatedAt` column.
4. `AuthPrincipalAccount` — the single row deciding whether an account holds any
   capability — had **no** database guard: it could be inserted without manifest
   provenance, rebound by UPDATE, or deleted.
5. The governed authentication/continuity tables had no `BEFORE TRUNCATE`
   backstop, so one `TRUNCATE` could empty audit events, grant events, recovery
   approvals, elevations, session identities, credential provenance,
   verification tokens and the pricing dependency chain.
6. `executeRecovery` never re-validated the approved candidate passkey, so a
   READY factor replacement could revoke every live factor, activate nothing,
   consume both approvals and report `REAUTH_REQUIRED`.
7. `AuthGrant` INSERT was unconstrained: an application-role write could mint a
   capability with no bootstrap manifest, and `activeCapabilities()` would
   honour it. Verified against the qualified database before the fix.

`scripts/test-db.ts schema-audit` proves only that the Prisma datamodel and the
migration ledger agree. It does not inspect triggers or functions, which is why
defects 4, 5 and 7 were invisible to it.
`tests/integration/schema-trigger-audit.test.ts` closes that gap by replaying
the ordered migration SQL and comparing the declared trigger/function inventory
against `pg_trigger`.

### Fresh verification evidence for this candidate

| Check                                           | Result                                                |
| ----------------------------------------------- | ----------------------------------------------------- |
| `npx tsc --noEmit`                              | clean                                                 |
| `eslint --max-warnings=0` on every changed file | clean                                                 |
| PG16 `migrate` + `migrate diff --exit-code`     | 82 applied, no difference                             |
| PG17 `migrate` + `migrate diff --exit-code`     | 82 applied, no difference                             |
| Eight-file integration matrix on PG16           | 151 passed (151)                                      |
| Eight-file integration matrix on PG17           | 151 passed (151)                                      |
| `schema-trigger-audit` on both majors           | 8 passed (8)                                          |
| `credential-guard-linux` lane                   | 7 passed (7), case-sensitive alias exercised          |
| Host credential/network denial                  | 6 passed, 1 skipped (Windows cannot create the alias) |
| Full unit lane                                  | superseded — see below                                |

The counts in this table are historical and cannot support the current tree.
Fresh full-lane results must be recorded outside the frozen candidate, in
`docs/candidate-lane-results-20261205.json`, after source integrity and required
gates are checked. No result is implied by this forward reference. Writing
results into this document would change the candidate after the run it
describes; that artifact and `docs/candidate-manifest-20261205.json` are
therefore excluded from the binding.

Three further defects were found by that round and are fixed here:

8. The candidate step-up-gated `PATCH /api/admin/orders/[id]` and
   `POST /api/admin/orders/[id]/payment` without updating the four pre-existing
   integration suites that exercise them, so the full PG16 integration lane
   failed 61 of 892 tests. `tests/fixtures/governed-operator.ts` now mints a
   genuinely governed operator — real WebAuthn registration, real ES256
   assertion, governed two-approval bootstrap activation, registry session and
   immutable fifteen-minute elevation — so those suites exercise the real guard
   rather than mocking it. Five new denied-branch route tests assert the
   refusals and their durable `PRIVILEGED_DENIAL` evidence.
9. `tests/unit/stripe-digital-rehearsal.test.ts` was recorded here as failing
   with `RehearsalRefusal: PRIVATE_ACL_REQUIRED` because this host "cannot apply
   an owner-only ACL". **That explanation was wrong and is retracted.** Measured
   on this host, `protectOwnerOnlyAcl` and `assertOwnerOnlyAcl` all succeed.
   Idle, a single `powershell.exe` spawn costs about 0.4s and the whole
   fourteen-spawn journal journey runs in 6.1s. The earlier figure recorded here
   — 1.4–2.0s per call, ~24s for the journey — was measured on a saturated host
   and overstated the idle cost; it is superseded by defect 10 below.
10. The journal's real defect was the per-spawn cap, not the outer test budget.
    `scripts/stripe-digital-rehearsal/journal.mts` capped each `powershell.exe`
    spawn at 5000ms. Under the full unit lane's own parallel load — 121 files
    across workers, with no explicit pool configuration in `vitest.config.mts` —
    a single spawn exceeded that cap and refused a custody file that was in fact
    correctly protected. The failing call **moved between runs**:
    `protectOwnerOnlyAcl` at `journal.mts:113` in one run, `assertOwnerOnlyAcl`
    at `journal.mts:105` via `openPrivateJournal` at `journal.mts:138` in
    another. Raising the outer test budget from 30s to 120s (defect 9's remedy)
    therefore could not fix it, and the lane stayed red in both a concurrent and
    a solo full-lane run. The per-spawn cap is now the named
    `POWERSHELL_TIMEOUT_MS = 20_000`, and the outer budget is set to 300s so it
    exceeds the worst-case sum of the inner caps (14 × 20s = 280s). Fail-closed
    behaviour is unchanged: a genuinely hung PowerShell still exits non-zero or
    trips the timeout and still refuses with `PRIVATE_ACL_REQUIRED` /
    `JOURNAL_RENAME_UNCONFIRMED`. No ACL assertion was relaxed.

A fourth round — the first full browser lane run against this candidate — found
five more failure groups, all of them in `tests/browser/`, and all now fixed:

11. `tests/browser/order-settlement.spec.ts:79`, `:109` and `:205` drove the
    step-up-gated `PATCH /api/admin/orders/[id]` and
    `POST /api/admin/orders/[id]/payment` as a bare `ADMIN`. That is precisely
    the identity this candidate refuses, so the three journeys failed on the
    gate rather than on their own subject. The browser fixture now performs the
    real ceremonies — a CDP virtual authenticator enrols a passkey, the governed
    two-approval bootstrap activates that exact public key and grants
    `ORDER_ADMINISTRATION` and `FINANCIAL_EXECUTION`, and a verified assertion
    opens the fifteen-minute window — so the lane exercises the guard instead of
    bypassing it.
12. `tests/browser/marketplace.spec.ts:139` at 390px and 1440px still asserted
    the pre-candidate recovery behaviour. Owner decision M04-5 gates acceptance
    and payment on a verified current address and extends that to retries, so
    the replay refuses an unverified buyer first; the test asserts that denial,
    then issues a real token through `issueEmailVerificationToken` and confirms
    it through the real `/api/account/security/email` route before retrying.
    Only the external email transport is absent in this offline lane; no
    verification is stubbed.
13. `tests/browser/security-console.spec.ts:26` at 390px and 1440px resolved
    `ACCOUNT_RECOVERY_APPROVAL` with a substring locator. The recovery sections
    additionally render per-capability counts such as
    `ACCOUNT_RECOVERY_APPROVAL: 2`, so the locator matched dozens of elements
    and tripped Playwright strict mode. The assertion now names the grant
    exactly and keeps an explicit `toHaveCount(1)` check, so a second bare
    rendering of the capability name would still fail the lane.
14. `tests/browser/auth.spec.ts:111` — real mobile registration, login and
    logout — failed in `afterEach`, not in the test. Signing in now creates a
    retained `AuthSession` row whose foreign key restricts account deletion, so
    the blanket `deleteMany` over the registered emails raised
    `AuthSession_userId_fkey`. Only the deletable subset is removed now; the
    retained accounts stay in the disposable, invocation-owned qualification
    database exactly as `cleanupFixtures()` leaves them.
15. `tests/browser/editor.spec.ts:692` — the canvas double-click that opens the
    inline text editor — failed once in the first full-lane run and could not be
    reproduced afterwards: it passed in isolation, with `--repeat-each=8`, and
    again with the whole 35-test file. The lane runs with `workers: 1` and
    `fullyParallel: false`, so this is not parallelism, and the candidate
    changes no editor source file. **The root cause was not isolated.** What is
    known is mechanical: Konva fires a shape `dblclick` only when the previous
    pointerup recorded the same shape, and this test measured the stage once and
    then mutated the scene between its three double-clicks, so a click issued
    from a stale measurement can leave Konva with no recorded click-end shape.
    The test now re-measures the stage before each double-click and retries
    until the editor opens — the remedy this same file already applies to a
    single click — and no assertion was relaxed. This is reported as a
    pre-existing, load-dependent flake that remains unexplained, not as a
    candidate regression.

Two corrections from the same round:

- **There is no security-header coverage gap in this candidate.** An earlier
  note recorded that no browser spec reads `Content-Security-Policy` or
  `Strict-Transport-Security` on a live response. That is false:
  `tests/browser/auth.spec.ts:60` asserts both, plus `X-Content-Type-Options`,
  on a real navigation and a real API response served by the production
  artifact, and it passes in the lane. The stale claim was the comment in
  `scripts/test-db.ts`, which is now corrected to say the lane is a header
  regression guard.
- A denied-branch test added to `tests/browser/order-settlement.spec.ts` in this
  round asserted 403 and received 400. That was a test-authoring error, not a
  product defect: both gated routes validate their body **before** the admission
  guard, so a body that fails validation answers 400 and proves only input
  checking. The test now sends schema-valid bodies — a `PAID` settlement
  carrying `manualSettlement`, and a bare `{ action: 'RECONCILE' }` — so the
  request reaches `requireElevatedCapability`, and it additionally asserts the
  durable `PRIVILEGED_DENIAL` records naming both refused surfaces.

A fifth round — the first design lane run against this candidate — failed every
test it reached with the same page-level error rather than an assertion failure:

16. Each design fixture page loaded two React instances and died with
    `TypeError: Cannot read properties of null (reading 'useState')` inside
    `sonner`'s `Toaster`. The served dependency chunks carried three different
    Vite optimization hashes at once (`react-…?v=…`, `sonner.js?v=…`,
    `react-dom_client.js?v=…`), so one page mixed chunks from more than one
    optimization pass, and the same underlying chunk file served under two `?v=`
    URLs is two module instances in the browser.
    `scripts/design-browser-server.mts` set `optimizeDeps.force: true`, which
    re-bundles without crawling: `sonner` is a static import of
    `tests/browser-fixtures/design.tsx`, but it was discovered from the first
    page load instead of from the scan, so a second pass ran while the page was
    already loading. The same symptom also appeared when the default `cacheDir`
    held chunks from two passes after an interrupted run. The fixture now
    declares both fixture entries for the crawl, no longer forces re-bundling,
    and owns a `cacheDir` it empties before `createServer`, so a run can neither
    inherit another tool's cache nor mix passes. No assertion was changed, no
    dependency was pinned or added, and the lane's isolation from Next, auth,
    workers, providers and the database is unchanged.

A sixth round — the clean-install and dependency-audit qualification for the
frozen candidate — found one documentation defect and no code defect:

17. The historical gate table claimed `npm run audit:dependencies` exited **0**
    with "7 moderate advisories, all dev-only `@typescript-eslint/*`", while
    this same document's own addendum recorded **10 vulnerabilities including 3
    low, one of them in a production dependency**. Both cannot be true: the
    script is
    `npm audit --omit=dev --audit-level=low && npm audit
    --audit-level=critical`,
    and its first half cannot exit 0 while a low advisory sits in a production
    dependency. The row is corrected to the measured result. This was a
    reporting defect only — no code, test, dependency, lockfile entry or
    configuration value changed, and the dependency pin the owner approved is
    untouched.

**Historical clean-install and audit evidence, superseded on 2026-12-06.** The
run for binding
`d50692d842d7f6b612bf589ddc71602cd8e852ec9d6c1390ed56d3c8eea52fbb` installed 831
packages, matched ten recorded versions, and passed `npm ls --all`. Its
production audit nevertheless exited **1** with three low entries; the separate
critical-threshold audit exited 0 and reported ten vulnerabilities (3 low, 7
moderate). The wrapper incorrectly returned success without checking the nested
audit result. Its zero exit is not a passing qualification gate. Subsequent hash
validation found 16 changed files, including security UI, documentation, and an
email-verification regression. These results are historical and do not qualify
the current tree. Historical logs are retained unchanged.

The application requests `attestationType: "none"`, requires user verification,
and stores attestation format as provenance without using it for authorization.
These are limited applicability observations, not proof of non-exploitability or
an approved audit exception. A hostile client may return an attestation
statement despite that request. The owner-approved dependency pin remains
unchanged and the dependency-policy conflict remains unresolved.

**Current qualification protocol.** Freeze before the next full run and execute
from an explicit allowlisted copy with fresh dependencies, synthetic
environment, and invocation-owned loopback databases. Include static public
assets in the binding because the browser/design lanes consume them. Do not copy
application `.env` files, npm credentials, dependencies, builds, or historical
evidence. Check source and copied-file hashes before and after every lane; keep
unique run directories and propagate all required audit failures. The intended
result artifact is `docs/candidate-lane-results-20261205.json`; its existence,
matching binding, successful gates, and critical-case evidence must be checked
before any qualification claim. It is excluded from the binding to avoid
self-reference.

**Independent Sonus review was explicitly waived by the owner on 2026-12-06.**
It is no longer a commit or release prerequisite. No review was completed or
substituted; the current owner decision at the top of this report controls.

The eight-file matrix is `auth-governance`, `auth-recovery`, `auth-reset`,
`email-verification`, `admin-step-up-guard`, `pricing-continuity`,
`schema-trigger-audit` and `seed-governance`, run through
`npx tsx scripts/test-db.ts integration <files…>` against a fresh
invocation-owned loopback database on each major.

### Claims superseded here

- **"Batch 5 stays withheld … `tests/browser/marketplace.spec.ts:94` expects
  finance POST to return 403 before step-up, but the committed route has no
  step-up guard."** The guard and endpoint now exist in the working tree, and
  that browser case was rewritten to drive a real WebAuthn CDP virtual
  authenticator. It is still not committed.
- **"M04 … second factor outstanding"** and **"administrator step-up exists but
  it is not MFA."** Superseded: the factor is a WebAuthn assertion and the
  password-only path is removed with no fallback.
- **"The 15-minute window is an engineering default, not an approved policy
  value."** It is the owner's approved value.
- **"The two ungated legacy admin money routes."** Both are gated, as is every
  `PATCH` on `/api/admin/orders/[id]`.
- **"`model User` has no `emailVerified` or `verifiedAt` field."** Superseded;
  verification tokens, `emailRevision` and the admission gates exist.
- **"The committed catalog test still expects scoped-only prices while committed
  `catalog.ts` uses legacy pricing selection."** The working-tree `catalog.ts`
  prices every row from the scoped composite reviewed for exactly the formats it
  offers, and withholds a price rather than deriving one from a different
  review. Still uncommitted.
- **"G01 … blocks preservation execution and subsequent engineering."** Still
  true for preservation execution, capture, custody and launch. It is **not** a
  prerequisite for uncommitted local engineering; the owner granted a local
  CI/Sonus repair exception before G01.

### Still outstanding

- Fresh **full-lane** qualification bound to the current sources, including
  production build, desktop/mobile browser, design, and PG16/PG17 restore. The
  predecessor restore reports executed all designated critical cases, but those
  historical results cannot qualify changed sources. Report name-filter skips
  separately from required cases and inspect each new critical-case report.
- Interactive browser-use verification and screenshots of the current security
  UI, followed by a complete frozen handoff.
- The remaining documentation set. **Sonus review is waived by the owner
  effective 2026-12-06** and must not be treated as an outstanding gate.
- G01's independent destination, eight approvals and verified capture; D01–D08;
  M03 authorized bucket inspection; M08 provider coverage.
- **Dependency advisory: owner risk acceptance recorded on 2026-12-06.**
  The audit failure is waived, not fixed. Historical evidence: a clean `npm ci` from the
  updated lockfile installed 831 packages and audited 838, reporting 10
  vulnerabilities (3 low, 7 moderate, 0 high, 0 critical). One advisory —
  GHSA-6hxq-p678-4hr2, **low** — is in `@simplewebauthn/server <=13.3.1`, which
  this candidate adds. `npm audit fix` offers only `14.1.0`, a breaking change
  that would violate `@auth/core@0.41.3`'s `peerDependencies` of
  `@simplewebauthn/server: ^9.0.2`. That peer range is why the owner answered
  "Pin v9 peer-compatible". The conflict is **identified, not resolved**: the
  pin is unchanged and no override was added. The production audit remains a
  failed gate; requesting no attestation is not enforcement and does not waive
  the advisory. The limited applicability assessment is documented in
  [external dependency requirements](external-dependency-requirements.md) §3.1.

## 2026-12-05 execution addendum — NO-GO

This addendum supersedes current-state claims in the historical report below,
including “every engineering task complete,” “M07 is the single hard gate,” the
milestone completion table, branch/count/test statements, and the shortened §9
launch sequence. Both launch plans remain **Executing**. The attached Digital
Marketplace Launch Approval Sequence plan file was not edited.

### Authority and candidate boundary

The owner selected **CI and Sonus exception**: local CI repairs and remediation
of Sonus findings 2–8 with regressions may proceed before G01. This is not
approval for M04 policy, quote-control narrowing, capture, providers, another
commit/push, production migration, deployment or activation.

- Branch/HEAD: `marketplace-readiness-engineering` at
  `977227973ef3ec0e14b40c89be118ff1dac34dbb`; last observed remote-tracking ref
  matches. `master`/`origin/master` remain `c9d4c1b`. The earlier authorized
  push and PR #3 (106 changed files at reconciliation) precede this exception.
- All four source build capabilities remain **false** and
  `READINESS_DEPLOYMENT_INPUT` remains **null**. Production migration/barrier
  state was not queried. No claim about the currently serving deployment is
  inferred from local source, test success or Vercel success statuses.
- Session epoch and notification outbox migrations are committed, not thereby
  applied to production. Scoped quote-control remains withheld/untracked.
  Activation SQL exists under `prisma/activation/`, outside automatic discovery.
- Before repairs, 87 status paths remained: 67 Repowiki plus 20 withheld
  engineering paths. They were preserved. Twenty-two local repair paths and four
  documentation paths were added (113 total status paths, zero staged); the
  tested repair overlay excludes withheld work and these documentation edits.

### Authorized local corrections

| Finding                                    | Implemented correction and remaining qualification boundary                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Sonus 2: unsafe/empty origin consumers     | Shared origin validation rejects missing/unsafe/credential-bearing origins. New Checkout requests refuse; welcome mail returns false; reset returns generic success before user lookup/token mutation/send. Frozen Checkout requests retain exact retry bytes.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Sonus 3: missing browser header assertions | Real `/login` navigation and `/api/health` response tests assert CSP, HSTS and nosniff. Loopback HTTP headers do not establish deployed TLS/HSTS enforcement.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Sonus 4: duplicate CI production build     | Browser lane owns the one fresh production build; failure stops before Playwright. No timeout or safety gate was relaxed. Linux 20-minute job timing still requires new CI evidence.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Sonus 5: additional inherited credentials  | Preview and Vercel development require a separate `NON_PRODUCTION_WRITE_AUTHORITY=test-only` assertion for DB, webhook, email, AI, drain and production-worker credentials; storage keeps its separate assertion. Assertions are not proof of provider scope, and no deployment setting was changed.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Sonus 6: whitespace/embedded live key      | Detect `sk_live_`/`rk_live_` anywhere in every environment value; neither assertion overrides refusal.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Sonus 7: outbox diagnostics                | Common notification write and webhook boundary emit bounded migration/responder/recovery diagnostics. Missing outbox still throws inside the money transaction; webhook returns 500 for retry, never success for rollback. No approved notification templates were invented.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Sonus 8: development drain isolation       | Vercel development accepts loopback only; preview accepts its own origin only. Queue wake validates credential assertions and rejects redirects. Unknown/non-Vercel identity is not inferred from `NODE_ENV`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| CI symlink failure                         | Resolve the original-case pathname before normalizing its real target. The claim in this row was previously unsupported: no mixed-case credential-guard regression existed anywhere in the repository. It is now backed by `scripts/credential-guard-regression.mjs`, `tests/unit/credential-guard-regression.test.ts` and the `npm run test:credential-guard:linux` lane (`scripts/test-db.ts credential-guard-linux`, added to `.github/workflows/ci.yml`). Observed: host lane 6 passed / 1 skipped — the case-insensitive Windows filesystem cannot hold `NOTES.TXT` alongside `notes.txt`, so that case is genuinely unexercised there; network-disabled `node:22-slim` container with a read-only repository mount and `REQUIRE_SYMLINKS=1` 7 passed / 0 failed with `caseSensitiveAliases: true`. Each guarded case also runs an unguarded precondition probe, so a fixture that was never created fails the case instead of passing vacuously. Windows alone remains insufficient as the case-sensitivity proof. |
| CI restore failure                         | Both restore matrix jobs now install the project's Chromium version before scratch acceptance races. Local PG16/17 critical restore cases passed; the changed cloud workflow has not run.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |

The committed catalog test still expects scoped-only prices while committed
`catalog.ts` uses legacy pricing selection. Its dirty-tree fix depends on
withheld batches 7/8. The failure remains visible: no assertion was weakened, no
withheld source was added, and no pricing invariant decision was invented.
Browser qualification also exposed a committed test dependency on withheld M04
batch 5: `tests/browser/marketplace.spec.ts:94` expects finance POST to return
403 before step-up, but the committed route has no step-up guard and returns the
schema's 400 for an unconfirmed body. Both 390px and 1440px cases fail. The
subsequent step-up endpoint and role-revocation assertions in those two cases
were not reached; do not count them as passing. The guard and endpoint remain
withheld; neither import them nor change 403 to 400 without the scoped owner
decision. This is not a timeout and does not show a money write succeeded. Sonus
code changes remain subject to independent review and final-candidate CI.

### Candidate-bound local verification

Base SHA above plus exactly 22 allowlisted repair files produces SHA-256 binding
`674ea29d15371340f48e75a9b3d5182ed6dfb427502a554e740c0d79a6878e40`. File hashes
are in `test-results/sonus-candidate-binding.json`; commands/logs are under
`test-results/sonus-*`. This is an uncommitted repair overlay, not a release SHA
or custody receipt. Runs use sanitized child environments, credential/network
guards, synthetic data and invocation-owned loopback PG. Installed dependencies
were reused, **not** freshly installed/audited. `sonus-candidate` uses a
dependency junction; `sonus-build-candidate` contains a copy of installed
dependencies so Turbopack can resolve them within its root. Both have exactly
the same 22 repair modifications and binding, recorded in
`sonus-candidate-binding.json` and `sonus-build-candidate-binding.json`. No
application build configuration was changed to accommodate the test worktree.

| Lane (UTC, 2026-12-05)                                | Result for this repair binding                                                                                                                                                                                                                                                                                                                                                       |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Focused regressions, 13:21–13:21                      | PASS: 10 files / 214 tests                                                                                                                                                                                                                                                                                                                                                           |
| Full unit, 13:22–13:24                                | PASS: 113 files / 3353 tests                                                                                                                                                                                                                                                                                                                                                         |
| Type-check, 13:24–13:25                               | PASS                                                                                                                                                                                                                                                                                                                                                                                 |
| Strict lint, 13:25–13:26                              | PASS                                                                                                                                                                                                                                                                                                                                                                                 |
| Pricing, 13:26                                        | PASS                                                                                                                                                                                                                                                                                                                                                                                 |
| PG16 migrate/diff, 13:25                              | PASS; disposable local database only                                                                                                                                                                                                                                                                                                                                                 |
| Integration, 13:25–13:37                              | FAIL: 31 files passed / 1 failed; 740 tests passed / 1 failed / 3 skipped. Sole failure: `marketplace-listings.test.ts:70`, legacy price present where scoped-only test expects null.                                                                                                                                                                                                |
| Schema audit, 13:37                                   | PASS: validate, migration status and schema diff                                                                                                                                                                                                                                                                                                                                     |
| PG17 restore, 13:33–13:36                             | PASS: both source critical cases and the restored critical case executed; base unchanged and owned scratch databases cleaned                                                                                                                                                                                                                                                         |
| PG16 restore, 13:38–13:41                             | PASS: same required critical cases, base unchanged and owned scratch cleanup                                                                                                                                                                                                                                                                                                         |
| Production build/browser, 13:42–13:55                 | Fresh production build PASS in the materialized-dependency candidate. Browser FAIL: 85 passed / 2 failed, both withheld M04 step-up dependencies at `marketplace.spec.ts:94`. The new real-response CSP/HSTS/nosniff test passed. Initial junction-backed attempt failed before tests; retained separately in `sonus-browser.log`. Final lane log: `sonus-browser-materialized.log`. |
| Design, 13:41–13:49                                   | PASS: 113 tests. Mocked design responses do not substitute for enabled real commerce journeys.                                                                                                                                                                                                                                                                                       |
| Linux symlink regression                              | PASS in network-disabled `node:22-slim` with only synthetic data and two read-only file mounts                                                                                                                                                                                                                                                                                       |
| Fresh install/audit, new cloud CI, independent review | NOT RUN for this repair candidate                                                                                                                                                                                                                                                                                                                                                    |

The ordinary integration lane intentionally skips the three scratch-only cases;
each restore run executes the two source cases, then the one restored case in
its appropriate database. Other phase-filtered tests are skipped, not claimed as
executed. Restore JSON/logs are under
`test-results/sonus-candidate/test-results/batch7-restore-pg16/` and
`...-pg17/`. These prove synthetic logical restore/local retained bytes, **not**
Neon PITR, provider-owned ACLs, real S3 object-version recovery, or customer
access RPO/RTO. Browser failure screenshots/traces remain under
`test-results/sonus-build-candidate/test-results/browser/`; no failed-run
artifacts were deleted. Both invocation-owned PostgreSQL containers were stopped
after qualification; their data and both test worktrees are retained.

Historical CI remains separate: PR run `47514486844` at the base passed install,
audit, Prisma, migration, lint, types, pricing and unit; integration failed and
schema/build/browser/design were skipped; both restore lanes failed. Push run
`47514483411` separately failed the symlink unit test. CodeRabbit skipped auto
review; no completed independent review/disposition is established. Local
repairs do not retroactively turn those runs green.

### Remaining launch gates and corrected sequence

1. **Preservation/governance (G01/G02):** all eight preservation approvals,
   independent owner-selected destination, encryption and recoverable key
   custody, named capture/verifier and access model, quiet window, costs, source
   stability, independently verified restore, manifest digest and custody
   receipt. `D:` was absent; remeasure after destination selection. Test
   worktrees/dependency copies are not preservation. No capture occurred.
2. **Policy-dependent engineering:** approve D01–D08, M04
   assurance/scope/window/ recovery/legacy coverage and verified-contact
   treatment, and disposition withheld batches 5/7/8 consistently. M09 still
   needs six approved disclosures, immutable capture, retrieval and fail-closed
   acceptance together. M10 still needs approved templates plus
   delivery/retry/dead-letter evidence. M11 still needs approved thresholds,
   named responders and wake/backup qualification.
3. **Custody (M07):** appoint two independent custodians, separate verifier and
   evidence collector, and named commercial/launch/revocation operators. Approve
   environment/recovery bindings and freshness; qualify canonical JSON, P-256
   signatures, independent keys, rotation/revocation/recovery and renewal
   alarms. Bind the exactly 12 DIGITAL_SALES policy versions only after content
   and release bindings stabilize. Wiring real authority is separately
   authorized; it is not a routine replacement of `null`. Preparation is not
   appointment.
4. **Platform/storage/payment:** separately authorize branch protection, Vercel
   mapping and safe-promotion failure proof, isolated production credentials, S3
   lifecycle/IAM and Object Lock decisions, approved Stripe accounts/modes,
   suspend/reconcile/resume permissions, and representative DB/exact-object
   recovery to D06 RPO/RTO. No live/provider qualification was performed here.
5. **Enabled journeys and exact candidate:** approve a harness-process-only
   test-authority seam, then exercise actual gated routes/transactions and
   mobile failure/recovery states. Freeze candidate/schema/policy/provider/
   environment/custody bindings; pass every mandatory lane and independent
   review with current evidence. Dirty-tree/old-SHA passes cannot substitute.
6. **GO, then execution:** obtain signed digital GO, pilot limits/stop
   conditions, named release operator, production-access and restore-point
   approvals; inspect production migration/checksum/drift state; separately
   authorize and verify prerequisite migrations, deployment, real authority,
   capabilities and barrier removal. Keep physical sales/production authority
   disabled. Preserve purchased access, webhooks and financial obligations
   during suspension; never restore the legacy-only order constraint after
   marketplace rows exist.

Critical path remains owner decisions and verified preservation → approved
engineering/platform/custody qualification → enabled journeys and release-bound
authority → exact-candidate evidence and production recovery → signed GO →
separately authorized migration/deployment/activation. No reliable completion
date follows from the historical 17–28-day estimate. No new commit, push,
external workflow/review request, platform change, production access,
preservation capture, deployment or sales activation was performed.

## Historical report (retained; superseded where stated above)

**Date:** 5 December 2026 **Scope:** the whole of
`Marketplace_Production_Readiness_f8d25030.md` **State of the tree:**
uncommitted work on `master`, baseline
`c9d4c1b65ecf935ca837dc1120157daf4d1a01d1` **Decision briefs:**
[`launch-decision-briefs.md`](./launch-decision-briefs.md)

## 1. Bottom line

The marketplace cannot take a payment today, and that is the intended state
rather than a defect. All four `MARKETPLACE_BUILD_CAPABILITIES` are `false`,
`READINESS_DEPLOYMENT_INPUT` in `src/lib/marketplace/readiness-deployment.ts` is
`null`, and `Order_marketplace_not_yet_enabled` is still installed. Every sales
scope therefore reports `TRUST_UNAVAILABLE`. Nothing in this work changed any of
those, and nothing should until the approvals in section 6 exist.

Every engineering task in the plan that can be completed without external
authority is now complete and verified. What remains is authority and evidence,
not code. The single hard gate is **M07**: without an independently governed
runtime readiness authority, no amount of further engineering can make a sale
lawful to have made.

## 2. Completed milestones

| ID        | Status                                                               | Evidence                                                                                                                                                                                             |
| --------- | -------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| M01       | **Blocked — external**                                               | G01/G02 and D01–D08 open in the decision register                                                                                                                                                    |
| M02       | Engineering complete; external residual                              | `ws` pinned via `overrides`; `ci.yml` runs the full gate; restore matrix PG16+PG17. Residual: branch protection, Vercel mapping, preview isolation                                                   |
| M03       | **Blocked — external**                                               | Needs authorized S3 inspection and D06                                                                                                                                                               |
| M04       | Session invalidation and step-up complete; second factor outstanding | `src/lib/session-binding.ts` bound into the JWT and verified in `src/auth.ts`                                                                                                                        |
| M05       | Complete                                                             | Scoped activation unified across admin, catalog and checkout                                                                                                                                         |
| M06       | Complete                                                             | Blanket global-revision quote invalidation replaced by scoped dependency checks                                                                                                                      |
| M07       | **Blocked — external**                                               | Needs a custody adapter and independent custodians. The verification half already exists and is tested; see section 3 item 13                                                                        |
| M08       | Local half complete; provider coverage outstanding                   | `checkout-shutdown-incident-review.ts` returns `resumptionAuthorized: false`; resumption records `RECORDED_BLOCKED`                                                                                  |
| M09       | Retrieval half complete; content outstanding                         | `accepted-terms.ts`, `GET /api/orders/[id]/terms`                                                                                                                                                    |
| M10       | Complete                                                             | Commerce notification outbox, migration, admin routes, drain                                                                                                                                         |
| M11       | Complete                                                             | Redacted diagnostics, operator-threshold alerts, wake/backup topology                                                                                                                                |
| M12       | **Blocked — external**                                               | Needs the test-authority seam approval                                                                                                                                                               |
| M13       | Complete                                                             | PG16 and PG17 restore lanes with ownership markers; fails on a skipped critical case                                                                                                                 |
| M14       | **Blocked — external**                                               | Needs authorized provider acceptance                                                                                                                                                                 |
| M15       | Documentation half complete; activation outstanding                  | Dated addenda in the roadmap and decision register, runbook (scoped-vs-legacy pricing, origin-specific settlement, both new endpoints), `.env.example`, decision briefs                              |
| PH01–PH03 | **Blocked — external**                                               | P01–P05 open                                                                                                                                                                                         |
| UX01–UX03 | Not started; UX03 cache invariant implemented and tested             | Optional polish; the plan requires explicit M01 selection. Catalog exposure verified, and the private-response cache invariant is now enforced by code and a regression guard — see sections 3 and 4 |

## 3. Work completed in this pass

1. **`.env.example` completed.** It documented none of the 21 operator-owned
   variables that `alerts.ts` and `s3-retention-policy.ts` read. All 18
   `ALERT_*` and 3 `S3_*` retention variables are now documented with a
   condition/responder/meaning table.
2. **Dependency reachability probe** — `GET /api/health/dependencies`
   (`src/lib/dependency-health.ts` + route). The plan's own blocker list records
   that public health returned 200 while `/api/shop` returned 503. The new probe
   answers readiness, is CRON_SECRET-guarded and fails closed, probes each
   dependency independently, reports `unavailable` rather than `up` for
   unobservable conditions, and never discloses a secret, connection string or
   PII. It also reports the queue wake origin, which matters because
   `NEXTAUTH_URL` is now read at runtime.
3. **M09 retrieval half** — `src/lib/marketplace/accepted-terms.ts` and
   `GET /api/orders/[id]/terms`. Evidence is derived from `marketplaceOrderView`
   so there is exactly one integrity path, carries a stable SHA-256 digest with
   no buyer identity, and reports `disclosure.complete: false` because 6 of the
   8 required disclosures have no approved content. The endpoint is read-only,
   buyer-or-admin authorized, refuses legacy orders, and answers a clean 500
   without leaking driver text.
4. **Documentation** — `docs/launch-decision-briefs.md` (11 briefs),
   `docs/phase-0/CURRENT_STATE_ADDENDUM.md` (dated addendum, not a rewrite), and
   runbook sections for both new endpoints.
5. **`next.config.ts` substitutes the canonical origin at build time.**
   `resolveCanonicalOrigin()` resolves deployment identity first: a Vercel
   preview uses **only** its own `VERCEL_URL` and excludes `NEXTAUTH_URL`
   entirely, a production build prefers `NEXTAUTH_URL` then
   `VERCEL_PROJECT_PRODUCTION_URL`, and every other build prefers `NEXTAUTH_URL`
   then `VERCEL_URL`. Five readers depend on it — `queueOrigin()`, the Stripe
   `success_url`/`cancel_url` in `src/lib/stripe.ts`, the password-reset link,
   the email login link, and the wake-origin probe — so a wrong origin would
   send a paying customer to the wrong host. See section 8.
6. **`.env.example` completed a second time.** A set-difference audit of every
   `process.env` read against the documented keys closed a further batch of
   undocumented variables, including `AUTH_SECRET`, `CORS_ALLOWED_ORIGINS` and
   `AI_HEARTBEAT_MS`. The eight `STRIPE_DISCOVERY_*` / `STRIPE_UNPAID_*`
   rehearsal variables are documented **commented out**, with an explicit
   warning that they must never appear in the application `.env` and that an
   approval reference must never be invented. The specific counts this item
   originally carried were superseded by the verified whole-tree classification
   in item 14; those are the numbers to rely on.
7. **Queue-wake configuration probe.** `GET /api/health/dependencies` now
   reports `queue-wake-configuration` first in its configuration block,
   mirroring `queueOrigin()` without importing it. An unset, unparseable or
   non-https `NEXTAUTH_URL` is reported as a configuration gap instead of
   silently leaving `.github/workflows/drain.yml` as the only drain path. Two
   tests cover it.
8. **M04 residual brief upgraded from opinion to measurement.** The brief now
   records what `marketplaceActor(true)` actually does: session required, role
   **re-read from the database rather than trusted from the JWT**,
   `role === 'ADMIN'` required, and 60 mutations per minute per actor. That is
   sound single-factor authorization, so the residual is a policy gap rather
   than an access-control defect.
9. **Two M15 documentation gaps closed.** The runbook gained
   `## Scoped versus legacy pricing` and
   `### Origin-specific manual settlement`. The second records a verified and
   non-obvious rule: marking an order `PAID` by hand is **legacy-only**
   (`PATCH /api/admin/orders/:id` answers `409` `OrderOriginMismatch` for a
   marketplace order, and `closeCheckoutSessionForManualSettlement` refuses
   non-legacy orders independently), while reconciliation and hold release serve
   both origins but apply `requirePublicationAdmin` and attempt-term validation
   **only** to marketplace orders. The decision register also gained a dated
   addendum, because its header still claimed that no application code had been
   changed.
10. **UX01/UX03 security invariants verified, and the UX03 cache gap closed.**
    The catalog was re-read and holds: all four entry points use
    `visibleListingWhere` (ACTIVE listing, enabled category, qualified version,
    non-suspended safety state) together with the `publicSelection` allowlist,
    so no withdrawn, private or internal field is exposed. A full audit of all
    91 API route handlers found every marketplace path covered centrally by
    `MARKETPLACE_PRIVATE_HEADERS` and every PDF/download path by
    `privatePdfHeaders` (`private, no-store`, `Vary: Cookie, Accept`,
    `Cross-Origin-Resource-Policy: same-origin`), including error responses. It
    also found **13 private GET routes that set no `Cache-Control` at all**, and
    that gap is now fixed — see item 12.
11. **M12 isolation evidence gathered, plus an M09 correction.** `enableForTest`
    appears **zero** times in `src/`. It is a helper local to
    `tests/integration/marketplace-quotes.test.ts` that works by `vi.spyOn` on
    the `readiness` and `admission` module exports, so it is confined to the
    test process and absent from every built artifact. Separately, the only
    `NODE_ENV` reads in `src/` are fail-closed (invalid production configuration
    throws; a placeholder or short session secret refuses to boot), and the only
    `process.env` reads under `src/lib/marketplace/` are constraints or an
    explicit timing-safe operator credential rather than grants. That proves the
    current tree has no production-reachable test authority, which is the
    evidence M12's approval needs — but it does not satisfy M12, because
    `vi.spyOn` _replaces_ the readiness gates instead of exercising them.
12. **Private-response cache invariant implemented across 13 GET routes.**
    `PRIVATE_RESPONSE_HEADERS` (`private, no-store`, `Vary: Cookie`, `nosniff`)
    is now exported from `src/lib/constants.ts` and applied to every response
    site — success _and_ refusal — on `admin/pricing-config`, `admin/queue`,
    `admin/templates`, `admin/templates/[id]`, `ai/books`, `ai/books/[id]`,
    `submissions`, `submissions/[id]/pages/[pageLabel]`,
    `templates/[id]/elements`, and the four secret-authenticated operational
    endpoints `ai/drain`, `render/drain`, `notifications/drain` and
    `queue/health`.

    This is a **production-affecting change**, so its impact is stated plainly.
    It adds response headers only: no status code, body, authorization decision,
    query or transaction changes. Route handlers are not edge-cached by default,
    so the practical exposure it closes is browser heuristic caching and any
    intermediary proxy in front of the deployment, not the CDN. The affected
    responses include real personal data — `admin/queue` returns customer names
    and email addresses for failed jobs, `submissions` returns a customer's
    authored pages, and `ai/books/[id]` returns an operator QA report on a route
    the client polls. The operational endpoints were included because
    `queue/health` states in its own comment that it fails closed rather than
    expose operational data, and a cached health report would misinform a
    monitor.

    Supported by `tests/unit/private-response-headers.test.ts` (11 tests): the
    constant contract, behavioural header assertions on both the PII route and
    the polled route across every status they can return, and an **inventory
    guard** that fails if any non-public GET route is added without a no-store
    source. The guard was verified non-vacuous by running its predicate against
    the committed version of four affected routes, which it correctly flags. The
    three deliberately public GET routes (`pricing/public`, `templates/public`,
    `vault`) are an explicit allowlist, and a second test fails if an
    allowlisted route stops existing.
13. **Two blocked milestones re-measured, which changed the advice.** Auditing
    my own claim that autonomous work was exhausted turned up two facts that
    were not in any brief.

    **M07's verification half already exists.** `readiness-trust.ts` implements
    P-256 SPKI parsing with SHA-256 fingerprint pinning and `node:crypto`
    signature verification, and `verifyReadinessDeploymentInput` is a complete
    fail-closed verifier that rejects duplicate scopes, altered inputs and
    expired lifetimes — all proven against genuinely signed fixtures. `src/**`
    contains no signing key material at all, which is the correct property. So
    the engineering delta is close to one `null` constant, and M07's real lead
    time is custodian appointment and operational qualification. That moved
    section 9's step 3 off the sequential path, which is the largest available
    shortening of the critical path.

    **M04's brief answered the wrong question.** Its three options all decided
    _when_ step-up applies; none decided _what the factor is_, and the factor
    determines the architecture. No OTP library and no WebAuthn library are
    installed, so TOTP and passkey each need a new dependency and schema work,
    while password re-entry reuses `bcryptjs` and the existing two-bucket
    brute-force guard. The brief now carries all four factors with measured
    consequences and states plainly that password re-entry is step-up and
    **not** a second factor. Separately, `model User` has no `emailVerified` or
    `verifiedAt` field, so the plan's verified-contact half has no schema
    support at all.

    Neither was implemented, because both require choosing an assurance level
    that belongs to the owner.

14. **Environment-variable coverage verified end to end, and the last real gap
    closed.** Rather than trusting the earlier audit's counts, the whole tree
    was re-measured: all 52 `process.env.*` names read across `src/`,
    `scripts/`, `prisma/` and `tests/` classify as 37 declared in
    `.env.example`, 11 declared as deliberately commented-out entries, 1
    (`AUTH_SECRET`) documented in prose and intentionally _not_ declared because
    the file instructs the operator to set exactly one of `AUTH_SECRET` /
    `NEXTAUTH_SECRET`, and 3 supplied by Next.js and Node (`NODE_ENV`,
    `NEXT_PHASE`, `NEXT_RUNTIME`) rather than by the operator. Every
    operator-supplied variable is therefore documented.

    The re-measurement also exposed a defect the earlier count had masked.
    `restoreTarget()` in `scripts/test-restore.mts` **asserts** a non-empty
    `RESTORE_CONTAINER` matching `^[a-z0-9][a-z0-9_.-]{0,62}$` and a
    `RESTORE_MAJOR` of exactly 16 or 17, and the runbook's local restore-drill
    procedure set only `TEST_DATABASE_URL` — so following it exactly failed with
    `Restore requires an explicitly designated owned container name` and no
    documented cause. Both variables are now documented in `.env.example` and in
    the runbook, with the refusal messages explained as intended fail-closed
    behaviour rather than a defect to work around. This is documentation only:
    no test, script or workflow reads `.env.example`, so no gate result changes.

15. **Four defects corrected in the current pass, each with regression tests.**
    Root cause, change, and production-versus-preview behaviour for each:

    **Browser-lane CSP/HSTS.** `next.config.ts` emits `Content-Security-Policy`
    and `Strict-Transport-Security` only when `NODE_ENV` is `production`, and
    `next build` **preserves an inherited `NODE_ENV`** rather than forcing
    production — verified in `node_modules/next/dist/bin/next`, which applies
    `process.env.NODE_ENV = process.env.NODE_ENV || defaultEnv` with `test`
    among its standard values. `scripts/test-db.ts` set `NODE_ENV=test` for the
    `browser` action, and that action runs its own `next build`, so the artifact
    under test carried **no security headers at all** and a header regression
    could never have been caught by that lane. The build invocation now passes
    `NODE_ENV: 'production'` explicitly, while Playwright itself still runs in
    test mode. Production behaviour is unchanged; this fixes only what the lane
    was actually asserting against.

    **Canonical-origin precedence.** `NEXTAUTH_URL` was the first, unconditional
    candidate, so a Vercel preview inheriting a project-scoped `NEXTAUTH_URL`
    resolved to the **production** origin and would have sent Stripe return
    URLs, password-reset links, login links and the queue wake to production
    from a throwaway URL — while the module's own comment claimed the opposite.
    A preview now excludes `NEXTAUTH_URL` entirely, and an unresolvable preview
    inlines an **empty string** instead of falling back to the runtime read that
    would have returned the production value. Production precedence is unchanged
    (`NEXTAUTH_URL` still wins, preserving the custom domain), and `development`
    is deliberately not isolated so `vercel dev` keeps working.

    **Preview live-key detection.** `hasLivePaymentCredentials` enumerated four
    fixed variable names while its comment claimed prefix matching, so a live
    key held under any other name was invisible and a preview holding it would
    have booted with real payment authority. It now inspects every environment
    value against `/^(sk|rk)_live_/`. Production is unaffected: the guard is a
    no-op outside a Vercel preview.

    **Outbox transaction/migration dependency.** `recordCommerceNotification`
    writes inside the settlement and refund money transactions, but the creating
    migration `20270103090000_commerce_notification_outbox` is untracked — so a
    deploy preceding that migration would roll back a real financial transition
    with an opaque `P2021`. Atomicity is preserved deliberately: the failure is
    **classified, not swallowed**. A new `CommerceNotificationUnavailable` names
    the exact migration directory, and every other failure is rethrown untouched
    so no real fault is masked. A filesystem guard proves the migration exists
    in the `migrate deploy` scan path and that the constant the message names
    matches the directory on disk. The non-code half — the migration must be
    committed before the code deploys — is recorded in the commit plan.

    Regression coverage added: `tests/unit/security-headers.test.ts` (new),
    `tests/unit/commerce-notification-migration.test.ts` (new), and extensions
    to `canonical-origin.test.ts`, `deployment-environment.test.ts` and
    `commerce-notifications.test.ts`.

## 4. Outstanding technical work

Each item is small and unblocked _once its decision exists_; none is left
unfinished for convenience.

- **M09 fail-closed disclosure gate at acceptance.** Deliberately not added
  ahead of the approved content, but now specified to the line: the M09 brief
  records the file, function, exact insertion point (after the replay
  short-circuit, before `validateCheckoutQuoteForAcceptance`), the error class
  to use, and the three existing assertions that must change with the content.
  Specifying it produced a correction worth recording: **no test-authority seam
  is required**, because `acceptanceDisclosureStatus()` derives `complete` from
  the eight `ACCEPTANCE_DISCLOSURES` flags, so landing the approved content
  makes the gate pass for real orders _and_ for the existing integration tests.
  That removes the M12 dependency from this change. Added before the content,
  the gate would break those tests and modify a money path that cannot be
  validated end to end while checkout is disabled.
- **M04 administrator step-up is implemented; what remains is the second factor,
  the window approval, and two ungated legacy routes.** Earlier revisions of
  this report stated that step-up was not built. That was wrong.
  `requireFreshStepUp` (`src/lib/marketplace/step-up-guard.ts`) is enforced on
  both marketplace money-mutation routes — `POST /api/admin/marketplace/finance`
  and `POST /api/admin/marketplace/pricing` — and is covered by
  `tests/unit/marketplace-step-up.test.ts` (11 tests). The proof is an
  HMAC-SHA256 token bound to the actor and to the **current** `passwordHash`,
  which is re-read from the database on every call, so a password change
  invalidates step-up exactly as it invalidates the session. `GET` is
  deliberately ungated so incident triage stays readable during a shutdown.

  Three residuals are real and remain open. (a) The factor is password re-entry,
  which is step-up and **not** a second factor, so it cannot be recorded as MFA;
  no OTP library and no WebAuthn library are installed, so a genuine second
  factor needs a new dependency plus schema work. (b)
  `ADMIN_STEP_UP_WINDOW_MS = 15 * 60_000` is described in its own source as "an
  engineering default, not an approved policy value", so the window needs owner
  approval. (c) The legacy admin money routes —
  `POST /api/admin/orders/[id]/payment` and `POST /api/admin/pricing-config` —
  are **not** step-up gated, so whether they must be is an owner decision.

  Separately, `model User` has **no** `emailVerified` or `verifiedAt` field, so
  the plan's "approved verified-contact requirements" half has no schema support
  at all and needs an additive migration plus a verification flow whichever
  policy is approved. Building that now would be choosing the owner's assurance
  level for them.
- **M12 enabled real-app journey.** Blocked on the test-authority seam approval.
  The isolation evidence the security owner needs has been gathered and is
  recorded in the M12 brief; see section 3 item 11.
- **M15 activation migration.** Authored and prepared, deliberately **not
  applied**, and now **quarantined outside the migration history**:
  `prisma/activation/20261204120000_marketplace_order_activation/migration.sql`.
  It is drop-only, because every replacement invariant the
  `Order_marketplace_not_yet_enabled` barrier was waiting for is already
  installed by `20261130120000_marketplace_sealed_order_items`. Applying it is
  an owner action, and it does not by itself enable sales. **It was moved out of
  `prisma/migrations/` because that location made "deliberately not applied"
  false.** `prisma migrate deploy` applies every directory it finds there, so
  the migration was being applied automatically by the test lane, by CI, and —
  on any deploy that runs migrations — by production, silently dropping the
  barrier that keeps marketplace orders closed. This was demonstrated, not
  theorised: running the ordinary `npm run test:db:migrate` lane dropped
  `Order_marketplace_not_yet_enabled` and broke 19 integration assertions in
  `tests/integration/marketplace-quotes.test.ts` with
  `constraint "Order_marketplace_not_yet_enabled" of relation "Order" does not
  exist`.
  The migration must not re-enter `prisma/migrations/` until the integration
  evidence that asserts the pre-activation barrier has been rewritten and the
  release has been separately approved. Until then `migrate deploy` cannot reach
  it, and the migrate-diff gate still reports no difference.
- **M04 session epoch — implemented, and it carries a mandatory release
  ordering.** `User.sessionEpoch` is added by
  `prisma/migrations/20261204130000_user_session_epoch/migration.sql`, bound
  into the JWT at sign-in and revalidated in the `session` callback, and bumped
  atomically by the password reset. It exists because the pre-existing
  credential binding could only revoke by changing the stored password hash; the
  new `/api/account/sessions/revoke` endpoint and `/dashboard/security` page
  revoke every session while the account keeps its password. **This migration
  must be applied before any build that reads the column is deployed.**
  `npm run build` is `prisma generate && next build`; it does not run
  `prisma migrate deploy`, so Vercel will not apply it. Deploying first makes
  every `User` read fail with P2022, which the session callback treats as a
  lookup failure — degrading every session to `USER` and 500ing implicit `User`
  reads. Applying it first is non-disruptive: existing rows take `0` and
  existing tokens carry no epoch claim, which `verifySessionEpoch` reads as `0`.
- **M04 verified contact — not implemented, and it needs an owner decision.**
  There is no `emailVerified` column and no verification flow anywhere in the
  tree. The mechanism is straightforward, but "the approved verified-contact
  requirements" is a policy: which contact must be verified, verified how, which
  actions it gates, and — the part that cannot be guessed — how existing
  accounts are treated, since backfilling them as verified would fabricate
  verification evidence. No enforcement was built rather than invent that
  policy.
- **M02 preview write authority — implemented.** `VERCEL_ENV` appeared nowhere
  in `src/`, so a Vercel preview inheriting production environment variables
  could charge a real card and write retained production objects from a
  throwaway URL. `src/lib/deployment-environment.ts` now refuses to boot a
  preview holding payment or storage write authority, called from the
  server-start hook — the only point that reliably precedes every payment and
  storage write. Live payment credentials are recognised by **prefix**, not
  variable name, so a renamed variable cannot smuggle a live key past the check,
  and they are refused **unconditionally**; no configuration value overrides
  that. This was corrected in the current pass: the implementation had
  enumerated four fixed variable names while its own comment claimed prefix
  matching, so a live key held under any other name was invisible to the guard.
  It now inspects every environment value against `/^(sk|rk)_live_/`. Storage
  credentials cannot be classified as production or test by inspection, so the
  default is refusal and `PREVIEW_WRITE_AUTHORITY=test-only` is the operator's
  explicit assertion that the credentials present are non-production. It grants
  no marketplace, readiness or sales authority. The guard reads only
  `VERCEL_ENV` and deliberately never infers a deployment from `NODE_ENV`,
  because `next start` and every test lane run `NODE_ENV=production` against
  non-production data; it is a no-op in production, development and non-Vercel
  environments. **Vercel configuration is still an owner action:** live Stripe
  keys and production storage credentials must be scoped to the Production
  environment, or previews will now fail to boot rather than serve.
- **No outstanding cache-header work.** The nine-route gap previously listed
  here has been implemented and tested; see section 3 item 12.

## 5. Outstanding owner decisions

Full briefs, options, recommendations and evidence requirements are in
[`launch-decision-briefs.md`](./launch-decision-briefs.md) for M01, M02r, M03,
M04r, M07, M08, M09, M12, M14, M15 and PH01–PH03. The recommendations that
matter most:

- **M01:** sequence digital-only, preservation first.
- **M02r:** require every `ci.yml` job, including the restore lane.
- **M04r:** step-up on irreversible and high-value actions only — **and decide
  the factor**, which the brief now shows is a separate and larger question.
- **M07:** managed signing with two custodians. A weaker trust model is not
  acceptable.
- **M09:** land the fail-closed gate _together with_ the approved content.
- **M12:** a harness-process-only test authority seam with an executable
  isolation proof.
- **M14:** test-mode-only acceptance.

## 6. External approvals required

None of these can be produced by engineering, and none was invented:

- **G01/G02** — authority, custody and the preservation gate.
- **D01–D08** — merchant and tax, rights and moderation, license and consumer
  consent, economics, author payment commitments, retention and recovery,
  privacy, pilot limits and suspension.
- **P01–P05** — physical shipping, product, operator and returns decisions.
- **Storage** — authorized S3 inspection and the D06 retention rules.
- **Payments** — provider account coverage for suspend/reconcile/resume.
- **Custody** — independent custodians and the signing/verification adapter.
- **Release** — branch protection, Vercel team/project/domain/preview-isolation
  mapping, and the digital GO checklist.

## 7. Tests and verification results

**This table mixes two different claims, and they must not be read as one.**
Only `npm run typecheck` and the unit lane were re-run on **5 December against
the current tree**, which includes the four corrections in section 3 item 15.
Every other row was last run on **4 December, against a tree that did not
contain those corrections**. No lane is described as passing unless it passed
against the current tree.

| Gate                              | Result                                                                                                                                                                                                                                                                                                                                        |
| --------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `npx eslint . --max-warnings=0`   | exit 0                                                                                                                                                                                                                                                                                                                                        |
| `npm run typecheck`               | **exit 0 — re-run 5 December, current tree**                                                                                                                                                                                                                                                                                                  |
| `npm run audit:dependencies`      | **exit 1 — corrected, see defect 17.** The script is `npm audit --omit=dev --audit-level=low && npm audit --audit-level=critical`; the first half cannot exit 0 while a low advisory sits in a production dependency. 10 vulnerabilities (3 low, 7 moderate, 0 high, 0 critical). The `ws` high-severity advisory that failed HEAD CI is gone |
| `npm test`                        | **114 files / 3335 tests passed, exit 0 — re-run 5 December, current tree**                                                                                                                                                                                                                                                                   |
| `npm run test:pricing`            | 40 passed, 0 failed (4 December; not re-run)                                                                                                                                                                                                                                                                                                  |
| `scripts/test-db.ts schema-audit` | exit 0; 74 migrations, "Database schema is up to date! No difference detected." (4 December; not re-run)                                                                                                                                                                                                                                      |
| `npm run test:integration`        | 32 files / 743 passed, 3 skipped (746) (4 December; not re-run)                                                                                                                                                                                                                                                                               |
| `scripts/test-db.ts build`        | exit 0, `Proxy (Middleware)` present (4 December; not re-run)                                                                                                                                                                                                                                                                                 |
| `npm run test:browser`            | **Not re-run since the CSP/HSTS correction**; 86 passed on 4 December against the previous build path                                                                                                                                                                                                                                         |
| `npm run test:design`             | 113 passed (4 December; not re-run)                                                                                                                                                                                                                                                                                                           |

Every gate named in M02's acceptance — audit, lint, type-check, unit, pricing,
migration/schema, integration, build, browser, design — has local evidence, but
**only type-check and unit are current**. The other eight were last run against
the pre-correction tree and must be re-run before M02's acceptance can be
claimed. The only M02 acceptance item without any local evidence is "clean
install", which requires a from-scratch `npm ci`; the audit result above is the
closest available proxy and was run against the installed tree.

The migration counts in earlier revisions of this report were wrong and are
corrected here. There are **74** migration directories under
`prisma/migrations/` and **1** quarantined under `prisma/activation/`; earlier
revisions said 73. **Three**, not two, migration directories are untracked:
`20261204130000_user_session_epoch`,
`20270103080000_capability_scoped_quote_control_dependencies` and
`20270103090000_commerce_notification_outbox`. The 4 December `schema-audit`
gate confirmed the datamodel and the migration history agree with the test
database, so there was no schema drift; that gate has not been re-run since.

New surfaces: 5 files / 48 tests, all passing, including
`tests/unit/private-response-headers.test.ts` (11 tests).

The browser and design lanes exercise the changed routes directly, so their
green result is the evidence that the header additions did not alter any
customer-visible behaviour: the admin queue view, the AI book polling loop, the
submission and template-element reads, and the PDF download paths all still
render and respond as before.

**The guided-pagination timeout is resolved.** The same test previously exceeded
its 5000ms budget under parallel load. `measureTextBlock` was invoking the full
`layoutDesignText` and discarding the glyph outlines and paths it had just
built, while `shape()` re-resolved the face, glyph, bounding box and kerning
pair for every character of every growing candidate line — quadratic in line
length. Per-face memoisation plus a measurement-only `measureDesignText()` path
reduced the guided variants from 1256ms, 1355ms and 2653ms to 16ms, 29ms and
44ms, with `layoutDesignText` output byte-identical — confirmed by the
recorded-fixture `toEqual` assertions in `tests/design-browser/guided.spec.ts`.
No timeout was raised and no test was silenced. The unit lane is now 114 files /
3335 tests, measured on 5 December against the current tree; the 108 / 3267 and
109 / 3278 figures carried by earlier revisions were stale.

**The browser lane builds its own artifact, but its last green result is now
stale.** `scripts/test-db.ts browser` builds its own artifact with the canonical
origin withheld (`http://browser-lane.invalid`) before invoking Playwright,
because a substituted bundle can no longer be overridden by the `server` /
`server-quotes` actions alone, so the lane no longer depends on which build
command produced the artifact on disk. **The CSP/HSTS correction in this pass
changed that build invocation** — it now passes `NODE_ENV: 'production'`
explicitly — so the previous result describes a different build path and the
lane must be re-run before it can be called green again.

**The three unit-test timeouts are concurrency, not defects.** They were
investigated in this pass rather than assumed.

- Run in isolation, all three files pass in 16.5s total, and the slowest single
  test is 7.3s.
- Run inside the full unit lane they still pass, but inflate to 11.7s, 22.3s and
  27.8s — a 2.5x to 3.3x slowdown, which is the signature of worker starvation
  rather than a slow test.
- `vitest.config.mts` sets no `testTimeout`, so every test inherits the 5000ms
  default. Those three files already carry explicit per-test budgets (30s, 60s
  and 25s) precisely because the underlying work is CPU-bound: real bcrypt
  identities, synthetic PDF generation, and real child-process spawns that
  install the offline guards.

No assertion was relaxed and no test was silenced. The timeouts did not
reproduce in this pass, so the conclusion is that they were environmental load
effects, already mitigated by those explicit budgets.

## 8. Remaining risks

- **No runtime authority.** The marketplace is closed. This is correct, but it
  means no enabled end-to-end commerce evidence exists yet.
- **Administrator step-up exists, but it is not MFA and it does not cover every
  money route.** Session invalidation and password-re-entry step-up are both in
  place on the two marketplace money-mutation routes. The residual gaps are a
  genuine second factor, owner approval of the 15-minute window, and the two
  ungated legacy admin money routes. This still needs M04r.
- **Accepted-terms disclosure gap.** 6 of 8 required disclosures are uncaptured.
  The retrieval endpoint reports this rather than hiding it.
- **Build-time `NEXTAUTH_URL`.** The canonical origin is substituted at build
  time, so changing it in the Vercel dashboard has no effect until the next
  build. A production build prefers `NEXTAUTH_URL` then
  `VERCEL_PROJECT_PRODUCTION_URL`; a preview uses **only** `VERCEL_URL` and
  excludes `NEXTAUTH_URL` entirely, because a project-scoped `NEXTAUTH_URL` is
  the production origin and a throwaway URL must never inherit it. A preview
  whose own origin cannot be resolved inlines an **empty string** rather than
  falling back to a runtime read, so it cannot reach production. Every
  non-preview build still warns and omits the `env` key when nothing resolves,
  degrading to the previous runtime read; the dependency probe reports the gap.
  **Correction:** an earlier version of this bullet said the inlined empty
  string makes a preview's consumers "refuse visibly". That is true of only 2 of
  the 5 readers. `queueOrigin()` returns null and the dependency probe reports
  `unconfigured`, but `src/lib/stripe.ts` uses `??`, which does not treat `""`
  as nullish and therefore builds a **relative** `success_url`; and
  `src/lib/email.ts` and `src/app/api/auth/forgot-password/route.ts` use `||`,
  which falls back to `http://localhost:3000`, so a password-reset link carrying
  a **live token** can be emitted pointing at localhost. A preview in that state
  is **broken, not safely refused**. Making those three readers fail closed is a
  separate change and needs owner approval; it is open finding 2 in §8.
- **Repowiki noise — inspected, and 48 of the 67 are not changes at all.** 67
  `.qoder/repowiki/**` paths are reported modified. Measured on 5 December by
  comparing each HEAD blob hash with `git hash-object --path=<file> <file>`,
  **48 of the 67 are byte-identical to HEAD**: `core.autocrlf=true` with no
  `.gitattributes` makes Git expect CRLF while these files hold LF only, so it
  flags them and `git diff` reports nothing. They cannot be committed and need
  no action. Only **19** carry content. The required "does this exist nowhere
  else?" inspection has now been performed and the answer is **no**: all 67 are
  modified tracked files so their prior content is safe in HEAD; the metadata
  records a regeneration against `c9d4c1b`; all 74 backticked identifiers in the
  1768 added lines exist in committed source; and a credential scan found only
  placeholders. Repowiki stays excluded from commits and nothing needs
  discarding. See `docs/change-inventory-and-commit-plan.md` §1.1a and §1.2.
- **Path counts overstate the change set by 48.** `git status` reports 193
  changed paths, but only **145** carry any content change (91 real
  modifications plus 54 untracked). Every raw `git status` count in any document
  will overstate the real change set by 48 until a `.gitattributes` file settles
  the line-ending policy, which is a repository-wide decision not authorised
  here.
- **Uncommitted tree.** Nothing here is committed or pushed, and no migration
  was applied to any database the user owns.

- **Independent review of the four corrections found open issues, none of which
  was fixed without authorisation.** Sonus confirmed that the preview-isolation
  mechanism, the prefix enumeration and the P2021 classification are sound, and
  that the CSP/HSTS root cause is real. It also found the following. Item 1 was
  authorised and is now fixed; items 2 to 8 remain open:

  1. **A rejected production candidate was silently replaced — now fixed.** If
     `NEXTAUTH_URL` was set but unusable — for example `http://` on a
     non-loopback host — the resolver fell through to
     `VERCEL_PROJECT_PRODUCTION_URL` and inlined that instead, so Stripe return
     URLs and email links moved to the Vercel domain while the operator believed
     the custom domain was in force, and the wake-origin probe read the
     substituted value and reported healthy. `resolveCanonicalOrigin` now emits
     a build-time warning naming the rejected candidate and why it was rejected.
     The fall-through itself is unchanged, so no deployment that works today
     breaks. A build-time warning is the only available signal, because the
     substituted value cannot be compared with the configured one at runtime.
     Pinned by a regression test in `tests/unit/canonical-origin.test.ts`.
  2. **Three of the five origin readers do not fail closed on an empty value.**
     `src/lib/stripe.ts` uses `??`, and `src/lib/email.ts` and
     `src/app/api/auth/forgot-password/route.ts` use `||`, so an unresolvable
     preview builds a relative Stripe return URL and can emit a password-reset
     link carrying a live token pointing at `http://localhost:3000`. The
     security property — a preview never reaches production — holds; the
     degradation is a silently wrong host rather than a visible refusal.
  3. **The browser lane still asserts nothing about CSP or HSTS.** No spec under
     `tests/browser/` reads either header, so a header regression would still
     pass that lane.
  4. **CI now runs two full production builds** — `test-db.ts build` plus the
     browser lane's own build — inside a 20-minute job.
  5. **The preview write-authority guard covers only Stripe secret/restricted
     keys and S3/AWS.** It does not cover `DATABASE_URL`,
     `STRIPE_WEBHOOK_SECRET`, `RESEND_API_KEY`, `OPENAI_API_KEY` or
     `MARKETPLACE_PRODUCTION_SECRET`, so a preview inheriting the production
     database URL and webhook secret could accept real signed production webhook
     deliveries.
  6. **`hasLivePaymentCredentials` does not trim**, so a live key with leading
     whitespace, or embedded in a larger value, classifies as non-live.
  7. **`CommerceNotificationUnavailable` is thrown but never caught**, so the
     actionable message survives only inside a generic `stripe-webhook-error`
     diagnostic and the webhook still returns 500.
  8. **`development` is not isolated**, so a `vercel dev` session with a
     project-scoped `NEXTAUTH_URL` inlines the production origin and can wake a
     production drain with `CRON_SECRET`.

  The review also found that
  `tests/unit/commerce-notification-migration.test.ts` reads an **untracked**
  migration directory, so the unit lane passes in this dirty working tree but
  would fail on a clean checkout of `c9d4c1b` until that migration is committed.
  That is the guard working as intended, but it means the 114 / 3335 result is
  not yet reproducible from a clean tree.

## 9. Shortest practical route to production launch

1. **Close M01.** G01/G02 and D01–D08, with the preservation gate executed and
   verified. Approval lead time dominates everything after this.
2. **In parallel, unblock the two access-limited items:** authorized S3
   inspection plus D06 (M03), and provider account coverage (M08).
3. **Start M07's operational procurement immediately, in parallel with M01.**
   The verification code already exists and is tested (section 3 item 13), so
   M07's lead time is custodian appointment, signing-service selection, key
   registration/rotation and operational qualification — none of which is
   engineering and none of which needs M01's decision set to _begin_. This is
   the single largest available shortening of the critical path, because it
   moves the longest-lead item off the sequential path.
4. **Wire M07** once custodians exist — the engineering delta is close to
   replacing one `null` constant with a real custodian-signed input.
5. **Land M09 content and the fail-closed gate together**, and **M04 step-up**
   (including the factor decision the brief now sets out).
6. **M12** — the enabled real-app journey, using the approved test-authority
   seam.
7. **M14** — one candidate SHA, one schema manifest, one evidence bundle.
8. **M15** — the activation migration, the digital GO checklist, and a
   digital-only pilot within the approved limits.

The plan's figure for this path is **17–28 engineering days** after M01 (M07 →
M12 → M14 → M15), plus approval and observation time. That figure is now
**probably high for M07 and I have not re-derived it**: the plan budgets M07 at
6–10 days, but the verification half is already implemented and tested, so the
remaining code delta is small. What replaces those days is operational
qualification — signing service, two independent custodians, key
registration/rotation, recovery-epoch custody — which the plan explicitly counts
_outside_ its person-day estimates as "approval lead time". So the honest
statement is that the engineering total should fall and the elapsed calendar
time will not, because the constraint moves from code to custodian appointment.
I am not substituting a new number I have not measured.

Physical sales stay outside this path: PH01–PH03 are a separately approved
release, and manual or external fulfillment is acceptable for them.

## 10. Deliberately not done

- No approval, credential, policy, provider acceptance or legal/accounting
  authorisation was invented.
- No `MARKETPLACE_BUILD_CAPABILITIES` value was flipped.
- `readiness-deployment.ts` was not wired to a real authority adapter.
- No migration removing `Order_marketplace_not_yet_enabled` was created or
  applied.
- No live or provider acceptance, no restore drill against real data, and no
  change to the shared production database.
- Nothing was committed or pushed.
