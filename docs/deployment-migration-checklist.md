# Deployment and Migration Safety Checklist

## Controlling execution update — December 6, 2026

The owner canceled the Sonus pre-commit/release review requirement and authorized
production environment configuration, verification-flow changes, and all 11 Neon
migrations. Current Neon content is synthetic/test data; preservation or a reset
approval is not a prerequisite. **Only the final push to `origin/master` still
requires explicit owner confirmation.** Historical permission statements below
are superseded by this update, not additional approval gates.

### Completed production preparation

- The source candidate is committed through `3cb33b9` on
  `marketplace-readiness-engineering`; subsequent documentation-only changes
  record this preparation. Repowiki and the historical untracked candidate
  manifest remain excluded from the release commit.
- All 11 formerly pending migrations are finished in Neon's live ledger, at
  13:51:43–13:51:47 UTC on December 6. Fresh Prisma status/deploy checks report
  **82 applied, no pending migrations** and datamodel diff reports **no difference**.
  No reset or activation SQL was required.
- The live database reports `SchemaProtocol` `commerce=2` and retains
  `Order_marketplace_not_yet_enabled`; migration completion grants no sales or
  human authentication authority.
- The authenticated browser identified **`dave-frenchs-projects/titchybooks-app`**
  as the project serving `app.titchybooks.com`, with production branch **master**.
  Production-only `AUTH_ENVIRONMENT=PRODUCTION`,
  `WEBAUTHN_RP_ID_PRODUCTION=app.titchybooks.com`, and
  `WEBAUTHN_ORIGINS_PRODUCTION=https://app.titchybooks.com` were saved there.
  These settings await a new deployment.
- The CLI-linked `david-frenchs-projects/titchybooks` is a different project and
  was not changed. Do not deploy or set environment variables through that link.
- Email verification stays enforced before acceptance/payment, including legacy
  customer payment admission. No bypass or verification backfill was added.
  Resend accepted a probe from `noreply@app.titchybooks.com` and reported
  `delivered` to its simulator; its domain is verified. This used the available
  local key, not proof of Vercel-key equality or a real customer's inbox delivery.

### Applied migration set

1. `20261204130000_user_session_epoch`
2. `20270103080000_capability_scoped_quote_control_dependencies`
3. `20270103090000_commerce_notification_outbox`
4. `20270104090000_coordinated_auth_recovery_verification_continuity`
5. `20270104100000_auth_recovery_verification_continuity_enforcement`
6. `20270104110000_webauthn_credential_activation_guard`
7. `20270104120000_history_aware_quote_continuity`
8. `20270104130000_pricing_dependency_state_insert_guard`
9. `20270104140000_auth_principal_account_binding_guard`
10. `20270104150000_governed_auth_continuity_truncate_guard`
11. `20270104160000_auth_grant_manifest_provenance_guard`

### Remaining access and deployment checks

- Existing `NEXTAUTH_URL` and `EMAIL_FROM` values are protected by Vercel's emailed
  verification-code step. The owner must complete that directly in Vercel to
  confirm `https://app.titchybooks.com` and `noreply@app.titchybooks.com`.
  Production `RESEND_API_KEY` is present but was not revealed or changed.
- Human-approved `AUTH_BOOTSTRAP_ROOTS_PRODUCTION` and actual governed enrollment
  remain unverified; RP/origin settings alone do not unblock privileged actions.
  Synthetic test roots must never be installed in Production.
- After final owner confirmation, push only a verified fast-forward candidate to
  `origin/master`; never force-push or deploy through the wrong CLI project.
- Verify the Vercel deployment's commit, production alias, healthy database,
  verification GET=405/Allow=POST, SEND/CONFIRM/replay behavior, and a real browser
  passkey registration/assertion on the custom domain. The current old build is
  healthy but returns 404 for the not-yet-deployed verification route.
- Keep `prisma/activation/` quarantined and all marketplace sales gates unchanged.

