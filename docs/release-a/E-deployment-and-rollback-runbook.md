# Deliverable E — Deployment and rollback runbook

> **This is a checklist for a separately approved deployment, not permission to
> perform one.** Nothing here has been executed. No deployment, migration, push
> or production configuration change has occurred.

## E.1 Preconditions — all must be true before any step

1. A single named candidate ref with a recorded binding digest (**B01**).
2. Owner ruling on the December 7 boundary versus the plan (**B03**).
3. Verified Vercel project, team, domain and candidate-SHA mapping (**B04**).
   **Do not re-link, rename or repoint a project as part of a deployment.**
4. `audit:dependencies` green, or an approved named, time-limited exception
   (**B05**).
5. Hosted CI green on the exact candidate SHA (**B06**, D1).
6. Preconditions P1–P7 satisfied (**B09**).
7. Verified restore point (**B08**).
8. Resolution of the administrator-provisioning dependency for the PDF-download
   path (**B02**).

## E.2 Order of operations

**0. Resolve the deployment mapping explicitly.** `.vercel/project.json` records
`projectName: "titchybooks"`, `orgId: team_yAFYdX9LdFr8SJm202MKP37T`,
`projectId: prj_XCGmgZLjH4josI3YRufcg7BQ3Ipy`. `docs/launch-readiness-report.md`
states production is served by `dave-frenchs-projects/titchybooks-app`.
`docs/operations-runbook.md` marks the mapping unverified and a NO-GO condition.
Record the verified serving project, team, domain and candidate-SHA mapping
first. Until then a green gate cannot be tied to a serving deployment.

**1. Confirm CI is green on the exact commit being deployed.**
`.github/workflows/ci.yml` runs the whole gate against an ephemeral Postgres
service. Green CI proves only its executed isolated coverage; it does not
certify providers, real restore, printing or business acceptance.

**2. Ask production what it is actually missing.** Migrations are added between
releases, so never trust a count from a plan or a PR description.

```bash
npx prisma migrate status   # against the production DATABASE_URL
```

Whatever it lists as not yet applied is exactly what step 5 will run.
`migrate status` reports only the migrations table, not all catalog drift or
provider-owned objects. Inspect pending SQL and all schemas read-only, including
provider-managed `neon_auth`. **Never run `prisma db push` against production**
— undeclared objects are not disposable. Do not remove or rewrite provider
tables, schemas or permissions as part of this stabilization.

**3. Capture a restore point.**
`20261110100000_drop_deprecated_user_business_columns` is destructive and has no
down migration, so before this release set: note the current Neon timestamp so a
point-in-time branch can be created at it, and verify that branch restores.

**4. Confirm the candidate SHA.** The Vercel production branch is `master`.
Local `master` is 6 commits behind `origin/master` at `c9d4c1b` versus
`22e1e26`. **Never push local `master`.** Promote an explicit ref.

**5. Apply additive migrations before the matching code push.**
`npx prisma migrate deploy` against production, then re-verify the ledger,
checksums, triggers, functions and ownership. Confirm `CommerceNotification`
exists **before** any code that writes it — unguarded
`recordCommerceNotification` inside settlement and refund transactions would
raise `P2021` otherwise (**B11**). Keep
`prisma/activation/20261204120000_marketplace_order_activation/` quarantined
outside the scan path.

**6. Promote.** `npm run build` is `prisma generate && next build` — it does
**not** run `prisma migrate deploy`, and no workflow migrates production. Two
build-time facts must hold:

- The canonical origin is resolved **once at build time** by
  `resolveCanonicalOrigin()` in `next.config.ts` and substituted into the
  bundle. **Changing `NEXTAUTH_URL` in the Vercel dashboard has no effect until
  the next build.** A stale `http://` on the custom domain silently falls
  through to `VERCEL_PROJECT_PRODUCTION_URL`, moving Stripe return URLs,
  password-reset links, login links and the queue wake to the Vercel domain —
  and the wake-origin probe reads the substituted value and reports it healthy.