See `launch-readiness-report.md` for qualification results and evidence limits.

## Historical checklist — December 5, 2026

The status statements below describe that earlier checkpoint only.

Companion documents: [owner approval pack](owner-approval-pack.md),
[external dependency requirements](external-dependency-requirements.md),
[operations runbook](operations-runbook.md).

> **Addendum, 5 December 2026 — coordinated authentication and pricing
> candidate.** Everything below is preserved as written. This addendum
> supersedes the pending-migration list in §4, the apply order in §5, and defect
> D6 in §12. It authorizes nothing: no migration has been applied to any
> database the owner controls, nothing is committed, and no capability flag,
> provider or sales authority has changed.

**Migration count and drift.** The candidate adds nine forward migrations and
the chain now totals **82**. On fresh invocation-owned loopback PostgreSQL 16
and 17, `migrate deploy` reports all 82 applied and `migrate diff --exit-code`
reports "No difference detected". `prisma/schema.prisma` and the migration chain
agree on both majors.

**Corrections to §4.**

- `20261204130000_user_session_epoch` and
  `20270103090000_commerce_notification_outbox` are **committed**, not
  untracked. The §4 "Tracked?" column is stale.
- `20270103080000_capability_scoped_quote_control_dependencies` is still
  untracked, and §4.2's gate still applies. The owner answered the design
  question — capability-scoped quote dependency checks are approved, with
  scoped-only pricing for catalogue and checkout — but **the directory has not
  been committed and the owner gate on committing it has not been given.**
- Eight further candidate migrations are now pending alongside those. All are
  additive and forward-only; none drops, truncates, backfills or rewrites a row.

| Migration                                                          | Character                                                                                                                            | Gate                                                                                                                                     |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `20270104090000_coordinated_auth_recovery_verification_continuity` | New auth principal/grant/elevation/session/recovery/verification/audit tables and `SchemaProtocol`. New tables start empty.          | **Must precede the code deploy**                                                                                                         |
| `20270104100000_auth_recovery_verification_continuity_enforcement` | Row-level retention, append-only and write-once triggers; recovery status and credential guards.                                     | Confirm unreachable against the deployed revision — the tightened guards refuse writes the frozen `false` capability flags never attempt |
| `20270104110000_webauthn_credential_activation_guard`              | Active-credential limit and activation guard.                                                                                        | Same                                                                                                                                     |
| `20270104120000_history_aware_quote_continuity`                    | History-aware quote dependency continuity.                                                                                           | Same                                                                                                                                     |
| `20270104130000_pricing_dependency_state_insert_guard`             | Fixes a defect in `pricing_dependency_state_guard`: it read `OLD` unconditionally, so the first continuity activation always failed. | Same                                                                                                                                     |
| `20270104140000_auth_principal_account_binding_guard`              | Guard on `AuthPrincipalAccount`, the row that decides whether an account holds any capability.                                       | Same                                                                                                                                     |
| `20270104150000_governed_auth_continuity_truncate_guard`           | `BEFORE TRUNCATE` backstop on 16 governed tables.                                                                                    | Same                                                                                                                                     |
| `20270104160000_auth_grant_manifest_provenance_guard`              | `BEFORE INSERT` on `AuthGrant`: a grant with no bootstrap manifest is refused.                                                       | Same                                                                                                                                     |

**Ordering rule for this candidate.** The owner requires the database migration
and the application changes to be released as **one coordinated candidate**.
They may not be staged or deployed separately, and a build that reads a column
or table whose migration has not been applied must not be deployed. §5's "apply
before deploy" rule is necessary but not sufficient here: the nine migrations
above and the code that reads them are a single unit.

**A caveat about `migrate diff`.** `scripts/test-db.ts schema-audit` proves only
that the Prisma datamodel and the migration ledger agree. It does **not**
inspect triggers or functions, which is where this candidate's enforcement
actually lives. Two of the seven defects found in this candidate were trigger
defects and were invisible to it.
`tests/integration/schema-trigger-audit.test.ts` is the audit that closes that
gap; run it on both majors before relying on any "no drift" statement.

**D6 in §12 is superseded.** `POST /api/admin/orders/[id]/payment`,
`PUT /api/admin/pricing-config` and **every** `PATCH /api/admin/orders/[id]` are
now step-up gated through `requireElevatedCapability`. It is no longer an
accepted residual risk and no longer needs an owner decision. D1–D5 and D7 are
unaffected by this candidate and remain open.

## 0. The three facts that make this checklist necessary

1. **`npm run build` is `prisma generate && next build`. It does not run
   `prisma migrate deploy`.** Vercel will therefore not apply migrations. Every
   schema prerequisite is a manual, unenforced release step.
2. **No workflow migrates production.** `ci.yml` migrates only the throwaway
   test database via `test:db:migrate` against `TEST_DATABASE_URL`.
3. **Three migration directories are untracked and in the auto-apply path**, so
   they will be applied by the next `prisma migrate deploy` against whatever
   `DATABASE_URL` points at — including production, if that is the target.

> **The single most important rule in this document:** migrations must be
> applied **before** the build that reads them is deployed, and that ordering
> must be enforced by a person following a checklist, because nothing in the
> repository enforces it.

---

## 1. Preconditions — do not start without these

| #  | Precondition                                                                      | Status            |
| -- | --------------------------------------------------------------------------------- | ----------------- |
| P1 | Owner approval to deploy at all                                                   | **Not given**     |
| P2 | Owner approval to migrate the production database                                 | **Not given**     |
| P3 | A verified restore point for the production database                              | **Not taken**     |
| P4 | Candidate SHA recorded and mapped to the intended deployment                      | Pending           |
| P5 | Branch protection requiring the full `ci.yml` set (approval pack B2)              | **Not set**       |
| P6 | Vercel project/team/domain mapping resolved (approval pack B2)                    | **Not resolved**  |
| P7 | Live Stripe keys and production storage credentials scoped to **Production** only | **Not confirmed** |

**P6 is not cosmetic.** Per verified environment records, production is served
at `https://app.titchybooks.com` by a Vercel project under a different team than
the one named in `.vercel/project.json`. **A single push to master deploys to
both.** The repo-linked project has no environment variables, so its
instrumentation hook refuses to boot and every route returns a bare 500 —
expected noise, not an outage. But it also means **Vercel CLI commands run from
this repo target the wrong project.**

---

## 2. Step 1 — Freeze and record

1. Record the candidate SHA. Current `HEAD` is `c9d4c1b` and equals
   `origin/master`; the work is uncommitted, so the candidate is **not yet a
   SHA**.
2. Decide the commit boundary. Note that a repository convention caps review at
   roughly 150 files and pauses for review between batches.
3. Take and **verify** a production restore point. A dump that has not been
   restored is not a restore point.
4. Record the pre-deploy schema state.

**Do not commit, push or deploy until P1–P7 are satisfied.**

---

## 3. Step 2 — Establish production migration state (read-only)

Run **read-only** first, against production, with explicit owner approval:

- `prisma migrate status` — lists pending migrations.
- `prisma migrate diff --from-url <prod> --to-schema-datamodel prisma/schema.prisma --script`
  — an empty migration means zero drift.

**Checksum caveat.** `prisma migrate deploy` does **not** validate checksums of
already-applied migrations, while `migrate dev` does. Editing a historical
migration file therefore deploys silently while `_prisma_migrations.checksum`
keeps the original content, permanently diverging the repository from
production. **Never edit an applied migration**; express changes as a new
forward migration. To detect existing divergence, compare SHA-256 of each
`migration.sql` on disk against `_prisma_migrations.checksum` — and validate the
hashing method against a migration known to be unmodified first, because
PowerShell and git output pipelines distort line endings and produce false
mismatches.

---

## 4. Step 3 — Classify every pending migration before applying any