- CSP `connect-src` is built from `S3_BUCKET_NAME` and `AWS_REGION`. If either
  is absent at build time it falls back to `https://*.s3.amazonaws.com`, which
  does not match a regional endpoint such as
  `titchybook-uploads.s3.eu-west-1.amazonaws.com`, so browser-side presigned
  uploads would be blocked (**B15**).

**7. Verify the deployed build.**

- `GET /api/health` → `200` with `checks.database = "up"`.
- `Content-Security-Policy` and `Strict-Transport-Security` present on `/(.*)`.
  Both are conditional on `process.env.NODE_ENV === "production"`, and
  `next build` preserves an inherited `NODE_ENV` rather than forcing production
  — so verify on the response, not in the source.
- Auth.js advertises the production-domain sign-in and callback URLs.
- `GET /api/account/security/email` → `405` with `Allow: POST`. The serving
  pre-promotion build returns `404` because the route is not in the deployed
  revision.

**8. Verify the wake path.** `GET /api/queue/health` with
`Authorization: Bearer $CRON_SECRET` → `200`. Confirm `CRON_SECRET` is
byte-identical between GitHub and Vercel. `.github/workflows/drain.yml` fails on
`302` (Vercel Deployment Protection SSO), `401` (secret mismatch) and `503`
(stale scheduler, backlog past threshold, or errored last run), so a silently
no-op drain cannot report green. The commerce notification outbox has **no**
application-triggered wake and does not need one.

**9. Verify the user journey.** Registration → verification email (real inbox) →
login → Studio → upload → 8-page booklet → render → administrator approval →
download. **Step 9 cannot complete until B02 is resolved.**

**10. Retain evidence.** Upload `playwright-report/` and `test-results/` as
artifacts. Local `test-results` paths are workspace evidence, not release
artifacts, and `test-results/` is gitignored — it holds zero tracked files.

## E.3 Rollback

Rollback is not a single action. There are three independent layers.

| Layer           | Action                                                                                                          | Constraint                                                                                                                                                                         |
| --------------- | --------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Application** | Promote the previous Vercel deployment, or revert the ref                                                       | The canonical origin is **baked into the build**. Rolling back to a build with a different origin silently changes Stripe return URLs, reset links, login links and the queue wake |
| **Database**    | Forward fix, or restore from the PITR branch captured in step 3                                                 | `20261110100000_drop_deprecated_user_business_columns` has **no down migration**. Never `prisma db push`. Never drop provider-owned objects                                        |
| **Sessions**    | Rotating `AUTH_SECRET` / `NEXTAUTH_SECRET` invalidates every existing session and every session binding at once | A deliberate cutover, not a rolling change. Set exactly one of the two names                                                                                                       |

**Prohibited rollbacks.** Do not roll back to password-only administration. Do
not disable MFA. Do not erase receipt history. Do not alter unrelated database
schemas. Administrator access must stay fail-closed.

**If the gate must be reopened**, keep administrator access fail-closed and use
a security-compatible forward fix. A deliberately closed marketplace gate
answers `503` and is correlated at `info` with no responder — that is correct
behaviour, not an incident. An unobservable condition is never reported as `ok`.

## E.4 Operational readiness that must exist before reliance

- An external uptime monitor on `/api/health` at a 1-minute interval, alerting
  on any non-200 or timeout.
- Approved alert thresholds. **While they are unset the evaluation reports
  `unconfigured`, never `ok`**, so an unapproved threshold can neither silently
  pass nor silently fire. A present but malformed value fails fast rather than
  disabling the alert.
- Responder roles bound to named individuals. `commerce-oncall`,
  `finance-review`, `platform-oncall` and `storage-oncall` are roles, not
  people, and no individual names are recorded in the repository.
- Awareness that `expiry-backlog` and `stale-backup` are permanently
  `unavailable`: backup age is only knowable by listing the `backups/` prefix,
  which the application has no authorized access to, and no canonical projection
  states that an expired session was reclaimed.
- Awareness that `APPROVED_TEMPLATES` is deliberately empty, so every recorded
  commerce intent parks as `AWAITING_APPROVAL` and nothing is delivered.
  Requeueing a kind whose copy is still unapproved is refused with `409`.