Pending in the auto-apply path:

| Migration                                                     | Tracked?      | Character                                                                                                                                                                         | Gate                                        |
| ------------------------------------------------------------- | ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------- |
| `20261204130000_user_session_epoch`                           | **untracked** | Additive: `ADD COLUMN "sessionEpoch" INTEGER NOT NULL DEFAULT 0`. Metadata-only on PG11+; no table rewrite                                                                        | **Must precede the code deploy** — see §5   |
| `20261223120000_scoped_pricing_activation`                    | committed     | Additive functions + **new `BEFORE INSERT` triggers** on `PricingProfileEvent`, `CheckoutQuote`, `Order`. Its own header states no activation, policy grant or historical rewrite | Confirm unreachable — see §4.1              |
| `20270103080000_capability_scoped_quote_control_dependencies` | **untracked** | `CREATE OR REPLACE` on `guard_marketplace_order_header`                                                                                                                           | **Owner confirmation required** — see §4.2  |
| `20270103090000_commerce_notification_outbox`                 | **untracked** | New enum, new table, 4 indexes on that new empty table, 2 cascading FKs                                                                                                           | **Must precede the code deploy** — see §4.3 |

### 4.1 `20261223120000_scoped_pricing_activation` — naming hazard, not an activation

Despite the name, this migration **grants nothing**. It adds guard-tightening
triggers. The `Order` trigger returns early unless
`NEW."origin" = 'MARKETPLACE'`, and `Order.origin` is `NOT NULL` with default
`LEGACY_PRINT`, so **legacy order inserts are unaffected**.
`checkoutQuote.create` and `pricingProfileEvent.create` are reached only from
marketplace code.

**Operational hazard:** an operator scanning for "activation" migrations could
mistake this for the M15 barrier removal. **It is not.** The M15 activation
migration is in `prisma/activation/`, outside this path.

### 4.2 `20270103080000` — this narrows a database-enforced invariant

This is the M06 change: the blanket global `controlRevision` acceptance seal is
replaced by a capability-scoped dependency digest. The net effect is that a
`MarketplaceControl.revision` bump that does **not** change a given quote's
capability-scoped dependencies **no longer invalidates that quote**.

That is a deliberate and documented design change, and the new
`CheckoutQuote_control_dependencies` trigger fails closed for pre-existing
quotes. But it is a **narrowing of a database-enforced control, applied
automatically from the auto-apply path with no owner gate.**

**Gate: confirm this narrowing is the approved M06 design before this directory
is committed.** If it is not approved, it belongs in `prisma/activation/`, not
`prisma/migrations/`.

### 4.3 `20270103090000` — BLOCKER: a missing table breaks settlement and refunds

**This is the most serious item in this checklist.**

`recordCommerceNotification` performs an unguarded
`tx.commerceNotification.createMany(...)`, and it is called **inside** two money
transactions:

- `src/lib/marketplace/settlement.ts` — after commission accrual, before
  `SET CONSTRAINTS "Order_marketplace_settlement_complete" IMMEDIATE`.
- `src/lib/marketplace/refunds.ts` — after
  `SET CONSTRAINTS "RefundResolution_finance_complete" IMMEDIATE`, in the same
  transaction.

Neither call is wrapped in `try`/`catch`. The `CommerceNotification` table is
created **only** by this untracked migration.

**If the code deploys before the table exists:** Prisma raises P2021, the
transaction rolls back, and **a captured payment cannot settle and a resolved
refund cannot commit.** Stripe has already taken the money; the webhook returns
500; settlement state is lost.

**Note the design intent is atomicity, not best-effort.** The code comments
state: _"The intent to notify the buyer commits with the money… a mail transport
failure can never roll back a paid order."_ So the correct fix is **enforced
migration ordering**, not swallowing the error. Swallowing it would break the
stated invariant.

A related consequence: the new `drain.yml` step POSTs `/api/notifications/drain`
and asserts HTTP 200. Until the table exists in production, **that cron fails on
every run** and pages on-call while settlement is simultaneously broken.

**Gate: this migration must be applied before the code deploys, and the ordering
must be verified — not assumed.**

---

## 5. Step 4 — Apply migrations to production, in order, before deploying

Order is lexicographic by directory name, so `migrate deploy` will apply
`20261204130000` → `20261223120000` → `20270103080000` → `20270103090000`.

**Verify each is additive before applying.** The safe pattern, already used
successfully on this project: confirm every pending migration is
`CREATE OR REPLACE FUNCTION`, `ADD COLUMN` with `NOT NULL DEFAULT`
(metadata-only on PG16/17) or nullable `TEXT` — with **no** `DROP`, `TRUNCATE`,
data backfill or non-concurrent index build — and confirm that any tightened
guard is either satisfied by the **deployed** revision or unreachable through
the frozen `false` capability flags.

### 5.1 The session-epoch ordering rule — mandatory

`src/auth.ts` now selects `sessionEpoch` in **every** session callback;
`reset-password` writes it; `sessions/revoke` increments it.

**Deploying code before the column exists causes P2022.** The session callback
treats that as a lookup failure and **degrades every session to `USER`** — so
all administrators silently lose admin authority at once, with no error surfaced
to the operator — and any other implicit `User` read returns 500.

**Applying the migration first is non-disruptive:** existing rows take `0`, and
existing tokens carry no epoch claim, which `verifySessionEpoch` reads as `0`.
So nothing is revoked.

**Rollback:** `DROP COLUMN "sessionEpoch"` — safe **only** while no deployed
build reads it. Rolling back the migration after deploying the code reproduces
the P2022 failure.

### 5.2 Do not migrate the shared database casually

Production and local development have historically shared **one** Neon database.
Consequences: local workers process production queue jobs, and DB-level changes
affect production. Confirm which database you are pointed at **before** running
anything, and confirm it by rows a remote scheduler recently wrote rather than
by assumption.

**Do not touch the shared production database without explicit approval.**

---

## 6. Step 5 — Preview isolation

### 6.1 Credential scoping (owner action)

Live Stripe keys and production storage credentials **must be scoped to the
Production environment**. `assertPreviewWriteAuthority` in
`src/lib/deployment-environment.ts` refuses to boot a preview that holds live
payment credentials — **unconditionally**, recognised by key **prefix**, with no
configuration override — and refuses storage credentials unless
`PREVIEW_WRITE_AUTHORITY=test-only` explicitly asserts they are non-production.

**This is a deliberate behaviour change: a misconfigured preview now fails to
boot rather than serving.**

### 6.2 A gap in the guard you must close by configuration

`hasLivePaymentCredentials` inspects **four fixed variable names** and applies
the live-key prefix test to their values, while its own comment claims detection
_"by prefix, not by name, so a renamed variable cannot smuggle a live key past
the check."_ **A live key in any other variable is not inspected.** The unit
test currently pins the narrower behaviour.

**Mitigation available today, without a code change: scope credentials by
environment in Vercel rather than relying on the guard to catch a renamed
variable.** Whether to widen the guard is a decision, not something to change
unilaterally.

### 6.3 The canonical-origin preview hazard — this one is not yet mitigated

`resolveCanonicalOrigin()` in `next.config.ts` puts `env.NEXTAUTH_URL` **first
and unconditionally**, and only consults `VERCEL_ENV` / `VERCEL_URL` as a
fallback. Its comment claims _"a preview can never inherit the production
origin."_

**That claim is not true if `NEXTAUTH_URL` is set at project scope rather than
per environment.** A preview build would then inline the **production** origin.

Blast radius — the five readers the comment itself enumerates:

- `src/lib/stripe.ts` builds Checkout `success_url` / `cancel_url` — a test
  payment on a preview would return the buyer to **production**.
- The password-reset link.
- The email login link.
- `queueOrigin()` — the queue wake origin.
- The wake-origin probe in `/api/health/dependencies`.

**`assertPreviewWriteAuthority` does not inspect `NEXTAUTH_URL`, so the boot
guard does not catch this.**

**Gate: confirm `NEXTAUTH_URL` is scoped per environment in Vercel — or unset in
previews so `VERCEL_URL` is used — before any preview deployment.** This is a
configuration gate that must be verified, not assumed.

### 6.4 Verify preview isolation empirically

Deploy a preview and confirm: it boots; it holds no live payment key; it holds
no production storage credentials; and its canonical origin is **its own**, not
production.

---

## 7. Step 6 — Canonical origin and build-time substitution

The origin is resolved **once at build time** and substituted into the bundle.

**Consequences to respect:**

- **Changing `NEXTAUTH_URL` in the Vercel dashboard has no effect until the next
  build.**
- A production build uses `VERCEL_PROJECT_PRODUCTION_URL`; a preview or
  development build uses its own `VERCEL_URL`.
- Vercel supplies these as **bare hostnames**, so the scheme is added before
  validation.
- `https:` is always accepted; `http:` **only** on `localhost`/`127.0.0.1`,
  mirroring `queueOrigin()`. A plaintext non-loopback origin is rejected rather
  than substituted.
- If nothing resolves, the `env` key is **omitted** rather than inlining
  `undefined`, so `process.env.NEXTAUTH_URL` remains a runtime read and the wake
  is refused. The build does not fail.

**Verify on the deployed production origin** that Stripe Checkout
`success_url`/`cancel_url`, password-reset links and the queue wake origin all
point at the production host.

---

## 8. Step 7 — Deploy and verify

1. Deploy the candidate.
2. **Identify the serving origin before diagnosing anything.** Enumerate
   deployments attached to the commit; query each candidate alias for
   `/api/health`; read the app's own health contract — a non-JSON body means the
   function crashed before routing. Do not attribute a 500 to schema drift
   before confirming which deployment serves users, because a
   differently-misconfigured sibling deployment produces identical status codes.
3. Confirm `{"status":"ok","checks":{"database":"up"}}` on the real production
   origin.
4. Check `/api/health/dependencies` (CRON_SECRET-guarded) for dependency
   reachability and the queue-wake origin.
5. Confirm the notification drain succeeds **after** the outbox table exists.
6. **Do not treat green cron steps as proof the scheduler is healthy.** GitHub
   Actions `schedule` triggers on a hobby plan have been observed firing every
   5–15 hours instead of the declared `*/5`. Measure actual schedule-event
   cadence, and read response bodies from a dispatched run.

---

## 9. Step 8 — The activation barrier: do not cross it

`prisma/activation/20261204120000_marketplace_order_activation/migration.sql`
contains
`ALTER TABLE "Order" DROP CONSTRAINT "Order_marketplace_not_yet_enabled";`

**Rules:**

1. **Do not move it into `prisma/migrations/`.** That location makes
   "deliberately not applied" false: `prisma migrate deploy` applies every
   directory it finds there — in the test lane, in CI, and on any deploy that
   runs migrations. This was demonstrated, not theorised: running the ordinary
   migrate lane dropped the barrier and broke 19 integration assertions in
   `tests/integration/marketplace-quotes.test.ts`.
2. **Do not apply it.** It is drop-only, because every replacement invariant the
   barrier was waiting for is already installed by
   `20261130120000_marketplace_sealed_order_items`.
3. It must not re-enter `prisma/migrations/` until the integration evidence that
   asserts the pre-activation barrier has been rewritten **and** the release has
   been separately approved.
4. Applying it does **not** by itself enable sales.

**Verification:** the barrier's presence is asserted by the integration lane
(`pg_constraint` contains `Order_marketplace_not_yet_enabled`). Note that
`schema-audit` is **blind** to it — `prisma migrate diff` does not model CHECK
constraints — so the integration lane is the real guard.

---

## 10. Rollback

| Change                       | Rollback                   | Constraint                                                                                 |
| ---------------------------- | -------------------------- | ------------------------------------------------------------------------------------------ |
| `sessionEpoch` column        | `DROP COLUMN`              | Safe **only** while no deployed build reads it. Rolling back after deploy reproduces P2022 |
| `CommerceNotification` table | Drop table                 | **Do not** while settlement/refund code is deployed — reproduces the §4.3 blocker          |
| Application deploy           | Redeploy previous SHA      | Must be a SHA that does not read the new columns/tables                                    |
| Canonical origin             | Rebuild with corrected env | Dashboard-only changes have no effect until a rebuild                                      |

**Rollback must never reinstall a legacy-only order constraint after marketplace
rows exist.**

---

## 11. Never list

- Never apply a migration to a database you own without explicit approval.
- Never edit an already-applied migration — add a forward migration.
- Never move `prisma/activation/**` into `prisma/migrations/`.
- Never flip a `MARKETPLACE_BUILD_CAPABILITIES` value.
- Never wire `readiness-deployment.ts` to a real authority adapter without the
  approvals in the owner approval pack.
- Never deploy code that reads a column or table whose migration has not been
  applied.
- Never commit `.qoder/repowiki/**` with engineering work — those are
  IDE-regenerated.
- Never treat a green CI run as production readiness.

---

## 12. Known defects to resolve before relying on CI evidence

Recorded because they affect what a green lane does and does not prove. **Not
fixed in this pass** — the current objective is decisions and dependencies, not
more code.

| #  | Defect                                                                                                                                                                                                                                                                              | Effect                                                                                                                                                                                                              |
| -- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D1 | The `browser` action in `scripts/test-db.ts` self-builds under `NODE_ENV=test`, because `NODE_ENV` is `'production'` only for `build`, `server` and `server-quotes`. `next.config.ts` gates CSP and HSTS on `NODE_ENV === "production"`, and `headers()` is evaluated at build time | **The browser lane's artifact omits CSP and HSTS**, so CI's browser lane no longer validates the production security-header set. Introduced by the self-build change                                                |
| D2 | `resolveCanonicalOrigin()` prefers `NEXTAUTH_URL` unconditionally                                                                                                                                                                                                                   | A project-scoped `NEXTAUTH_URL` lets a preview inherit the production origin (§6.3)                                                                                                                                 |
| D3 | `hasLivePaymentCredentials` checks four fixed names while claiming prefix-based detection                                                                                                                                                                                           | A renamed variable holding a live key is not inspected (§6.2)                                                                                                                                                       |
| D4 | `stepUpCookieOptions` sets `path: "/"` while the comment says the cookie is scoped to the admin surface                                                                                                                                                                             | The step-up proof is sent on every same-origin request                                                                                                                                                              |
| D5 | `src/auth.ts` and `session-binding.ts` describe throwing `SessionRevokedError` as clearing the cookie                                                                                                                                                                               | Auth.js swallows the throw and cleans the cookie itself. The outcome is still fail-closed, but the invariant is documented incorrectly and a revoked client emits an error-level `JWTSessionError` on every request |
| D6 | Legacy admin money routes are not step-up gated                                                                                                                                                                                                                                     | `POST /api/admin/orders/[id]/payment` and `POST /api/admin/pricing-config` move money with no re-authentication. Either extend the gate or record it as an accepted residual risk                                   |
| D7 | The runbook contradicts itself about whether `NEXTAUTH_URL` is inlined                                                                                                                                                                                                              | One section says it is substituted at build time; another says it "no longer inlines" it. An operator following the wrong section will skip the §6.3 gate                                                           |

---

## 13. What has NOT been done

- Nothing committed, pushed or deployed.
- No migration applied to any database you own.
- No capability flag flipped; no authority wired; no sales enabled.
- The activation migration remains quarantined and unapplied.
- No provider contacted, no credential created, no custodian appointed.
